//! The local token file (foundations §1, "Connections"; ADR 0012): `<data>/local-token`, readable by the owner only,
//! the credential of this machine's trusted device. It is written fresh at every daemon start, so a copy taken
//! earlier stops working at the next start. The daemon keeps only its hash.
//!
//! Same-user processes can read it; that is accepted (ADR 0011: not a boundary). What is refused is a file or folder
//! that someone else could read or swap: group or other bits, another owner, or a symlink.

use std::fs::{DirBuilder, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use super::Secret;

/// The token file's name inside the data folder.
pub const FILE_NAME: &str = "local-token";

/// Where the token file lives in `data`.
pub fn path(data: &Path) -> PathBuf {
    data.join(FILE_NAME)
}

/// Creates `dir` at mode 0700 if it is missing (its parents with the default mode), then checks it is private:
/// a real folder (not a symlink), owned by this user, with no group or other bits.
pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    if std::fs::symlink_metadata(dir).is_err() {
        if let Some(parent) = dir.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
        }
        match DirBuilder::new().mode(0o700).create(dir) {
            Ok(()) => {}
            // Another process made it meanwhile; the checks below decide.
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("{}: {e}", dir.display())),
        }
    }
    check_private_dir(dir)
}

/// `dir` must be a real folder owned by this user with mode 0700 or narrower.
pub fn check_private_dir(dir: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    if meta.file_type().is_symlink() {
        return Err(format!("{} is a symlink; it must be a real folder", dir.display()));
    }
    if !meta.is_dir() {
        return Err(format!("{} is not a folder", dir.display()));
    }
    check_owner_and_mode(dir, &meta)
}

fn check_owner_and_mode(path: &Path, meta: &std::fs::Metadata) -> Result<(), String> {
    // SAFETY: geteuid has no preconditions and cannot fail.
    let me = unsafe { libc::geteuid() };
    if meta.uid() != me {
        return Err(format!("{} belongs to another user (uid {}, this is uid {me})", path.display(), meta.uid()));
    }
    let mode = meta.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(format!(
            "{} has mode {mode:04o}; others could read it. Run: chmod go-rwx {}",
            path.display(),
            path.display()
        ));
    }
    Ok(())
}

/// Writes a fresh token to `<data>/local-token` and answers its hash, the only thing the daemon keeps.
///
/// The folder must already be private. An existing token file that is a symlink, not a regular file, someone
/// else's, or open to others is refused rather than replaced: it means something other than this daemon touched it.
/// The new token goes to a temp file created exclusively at 0600 without following links, is synced, then renamed
/// over the old one, so a reader sees the old token or the new one, never a half-written file.
pub fn write(data: &Path) -> Result<[u8; 32], String> {
    check_private_dir(data)?;
    let target = path(data);
    match std::fs::symlink_metadata(&target) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(format!("{} is a symlink; remove it and start again", target.display()));
        }
        Ok(meta) if !meta.is_file() => return Err(format!("{} is not a regular file", target.display())),
        Ok(meta) => check_owner_and_mode(&target, &meta)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("{}: {e}", target.display())),
    }

    let secret = Secret::mint().map_err(|e| e.to_string())?;
    let temp = data.join(format!(".{FILE_NAME}.{}.tmp", std::process::id()));
    // A temp left by a crashed start of this same pid is ours to replace; anything else at that name is refused by
    // create_new below.
    let _ = std::fs::remove_file(&temp);
    let written = (|| {
        let mut file =
            OpenOptions::new().write(true).create_new(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(&temp)?;
        file.write_all(secret.text().as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&temp, &target)?;
        // The rename is durable once the folder is synced.
        std::fs::File::open(data)?.sync_all()
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("{}: {e}", target.display()));
    }
    // Check what is there now, as a reader would find it.
    let meta = std::fs::symlink_metadata(&target).map_err(|e| format!("{}: {e}", target.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a regular file", target.display()));
    }
    check_owner_and_mode(&target, &meta)?;
    Ok(secret.hash())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::hash;
    use crate::auth::testdir::TestDir;

    fn mode(path: &Path) -> u32 {
        std::fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
    }

    fn chmod(path: &Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn the_file_is_0600_in_a_0700_folder_and_holds_the_token_whose_hash_is_kept() {
        let dir = TestDir::new();
        let kept = write(dir.path()).unwrap();
        let file = path(dir.path());
        assert_eq!(mode(&file), 0o600);
        let text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(hash(&text), kept);
        assert_eq!(text.len(), 43);
    }

    #[test]
    fn a_new_token_at_each_start() {
        let dir = TestDir::new();
        let first = write(dir.path()).unwrap();
        let text = std::fs::read_to_string(path(dir.path())).unwrap();
        let second = write(dir.path()).unwrap();
        assert_ne!(first, second);
        assert_ne!(std::fs::read_to_string(path(dir.path())).unwrap(), text, "the old token is gone from the file");
        // No temp is left behind.
        let names: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from(FILE_NAME)]);
    }

    #[test]
    fn loose_modes_or_a_symlink_refuse_to_start() {
        // A folder others can read.
        let dir = TestDir::new();
        chmod(dir.path(), 0o750);
        let err = write(dir.path()).unwrap_err();
        assert!(err.contains("mode 0750"), "{err}");
        assert!(!path(dir.path()).exists(), "nothing written into a loose folder");

        // A token file others can read.
        let dir = TestDir::new();
        write(dir.path()).unwrap();
        chmod(&path(dir.path()), 0o644);
        let before = std::fs::read_to_string(path(dir.path())).unwrap();
        let err = write(dir.path()).unwrap_err();
        assert!(err.contains("mode 0644"), "{err}");
        assert_eq!(std::fs::read_to_string(path(dir.path())).unwrap(), before, "left as found");

        // A token file that is a symlink to somewhere else: refused, and its target untouched.
        let dir = TestDir::new();
        let elsewhere = TestDir::new();
        let decoy = elsewhere.path().join("decoy");
        std::fs::write(&decoy, "keep").unwrap();
        std::os::unix::fs::symlink(&decoy, path(dir.path())).unwrap();
        let err = write(dir.path()).unwrap_err();
        assert!(err.contains("symlink"), "{err}");
        assert_eq!(std::fs::read_to_string(&decoy).unwrap(), "keep");

        // A data folder that is a symlink.
        let real = TestDir::new();
        let holder = TestDir::new();
        let link = holder.path().join("data");
        std::os::unix::fs::symlink(real.path(), &link).unwrap();
        let err = write(&link).unwrap_err();
        assert!(err.contains("symlink"), "{err}");
    }

    #[test]
    fn a_missing_data_folder_is_created_private() {
        let holder = TestDir::new();
        let data = holder.path().join("a").join("data");
        ensure_private_dir(&data).unwrap();
        assert_eq!(mode(&data), 0o700);
        ensure_private_dir(&data).unwrap();
        chmod(&data, 0o755);
        assert!(ensure_private_dir(&data).unwrap_err().contains("mode 0755"));
    }

    #[test]
    fn a_file_where_the_folder_should_be_is_refused() {
        let holder = TestDir::new();
        let data = holder.path().join("data");
        std::fs::write(&data, "").unwrap();
        assert!(ensure_private_dir(&data).unwrap_err().contains("not a folder"));
    }
}
