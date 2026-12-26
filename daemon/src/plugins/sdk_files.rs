//! The SDK files the daemon serves to views (design §13, D17, D36): `sdk/releases/<version>/`, embedded at build time.
//! `/sdk/<M.m.p>/…` is one release, immutable. `/sdk/<major>/…` is the newest release of that major this daemon
//! carries, revalidated (`no-cache` and an ETag), so a page that imports `/sdk/1/view.js` gets a daemon update's
//! fixes without a change of its own. Only the releases `SDK_RELEASES` names are served, the same list
//! `plugin.list` judges a plugin's `sdk` range by.

use std::borrow::Cow;

use super::index::{SDK_RELEASES, Version};

#[derive(rust_embed::Embed)]
#[folder = "../sdk/releases"]
#[allow_missing = true]
struct Releases;

/// One SDK file, as a response carries it.
#[derive(Debug, Clone)]
pub struct SdkFile {
    pub bytes: Cow<'static, [u8]>,
    /// The release it came from.
    pub release: &'static str,
    /// Asked for by its major: `no-cache` with an ETag, rather than immutable.
    pub alias: bool,
    /// `"<release>-<sha256 hex>"`, quoted.
    pub etag: String,
}

/// The release `/sdk/<first>/…` names among `releases`: the exact one, or for a bare major the newest of that major
/// (a real `M.m.p` before an `M.m.p-pre` of the same number). `None` for anything else.
pub fn pick<'a>(first: &str, releases: &[&'a str]) -> Option<(&'a str, bool)> {
    if let Some(exact) = releases.iter().find(|r| **r == first) {
        return Some((exact, false));
    }
    let plain = !first.is_empty() && first.len() <= 9 && first.bytes().all(|b| b.is_ascii_digit());
    if !plain || (first.len() > 1 && first.starts_with('0')) {
        return None;
    }
    let major: u32 = first.parse().ok()?;
    releases
        .iter()
        .filter_map(|r| Some((Version::parse(r)?, !r.contains('-'), *r)))
        .filter(|(v, _, _)| v.major == major)
        .max()
        .map(|(_, _, r)| (r, true))
}

/// The file `rest` (`<version or major>/<path>`) names, from the embedded releases. Plain names only: no `..`, no
/// hidden names, no `%`, no `\\`.
pub fn get(rest: &str) -> Option<SdkFile> {
    let (first, path) = rest.split_once('/')?;
    let plain = !path.is_empty()
        && path.split('/').all(|seg| !seg.is_empty() && !seg.starts_with('.') && !seg.contains(['\\', '%', '\0']));
    if !plain {
        return None;
    }
    let carried: Vec<&'static str> = SDK_RELEASES.to_vec();
    let (release, alias) = pick(first, &carried)?;
    let file = Releases::get(&format!("{release}/{path}"))?;
    let hash: String = file.metadata.sha256_hash().iter().map(|b| format!("{b:02x}")).collect();
    Some(SdkFile { bytes: file.data, release, alias, etag: format!("\"{release}-{hash}\"") })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plugin_gets_the_newest_minor_of_its_major() {
        let carried = ["1.0.0-dev", "1.0.0", "1.2.0", "1.10.1", "2.0.0", "0.9.0"];
        assert_eq!(pick("1", &carried), Some(("1.10.1", true)), "by number, not by text");
        assert_eq!(pick("2", &carried), Some(("2.0.0", true)));
        assert_eq!(pick("0", &carried), Some(("0.9.0", true)));
        assert_eq!(pick("1", &["1.0.0-dev", "1.0.0"]), Some(("1.0.0", true)), "a release before its pre-release");
        assert_eq!(pick("1", &["1.0.0-dev"]), Some(("1.0.0-dev", true)), "the dev release counts as 1.0.0");
        assert_eq!(pick("1.2.0", &carried), Some(("1.2.0", false)), "an exact release is itself");
        for none in ["3", "01", "1.2", "1.2.9", "", "-1", "1x", "latest", "99999999999"] {
            assert_eq!(pick(none, &carried), None, "{none}");
        }
    }

    #[test]
    fn the_major_alias_serves_the_newest_release() {
        let Some(view) = get("1/view.js") else {
            return; // No release in this checkout (a build without `sdk/releases`).
        };
        assert!(view.alias && view.etag.starts_with('"') && view.etag.ends_with('"'));
        let pinned = get(&format!("{}/view.js", view.release)).expect("the release it names");
        assert!(!pinned.alias, "a pinned release is immutable");
        assert_eq!((pinned.bytes, pinned.etag), (view.bytes, view.etag));
    }

    /// `editor.js` is several files: each one it names is there, by the major too, and is code.
    #[test]
    fn the_editor_s_parts_are_served() {
        let Some(editor) = get("1/editor.js") else {
            return; // No release in this checkout.
        };
        let code = String::from_utf8(editor.bytes.into_owned()).expect("the editor is text");
        let parts: Vec<&str> =
            code.split("\"./editor/").skip(1).filter_map(|s| s.split_once('"')).map(|(p, _)| p).collect();
        assert!(parts.len() > 10, "the shared parts and the languages: {parts:?}");
        for part in parts {
            assert!(part.ends_with(".js") && get(&format!("1/editor/{part}")).is_some(), "{part}");
        }
        assert!(get("1/editor/LICENSES.txt").is_some(), "with the licences of what is in it");
    }

    #[test]
    fn only_plain_paths_inside_a_release() {
        for bad in
            ["1/../README.md", "1/.hidden", "1/a%2fb", "1/", "1", "README.md", "../releases/1/view.js", "1//view.js"]
        {
            assert!(get(bad).is_none(), "{bad}");
        }
    }
}
