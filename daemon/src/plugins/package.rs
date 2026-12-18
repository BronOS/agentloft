//! The package folder's one structural rule: it holds no link pointing out of it. A folder link would defeat the
//! import map that fences a plugin's imports to its package (ADR 0026), and a file link would let the host read what
//! its grant never named. Checked at install, after the checkout, and at every start of a linked plugin (a linked
//! folder that gains such a link is refused until fixed).
//!
//! Links that stay inside are allowed: each is resolved by the file system, chains included, and compared with the
//! folder's own real path. A link whose target is missing is refused too (it could be filled later from outside), and
//! so is anything that is not a file, a folder or a link (a FIFO would hang the host on its first read).

use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// Why a package folder was refused. Names a path inside the package, relative to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkOut {
    /// A link whose target resolves outside the package.
    Leaves { path: PathBuf },
    /// A link whose target does not exist (or loops).
    Dangling { path: PathBuf },
    /// A FIFO, socket or device.
    Special { path: PathBuf },
    /// The folder could not be read.
    Unreadable { path: PathBuf, error: String },
    /// More entries than [`MAX_ENTRIES`] (a dependency folder, say): not walked to the end.
    TooBig { entries: usize },
}

/// The most files, folders and links a package may hold: the walk (at every start of a linked plugin) stays short.
pub const MAX_ENTRIES: usize = 100_000;

impl fmt::Display for LinkOut {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LinkOut::Leaves { path } => write!(f, "{} is a link pointing out of the package", path.display()),
            LinkOut::Dangling { path } => write!(f, "{} is a link to nothing", path.display()),
            LinkOut::Special { path } => write!(f, "{} is not a file, a folder or a link", path.display()),
            LinkOut::Unreadable { path, error } => write!(f, "cannot read {}: {error}", path.display()),
            LinkOut::TooBig { entries } => write!(f, "the package holds more than {entries} files and folders"),
        }
    }
}

impl std::error::Error for LinkOut {}

/// `Ok` when no link under `dir` points out of it. Folder links are not walked into (their target is inside, and
/// walked where it is), so a loop of links ends.
pub fn no_link_out(dir: &Path) -> Result<(), LinkOut> {
    no_link_out_within(dir, MAX_ENTRIES)
}

/// [`no_link_out`], refusing past `max` entries.
fn no_link_out_within(dir: &Path, max: usize) -> Result<(), LinkOut> {
    let mut seen = 0usize;
    let unreadable = |path: &Path, e: io::Error| LinkOut::Unreadable { path: path.to_path_buf(), error: e.to_string() };
    let root = fs::canonicalize(dir).map_err(|e| unreadable(Path::new("."), e))?;
    let mut pending = vec![root.clone()];
    while let Some(folder) = pending.pop() {
        let rel = |p: &Path| p.strip_prefix(&root).unwrap_or(p).to_path_buf();
        let entries = fs::read_dir(&folder).map_err(|e| unreadable(&rel(&folder), e))?;
        for entry in entries {
            seen += 1;
            if seen > max {
                return Err(LinkOut::TooBig { entries: max });
            }
            let entry = entry.map_err(|e| unreadable(&rel(&folder), e))?;
            let path = entry.path();
            let kind = entry.file_type().map_err(|e| unreadable(&rel(&path), e))?;
            if kind.is_symlink() {
                match fs::canonicalize(&path) {
                    Ok(target) if target.starts_with(&root) => {}
                    Ok(_) => return Err(LinkOut::Leaves { path: rel(&path) }),
                    Err(_) => return Err(LinkOut::Dangling { path: rel(&path) }),
                }
            } else if kind.is_dir() {
                pending.push(path);
            } else if !kind.is_file() {
                return Err(LinkOut::Special { path: rel(&path) });
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn package() -> (tempfile::TempDir, PathBuf) {
        let outer = tempfile::tempdir().unwrap();
        let pkg = outer.path().join("pkg");
        fs::create_dir_all(pkg.join("lib/deep")).unwrap();
        fs::write(pkg.join("plugin.json"), "{}").unwrap();
        fs::write(pkg.join("lib/deep/a.js"), "").unwrap();
        fs::write(outer.path().join("secret"), "s").unwrap();
        (outer, pkg)
    }

    #[test]
    fn a_package_past_its_entries_is_refused() {
        let (_outer, pkg) = package();
        let count = |p: &Path| walk_count(p);
        let n = count(&pkg);
        assert_eq!(no_link_out_within(&pkg, n), Ok(()));
        assert_eq!(no_link_out_within(&pkg, n - 1), Err(LinkOut::TooBig { entries: n - 1 }));
    }

    fn walk_count(dir: &Path) -> usize {
        fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| 1 + if e.path().is_dir() { walk_count(&e.path()) } else { 0 })
            .sum()
    }

    #[test]
    fn links_inside_are_allowed() {
        let (_outer, pkg) = package();
        symlink("lib/deep/a.js", pkg.join("main.js")).unwrap();
        symlink("deep", pkg.join("lib/alias")).unwrap();
        symlink("../alias/a.js", pkg.join("lib/deep/chain.js")).unwrap();
        // A loop of folder links inside ends.
        symlink("..", pkg.join("lib/deep/up")).unwrap();
        assert_eq!(no_link_out(&pkg), Ok(()));
    }

    #[test]
    fn a_package_with_a_link_out_is_refused() {
        let leaves = |rel: &str| LinkOut::Leaves { path: PathBuf::from(rel) };
        // A file link.
        let (_outer, pkg) = package();
        symlink("../../secret", pkg.join("lib/s")).unwrap();
        assert_eq!(no_link_out(&pkg), Err(leaves("lib/s")));
        // A folder link, absolute.
        let (outer, pkg) = package();
        symlink(outer.path(), pkg.join("lib/deep/up")).unwrap();
        assert_eq!(no_link_out(&pkg), Err(leaves("lib/deep/up")));
        // A chain: inside, to a link that leaves; each link names itself.
        let (_outer, pkg) = package();
        symlink("../../secret", pkg.join("lib/out")).unwrap();
        symlink("lib/out", pkg.join("first")).unwrap();
        assert!(matches!(no_link_out(&pkg), Err(LinkOut::Leaves { .. })));
        // The package's own name, from outside, as a prefix: pkg2 is not inside pkg.
        let (outer, pkg) = package();
        fs::create_dir(outer.path().join("pkg2")).unwrap();
        symlink("../pkg2", pkg.join("sibling")).unwrap();
        assert_eq!(no_link_out(&pkg), Err(leaves("sibling")));
    }

    #[test]
    fn a_dangling_link_or_a_fifo_is_refused() {
        let (_outer, pkg) = package();
        symlink("nothing-here", pkg.join("lib/gone")).unwrap();
        assert_eq!(no_link_out(&pkg), Err(LinkOut::Dangling { path: PathBuf::from("lib/gone") }));
        let (_outer, pkg) = package();
        let fifo = pkg.join("pipe");
        let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        // SAFETY: a valid NUL-terminated path; mkfifo only creates the node.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        assert_eq!(no_link_out(&pkg), Err(LinkOut::Special { path: PathBuf::from("pipe") }));
    }

    /// The package reached through a link (a linked folder named by one) is judged by its real path.
    #[test]
    fn the_package_itself_may_be_reached_through_a_link() {
        let (outer, pkg) = package();
        symlink("lib/deep/a.js", pkg.join("main.js")).unwrap();
        let alias = outer.path().join("alias");
        symlink(&pkg, &alias).unwrap();
        assert_eq!(no_link_out(&alias), Ok(()));
    }
}
