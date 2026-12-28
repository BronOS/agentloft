//! The fence (ADR 0026): how the daemon opens a file or folder a plugin names beneath one of its grants (the project
//! folder, a folder saved in its settings). One function, [`Root::open_at`], does every lookup, and nothing is checked
//! by path before it is opened: the daemon holds the grant's folder open and resolves the rest beneath it, following
//! links that stay inside the grant and refusing every way out (a link leaving it, an absolute link, a `..` above it).
//! On Linux the kernel does this (`openat2` with `RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS`); elsewhere the daemon's own
//! walk does, one name at a time with `O_NOFOLLOW`, resolving links on folders it holds open (`fence_macos.rs`). The
//! walk also builds on Linux, where a property test runs both on the same trees and compares them.
//!
//! The write deny list is applied to the resolved path of what was opened, at any depth, so an alias (`gl -> .git`)
//! is no way around it. Names are compared case-folded on every system, because macOS's default volume (and a
//! case-folding folder on Linux) gives `.GIT` and `.git` the same folder.
//!
//! [`open_outside`] is the one read outside every grant (`ctx.files.readOutside`): core's outside-file rule
//! (`outside.rs`) applied to both the named path and the real path of what was opened.

use std::ffi::{CString, OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

use libc::c_int;

use super::outside::{self, OutsideEnv};

#[cfg(target_os = "linux")]
#[path = "fence_linux.rs"]
mod kernel;
#[path = "fence_macos.rs"]
mod walk;

/// The longest path a plugin names beneath a grant, in bytes (the system's own limit).
pub const PATH_BYTES: usize = 4096;
/// The most names in a path a plugin gives.
pub const PATH_NAMES: usize = 256;

/// The largest file a plugin reads or writes (above 1 MiB it goes as a stream).
pub const FILE_MAX: u64 = 64 << 20;

/// The fence as the runtime's port: every file another area opens for a plugin (a page's file, a child's working
/// folder, an outside file) goes through here.
pub fn build(deps: &super::hub::Deps) -> std::sync::Arc<dyn super::ports::Fence> {
    port(deps.data.clone())
}

/// The root a stored grant names: its folder, opened now, and the paths the deny list lets through.
pub fn granted(g: &super::ports::Granted) -> Result<Root, Refusal> {
    let also = g.also.iter().map(|a| RelPath::parse(a.trim_end_matches('/'))).collect::<Result<Vec<_>, _>>()?;
    Root::open(&g.path, g.write, also)
}

/// A relative path as another area passes it.
fn rel_of(rel: &Path) -> Result<RelPath, Refusal> {
    match rel.to_str() {
        Some("") => Ok(RelPath::root()),
        Some(text) => RelPath::parse(text),
        None => Err(Refusal::BadPath),
    }
}

/// The fence port over a data folder (the daemon builds it from `Deps`; tests from a folder).
pub fn port(data: std::path::PathBuf) -> std::sync::Arc<dyn super::ports::Fence> {
    let held = std::sync::Arc::new(Held::open(&spellings(&data)));
    std::sync::Arc::new(FencePort { data, held, roots: std::sync::OnceLock::new() })
}

/// A folder as spelled and as resolved, the one name when they are the same.
fn spellings(data: &Path) -> Vec<PathBuf> {
    let mut out = vec![data.to_path_buf()];
    if let Ok(real) = data.canonicalize()
        && real != data
    {
        out.push(real);
    }
    out
}

/// The fence behind the port.
pub struct FencePort {
    data: std::path::PathBuf,
    /// The data folder, opened once when the port is made: every root compares against this very folder, whatever it
    /// is called later (an ancestor renamed from outside makes the spelled path open nothing, or something else).
    held: std::sync::Arc<Held>,
    /// The person's home and this daemon's data folder for the outside rule, resolved at the first outside read.
    roots: std::sync::OnceLock<OutsideRoots>,
}

impl FencePort {
    fn outside_roots(&self) -> &OutsideRoots {
        self.roots.get_or_init(|| {
            let home = std::env::var_os("HOME").map(PathBuf::from).filter(|p| p.is_absolute());
            OutsideRoots::new(home, self.data.clone())
        })
    }
}

/// The home and the data folder core's outside rule compares against, as spelled and as resolved, so a home behind a
/// link (`/home` → `/var/home`) or a linked data folder is refused under either name.
pub struct OutsideRoots {
    home: Option<PathBuf>,
    data: PathBuf,
    real_home: Option<PathBuf>,
    real_data: PathBuf,
}

impl OutsideRoots {
    /// Resolves both now; one that cannot be resolved is kept as spelled.
    pub fn new(home: Option<PathBuf>, data: PathBuf) -> OutsideRoots {
        let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        OutsideRoots { real_home: home.as_deref().map(real), real_data: real(&data), home, data }
    }

    /// The data folder as spelled and as resolved (the fence refuses both beneath every grant).
    pub fn data_spellings(&self) -> Vec<PathBuf> {
        let mut out = vec![self.data.clone()];
        if self.real_data != self.data {
            out.push(self.real_data.clone());
        }
        out
    }

    /// The one outside read, under both views; with no home to compare against (`HOME` unset or relative) every
    /// outside read is refused: the home rules cannot be applied, so nothing is handed out (fails closed).
    pub fn open(&self, path: &Path, fold_case: bool) -> Result<(File, PathBuf), Refusal> {
        if self.home.is_none() {
            return Err(Refusal::Outside);
        }
        open_outside(path, &self.envs(fold_case))
    }

    /// The rule's two views: as spelled, and as resolved.
    pub fn envs(&self, fold_case: bool) -> [OutsideEnv<'_>; 2] {
        [
            OutsideEnv { home: self.home.as_deref(), data_dir: &self.data, fold_case },
            OutsideEnv { home: self.real_home.as_deref(), data_dir: &self.real_data, fold_case },
        ]
    }
}

impl super::ports::Fence for FencePort {
    fn root(&self, g: &super::ports::Granted) -> Result<Root, agentloft_protocol::WireError> {
        // No data folder held (it did not open when the port was made, or it is gone): nothing to compare against, so
        // no root.
        self.held.check().map_err(Refusal::wire)?;
        let data = self.outside_roots().data_spellings();
        granted(g).and_then(|root| root.never_held(data, self.held.clone())).map_err(Refusal::wire)
    }

    fn open(
        &self,
        root: &super::ports::Granted,
        rel: &Path,
        how: super::ports::Open,
    ) -> Result<OwnedFd, agentloft_protocol::WireError> {
        let root = self.root(root)?;
        let rel = rel_of(rel).map_err(Refusal::wire)?;
        match how {
            super::ports::Open::Read => Ok(super::files::read(&root, &rel, FILE_MAX).map_err(Refusal::wire)?.0.into()),
            super::ports::Open::Dir => {
                Ok(root.open_at(&rel, libc::O_DIRECTORY | libc::O_RDONLY).map_err(Refusal::wire)?.fd)
            }
        }
    }

    fn dir(
        &self,
        root: &super::ports::Granted,
        rel: &Path,
    ) -> Result<std::path::PathBuf, agentloft_protocol::WireError> {
        let root = self.root(root)?;
        root.dir(&rel_of(rel).map_err(Refusal::wire)?).map_err(Refusal::wire)
    }

    fn outside(&self, path: &Path) -> Result<OwnedFd, agentloft_protocol::WireError> {
        self.held.check().map_err(Refusal::wire)?;
        let (file, real) = self.outside_roots().open(path, cfg!(target_os = "macos")).map_err(Refusal::wire)?;
        self.held.refuse_file(&file, &real).map_err(Refusal::wire)?;
        Ok(file.into())
    }
}

/// How a refusal reaches the plugin: a code and the refusal's word as the reason. The message names no path (the call
/// knows its own).
impl Refusal {
    pub fn wire(self) -> agentloft_protocol::WireError {
        use agentloft_protocol::ErrorCode as C;
        let (code, message) = match self {
            Refusal::BadPath => (C::BadParams, "not a relative path beneath the folder"),
            Refusal::Outside => (C::Refused, "outside the granted folder"),
            Refusal::Denied => (C::Refused, "a name no plugin writes"),
            Refusal::ReadOnly => (C::Refused, "the folder is granted for reading only"),
            Refusal::TooBig => (C::Refused, "above the cap"),
            Refusal::NotFound => (C::Failed, "no such file or folder"),
            Refusal::NotFile => (C::Failed, "not a regular file"),
            Refusal::NotDir => (C::Failed, "not a folder"),
            Refusal::Exists => (C::Failed, "the name exists"),
            Refusal::Loop => (C::Failed, "too many links"),
            Refusal::Stale => (C::Failed, "the file changed meanwhile"),
            Refusal::NotEmpty => (C::Failed, "the folder is not empty"),
            Refusal::Platform => (C::Unavailable, "this system lacks what the fence needs"),
            Refusal::Stopped => (C::Timeout, "it took too long"),
            Refusal::NoTrash => (C::Unavailable, "there is no Trash for this disk"),
            Refusal::TabOpen => (C::Failed, "a tab is open for a file of the new name: close it first"),
            Refusal::Failed => (C::Failed, "the file operation failed"),
        };
        agentloft_protocol::WireError::new(code, message).because(self.reason())
    }
}

#[cfg(test)]
#[path = "fence_tests.rs"]
mod tests;

/// The most links one lookup follows, as the kernel's own limit.
pub const MAX_LINKS: usize = 40;

/// Why the fence said no: one fixed word each, safe for `access.log` (never the path).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Not a relative path the wire allows (absolute, `..`, NUL).
    BadPath,
    /// It leads outside the grant (a link out, an absolute link, `..` above the root).
    Outside,
    /// A write under a folder on the deny list that the manifest did not declare.
    Denied,
    /// A write through a read-only grant.
    ReadOnly,
    NotFound,
    /// Not a regular file where one is needed (a folder, a pipe, a device).
    NotFile,
    NotDir,
    /// Something already has that name (an exclusive create, a rename onto it).
    Exists,
    /// More than [`MAX_LINKS`] links, or a link that leads to itself.
    Loop,
    /// The write's `ifRevision` is not the file's revision now, or another file took the name while it was opened.
    Stale,
    /// A folder to remove still holds something.
    NotEmpty,
    /// Above a cap (a file bigger than the read allows, a list page above 1,000): caps refuse, never cut.
    TooBig,
    /// This system cannot open beneath a folder without following links (an old kernel, a seccomp filter).
    Platform,
    /// The work was given up, or took too long.
    Stopped,
    /// Nothing here takes a file that is thrown away.
    NoTrash,
    /// A tab has a file of that name open.
    TabOpen,
    /// Anything else the system refused (permissions, a full disk).
    Failed,
}

impl Refusal {
    pub fn reason(self) -> &'static str {
        match self {
            Refusal::BadPath => "badPath",
            Refusal::Outside => "outside",
            Refusal::Denied => "denied",
            Refusal::ReadOnly => "readOnly",
            Refusal::NotFound => "notFound",
            Refusal::NotFile => "notFile",
            Refusal::NotDir => "notDir",
            Refusal::Exists => "exists",
            Refusal::Loop => "loop",
            Refusal::Stale => "stale",
            Refusal::NotEmpty => "notEmpty",
            Refusal::TooBig => "tooBig",
            Refusal::Platform => "platform",
            Refusal::Stopped => "stopped",
            Refusal::NoTrash => "noTrash",
            Refusal::TabOpen => "tabOpen",
            Refusal::Failed => "failed",
        }
    }

    /// The refusal a failed system call means.
    pub fn from_io(e: &io::Error) -> Refusal {
        match e.raw_os_error() {
            Some(libc::EXDEV) => Refusal::Outside,
            Some(libc::ELOOP) => Refusal::Loop,
            Some(libc::ENOENT) => Refusal::NotFound,
            Some(libc::ENOTDIR) => Refusal::NotDir,
            Some(libc::EEXIST) => Refusal::Exists,
            Some(libc::ENOTEMPTY) => Refusal::NotEmpty,
            Some(libc::EFBIG) => Refusal::TooBig,
            Some(libc::ENOSYS) => Refusal::Platform,
            _ => Refusal::Failed,
        }
    }
}

/// A path beneath a root: names only, no `.`, no `..`. From the wire it is relative and `/`-separated, `""` the root;
/// as the result of a lookup it is where the opened thing really is, which may hold names that are not UTF-8.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RelPath(Vec<OsString>);

impl RelPath {
    /// The root itself.
    pub fn root() -> RelPath {
        RelPath(Vec::new())
    }

    /// A path as a plugin names it. Absolute paths, `..`, NUL, more than [`PATH_BYTES`] bytes and more than
    /// [`PATH_NAMES`] names are refused before anything is opened (the macOS walk and the folders a write makes go one
    /// name at a time, so a path's depth is work the daemon does); `.` and empty names (`a//b`, a trailing `/`) are
    /// dropped.
    pub fn parse(text: &str) -> Result<RelPath, Refusal> {
        if text.starts_with('/') || text.contains('\0') || text.len() > PATH_BYTES {
            return Err(Refusal::BadPath);
        }
        let mut names = Vec::new();
        for name in text.split('/') {
            match name {
                "" | "." => {}
                ".." => return Err(Refusal::BadPath),
                _ => names.push(OsString::from(name)),
            }
            if names.len() > PATH_NAMES {
                return Err(Refusal::BadPath);
            }
        }
        Ok(RelPath(names))
    }

    pub fn names(&self) -> &[OsString] {
        &self.0
    }

    pub fn is_root(&self) -> bool {
        self.0.is_empty()
    }

    /// The folder it is in and its own name; `None` for the root.
    pub fn split_leaf(&self) -> Option<(RelPath, &OsStr)> {
        let (leaf, parent) = self.0.split_last()?;
        Some((RelPath(parent.to_vec()), leaf.as_os_str()))
    }

    pub fn join(&self, name: &OsStr) -> RelPath {
        let mut names = self.0.clone();
        names.push(name.to_os_string());
        RelPath(names)
    }

    /// `/`-joined, for the plugin's log (never `access.log`).
    pub fn display(&self) -> String {
        self.0.iter().map(|n| n.to_string_lossy()).collect::<Vec<_>>().join("/")
    }

    /// The path for a system call: `.` for the root.
    #[cfg(target_os = "linux")]
    fn c_path(&self) -> CString {
        if self.0.is_empty() {
            return CString::new(".").expect("no NUL");
        }
        let mut bytes = Vec::new();
        for (i, n) in self.0.iter().enumerate() {
            if i > 0 {
                bytes.push(b'/');
            }
            bytes.extend_from_slice(n.as_bytes());
        }
        CString::new(bytes).unwrap_or_else(|_| CString::new(".").expect("no NUL"))
    }
}

/// The names under which a write runs something as the person on a routine step (a commit, a `cd`, opening the
/// folder in an editor or an agent), refused at any depth unless the manifest declares the exact path (`also`).
const DENIED: [&str; 9] =
    [".git", ".claude", ".codex", ".envrc", ".vscode", ".idea", ".mcp.json", ".husky", ".githooks"];

/// A name as a case-insensitive volume compares it: invisible format characters dropped (an older macOS volume
/// ignored them, so `.g\u{200c}it` was `.git` there), then each character upper- then lower-cased, which folds the
/// Kelvin sign to `k` and the long s to `s`. Normalization (NFC) changes no name on the list: composing never yields
/// an ASCII letter and no ASCII letter decomposes, so a name equal to one of them after NFC is already equal before.
pub(crate) fn fold(name: &OsStr) -> String {
    name.to_string_lossy()
        .chars()
        .filter(|&c| !matches!(c as u32, 0x00ad | 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x206f | 0xfeff))
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase)
        .collect()
}

/// Whether `name` is on the write deny list.
pub fn denied_name(name: &OsStr) -> bool {
    let folded = fold(name);
    DENIED.contains(&folded.as_str())
}

/// Whether a write may touch `real` (a resolved path beneath the root): no name in it is on the deny list, unless an
/// `also` entry of the manifest is a prefix of it that reaches that name. `also: [".git"]` opens `.git` and
/// everything in it at the root, never a nested `sub/.git`.
pub fn may_write(real: &RelPath, also: &[RelPath]) -> bool {
    real.0.iter().enumerate().all(|(i, name)| {
        !denied_name(name)
            || also.iter().any(|a| {
                a.0.len() > i && a.0.len() <= real.0.len() && a.0.iter().zip(&real.0).all(|(x, y)| fold(x) == fold(y))
            })
    })
}

/// How lookups beneath a root are done.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum How {
    /// The kernel resolves beneath the root (`openat2`, Linux 5.6 and later).
    #[cfg(target_os = "linux")]
    Kernel,
    /// The daemon's own walk.
    Walk,
}

impl How {
    /// This system's way.
    pub fn native() -> How {
        #[cfg(target_os = "linux")]
        return How::Kernel;
        #[cfg(not(target_os = "linux"))]
        return How::Walk;
    }
}

/// What a lookup opened, and where it really is beneath the root.
#[derive(Debug)]
pub struct Opened {
    pub fd: OwnedFd,
    pub real: RelPath,
}

/// One grant's folder, held open for one call.
#[derive(Debug)]
pub struct Root {
    dir: OwnedFd,
    real: PathBuf,
    write: bool,
    also: Vec<RelPath>,
    how: How,
    /// agentloft's data folder (as spelled and as resolved): never handed out beneath any grant, nor are the system
    /// trees (`outside::never_granted`), whatever the grant covers.
    never: Vec<PathBuf>,
    /// The data folder held open, and its identity: compared on every lookup's way up to the root, so a new name for
    /// an ancestor (a rename) or a bind mount is no way around it.
    never_held: std::sync::Arc<Held>,
    /// The root folder's identity, where a walk up stops.
    root_id: Id,
}

/// A folder's identity: its device and inode, whatever it is called now.
type Id = (u64, u64);

/// agentloft's data folder held open (each spelling that opened, once each), and its identity.
#[derive(Default, Debug)]
pub struct Held {
    dirs: Vec<OwnedFd>,
    ids: Vec<Id>,
}

impl Held {
    /// Opens each spelling as it names a folder now (a last name that is a link is not followed: the resolved
    /// spelling names its folder); one that does not open is left out.
    pub fn open(paths: &[PathBuf]) -> Held {
        let mut held = Held::default();
        for path in paths {
            let Ok(c) = CString::new(path.as_os_str().as_bytes()) else { continue };
            // SAFETY: a valid C string; the descriptor is owned below.
            let fd = unsafe { libc::open(c.as_ptr(), HOLD | libc::O_NOFOLLOW) };
            if fd < 0 {
                continue;
            }
            // SAFETY: just opened, owned by nobody else.
            let fd = unsafe { OwnedFd::from_raw_fd(fd) };
            let Ok((id, _)) = id_of(fd.as_fd()) else { continue };
            if !held.ids.contains(&id) {
                held.ids.push(id);
                held.dirs.push(fd);
            }
        }
        held
    }

    pub fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }

    /// Whether every folder held is still there: a removed folder has no links left, and one made again under its
    /// name is another folder, so nothing would compare.
    fn present(&self) -> bool {
        self.dirs.iter().zip(&self.ids).all(|(d, id)| {
            // SAFETY: `st` is written by fstat on success; the descriptor is open.
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            let linked = (unsafe { libc::fstat(d.as_raw_fd(), &mut st) }) == 0 && st.st_nlink > 0;
            linked && still_named(d.as_fd(), id)
        })
    }

    /// Refuses unless the folders are held and all still there.
    pub fn check(&self) -> Result<(), Refusal> {
        if self.is_empty() || !self.present() {
            return Err(Refusal::Outside);
        }
        Ok(())
    }

    /// Refuses a file opened outside every grant (`real` its real path) when the data folder is any folder above it,
    /// by identity: its folder, opened again by that path, must still hold that very file (else refused).
    pub fn refuse_file(&self, file: &File, real: &Path) -> Result<(), Refusal> {
        self.check()?;
        let (id, _) = id_of(file.as_fd())?;
        let (Some(parent), Some(name)) = (real.parent(), real.file_name()) else { return Err(Refusal::Outside) };
        let c = CString::new(parent.as_os_str().as_bytes()).map_err(|_| Refusal::BadPath)?;
        // SAFETY: a valid C string; the descriptor is owned below.
        let fd = unsafe { libc::open(c.as_ptr(), HOLD) };
        if fd < 0 {
            return Err(Refusal::Outside);
        }
        // SAFETY: just opened, owned by nobody else.
        let folder = unsafe { OwnedFd::from_raw_fd(fd) };
        match id_at(folder.as_fd(), name)? {
            Some((now, _)) if now == id => walk_up(folder.as_fd(), &self.ids, None),
            _ => Err(Refusal::Outside),
        }
    }
}

/// Whether the held folder `fd` is still where the system names it. APFS keeps a removed folder's link count and
/// `F_GETPATH` its last name, so there the name must still lead to that very folder (a rename moves the name with it).
#[cfg(target_os = "macos")]
fn still_named(fd: BorrowedFd, id: &Id) -> bool {
    let Ok(path) = fd_path(fd) else { return false };
    let Ok(c) = CString::new(path.into_os_string().into_vec()) else { return false };
    // SAFETY: `st` is written by lstat on success; a valid C string.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::lstat(c.as_ptr(), &mut st) } != 0 {
        return false;
    }
    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    let now = (st.st_dev as u64, st.st_ino as u64);
    now == *id
}

/// Linux counts a removed folder's links as none: the count alone answers.
#[cfg(not(target_os = "macos"))]
fn still_named(_: BorrowedFd, _: &Id) -> bool {
    true
}

/// How a folder is opened only to be named or walked through.
#[cfg(target_os = "linux")]
const HOLD: c_int = libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC;
#[cfg(not(target_os = "linux"))]
const HOLD: c_int = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC;

/// The identity of an open descriptor, and whether it is a folder.
fn id_of(fd: BorrowedFd) -> Result<(Id, bool), Refusal> {
    // SAFETY: `st` is written by fstat on success; the descriptor is open.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 {
        return Err(Refusal::from_io(&io::Error::last_os_error()));
    }
    // The widths differ between systems.
    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    let id = (st.st_dev as u64, st.st_ino as u64);
    Ok((id, st.st_mode & libc::S_IFMT == libc::S_IFDIR))
}

/// The identity of `name` in `dir` (not following a link), and whether it is a folder; `None` when there is none.
fn id_at(dir: BorrowedFd, name: &OsStr) -> Result<Option<(Id, bool)>, Refusal> {
    let c = CString::new(name.as_bytes()).map_err(|_| Refusal::BadPath)?;
    // SAFETY: as in `id_of`; a valid descriptor and C string.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstatat(dir.as_raw_fd(), c.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
        let e = io::Error::last_os_error();
        return if e.kind() == io::ErrorKind::NotFound { Ok(None) } else { Err(Refusal::from_io(&e)) };
    }
    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    let id = (st.st_dev as u64, st.st_ino as u64);
    Ok(Some((id, st.st_mode & libc::S_IFMT == libc::S_IFDIR)))
}

/// Walks up from the folder `from` by `..`, the tree as it is now: `Err(Outside)` when a folder met is one of
/// `never`; it stops at `stop` (a root's identity, `Ok`) or at the top of the tree (`Ok` with no `stop`, else
/// `Err(Outside)`: the folder is no longer beneath the root).
fn walk_up(from: BorrowedFd, never: &[Id], stop: Option<Id>) -> Result<(), Refusal> {
    let mut cur = openat(from, OsStr::new("."), HOLD, 0).map_err(|e| Refusal::from_io(&e))?;
    let (mut id, _) = id_of(cur.as_fd())?;
    for _ in 0..4096 {
        if never.contains(&id) {
            return Err(Refusal::Outside);
        }
        if Some(id) == stop {
            return Ok(());
        }
        let up = openat(cur.as_fd(), OsStr::new(".."), HOLD, 0).map_err(|e| Refusal::from_io(&e))?;
        let (up_id, _) = id_of(up.as_fd())?;
        if up_id == id {
            return if stop.is_some() { Err(Refusal::Outside) } else { Ok(()) };
        }
        (cur, id) = (up, up_id);
    }
    Err(Refusal::Outside)
}

impl Root {
    /// Opens a grant's folder (the stored, canonical path of the approved grant: the one path the fence trusts as
    /// given). Refused with [`Refusal::Platform`] when this system cannot open beneath it without following links.
    pub fn open(path: &Path, write: bool, also: Vec<RelPath>) -> Result<Root, Refusal> {
        Root::open_with(path, write, also, How::native())
    }

    pub fn open_with(path: &Path, write: bool, also: Vec<RelPath>, how: How) -> Result<Root, Refusal> {
        let c = CString::new(path.as_os_str().as_bytes()).map_err(|_| Refusal::BadPath)?;
        if !path.is_absolute() {
            return Err(Refusal::BadPath);
        }
        // SAFETY: a valid C string; the descriptor returned is owned here.
        let fd = unsafe { libc::open(c.as_ptr(), libc::O_DIRECTORY | libc::O_RDONLY | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(Refusal::from_io(&io::Error::last_os_error()));
        }
        // SAFETY: `fd` was just opened and is not owned elsewhere.
        let dir = unsafe { OwnedFd::from_raw_fd(fd) };
        let real = fd_path(dir.as_fd()).map_err(|e| Refusal::from_io(&e))?;
        #[cfg(target_os = "linux")]
        if how == How::Kernel {
            kernel::probe(dir.as_fd())?;
        }
        let (root_id, _) = id_of(dir.as_fd())?;
        let root = Root { dir, real, write, also, how, never: Vec::new(), never_held: Default::default(), root_id };
        root.refuse_never(&RelPath::root())?;
        Ok(root)
    }

    /// The same root, refusing `data` (agentloft's data folder, its spellings) beneath it as well; the root itself in it
    /// is refused.
    pub fn never(self, data: Vec<PathBuf>) -> Result<Root, Refusal> {
        let held = std::sync::Arc::new(Held::open(&data));
        self.never_held(data, held)
    }

    /// As [`Root::never`], against the data folder `held` open since the daemon's start (the fence port's): the
    /// identity compared is that folder's, never whatever its spelled path names now.
    pub fn never_held(mut self, data: Vec<PathBuf>, held: std::sync::Arc<Held>) -> Result<Root, Refusal> {
        if !held.is_empty() {
            held.check()?;
        }
        self.never = data;
        self.never_held = held;
        self.refuse_never(&RelPath::root())?;
        // The root itself in the data folder (by any name, a bind mount too): every folder above it, by identity.
        walk_up(self.dir.as_fd(), &self.never_held.ids, None)?;
        Ok(self)
    }

    /// Refuses what `opened` holds when the data folder is on its way up to the root, compared by identity on the tree
    /// as it is now (a renamed ancestor changes nothing). A file's own folder is opened again by its real names and
    /// must still hold that very file, or the answer is refused as [`Refusal::Stale`] (it was moved or replaced
    /// meanwhile, which says nothing of where it is: fail closed).
    fn refuse_held(&self, opened: &Opened) -> Result<(), Refusal> {
        if self.never_held.is_empty() {
            return Ok(());
        }
        self.never_held.check()?;
        let (id, dir) = id_of(opened.fd.as_fd())?;
        if dir {
            return walk_up(opened.fd.as_fd(), &self.never_held.ids, Some(self.root_id));
        }
        let (parent, leaf) = opened.real.split_leaf().ok_or(Refusal::Outside)?;
        let folder = self.open_beneath(&parent, HOLD)?;
        match id_at(folder.fd.as_fd(), leaf)? {
            Some((now, _)) if now == id => walk_up(folder.fd.as_fd(), &self.never_held.ids, Some(self.root_id)),
            _ => Err(Refusal::Stale),
        }
    }

    /// Refuses a write in the data folder by identity, and one that would move or remove a folder holding it (renaming
    /// an ancestor gives the data folder a name no spelling matches): walks up from the data folder looking for `real`.
    fn refuse_holder(&self, real: &RelPath) -> Result<(), Refusal> {
        if self.never_held.is_empty() {
            return Ok(());
        }
        self.never_held.check()?;
        let Some((parent, leaf)) = real.split_leaf() else { return Ok(()) };
        let folder = self.open_beneath(&parent, HOLD)?;
        // Nothing is written in the data folder by a name no spelling matches.
        walk_up(folder.fd.as_fd(), &self.never_held.ids, Some(self.root_id))?;
        let Some((id, true)) = id_at(folder.fd.as_fd(), leaf)? else { return Ok(()) };
        for data in &self.never_held.dirs {
            walk_up(data.as_fd(), &[id], None)?;
        }
        Ok(())
    }

    /// Refuses `real` (a real path beneath the root) when it is the data folder or a system tree, or beneath one.
    pub fn refuse_never(&self, real: &RelPath) -> Result<(), Refusal> {
        let mut path = self.real.clone();
        path.extend(real.names());
        let data: Vec<&Path> = self.never.iter().map(PathBuf::as_path).collect();
        if outside::never_granted(&path, &data, cfg!(target_os = "macos")) {
            return Err(Refusal::Outside);
        }
        Ok(())
    }

    /// The root's real path.
    pub fn real(&self) -> &Path {
        &self.real
    }

    pub fn writable(&self) -> bool {
        self.write
    }

    /// Opens `rel` beneath the root with `flags` for its last name, following links that stay inside the root and
    /// refusing every way out. The answer says where the opened thing really is.
    pub fn open_at(&self, rel: &RelPath, flags: c_int) -> Result<Opened, Refusal> {
        let opened = self.open_beneath(rel, flags)?;
        self.refuse_never(&opened.real)?;
        self.refuse_held(&opened)?;
        Ok(opened)
    }

    fn open_beneath(&self, rel: &RelPath, flags: c_int) -> Result<Opened, Refusal> {
        // `openat2` refuses any flag beside `O_PATH` but these few, so `O_NOCTTY` goes only with a real open.
        #[cfg(target_os = "linux")]
        let flags =
            if flags & libc::O_PATH != 0 { flags | libc::O_CLOEXEC } else { flags | libc::O_CLOEXEC | libc::O_NOCTTY };
        #[cfg(not(target_os = "linux"))]
        let flags = flags | libc::O_CLOEXEC | libc::O_NOCTTY;
        match self.how {
            #[cfg(target_os = "linux")]
            How::Kernel => match kernel::open_beneath(self.dir.as_fd(), &rel.c_path(), flags)? {
                Some(fd) => {
                    let real = self.beneath(&fd_path(fd.as_fd()).map_err(|e| Refusal::from_io(&e))?)?;
                    Ok(Opened { fd, real })
                }
                // A busy system kept the kernel's lookup from finishing: the walk gives the same answer.
                None => {
                    let (fd, names) = walk::open(self.dir.as_fd(), rel.names(), flags)?;
                    Ok(Opened { fd, real: RelPath(names) })
                }
            },
            How::Walk => {
                let (fd, names) = walk::open(self.dir.as_fd(), rel.names(), flags)?;
                Ok(Opened { fd, real: RelPath(names) })
            }
        }
    }

    /// The folder `rel` is in, opened (links in it followed as [`Root::open_at`] does), and `rel`'s own name. The root
    /// has no folder: [`Refusal::BadPath`].
    pub fn parent(&self, rel: &RelPath) -> Result<(Opened, OsString), Refusal> {
        let (parent, leaf) = rel.split_leaf().ok_or(Refusal::BadPath)?;
        let dir = self.open_at(&parent, libc::O_DIRECTORY | libc::O_RDONLY)?;
        Ok((dir, leaf.to_os_string()))
    }

    /// A folder beneath the root as a real path, for a child's working folder (the child itself runs outside every
    /// fence, so this checks the name the plugin gave, nothing more).
    pub fn dir(&self, rel: &RelPath) -> Result<PathBuf, Refusal> {
        let opened = self.open_at(rel, libc::O_DIRECTORY | libc::O_RDONLY)?;
        let mut path = self.real.clone();
        path.extend(opened.real.names());
        Ok(path)
    }

    /// Whether a write may touch `real`: a writable grant, and the deny list (with the manifest's `also`) allows it.
    pub fn check_write(&self, real: &RelPath) -> Result<(), Refusal> {
        if !self.write {
            return Err(Refusal::ReadOnly);
        }
        if !may_write(real, &self.also) {
            return Err(Refusal::Denied);
        }
        self.refuse_never(real)?;
        self.refuse_holder(real)
    }

    /// The root's own descriptor, for the `*at` calls of an operation.
    pub fn fd(&self) -> BorrowedFd<'_> {
        self.dir.as_fd()
    }

    /// Where an opened file is, as the disk spells it. The Mac's walk answers the names it was given, and a volume that
    /// ignores case takes many for one file. A file with several names keeps the one it was opened by.
    pub fn spelled(&self, opened: &Opened) -> RelPath {
        #[cfg(target_os = "macos")]
        if let Ok(path) = fd_path(opened.fd.as_fd())
            && let Ok(real) = self.beneath(&path)
            && one_name(opened.fd.as_fd())
        {
            return real;
        }
        opened.real.clone()
    }

    /// `path` (an opened thing's real path) as names beneath the root; anything else is outside.
    fn beneath(&self, path: &Path) -> Result<RelPath, Refusal> {
        let rest = path.strip_prefix(&self.real).map_err(|_| Refusal::Outside)?;
        let mut names = Vec::new();
        for c in rest.components() {
            match c {
                std::path::Component::Normal(n) => names.push(n.to_os_string()),
                _ => return Err(Refusal::Outside),
            }
        }
        Ok(RelPath(names))
    }
}

/// Whether an open file has no other names (hard links).
#[cfg(target_os = "macos")]
fn one_name(fd: BorrowedFd) -> bool {
    super::files::fstat(fd).is_ok_and(|st| st.st_nlink == 1)
}

/// The real path of an open descriptor, as the system names it now.
pub fn fd_path(fd: BorrowedFd) -> io::Result<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/self/fd/{}", fd.as_raw_fd()))
    }
    #[cfg(target_os = "macos")]
    {
        let mut buf = vec![0u8; libc::PATH_MAX as usize + 1];
        // SAFETY: `buf` holds PATH_MAX + 1 bytes, as F_GETPATH requires.
        if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) } < 0 {
            return Err(io::Error::last_os_error());
        }
        let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        buf.truncate(len);
        Ok(PathBuf::from(OsString::from_vec(buf)))
    }
}

/// Reads the link `name` in folder `dir` without following anything.
pub(crate) fn readlinkat(dir: BorrowedFd, name: &OsStr) -> io::Result<OsString> {
    let c = CString::new(name.as_bytes()).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    let mut buf = vec![0u8; libc::PATH_MAX as usize];
    // SAFETY: `buf` is `buf.len()` bytes long; the call writes at most that many.
    let n = unsafe { libc::readlinkat(dir.as_raw_fd(), c.as_ptr(), buf.as_mut_ptr().cast(), buf.len()) };
    if n < 0 {
        return Err(io::Error::last_os_error());
    }
    buf.truncate(n as usize);
    Ok(OsString::from_vec(buf))
}

/// `openat` of one name in `dir`, nothing more.
pub(crate) fn openat(dir: BorrowedFd, name: &OsStr, flags: c_int, mode: libc::mode_t) -> io::Result<OwnedFd> {
    let c = CString::new(name.as_bytes()).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    loop {
        // SAFETY: a valid C string and descriptor; the result is owned below.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), c.as_ptr(), flags, libc::c_uint::from(mode)) };
        if fd >= 0 {
            // SAFETY: just opened, owned by nobody else.
            return Ok(unsafe { OwnedFd::from_raw_fd(fd) });
        }
        let e = io::Error::last_os_error();
        if e.raw_os_error() != Some(libc::EINTR) {
            return Err(e);
        }
    }
}

/// The one read outside every grant: `path` must be absolute, and neither it nor the real path of what was opened
/// may be refused by core's outside-file rule under any of `envs` (the home and data folder as spelled and as resolved:
/// [`OutsideRoots`]). Only a regular file is answered (opened without blocking, so a pipe
/// cannot hang the daemon), with its real path.
pub fn open_outside(path: &Path, envs: &[OutsideEnv]) -> Result<(File, PathBuf), Refusal> {
    let refused = |p: &Path| envs.iter().any(|env| outside::refused(p, env));
    if !path.is_absolute() {
        return Err(Refusal::BadPath);
    }
    if refused(path) {
        return Err(Refusal::Outside);
    }
    let c = CString::new(path.as_os_str().as_bytes()).map_err(|_| Refusal::BadPath)?;
    #[cfg(target_os = "linux")]
    let first = libc::O_PATH | libc::O_CLOEXEC;
    #[cfg(not(target_os = "linux"))]
    let first = libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_CLOEXEC;
    // SAFETY: a valid C string; the result is owned below.
    let fd = unsafe { libc::open(c.as_ptr(), first) };
    if fd < 0 {
        return Err(Refusal::from_io(&io::Error::last_os_error()));
    }
    // SAFETY: just opened, owned by nobody else.
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    let real = fd_path(fd.as_fd()).map_err(|e| Refusal::from_io(&e))?;
    if refused(&real) {
        return Err(Refusal::Outside);
    }
    // On Linux the first open only named the file (`O_PATH` reads nothing and opens no device); this one opens the
    // same file for reading, through the descriptor, never the path again.
    #[cfg(target_os = "linux")]
    let fd = {
        use std::os::unix::fs::OpenOptionsExt;
        let again = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
            .open(format!("/proc/self/fd/{}", fd.as_raw_fd()))
            .map_err(|e| Refusal::from_io(&e))?;
        OwnedFd::from(again)
    };
    let file = File::from(fd);
    let meta = file.metadata().map_err(|e| Refusal::from_io(&e))?;
    if !meta.file_type().is_file() {
        return Err(Refusal::NotFile);
    }
    Ok((file, real))
}
