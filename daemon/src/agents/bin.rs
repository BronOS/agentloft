//! The folder first on the PATH of every terminal core starts: it holds only `aloft`, a link to the `aloft` beside
//! the daemon, so a program's bare `aloft` (an agent's plugin command, a send to another agent) reaches this daemon
//! whatever the login PATH holds, or lacks. Hooks keep the absolute path (`hook::argv`).

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

/// The PATH a terminal gets when its environment has none.
const NO_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

/// `<data>/bin`.
pub fn dir(data: &Path) -> PathBuf {
    data.join("bin")
}

/// The `aloft` beside the daemon, as hooks run it.
pub fn beside() -> Option<PathBuf> {
    super::hook::argv().first().map(PathBuf::from)
}

/// Makes `<data>/bin` again, holding only `aloft` linked to `aloft` when that is a file: whatever was there goes,
/// so a link to an older daemon's `aloft` never outlives it.
pub fn make(data: &Path, aloft: Option<&Path>) -> std::io::Result<()> {
    let dir = dir(data);
    match std::fs::symlink_metadata(&dir) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(&dir)?,
        Ok(_) => std::fs::remove_file(&dir)?,
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    std::fs::create_dir(&dir)?;
    if let Some(aloft) = aloft.filter(|a| a.is_file()) {
        std::os::unix::fs::symlink(aloft, dir.join("aloft"))?;
    }
    Ok(())
}

/// `path` (a PATH's value; none: the system's folders) with `bin` first, once.
pub fn first_on(path: Option<&str>, bin: &Path) -> String {
    let bin = bin.to_string_lossy();
    let rest = path.unwrap_or(NO_PATH).split(':').filter(|d| !d.is_empty() && *d != bin);
    std::iter::once(bin.as_ref()).chain(rest).collect::<Vec<_>>().join(":")
}

/// `path` (as in [`first_on`]) without the folders that depend on where a program starts (`node_modules/.bin`, `.`, an
/// empty one): for a program whose name the person gave once for every project, since a relative folder is the project's.
/// With none left, the system's folders: an empty PATH is read as the current one.
pub fn without_relative(path: Option<&str>) -> String {
    let left = path.unwrap_or_default().split(':').filter(|d| d.starts_with('/')).collect::<Vec<_>>().join(":");
    if left.is_empty() { NO_PATH.into() } else { left }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bin_leads_the_path_once() {
        let bin = Path::new("/d/bin");
        assert_eq!(first_on(Some("/usr/bin:/d/bin::/bin"), bin), "/d/bin:/usr/bin:/bin");
        assert_eq!(first_on(None, bin), format!("/d/bin:{NO_PATH}"));
        assert_eq!(first_on(Some("./b:/bin"), bin), "/d/bin:./b:/bin", "the person's own PATH is theirs");
    }

    #[test]
    fn no_folder_of_the_project_is_on_a_file_command_s_path() {
        for (path, left) in [
            ("./node_modules/.bin:/usr/bin:bin:/bin", "/usr/bin:/bin"),
            (".:/usr/bin:..:../x:~/bin", "/usr/bin"),
            (":/usr/bin:", "/usr/bin"),
            ("bin", NO_PATH),
            ("", NO_PATH),
        ] {
            assert_eq!(without_relative(Some(path)), left, "{path}");
        }
        assert_eq!(without_relative(None), NO_PATH);
    }

    /// Remade at each start: only the link to the given `aloft`, whatever was there; none when there is no `aloft`.
    #[test]
    fn the_folder_holds_only_the_link() {
        let data = tempfile::tempdir().unwrap();
        let aloft = data.path().join("aloft");
        std::fs::write(&aloft, "").unwrap();
        std::fs::create_dir_all(dir(data.path())).unwrap();
        std::fs::write(dir(data.path()).join("claude"), "").unwrap();
        make(data.path(), Some(&aloft)).unwrap();
        let held: Vec<_> = std::fs::read_dir(dir(data.path())).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(held, ["aloft"]);
        assert_eq!(std::fs::read_link(dir(data.path()).join("aloft")).unwrap(), aloft);
        make(data.path(), Some(&data.path().join("missing"))).unwrap();
        assert_eq!(std::fs::read_dir(dir(data.path())).unwrap().count(), 0);
    }
}
