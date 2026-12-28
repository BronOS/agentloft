//! What git ignores beneath a granted folder. The daemon reads the ignore files itself: running `git` would run what a
//! project's own configuration names. Read are the folders' `.gitignore` files and the project's `.git/info/exclude`,
//! all through the fence, so nothing above the granted folder counts, and neither do the person's own git settings. A
//! file that is ignored and tracked all the same counts as ignored: only git's index knows better.

use std::cell::Cell;
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::Read;
use std::os::fd::{AsFd, BorrowedFd};
use std::path::PathBuf;
use std::sync::Arc;

use ignore::Match;
use ignore::gitignore::{Gitignore, GitignoreBuilder};

use super::fence::{Refusal, RelPath, Root, fold, openat};
use super::files::Stop;

/// How much of an ignore file is read, and how many lines of it: each may become a pattern to compile.
const MAX_BYTES: u64 = 256 * 1024;
const MAX_LINES: usize = 10_000;
/// How much of all ignore files one call reads, a short line counted as [`LINE_COST`] bytes.
const MAX_ALL: usize = 4 * 1024 * 1024;
const LINE_COST: usize = 32;

/// What one call may still read of ignore files. The files of a whole project are far below it; one made to keep the
/// daemon busy is read up to it.
pub struct Budget(Cell<usize>);

impl Default for Budget {
    fn default() -> Budget {
        Budget(Cell::new(MAX_ALL))
    }
}

impl Budget {
    /// Takes a line's cost; false when it is used up.
    fn take(&self, line: &[u8]) -> bool {
        let left = self.0.get().checked_sub(line.len().max(LINE_COST));
        self.0.set(left.unwrap_or(0));
        left.is_some()
    }

    /// Rules may be missing from here on.
    pub fn is_spent(&self) -> bool {
        self.0.get() == 0
    }
}

/// The rules for the names in one folder: its own ignore file's, then those of the folders above it.
#[derive(Clone)]
pub struct Level(Arc<In>);

struct In {
    up: Option<Level>,
    /// The folder's own name.
    name: OsString,
    rules: Gitignore,
    /// Git ignores the folder, and with it whatever is beneath: no rule in there brings anything back.
    all: bool,
}

impl Level {
    /// The granted folder's own.
    pub fn top(root: &Root, budget: &Budget) -> Result<Level, Refusal> {
        let dir = root.open_at(&RelPath::root(), libc::O_DIRECTORY | libc::O_RDONLY)?;
        // Below every `.gitignore`: a level of its own, over the same folder.
        let exclude = Level(Arc::new(In { up: None, name: OsString::new(), rules: exclude(root, budget), all: false }));
        let rules = read(dir.fd.as_fd(), budget);
        Ok(Level(Arc::new(In { up: Some(exclude), name: OsString::new(), rules, all: false })))
    }

    /// The folder's at `real`, a path with no link in it. `stop` is asked before each folder's rules.
    pub fn of(root: &Root, real: &RelPath, stop: &Stop) -> Result<Level, Refusal> {
        let budget = Budget::default();
        let (mut level, mut at) = (Level::top(root, &budget)?, RelPath::root());
        for name in real.names() {
            if stop.now() {
                return Err(Refusal::Stopped);
            }
            at = at.join(name);
            let dir = root.open_at(&at, libc::O_DIRECTORY | libc::O_RDONLY)?;
            level = level.below(name, dir.fd.as_fd(), &budget);
        }
        Ok(level)
    }

    /// Those of the folder `name` in this one, opened as `dir`.
    pub fn below(&self, name: &OsStr, dir: BorrowedFd, budget: &Budget) -> Level {
        let all = self.ignores(name, true);
        let rules = if all { Gitignore::empty() } else { read(dir, budget) };
        Level(Arc::new(In { up: Some(self.clone()), name: name.to_os_string(), rules, all }))
    }

    /// Whether git ignores `name` in this folder. Git's own folder counts as ignored. `dir`: a folder itself, not a link
    /// to one, which is a file to git.
    pub fn ignores(&self, name: &OsStr, dir: bool) -> bool {
        if self.0.all || is_git(name) {
            return true;
        }
        let (mut level, mut path) = (self, PathBuf::from(name));
        loop {
            match level.0.rules.matched(&path, dir) {
                Match::Ignore(_) => return true,
                Match::Whitelist(_) => return false,
                Match::None => {}
            }
            let Some(up) = &level.0.up else { return false };
            // Seen from the folder above; the top one is there twice, and its name is empty.
            path = PathBuf::from(&level.0.name).join(path);
            level = up;
        }
    }
}

/// Git's own folder, as a disk that takes both cases for one would have it.
pub fn is_git(name: &OsStr) -> bool {
    fold(name) == ".git"
}

/// A folder's `.gitignore`.
fn read(dir: BorrowedFd, budget: &Budget) -> Gitignore {
    rules(dir, ".gitignore", budget)
}

/// The project's own list beside its `.gitignore` files; none where `.git` is a file (a worktree, whose list is elsewhere).
fn exclude(root: &Root, budget: &Budget) -> Gitignore {
    let git = RelPath::root().join(".git".as_ref());
    let Ok(git) = root.open_at(&git, libc::O_DIRECTORY | libc::O_RDONLY) else { return Gitignore::empty() };
    let flags = libc::O_DIRECTORY | libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    match openat(git.fd.as_fd(), "info".as_ref(), flags, 0) {
        Ok(info) => rules(info.as_fd(), "exclude", budget),
        Err(_) => Gitignore::empty(),
    }
}

/// The rules in the file `name`; none when there is no such file, or it is a link, which git does not follow either. Of one
/// that is too long the first lines count.
fn rules(dir: BorrowedFd, name: &str, budget: &Budget) -> Gitignore {
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_CLOEXEC;
    let Ok(file) = openat(dir, name.as_ref(), flags, 0).map(File::from) else { return Gitignore::empty() };
    let mut bytes = Vec::new();
    if !file.metadata().is_ok_and(|m| m.is_file()) || file.take(MAX_BYTES + 1).read_to_end(&mut bytes).is_err() {
        return Gitignore::empty();
    }
    if bytes.len() as u64 > MAX_BYTES {
        // Half a line could ignore what the whole one does not.
        bytes.truncate(bytes.iter().rposition(|b| *b == b'\n').unwrap_or(0));
    }
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    let mut all = GitignoreBuilder::new(".");
    // As git has it on a Mac, whose disks take both cases for one.
    let _ = all.case_insensitive(cfg!(target_os = "macos"));
    for line in bytes.split(|b| *b == b'\n').take(MAX_LINES).take_while(|line| budget.take(line)) {
        // A line that is no pattern is left out, as git does.
        if let Ok(line) = std::str::from_utf8(line) {
            let _ = all.add_line(None, line.strip_suffix('\r').unwrap_or(line));
        }
    }
    all.build().unwrap_or_else(|_| Gitignore::empty())
}

#[cfg(test)]
#[path = "ignored_tests.rs"]
mod tests;
