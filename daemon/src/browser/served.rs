//! Which files of a root the Browser's file server hands out (ADR 0043), decided on names beneath the root. The caller
//! asks twice: for the path a page named, and for the real path of what the fence opened.

use std::ffi::{OsStr, OsString};

use crate::plugins::fence::fold;

/// Why a file is not served.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotServed {
    /// In a `.git` folder, or a file called `.git`.
    Git,
    /// Its own name starts with a dot.
    HiddenFile,
    /// In a hidden folder no opened page is in.
    HiddenFolder,
}

/// Whether a name is hidden, as a volume that ignores invisible characters would read it.
fn hidden(name: &OsStr) -> bool {
    fold(name).starts_with('.')
}

/// The folder a page opened at `file` opens: up to its innermost hidden folder. `None` when no folder on its path is
/// hidden.
pub fn opens(file: &[OsString]) -> Option<&[OsString]> {
    let folders = &file[..file.len().saturating_sub(1)];
    folders.iter().rposition(|n| hidden(n)).map(|i| &folders[..=i])
}

/// Whether `file` may be served, given the hidden folders the opened pages are in (each from [`opens`]).
pub fn may_serve(file: &[OsString], opened: &[Vec<OsString>]) -> Result<(), NotServed> {
    if file.iter().any(|n| fold(n) == ".git") {
        return Err(NotServed::Git);
    }
    let Some((name, folders)) = file.split_last() else { return Ok(()) };
    if hidden(name) {
        return Err(NotServed::HiddenFile);
    }
    let plain = |names: &[OsString]| !names.iter().any(|n| hidden(n));
    if plain(folders) || opened.iter().any(|o| folders.strip_prefix(o.as_slice()).is_some_and(plain)) {
        return Ok(());
    }
    Err(NotServed::HiddenFolder)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn p(path: &str) -> Vec<OsString> {
        path.split('/').map(OsString::from).collect()
    }

    #[test]
    fn a_hidden_folder_is_served_only_from_a_page_in_it() {
        let opened = vec![opens(&p(".mock/a/page.html")).unwrap().to_vec()];
        assert_eq!(opened, vec![p(".mock")]);
        assert_eq!(may_serve(&p(".mock/a/page.html"), &opened), Ok(()));
        assert_eq!(may_serve(&p(".mock/img/x.png"), &opened), Ok(()));
        assert_eq!(may_serve(&p("shared/a.css"), &opened), Ok(()));
        assert_eq!(may_serve(&p(".aws/config"), &opened), Err(NotServed::HiddenFolder));
        assert_eq!(may_serve(&p(".mock/.aws/config"), &opened), Err(NotServed::HiddenFolder));
        assert_eq!(may_serve(&p(".mock/a/page.html"), &[]), Err(NotServed::HiddenFolder));
        assert_eq!(opens(&p("a/page.html")), None);
    }

    #[test]
    fn a_page_deep_in_hidden_folders_opens_only_the_innermost() {
        let opened = vec![opens(&p(".a/x/.b/page.html")).unwrap().to_vec()];
        assert_eq!(may_serve(&p(".a/x/.b/c.css"), &opened), Ok(()));
        assert_eq!(may_serve(&p(".a/secret.txt"), &opened), Err(NotServed::HiddenFolder));
    }

    fn name() -> impl Strategy<Value = OsString> {
        prop::sample::select(vec![
            "a",
            "b.html",
            ".git",
            ".GIT",
            ".g\u{200c}it",
            ".env",
            "\u{200b}.env",
            ".mock",
            ".aws",
            "git",
        ])
        .prop_map(OsString::from)
    }

    fn path() -> impl Strategy<Value = Vec<OsString>> {
        prop::collection::vec(name(), 1..5)
    }

    proptest! {
        /// Whatever pages are open: nothing in `.git`, no hidden file, and a hidden folder only beneath an opened one.
        #[test]
        fn no_secret_is_served(file in path(), pages in prop::collection::vec(path(), 0..4)) {
            let opened: Vec<_> = pages.iter().filter_map(|f| opens(f)).map(<[OsString]>::to_vec).collect();
            let text = |n: &OsString| n.to_string_lossy().replace(['\u{200b}', '\u{200c}'], "").to_lowercase();
            if may_serve(&file, &opened).is_ok() {
                prop_assert!(file.iter().all(|n| text(n) != ".git"));
                prop_assert!(!text(file.last().unwrap()).starts_with('.'));
                if let Some(last) = file.iter().rposition(|n| text(n).starts_with('.')) {
                    prop_assert!(opened.iter().any(|o| o.as_slice() == &file[..=last]));
                }
            }
        }
    }
}
