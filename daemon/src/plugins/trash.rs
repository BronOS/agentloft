//! `host.files.trash`: a file or a folder goes to the Trash once the person said yes in core's own dialog, in the window
//! they clicked in. A plugin names it and hears the answer; it can neither draw the question nor answer it. What the
//! dialog named is what goes: the very file or folder, by its identity on the disk, looked at again just before (a text
//! the person's window saved meanwhile is the same file). A link goes itself, never what it leads to.
//!
//! On a Mac the system moves it. Elsewhere it is the desktop standard's Trash (freedesktop.org, "Trash specification"
//! 1.0), which is only folders on the disk and needs no desktop: a file manager shows it, and puts it back where it was. A
//! test's daemon has no Trash but the one its knobs name.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::io::{self, Write};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use agentloft_protocol::{
    ErrorCode, FileKind, TrashAsk, TrashAskData, TrashAskEnded, TrashAskEndedData, WireError, reason,
};
use tokio::sync::oneshot;

use super::fence::{Opened, Refusal, RelPath, Root};
use super::files::{self, Kind, Stop};
use super::hub::Deps;
use super::knobs::Knobs;
use crate::access::Identity;
use crate::ports::Fanout;
use crate::router::ConnectionId;
use crate::transfers::replaced::{Id, Replaced};

/// How many names in a folder are counted for the question.
const COUNT_MAX: usize = 50_000;

/// Where what is thrown away goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Bin {
    None,
    /// The desktop standard's, with the home Trash in this data folder (`$XDG_DATA_HOME`).
    Desktop(PathBuf),
    #[cfg(target_os = "macos")]
    Mac,
}

impl Bin {
    fn of(knobs: &Knobs) -> Bin {
        match &knobs.trash {
            Some(home) => Bin::Desktop(home.clone()),
            // Never the person's own from a test.
            None if knobs.given || cfg!(test) => Bin::None,
            None => Bin::native(),
        }
    }

    #[cfg(target_os = "macos")]
    fn native() -> Bin {
        Bin::Mac
    }

    #[cfg(not(target_os = "macos"))]
    fn native() -> Bin {
        let dir = |name: &str| std::env::var_os(name).map(PathBuf::from).filter(|p| p.is_absolute());
        let home = || dir("HOME").map(|home| home.join(".local/share"));
        dir("XDG_DATA_HOME").or_else(home).map_or(Bin::None, Bin::Desktop)
    }
}

/// The Trash and the questions open about it.
#[derive(Clone)]
pub struct Trash {
    pub bin: Bin,
    pub asks: Arc<Asks>,
}

impl Trash {
    pub fn build(deps: &Deps) -> Trash {
        Trash::new(Bin::of(&deps.knobs), deps.fanout.clone())
    }

    pub fn new(bin: Bin, fanout: Arc<dyn Fanout>) -> Trash {
        Trash { bin, asks: Arc::new(Asks { fanout, open: Mutex::default() }) }
    }
}

// ---- what goes -----------------------------------------------------------------------------------------------------

fn id_of(st: &libc::stat) -> Id {
    // The widths differ between systems.
    #[allow(clippy::unnecessary_cast)]
    (st.st_dev as u64, st.st_ino as u64)
}

/// What the person is asked about.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    id: Id,
    /// Beneath the granted folder, as the disk spells it.
    pub path: String,
    pub kind: FileKind,
    /// How many files a folder has in it, and whether there are more.
    pub files: u32,
    pub more: bool,
}

impl Item {
    /// The same file, with what the person's own saves since `since` made of it.
    pub fn followed(self, saves: &Replaced, since: u64) -> Item {
        Item { id: saves.follow(self.id, since), ..self }
    }
}

/// The name `rel`, with its folder opened, if a write may touch it and it is there.
fn named(root: &Root, rel: &RelPath) -> Result<(Opened, OsString, libc::stat), Refusal> {
    let (dir, leaf) = root.parent(rel)?;
    root.check_write(&dir.real.join(&leaf))?;
    let st = files::lstat_at(dir.fd.as_fd(), &leaf)?.ok_or(Refusal::NotFound)?;
    Ok((dir, leaf, st))
}

/// Looks at what `rel` names. `counting` ends the count alone.
pub fn look(root: &Root, rel: &RelPath, counting: &Stop) -> Result<Item, Refusal> {
    let (dir, leaf, st) = named(root, rel)?;
    let real = dir.real.join(&leaf);
    let kind = files::kind_of(&st);
    let (files, more) = if kind == Kind::Dir { count(root, &real, counting) } else { (0, false) };
    let spelled = match kind {
        Kind::File | Kind::Dir => root.open_at(&real, libc::O_RDONLY | libc::O_NONBLOCK).map(|at| root.spelled(&at)),
        // A link is not opened, and the rest is not either.
        Kind::Link | Kind::Other => Err(Refusal::NotFile),
    };
    let names = spelled.unwrap_or(real);
    let path = names.names().iter().map(|n| n.to_str()).collect::<Option<Vec<_>>>().ok_or(Refusal::BadPath)?.join("/");
    Ok(Item { id: id_of(&st), path, kind: kind.into(), files, more })
}

/// The files in a folder, those in its folders too; no link is followed.
fn count(root: &Root, folder: &RelPath, stop: &Stop) -> (u32, bool) {
    let (mut files, mut seen, mut more) = (0u32, 0, false);
    let mut folders = vec![folder.clone()];
    while let Some(at) = folders.pop() {
        let dir = root.open_at(&at, libc::O_DIRECTORY | libc::O_RDONLY).ok().filter(|d| d.real == at);
        let names = dir.and_then(|dir| {
            let names = files::read_names(dir.fd.as_fd(), COUNT_MAX - seen, stop).ok()?;
            Some((dir, names))
        });
        // One that cannot be read has some, for all we know.
        let Some((dir, names)) = names else {
            more = true;
            if stop.now() { break } else { continue }
        };
        seen += names.names.len();
        more |= names.more;
        for (name, kind) in names.names {
            let kind = kind.or_else(|| files::kind_at(dir.fd.as_fd(), &name).ok().flatten());
            match kind {
                Some(Kind::Dir) => folders.push(at.join(&name)),
                _ => files += 1,
            }
        }
        if seen >= COUNT_MAX {
            more |= !folders.is_empty();
            break;
        }
    }
    (files, more)
}

/// Moves what `rel` names to the Trash, if it is still `item`.
pub fn put(root: &Root, rel: &RelPath, item: &Item, bin: &Bin) -> Result<(), Refusal> {
    let (dir, leaf, _) = named(root, rel)?;
    let real = dir.real.join(&leaf);
    let _guard = files::lock(root, &real);
    let there = files::lstat_at(dir.fd.as_fd(), &leaf)?.ok_or(Refusal::NotFound)?;
    if id_of(&there) != item.id {
        return Err(Refusal::Stale);
    }
    let whole = real.names().iter().fold(root.real().to_path_buf(), |p, n| p.join(n));
    match bin {
        Bin::None => Err(Refusal::NoTrash),
        Bin::Desktop(home) => desktop(home, dir.fd.as_fd(), &leaf, &whole, item.id),
        #[cfg(target_os = "macos")]
        Bin::Mac => mac(dir.fd.as_fd(), &leaf, &whole, item.id, files::kind_of(&there) == Kind::Dir),
    }
}

// ---- the system's --------------------------------------------------------------------------------------------------

/// The Mac's own way, which also knows the Trash of every other disk. It takes a path: what it took is looked at after, and
/// goes back when somebody had put another thing there in that moment.
#[cfg(target_os = "macos")]
fn mac(from: BorrowedFd, leaf: &OsStr, whole: &Path, id: Id, folder: bool) -> Result<(), Refusal> {
    use objc2_foundation::NSFileManager;

    let path = whole.to_str().ok_or(Refusal::BadPath)?;
    let went = objc2::rc::autoreleasepool(|_| {
        let url = address(path, folder);
        let mut to = None;
        NSFileManager::defaultManager()
            .trashItemAtURL_resultingItemURL_error(&url, Some(&mut to))
            .map_err(|_| Refusal::NoTrash)?;
        Ok(to.and_then(|to| to.path()).map(|p| PathBuf::from(p.to_string())))
    })?;
    // Without a word on where it went there is nothing to compare.
    let Some(went) = went else { return Ok(()) };
    let (Some(folder), Some(name)) = (went.parent(), went.file_name()) else { return Ok(()) };
    let Ok(folder) = open_folder(folder) else { return Ok(()) };
    match undo_another(folder.as_fd(), name, from, leaf, id) {
        Took::It => Ok(()),
        Took::AnotherPutBack | Took::AnotherStays => Err(Refusal::Stale),
    }
}

/// The path as the Mac's Trash takes it. `folder` is said, not asked of the disk: the system would look through a link to a
/// folder, and name what it leads to.
#[cfg(target_os = "macos")]
fn address(path: &str, folder: bool) -> objc2::rc::Retained<objc2_foundation::NSURL> {
    objc2_foundation::NSURL::fileURLWithPath_isDirectory(&objc2_foundation::NSString::from_str(path), folder)
}

/// What went to the Trash.
#[derive(Debug, PartialEq, Eq)]
enum Took {
    It,
    /// Another thing had taken the name after the look; it is back under it.
    AnotherPutBack,
    /// The same, but by then the name was taken once more: it stays in the Trash.
    AnotherStays,
}

/// Puts back what is not `id`.
fn undo_another(trash: BorrowedFd, name: &OsStr, from: BorrowedFd, leaf: &OsStr, id: Id) -> Took {
    match files::lstat_at(trash, name) {
        Ok(Some(st)) if id_of(&st) != id => match files::rename_new_into(trash, name, from, leaf) {
            Ok(()) => Took::AnotherPutBack,
            Err(_) => Took::AnotherStays,
        },
        // The Mac lets no program look into its Trash without the person's leave: then what it says must do.
        _ => Took::It,
    }
}

fn open_folder(path: &Path) -> io::Result<OwnedFd> {
    let flags = libc::O_DIRECTORY | libc::O_NOFOLLOW;
    Ok(std::fs::OpenOptions::new().read(true).custom_flags(flags).open(path)?.into())
}

/// One Trash folder of the desktop standard.
struct Can {
    folder: PathBuf,
    /// What the paths in it start from; `None`: they are whole.
    top: Option<PathBuf>,
}

/// Moves the item into the desktop standard's Trash: the one in the person's home, or, for another disk, the one at that
/// disk's top. Nothing is copied from disk to disk.
fn desktop(home: &Path, from: BorrowedFd, leaf: &OsStr, whole: &Path, id: Id) -> Result<(), Refusal> {
    let mine = Can { folder: home.join("Trash"), top: None };
    if own_folder(&mine.folder, true).is_ok_and(|dev| dev == id.0) {
        return mine.take(from, leaf, whole, id);
    }
    let top = top_of(whole, id.0).ok_or(Refusal::NoTrash)?;
    // SAFETY: takes nothing and cannot fail.
    let me = unsafe { libc::getuid() };
    // One the administrator made for everybody counts only as the standard has it: a real folder with the sticky bit.
    let shared = top.join(".Trash");
    let sticky = std::fs::symlink_metadata(&shared).is_ok_and(|m| m.is_dir() && m.mode() & 0o1000 != 0);
    let both = [sticky.then(|| shared.join(me.to_string())), Some(top.join(format!(".Trash-{me}")))];
    let folder = both.into_iter().flatten().find(|f| own_folder(f, false).is_ok_and(|dev| dev == id.0));
    Can { folder: folder.ok_or(Refusal::NoTrash)?, top: Some(top) }.take(from, leaf, whole, id)
}

/// Makes the folder for this person alone if it is not there, and answers its disk. `beneath`: the folders above it too.
fn own_folder(path: &Path, beneath: bool) -> io::Result<u64> {
    match std::fs::DirBuilder::new().mode(0o700).recursive(beneath).create(path) {
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    let is = std::fs::symlink_metadata(path)?;
    // SAFETY: takes nothing and cannot fail.
    match is.is_dir() && is.uid() == unsafe { libc::getuid() } {
        true => Ok(is.dev()),
        false => Err(io::ErrorKind::PermissionDenied.into()),
    }
}

/// The highest folder above `path` that is still on the disk `dev`.
fn top_of(path: &Path, dev: u64) -> Option<PathBuf> {
    let on = |p: &&Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.dev() == dev);
    path.ancestors().skip(1).take_while(on).last().map(Path::to_path_buf)
}

impl Can {
    fn take(&self, from: BorrowedFd, leaf: &OsStr, whole: &Path, id: Id) -> Result<(), Refusal> {
        self.take_while(from, leaf, whole, id, || ())
    }

    /// [`Can::take`], with what others do once the name is free.
    fn take_while(
        &self,
        from: BorrowedFd,
        leaf: &OsStr,
        whole: &Path,
        id: Id,
        mut meanwhile: impl FnMut(),
    ) -> Result<(), Refusal> {
        let sub = |name: &str| {
            let path = self.folder.join(name);
            own_folder(&path, false).and_then(|_| Ok((open_folder(&path)?, path))).map_err(|_| Refusal::NoTrash)
        };
        let ((files, _), (_, infos)) = (sub("files")?, sub("info")?);
        let was = self.top.as_ref().map_or(Ok(whole), |top| whole.strip_prefix(top)).map_err(|_| Refusal::NoTrash)?;
        let info = format!("[Trash Info]\nPath={}\nDeletionDate={}\n", escaped(was), local_time());
        for n in 1..10_000 {
            let name = numbered(leaf, n);
            let mut info_name = name.clone();
            info_name.push(".trashinfo");
            let info_path = infos.join(info_name);
            // The note first: whoever has it has the name.
            let made = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&info_path);
            let mut note = match made {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                made => made.map_err(|_| Refusal::NoTrash)?,
            };
            let went = note
                .write_all(info.as_bytes())
                .map_err(|_| Refusal::Failed)
                .and_then(|()| files::rename_new_into(from, leaf, files.as_fd(), &name))
                .map(|()| {
                    meanwhile();
                    undo_another(files.as_fd(), &name, from, leaf, id)
                });
            // The note stays with whatever is in the Trash: without it no file manager could put that back.
            if !matches!(went, Ok(Took::It | Took::AnotherStays)) {
                let _ = std::fs::remove_file(&info_path);
            }
            match went {
                Ok(Took::It) => return Ok(()),
                Ok(Took::AnotherPutBack | Took::AnotherStays) => return Err(Refusal::Stale),
                // Somebody's file without a note.
                Err(Refusal::Exists) => continue,
                // Another disk after all, under the same number.
                Err(Refusal::Outside) => return Err(Refusal::NoTrash),
                Err(e) => return Err(e),
            }
        }
        Err(Refusal::NoTrash)
    }
}

/// `name`, or `name.2` and so on, short enough for the note's ending.
fn numbered(name: &OsStr, n: usize) -> OsString {
    const MOST: usize = 230;
    let mut bytes = name.as_bytes().to_vec();
    if bytes.len() > MOST {
        // Not in the middle of a letter.
        let end = (0..=MOST).rev().find(|at| bytes[*at] & 0xc0 != 0x80).unwrap_or(MOST);
        bytes.truncate(end);
    }
    if n > 1 {
        bytes.extend_from_slice(format!(".{n}").as_bytes());
    }
    OsString::from_vec(bytes)
}

/// A path as the note has it: escaped as in a web address.
fn escaped(path: &Path) -> String {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"/-_.~".contains(&b);
    let each = |b: &u8| if plain(*b) { char::from(*b).to_string() } else { format!("%{b:02X}") };
    path.as_os_str().as_bytes().iter().map(each).collect()
}

/// Now, as the note has it: this computer's time, without its zone.
fn local_time() -> String {
    // SAFETY: a zeroed `tm` is a valid buffer; `time` takes a null pointer; `localtime_r` writes only its buffer.
    let tm = unsafe {
        let now = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&now, &mut tm);
        tm
    };
    let (year, month) = (tm.tm_year + 1900, tm.tm_mon + 1);
    format!("{year:04}-{month:02}-{:02}T{:02}:{:02}:{:02}", tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec)
}

// ---- the question --------------------------------------------------------------------------------------------------

/// Nobody clicked, or the click has had its question.
pub fn no_click() -> WireError {
    WireError::new(ErrorCode::Refused, "only right after the person's click in the plugin").because(reason::NO_GESTURE)
}

/// The questions open now, at most one in a window.
pub struct Asks {
    fanout: Arc<dyn Fanout>,
    open: Mutex<Open>,
}

#[derive(Default)]
struct Open {
    last: u32,
    asks: HashMap<ConnectionId, (u32, oneshot::Sender<bool>)>,
}

/// A question while its call waits. Dropped with the call, it takes the dialog away.
struct Pending {
    asks: Arc<Asks>,
    connection: ConnectionId,
    ask: u32,
}

impl Drop for Pending {
    fn drop(&mut self) {
        let mut open = self.asks.open();
        // Answered, or its window is gone: there is nothing to take away.
        if open.asks.get(&self.connection).is_some_and(|(ask, _)| *ask == self.ask) {
            open.asks.remove(&self.connection);
            drop(open);
            let data = TrashAskEndedData { ask: self.ask };
            self.asks.fanout.to(self.connection, &mut |_, outbox| {
                outbox.send_event::<TrashAskEnded>(&data);
            });
        }
    }
}

impl Asks {
    fn open(&self) -> MutexGuard<'_, Open> {
        self.open.lock().expect("trash lock")
    }

    /// Asks in one window, and waits for the person, as long as the caller does. `ask` in `data` is set here. `take`
    /// uses up the click that the question answers, once it is this question's turn.
    pub async fn ask(
        self: &Arc<Self>,
        connection: ConnectionId,
        mut data: TrashAskData,
        take: impl FnOnce() -> bool,
    ) -> Result<bool, WireError> {
        let (tx, rx) = oneshot::channel();
        let pending = {
            let mut open = self.open();
            if open.asks.contains_key(&connection) {
                let e = WireError::new(ErrorCode::Limited, "the person is being asked about the Trash there already");
                return Err(e.because("busy"));
            }
            if !take() {
                return Err(no_click());
            }
            open.last = open.last.wrapping_add(1);
            data.ask = open.last;
            open.asks.insert(connection, (data.ask, tx));
            Pending { asks: self.clone(), connection, ask: data.ask }
        };
        let gone = || WireError::new(ErrorCode::Refused, "that window is gone").because(reason::NO_CLIENT);
        let mut sent = false;
        self.fanout.to(connection, &mut |who, outbox| {
            sent = matches!(who, Identity::Owner { .. }) && outbox.send_event::<TrashAsk>(&data);
        });
        if !sent {
            return Err(gone());
        }
        let answer = rx.await.map_err(|_| gone());
        drop(pending);
        answer
    }

    /// The person's answer, from the window that was asked.
    pub fn answer(&self, connection: ConnectionId, ask: u32, yes: bool) -> Result<(), WireError> {
        let mut open = self.open();
        if open.asks.get(&connection).is_none_or(|(asked, _)| *asked != ask) {
            return Err(WireError::new(ErrorCode::Refused, "no such question"));
        }
        let (_, tx) = open.asks.remove(&connection).expect("looked up above");
        let _ = tx.send(yes);
        Ok(())
    }

    pub fn disconnected(&self, connection: ConnectionId) {
        self.open().asks.remove(&connection);
    }
}

#[cfg(test)]
#[path = "trash_tests.rs"]
mod tests;
