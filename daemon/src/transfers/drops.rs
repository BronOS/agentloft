//! Files dropped on a terminal of a daemon elsewhere (ADR 0058): they go to a private folder of the daemon's in the
//! system's temporary folder, one folder for each drop, and their paths are typed into the terminal, quoted for a shell.
//! Not into the project, where git would see them. Each drop is kept for [`KEPT`].

use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use agentloft_protocol::is_invisible;

pub const KEPT: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// How often old ones are looked for.
const SWEEP_EVERY: Duration = Duration::from_secs(24 * 60 * 60);

/// Where the drops are.
#[derive(Default)]
pub struct Drops(OnceLock<PathBuf>);

impl Drops {
    fn base(&self) -> &Path {
        // SAFETY: geteuid has no preconditions and cannot fail.
        let me = || unsafe { libc::geteuid() };
        self.0.get_or_init(|| std::env::temp_dir().join(format!("agentloft-drops-{}", me())))
    }

    /// For the tests: another folder, said before the first drop.
    #[cfg(test)]
    pub fn at(&self, base: PathBuf) {
        let _ = self.0.set(base);
    }

    /// A new folder for one drop. Blocking.
    pub fn make(&self) -> io::Result<PathBuf> {
        let base = private(self.base())?;
        let folder = base.join(format!("{:016x}", rand::random::<u64>()));
        std::fs::DirBuilder::new().mode(0o700).create(&folder)?;
        Ok(folder)
    }

    /// Removes the drops that are older than [`KEPT`]. Blocking.
    pub fn sweep(&self, now: SystemTime) {
        // Made by nobody yet, or not ours: nothing to remove.
        if !self.base().exists() {
            return;
        }
        let Ok(base) = private(self.base()) else { return };
        for entry in std::fs::read_dir(base).into_iter().flatten().flatten() {
            let Ok(meta) = entry.path().symlink_metadata() else { continue };
            let old = meta.modified().ok().and_then(|at| now.duration_since(at).ok()).is_some_and(|age| age > KEPT);
            if old && meta.is_dir() {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
}

/// Removes old drops now and once a day, for as long as the daemon runs.
pub async fn keep_swept(transfers: std::sync::Weak<super::Transfers>) {
    while let Some(t) = transfers.upgrade() {
        let _ = tokio::task::spawn_blocking(move || t.drops.sweep(SystemTime::now())).await;
        tokio::time::sleep(SWEEP_EVERY).await;
    }
}

/// `path` as a folder of this user's alone, made when it is missing. The system's temporary folder may be everybody's:
/// one that somebody else made there first is refused, and so is a link.
fn private(path: &Path) -> io::Result<PathBuf> {
    match std::fs::DirBuilder::new().mode(0o700).create(path) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    let meta = path.symlink_metadata()?;
    // SAFETY: geteuid has no preconditions and cannot fail.
    let mine = meta.uid() == unsafe { libc::geteuid() };
    if !meta.is_dir() || !mine || meta.mode() & 0o077 != 0 {
        return Err(io::Error::other("the folder for dropped files is not this user's alone"));
    }
    path.canonicalize()
}

/// What is typed for `paths`: each quoted, with a space after it, so the next word is one of its own.
pub fn typed(paths: &[PathBuf]) -> String {
    paths.iter().map(|p| quoted(&p.to_string_lossy()) + " ").collect()
}

/// A path as a word of a shell. In single quotes a shell reads nothing but the quote itself. A sign that is not seen, a
/// line end above all, is never typed as it is: `$'…'`, which bash and zsh know, writes it out. The client has the same
/// for a file dropped here (`client/src/terminal/quote.ts`), with the same tests.
pub fn quoted(path: &str) -> String {
    let plain = |c: char| c.is_alphanumeric() || "/._-+,@%:".contains(c);
    let unseen = |c: char| c.is_control() || is_invisible(c);
    if !path.is_empty() && !path.starts_with('-') && path.chars().all(|c| plain(c) && !unseen(c)) {
        return path.to_string();
    }
    if !path.chars().any(unseen) {
        return format!("'{}'", path.replace('\'', r"'\''"));
    }
    let mut out = String::from("$'");
    for c in path.chars() {
        match c {
            '\'' | '\\' => out.extend(['\\', c]),
            c if unseen(c) => {
                let mut bytes = [0; 4];
                for b in c.encode_utf8(&mut bytes).bytes() {
                    // Three digits of base 8: no letter after it can be taken for one more, as with `\x`.
                    out.push_str(&format!("\\{b:03o}"));
                }
            }
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    fn drops() -> (tempfile::TempDir, Drops) {
        let tmp = tempfile::tempdir().unwrap();
        let drops = Drops::default();
        drops.at(tmp.path().join("drops"));
        (tmp, drops)
    }

    #[test]
    fn a_path_is_one_word_and_types_nothing_unseen() {
        for (path, word) in [
            ("/tmp/a.png", "/tmp/a.png"),
            ("/tmp/Отчёт-1.md", "/tmp/Отчёт-1.md"),
            ("/tmp/my file.md", "'/tmp/my file.md'"),
            ("/tmp/it's $HOME `x`", r"'/tmp/it'\''s $HOME `x`'"),
            ("-rf", "'-rf'"),
            ("", "''"),
            ("/tmp/a\nb", r"$'/tmp/a\012b'"),
            ("/tmp/\u{1b}[201~'\\", r"$'/tmp/\033[201~\'\\'"),
            ("/tmp/a\u{202e}1", r"$'/tmp/a\342\200\2561'"),
        ] {
            assert_eq!(quoted(path), word);
            assert!(!quoted(path).chars().any(|c| c.is_control() || is_invisible(c)));
        }
        assert_eq!(typed(&["/a".into(), "/b c".into()]), "/a '/b c' ");
    }

    /// The word means the path again, to the shell itself.
    #[test]
    fn a_shell_reads_the_very_path() {
        for path in ["/tmp/it's $HOME `x` \"y\" \\ *?~!#&;|<>()[]{}", "/tmp/a\nb\t\u{1b}[201~'\\", "-n", "=ls", "~"] {
            let echo = format!("printf %s {}", quoted(path));
            let said = std::process::Command::new("bash").args(["--norc", "-c", &echo]).output().unwrap();
            assert_eq!(String::from_utf8(said.stdout).unwrap(), path);
        }
    }

    #[test]
    fn a_drop_is_this_user_s_alone_and_goes_after_a_week() {
        let (_tmp, drops) = drops();
        drops.sweep(SystemTime::now());
        let one = drops.make().unwrap();
        for folder in [&one, one.parent().unwrap()] {
            assert_eq!(folder.metadata().unwrap().permissions().mode() & 0o777, 0o700);
        }
        std::fs::write(one.join("a"), "x").unwrap();
        std::fs::write(one.parent().unwrap().join("file"), "x").unwrap();
        drops.sweep(SystemTime::now() + KEPT - Duration::from_secs(60));
        assert!(one.join("a").exists());
        drops.sweep(SystemTime::now() + KEPT + Duration::from_secs(60));
        assert!(!one.exists());
    }

    #[test]
    fn a_folder_somebody_else_may_have_made_is_refused() {
        let (tmp, drops) = drops();
        let base = tmp.path().join("drops");
        std::fs::create_dir(&base).unwrap();
        std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(drops.make().is_err(), "others can look into it");
        std::fs::remove_dir(&base).unwrap();
        std::fs::create_dir(tmp.path().join("other")).unwrap();
        std::fs::set_permissions(tmp.path().join("other"), std::fs::Permissions::from_mode(0o700)).unwrap();
        std::os::unix::fs::symlink("other", &base).unwrap();
        assert!(drops.make().is_err(), "a link");
    }
}
