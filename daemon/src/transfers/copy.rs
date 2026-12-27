//! Copies (design 020, section 8): files and folders of this computer that the person dropped on the project in the desktop
//! app. A copy is an upload whose bytes the daemon reads itself, from the dropped paths: so its names, its questions, its
//! temporary files and its end are an upload's ([`super`]). [`Uploads::copy`] looks at the disk and writes nothing,
//! [`Uploads::start_copy`] begins once the person has said what becomes of taken names, and [`CopyProgress`] tells the
//! window how it goes.
//!
//! What may be read is what was dropped and nothing else. Whether that is so only the app's window can know (the path is
//! the system's own answer for the dropped file, never a page's text), so only such a window may ask (`crate::handlers::
//! uploads`). Here each path is opened beneath its own folder, through the fence: agentloft's data is no source, and no link is
//! followed.
//!
//! Between the look and the copy a file may be saved anew, for as long as the person thinks about a taken name. So all that
//! counts is told by the file that is open, once: its size, its permissions, its marks. It is copied whole, as it is by then,
//! and one that changes under the read is read anew, a few times, or not copied: never a part of it.

use std::fs::OpenOptions;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use agentloft_protocol::{CopyBegun, CopyData, CopyProgress};

use super::*;
use crate::files::Mark;
use crate::plugins::files::{Stop, read_names};

/// Read and written at once. A cancel waits for one of them.
const CHUNK: usize = 1 << 20;
/// How often a copy says how it goes.
const TELL_EVERY: Duration = Duration::from_millis(500);
/// The most a walk looks at: folders without end hold no file.
const ENTRIES: usize = 60_000;
/// The most bytes of names in one answer.
const NAMES: usize = 1 << 20;

const GONE: &str = "it is not there any more";
const CHANGED: &str = "it changed while it was copied: drop it again";
const TOO_BIG: &str = "a file is copied up to 2 GB";
/// How often a file is read that changes meanwhile, and the wait before the next time: a program that saves it is done then.
const TRIES: u32 = 3;
const AGAIN: Duration = Duration::from_millis(100);
/// macOS asks the person before it runs a program with this mark: it came from the internet.
#[cfg(target_os = "macos")]
const QUARANTINE: &std::ffi::CStr = c"com.apple.quarantine";
#[cfg(target_os = "macos")]
const MAY_NOT: &str = "agentloft may not read it. Allow that in System Settings \u{203a} Privacy & Security \u{203a} \
                       Files and Folders, and drop it again";
#[cfg(not(target_os = "macos"))]
const MAY_NOT: &str = "agentloft may not read it";

/// Where a file of a copy is read.
pub(super) struct Source {
    /// The folder of what was dropped.
    root: Arc<Root>,
    at: RelPath,
    /// While it is copied: the file itself, and what it was when it was opened.
    now: Mutex<Option<(File, Was)>>,
}

impl Source {
    /// Opens the file for its copy, wherever it came from since the walk met it, but through no link.
    fn open(&self) -> Option<(File, Mark)> {
        let opened = self.root.open_at(&self.at, libc::O_RDONLY | libc::O_NONBLOCK).ok();
        let file = File::from(opened.filter(|o| o.real == self.at)?.fd);
        let st = fstat(file.as_fd()).ok().filter(|st| kind_of(st) == Kind::File)?;
        // Of one look, before the first byte: a change from here on shows, one of its permissions too.
        *lock_of(&self.now) = Some((file.try_clone().ok()?, Was::of(&st)));
        Some((file, Mark::told(&st)))
    }

    /// Whether `file` is still what it was when it was opened: its bytes, and who may read them.
    fn still(&self, file: &File, mark: &Mark) -> bool {
        let Ok(st) = fstat(file.as_fd()) else { return false };
        let now = Was::of(&st);
        Mark::told(&st).revision == mark.revision
            && lock_of(&self.now).as_ref().is_some_and(|(_, was)| (was.mode, was.group) == (now.mode, now.group))
    }

    fn close(&self) {
        *lock_of(&self.now) = None;
    }

    /// What the new file is made with, less the daemon's umask: a program stays one, and what was private stays private.
    /// Writable until it is whole.
    pub(super) fn mode(&self) -> u32 {
        lock_of(&self.now).as_ref().map_or(0o600, |(_, was)| was.mode & 0o777 | 0o200)
    }

    /// The new, still empty file is no more open than this one: a new file has its folder's group, and what this one lets its
    /// own group do is not for another.
    pub(super) fn keep_group(&self, new: &File) -> io::Result<()> {
        let st = fstat(new.as_fd()).map_err(|_| io::Error::other("no such file"))?;
        match &*lock_of(&self.now) {
            Some((_, was)) if st.st_gid != was.group => set_mode(new, Was::of(&st).mode & was.for_others()),
            _ => Ok(()),
        }
    }

    /// The permissions of this file for one that was to replace another and got a name of its own instead.
    pub(super) fn like_own(&self, new: &File) -> Result<(), Why> {
        lock_of(&self.now).as_ref().map_or(Ok(()), |(_, was)| like(new, was))
    }

    /// Gives the whole new file what else the old one has.
    pub(super) fn finish(&self, new: &File) -> Result<(), Why> {
        let now = lock_of(&self.now);
        let Some((_from, was)) = &*now else { return Ok(()) };
        #[cfg(target_os = "macos")]
        {
            // Its tags and the like. A disk that keeps none is no reason to fail.
            // SAFETY: valid descriptors, and no state.
            unsafe { libc::fcopyfile(_from.as_raw_fd(), new.as_raw_fd(), std::ptr::null_mut(), libc::COPYFILE_XATTR) };
            // But without this one the system would no longer ask before it is run.
            keep_quarantine(_from, new).map_err(|_| Why::Failed(NO_QUARANTINE.into()))?;
        }
        if was.mode & 0o200 == 0 {
            set_mode(new, Was::of(&fstat(new.as_fd())?).mode & was.mode)?;
        }
        Ok(())
    }
}

#[cfg(target_os = "macos")]
const NO_QUARANTINE: &str = "the mark that it came from the internet could not be kept";

#[cfg(target_os = "macos")]
fn keep_quarantine(from: &File, to: &File) -> io::Result<()> {
    let (from, to, name) = (from.as_raw_fd(), to.as_raw_fd(), QUARANTINE.as_ptr());
    // More than the system writes there.
    let mut value = [0u8; 4096];
    // SAFETY: a valid descriptor, a C string, and a buffer of that size.
    let size = unsafe { libc::fgetxattr(from, name, value.as_mut_ptr().cast(), value.len(), 0, 0) };
    if size < 0 {
        let e = io::Error::last_os_error();
        // A disk without such marks has none to lose.
        return if matches!(e.raw_os_error(), Some(libc::ENOATTR | libc::ENOTSUP)) { Ok(()) } else { Err(e) };
    }
    // SAFETY: as above, with the bytes just read.
    match unsafe { libc::fsetxattr(to, name, value.as_ptr().cast(), size as usize, 0, 0) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// Hands a new file's bytes to the disk before it gets its name. On a Mac this is less than an upload's wait, which is until
/// the disk has nothing left in its own memory, and with two thousand small files half a minute: what this one was copied
/// from is still there after a power cut.
pub(super) fn settle(file: &File) -> io::Result<()> {
    // SAFETY: a valid descriptor.
    match unsafe { libc::fsync(file.as_raw_fd()) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// What a drop holds.
#[derive(Default)]
struct Found {
    files: Vec<UploadFile>,
    /// For each of them, where it is read, or why it is not.
    sources: Vec<Result<Source, String>>,
    names: usize,
    entries: usize,
    /// Links, pipes and devices in the folders, and what cannot be read there.
    left_out: u32,
}

fn too_many() -> WireError {
    let why = "up to 2,000 files are copied at once, and there are more: copy a smaller folder";
    WireError::new(ErrorCode::Refused, why).because(Refusal::TooBig.reason())
}

impl Found {
    fn push(&mut self, path: String, size: u64, source: Result<Source, String>) -> Result<(), WireError> {
        self.names += path.len();
        if self.files.len() == UPLOAD_FILES_MAX as usize {
            return Err(too_many());
        }
        if self.names > NAMES {
            let why = "the names of these files are too long together: copy the folders one by one";
            return Err(WireError::new(ErrorCode::Refused, why).because(Refusal::TooBig.reason()));
        }
        self.files.push(UploadFile { path, size: u32::try_from(size).unwrap_or(u32::MAX) });
        self.sources.push(source);
        Ok(())
    }

    /// One dropped file or folder.
    fn take(&mut self, root: Result<Arc<Root>, String>, path: &Path, stop: &Stop) -> Result<(), WireError> {
        let leaf = path.file_name().unwrap_or(path.as_os_str());
        let name = leaf.to_string_lossy().into_owned();
        let at = RelPath::root().join(leaf);
        let looked = root.and_then(|root| {
            root.refuse_never(&at).map_err(|_| "agentloft does not copy from that folder".to_string())?;
            let st = lstat_at(root.fd(), leaf).map_err(|_| unreadable(path))?.ok_or(GONE)?;
            Ok((root, st))
        });
        let (root, st) = match looked {
            Ok(looked) => looked,
            Err(why) => return self.push(name, 0, Err(why)),
        };
        let why = match kind_of(&st) {
            _ if leaf.to_str().is_none() => "its name is no text",
            _ if is_git(&name) => "the .git folder is not copied",
            Kind::File => return self.file(&root, at, name, &st),
            Kind::Dir => return self.folder(&root, at, name, path, stop),
            Kind::Link => "it is a link: drop what it leads to",
            Kind::Other => "it is no file and no folder",
        };
        self.push(name, 0, Err(why.into()))
    }

    fn file(&mut self, root: &Arc<Root>, at: RelPath, path: String, st: &libc::stat) -> Result<(), WireError> {
        let source = Source { root: root.clone(), at, now: Mutex::default() };
        self.push(path, u64::try_from(st.st_size).unwrap_or(0), Ok(source))
    }

    /// Goes over a folder. No link is followed; `.git` is left out at any depth, and so is agentloft's own unfinished file.
    fn folder(
        &mut self,
        root: &Arc<Root>,
        top: RelPath,
        name: String,
        path: &Path,
        stop: &Stop,
    ) -> Result<(), WireError> {
        let mut folders = vec![(top, name.clone())];
        let mut first = true;
        while let Some((at, said)) = folders.pop() {
            if stop.now() {
                let why = "the folder takes too long to read: copy a smaller one";
                return Err(WireError::new(ErrorCode::Timeout, why));
            }
            let dir = root.open_at(&at, libc::O_DIRECTORY | libc::O_RDONLY).ok().filter(|d| d.real == at);
            let read = dir.and_then(|dir| Some((read_names(dir.fd.as_fd(), ENTRIES, stop).ok()?, dir)));
            let Some((inside, dir)) = read else {
                if std::mem::take(&mut first) {
                    return self.push(name, 0, Err(unreadable(path)));
                }
                self.left_out += 1;
                continue;
            };
            first = false;
            self.entries += 1 + inside.names.len();
            if inside.more || self.entries > ENTRIES {
                return Err(too_many());
            }
            let mut names: Vec<OsString> = inside.names.into_iter().map(|(name, _)| name).collect();
            names.sort();
            let mut deeper = Vec::new();
            for leaf in names {
                if fold(&leaf) == ".git" || leaf.to_str().is_some_and(own_temp) {
                    continue;
                }
                let st = match lstat_at(dir.fd.as_fd(), &leaf) {
                    Ok(Some(st)) => st,
                    // It went away since the folder was read.
                    Ok(None) => continue,
                    Err(_) => {
                        self.left_out += 1;
                        continue;
                    }
                };
                let Some(text) = leaf.to_str() else {
                    self.left_out += 1;
                    continue;
                };
                let (rel, path) = (at.join(&leaf), format!("{said}/{text}"));
                match kind_of(&st) {
                    Kind::Dir => deeper.push((rel, path)),
                    Kind::File => self.file(root, rel, path, &st)?,
                    Kind::Link | Kind::Other => self.left_out += 1,
                }
            }
            // The last one is next.
            folders.extend(deeper.into_iter().rev());
        }
        Ok(())
    }
}

/// Why the dropped `path` cannot be read. A Mac asks the person before a program reads their Desktop, Documents or
/// Downloads, and a no there looks like any other refusal.
fn unreadable(path: &Path) -> String {
    let flags = libc::O_NONBLOCK | libc::O_NOFOLLOW;
    let tried = OpenOptions::new().read(true).custom_flags(flags).open(path);
    let e = tried.err().or_else(|| std::fs::read_dir(path).err());
    match e.map(|e| e.kind()) {
        Some(io::ErrorKind::PermissionDenied) => MAY_NOT.into(),
        Some(io::ErrorKind::NotFound) => GONE.into(),
        _ => "it cannot be read".into(),
    }
}

impl Uploads {
    /// Looks at what was dropped, and takes it on: nothing is written, and no more is read than names and sizes. Blocking,
    /// on the daemon's runtime.
    pub fn copy(
        &self,
        connection: ConnectionId,
        into: Into,
        paths: &[String],
        stop: &Stop,
    ) -> Result<CopyBegun, WireError> {
        if paths.len() > UPLOAD_FILES_MAX as usize {
            return Err(too_many());
        }
        let mut roots: HashMap<PathBuf, Result<Arc<Root>, String>> = HashMap::new();
        let mut found = Found::default();
        let late = || WireError::new(ErrorCode::Timeout, "it took too long to read: drop it again");
        for path in paths {
            if stop.now() {
                return Err(late());
            }
            let path = Path::new(path);
            let folder = path.parent().filter(|_| path.is_absolute() && path.file_name().is_some());
            let folder = folder.ok_or_else(|| WireError::new(ErrorCode::BadParams, "that is no dropped file"))?;
            // Links on the way to it are the person's own: `/tmp` is one.
            let root = roots.entry(folder.to_path_buf()).or_insert_with(|| {
                let real = std::fs::canonicalize(folder).map_err(|_| unreadable(path))?;
                let no = |_| "agentloft does not copy from that folder".to_string();
                Ok(Arc::new(files::root(&*self.0.fence, &real).map_err(no)?))
            });
            found.take(root.clone(), path, stop)?;
        }
        if found.files.is_empty() {
            let why = if found.left_out > 0 { "it holds nothing but links" } else { "there are no files in it" };
            return Err(WireError::new(ErrorCode::Failed, why));
        }
        let left_out = found.left_out;
        let safe = |c: char| if c.is_control() || is_invisible(c) { '_' } else { c };
        let files = found.files.iter().map(|f| f.path.chars().map(safe).collect()).collect();
        let sizes = found.files.iter().map(|f| f64::from(f.size)).collect();
        // Nobody waits for it any more: a Mac's own question whether agentloft may read there was open for longer.
        if stop.now() {
            return Err(late());
        }
        let begun = self.take_on(connection, into, &found.files, Some(found.sources))?;
        Ok(CopyBegun { upload: begun.upload, files, sizes, taken: begun.taken, refused: begun.refused, left_out })
    }

    /// Copies the files of a copy of this connection, but for those in `skip`, on a thread of its own.
    pub fn start_copy(
        &self,
        connection: ConnectionId,
        outbox: &Outbox,
        id: u32,
        skip: &[u32],
        replace: &[u32],
    ) -> Result<(), WireError> {
        let upload = self.mine(connection, id).filter(|u| u.copies && u.goes_on()).ok_or_else(|| ended().wire())?;
        if upload.started.swap(true, Ordering::Relaxed) {
            return Err(WireError::new(ErrorCode::BadParams, "that copy is under way"));
        }
        for item in replace.iter().filter_map(|n| upload.items.get(*n as usize)) {
            item.replace.store(true, Ordering::Relaxed);
        }
        let skip: HashSet<u32> = skip.iter().copied().collect();
        // It goes on for as long as it takes: its own end is what the watch waits for.
        let coming = Coming::new(&upload);
        upload.sooner.notify_one();
        let (inner, outbox) = (self.0.clone(), outbox.clone());
        tokio::task::spawn_blocking(move || {
            inner.copy_all(&upload, &skip, &outbox);
            drop(coming);
        });
        Ok(())
    }
}

fn ended() -> Why {
    Why::Failed("the copy ended".into())
}

/// Why a file was not copied: an upload's words, but for what the person can do.
fn said(why: Why) -> String {
    match why {
        Why::Crossed => "something else wrote to that file at the same moment: drop it again".into(),
        why => why.wire().message,
    }
}

/// Tells the window how far it is, twice a second.
struct Teller<'a> {
    outbox: &'a Outbox,
    data: CopyData,
    told: Instant,
}

impl Teller<'_> {
    /// Never less than before, also when a file is read anew.
    fn at(&mut self, bytes: f64) {
        self.data.sent = self.data.sent.max(bytes);
        if self.told.elapsed() >= TELL_EVERY {
            self.say();
        }
    }

    fn say(&mut self) {
        self.told = Instant::now();
        self.outbox.send_event::<CopyProgress>(&self.data);
    }
}

impl Inner {
    fn copy_all(&self, upload: &Upload, skip: &HashSet<u32>, outbox: &Outbox) {
        let all = (0u32..).zip(&upload.items);
        let go: Vec<_> = all.filter_map(|(n, i)| Some((n, i, i.from.as_ref()?))).collect();
        let go: Vec<_> = go.into_iter().filter(|(n, i, _)| !i.names.is_empty() && !skip.contains(n)).collect();
        let total = go.iter().map(|(_, item, _)| item.size() as f64).sum();
        let data = CopyData { upload: upload.id, sent: 0.0, total, done: false, failed: Vec::new(), error: None };
        let mut tell = Teller { outbox, data, told: Instant::now() };
        let mut chunk = vec![0u8; CHUNK];
        for (file, item, from) in go {
            // As it was told, whatever size it has by now.
            let (before, size) = (tell.data.sent, item.size() as f64);
            let copied =
                self.copy_one(upload, item, from, outbox, &mut chunk, &mut |at| tell.at(before + size.min(at as f64)));
            from.close();
            match copied {
                Ok(()) => {}
                Err(Why::Ended) => {
                    tell.data.error = Some(ended().wire().message);
                    break;
                }
                Err(Why::NoSpace) => {
                    tell.data.error = Some(Why::NoSpace.wire().message);
                    break;
                }
                Err(why) => tell.data.failed.push(RefusedFile { file, why: said(why) }),
            }
            tell.data.sent = before + size;
        }
        tell.data.done = true;
        tell.say();
    }

    fn copy_one(
        &self,
        upload: &Upload,
        item: &Item,
        from: &Source,
        outbox: &Outbox,
        chunk: &mut [u8],
        heard: &mut dyn FnMut(u64),
    ) -> Result<(), Why> {
        for tried in 1.. {
            if !upload.goes_on() {
                return Err(Why::Ended);
            }
            if self.copy_once(upload, item, from, outbox, chunk, heard)? {
                break;
            }
            if tried == TRIES {
                return Err(Why::Failed(CHANGED.into()));
            }
            std::thread::sleep(AGAIN);
        }
        Ok(())
    }

    /// Copies the file as it is now. False: it changed under the read, and nothing of it is left.
    fn copy_once(
        &self,
        upload: &Upload,
        item: &Item,
        from: &Source,
        outbox: &Outbox,
        chunk: &mut [u8],
        heard: &mut dyn FnMut(u64),
    ) -> Result<bool, Why> {
        let (mut file, mark) = from.open().ok_or_else(|| Why::Failed(GONE.into()))?;
        if mark.size > FILE_BYTES {
            return Err(Why::Failed(TOO_BIG.into()));
        }
        item.size.store(mark.size, Ordering::Relaxed);
        let mut at = 0;
        loop {
            let n = (mark.size - at).min(chunk.len() as u64);
            let bytes = &mut chunk[..n as usize];
            let last = at + n == mark.size;
            // The last piece puts it in its place, so before that it is known that this is all of it.
            let read = file.read_exact(bytes);
            let whole = read.is_ok() && (!last || from.still(&file, &mark));
            if !whole {
                self.give_up(item);
                return match read {
                    Err(e) if e.kind() != io::ErrorKind::UnexpectedEof => Err(Why::Failed("it cannot be read".into())),
                    _ => Ok(false),
                };
            }
            self.take_in(upload, item, outbox, at, bytes, &mut |_| {})?;
            at += n;
            heard(at);
            if last {
                return Ok(true);
            }
        }
    }

    /// Nothing of a file that did not come whole is left; it can be read anew.
    fn give_up(&self, item: &Item) {
        let mut state = lock_of(&item.state);
        if matches!(&*state, State::Coming(_))
            && let State::Coming(temp) = std::mem::replace(&mut *state, State::New)
        {
            temp.remove(&*self.temps);
        }
    }
}

#[cfg(test)]
#[path = "copy_tests.rs"]
mod tests;
