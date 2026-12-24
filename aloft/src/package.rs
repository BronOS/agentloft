//! Where a release lives once it is installed (ADR 0051): `<data>/versions/<version>/`, one folder for each version,
//! here and on a server alike. `aloft service install`, run from an unpacked package (scripts/build-release) anywhere
//! else, puts that package there first, so the service never runs from a folder that may move or go.

use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// The file that says which version a package is; a folder without it is no package (a build in `target/`).
const VERSION: &str = "VERSION";
/// What every package has beside it.
const PARTS: [&str; 4] = ["agentloft-daemon", "aloft", "deno", "plugins"];
/// What is still being put in place begins with a dot. One this old belongs to nobody.
const STALE: Duration = Duration::from_secs(24 * 60 * 60);

/// An unpacked release.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Package {
    pub root: PathBuf,
    pub version: String,
}

/// `<data>/versions`.
pub fn versions(data: &Path) -> PathBuf {
    data.join("versions")
}

/// A version is a folder's name here: `0.1.0-1a2b3c4d5e6f`.
fn is_version(v: &str) -> bool {
    v.len() <= 64
        && v.starts_with(|c: char| c.is_ascii_digit())
        && v.chars().all(|c| c.is_ascii_alphanumeric() || ".-+".contains(c))
}

/// The package whose folder `root` is, when it is a whole one.
pub fn at(root: &Path) -> Option<Package> {
    let version = std::fs::read_to_string(root.join(VERSION)).ok()?.trim().to_string();
    let whole = is_version(&version) && PARTS.iter().all(|p| root.join(p).exists());
    whole.then(|| Package { root: root.to_path_buf(), version })
}

/// Puts `package` at its place under `data` and returns that folder. One that is there already stays as it is: it may
/// be running. A package unpacked inside `versions/` is moved, any other is copied.
pub fn place(package: &Package, data: &Path) -> Result<PathBuf, String> {
    let all = versions(data);
    let to = all.join(&package.version);
    let said = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    if at(&to).is_some_and(|p| p.version == package.version) {
        return Ok(to);
    }
    // Private from the start: the daemon refuses a data folder that others may enter.
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&all).map_err(|e| said(&all, e))?;
    if to.symlink_metadata().is_ok() {
        std::fs::remove_dir_all(&to).map_err(|e| said(&to, e))?;
    }
    let inside = |p: &Path| Some(p.canonicalize().ok()?.starts_with(all.canonicalize().ok()?));
    if inside(&package.root) == Some(true) {
        std::fs::rename(&package.root, &to).map_err(|e| said(&to, e))?;
        return Ok(to);
    }
    let part = all.join(format!(".{}.{}", package.version, std::process::id()));
    let done = copy(&package.root, &part).and_then(|()| std::fs::rename(&part, &to).map_err(|e| said(&to, e)));
    if done.is_err() {
        let _ = std::fs::remove_dir_all(&part);
    }
    done.map(|()| to)
}

/// Copies a folder of files and folders; a package has nothing else.
fn copy(from: &Path, to: &Path) -> Result<(), String> {
    let said = |p: &Path, e: std::io::Error| format!("{}: {e}", p.display());
    std::fs::create_dir(to).map_err(|e| said(to, e))?;
    std::fs::set_permissions(to, std::fs::Permissions::from_mode(0o700)).map_err(|e| said(to, e))?;
    for entry in std::fs::read_dir(from).map_err(|e| said(from, e))? {
        let entry = entry.map_err(|e| said(from, e))?;
        let (path, target) = (entry.path(), to.join(entry.file_name()));
        let kind = entry.file_type().map_err(|e| said(&path, e))?;
        if kind.is_dir() {
            copy(&path, &target)?;
        } else if kind.is_file() {
            std::fs::copy(&path, &target).map_err(|e| said(&target, e))?;
        } else {
            return Err(format!("{}: neither a file nor a folder", path.display()));
        }
    }
    Ok(())
}

/// Removes every version but `keep`, and what an install that was cut off long ago left. Only once the daemon runs from
/// `keep`: the one before it runs from its own folder. What cannot go stays.
pub fn sweep(data: &Path, keep: &Path) {
    let old = |p: &Path| {
        let changed = p.symlink_metadata().and_then(|m| m.modified()).unwrap_or_else(|_| SystemTime::now());
        changed.elapsed().is_ok_and(|age| age > STALE)
    };
    for entry in std::fs::read_dir(versions(data)).into_iter().flatten().flatten() {
        let path = entry.path();
        let unfinished = entry.file_name().to_string_lossy().starts_with('.');
        if path != keep && (!unfinished || old(&path)) {
            let _ = std::fs::remove_dir_all(&path);
        }
    }
}
