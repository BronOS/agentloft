//! What lies near an open file (ADR 0079): the files its page links to, the pictures it shows, and the file that is
//! made for a link to none. The page is a plugin's and needs no right for it, so all that is read goes through one
//! function, [`Near::find`], and what is not there and what is not allowed are one answer: nothing. No folder is asked
//! about. Blocking: off the async workers, and only so many at once for each pane ([`Turns`]).

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::Read;
use std::os::fd::AsFd;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use agentloft_protocol::{ErrorCode, FileId, FilePictureType, WireError};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

use super::allowed::{self, Allowed, Found, Spot};
use super::away::Away;
use super::save::{DIR, in_place};
use super::{Digest, Mark, Refusal, TRIES, begins_as_text, named, regular};
use crate::auth::front_door::Bucket;
use crate::plugins::fence::{Opened, PATH_BYTES, PATH_NAMES, RelPath, Root, may_write, openat};
use crate::plugins::files::{lock, lstat_at, own_temp};
use crate::plugins::ports::Fence;
use crate::transfers::unseen;
use crate::transfers::upload::may_go;

/// The largest picture a page gets.
pub const PICTURE_MAX: u64 = 20 << 20;
/// As many of a file's first bytes as tell which picture it is.
const HEAD: usize = 256;

/// From where a page's paths go: the file of its pane.
pub struct Near<'a> {
    fence: &'a dyn Fence,
    project: &'a Path,
    allowed: &'a [Allowed],
    /// The file's path, as its pane keeps it.
    from: &'a str,
    /// The project's folder without a link in it.
    own: PathBuf,
    away: Away,
}

/// A picture near a file, as it was looked at.
#[derive(Debug)]
pub struct Picture {
    pub spot: Spot,
    pub mark: Mark,
    /// Of all its bytes.
    pub digest: [u8; 32],
    pub kind: FilePictureType,
}

/// A file that a link leads to, to be opened.
#[derive(Debug)]
pub struct Linked {
    pub found: Found,
    /// Where it is: its folder may be taken back before it opens.
    pub spot: Spot,
    /// A name on its way can make something run (the plugins' deny list), counted from the folder it is opened through.
    pub runs: bool,
}

/// A name in the project that nothing has.
struct Free {
    root: Root,
    /// The folder it is in, which is there.
    dir: Opened,
    leaf: OsString,
    /// With `leaf`, without a link in it.
    real: RelPath,
}

/// The moments of making a file, for the tests: what others do can come at any of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    /// Nothing has the name.
    Looked,
    /// Everything was looked at for the last time.
    Checked,
    Made,
}

impl<'a> Near<'a> {
    pub fn of(fence: &'a dyn Fence, project: &'a Path, allowed: &'a [Allowed], from: &'a str) -> Near<'a> {
        let own = project.canonicalize().unwrap_or_else(|_| project.to_path_buf());
        Near { fence, project, allowed, from, own, away: Away::now() }
    }

    /// The regular file that `asked` names, opened, and where it really is: in the project or in a folder that is
    /// allowed. Links are followed first, by hand, for a document is anybody's text and must not make the system reach
    /// another computer ([`Away`]). Then the file is opened through the fence, so a link put there meanwhile leads
    /// nowhere.
    pub fn find(&self, asked: &str) -> Option<(Spot, File)> {
        let text = as_text(self.project, self.allowed, self.from, asked)?;
        let real = self.away.followed(&text)?.canonicalize().ok()?;
        let path = real.strip_prefix(&self.own).unwrap_or(&real).to_str()?;
        let mut spot = allowed::spot(self.project, self.allowed, path)?;
        let root = spot.root(self.fence).ok()?;
        let (path, file) = named(&root, &spot.folder, &spot.path).ok()?;
        regular(&file).ok()?;
        spot.path = path;
        Some((spot, file))
    }

    /// The file that `asked` names, as opening it wants to know it: by what a link on the disk leads to, never by the
    /// name asked for.
    pub fn linked(&self, asked: &str) -> Option<Linked> {
        let (spot, file) = self.find(asked)?;
        let runs = RelPath::parse(&spot.path).map_or(true, |real| !may_write(&real, &[]));
        let whole = spot.root(self.fence).ok()?.real().join(&spot.path).to_str()?.to_string();
        let found = Found { path: spot.kept()?, whole: Some(whole), text: begins_as_text(&file), asks: None };
        Some(Linked { found, spot, runs })
    }

    /// The path in the project of the file that [`Near::make`] would make for `asked`.
    pub fn makes(&self, asked: &str, foreign: bool) -> Option<String> {
        path_of(&self.free(asked, foreign).ok()?.real)
    }

    /// Makes the empty file that `asked` names, and answers its path in the project. `makes`: the path that
    /// [`Near::makes`] gave and the person said yes to; when a link leads elsewhere by now, nothing is made. `foreign`:
    /// for a plugin that is not agentloft's own. Never over anything, also when the name is taken in that very moment.
    /// `may` is asked right before, when nothing is waited for any more: whether the page may still have it made.
    pub fn make(&self, asked: &str, makes: &str, foreign: bool, may: &dyn Fn() -> bool) -> Result<String, Refusal> {
        self.make_while(asked, makes, foreign, may, &mut |_| {})
    }

    fn make_while(
        &self,
        asked: &str,
        makes: &str,
        foreign: bool,
        may: &dyn Fn() -> bool,
        step: &mut dyn FnMut(Step),
    ) -> Result<String, Refusal> {
        let Free { root, dir, leaf, real } = self.free(asked, foreign)?;
        let path = path_of(&real).ok_or(Refusal::BadPath)?;
        if path != makes {
            return Err(Refusal::Stale);
        }
        // The daemon's own writes there wait for each other.
        let _guard = lock(&root, &real);
        step(Step::Looked);
        // The way there once more, from the link on: one that was turned meanwhile leads to another file than the person
        // said yes to.
        match self.free(asked, foreign) {
            Ok(now) if now.real == real => {}
            Err(Refusal::Exists) => return Err(Refusal::Exists),
            _ => return Err(Refusal::Stale),
        }
        if !in_place(&root, &dir) || !may() {
            return Err(Refusal::Stale);
        }
        step(Step::Checked);
        // In the folder that is held open, so a link turned from here on changes nothing: the file has the path in `makes`.
        let flags = libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        openat(dir.fd.as_fd(), &leaf, flags, 0o666).map_err(|e| Refusal::from_io(&e))?;
        step(Step::Made);
        // The folder may have been moved away in that very moment, perhaps out of the project. Then the empty file stays in
        // it: no look tells for sure that nobody writes to it, or puts another one there, before it is deleted.
        if in_place(&root, &dir) { Ok(path) } else { Err(Refusal::Stale) }
    }

    /// The folder of the project that `folder` leads to, without a link in it. Its links are followed as [`Near::find`]
    /// does, so one that names its target from the top of the disk is as good as any other.
    pub fn folder(&self, folder: &Path) -> Result<RelPath, Refusal> {
        let folder = self.away.followed(folder).ok_or(Refusal::NotFound)?;
        let folder = folder.canonicalize().map_err(|e| Refusal::from_io(&e))?;
        let rel = folder.strip_prefix(&self.own).map_err(|_| Refusal::Outside)?;
        RelPath::parse(rel.to_str().ok_or(Refusal::BadPath)?)
    }

    /// Where `asked` names a file that is not there and may be made: in a folder of the project that is there, for a
    /// file of the project, under a name that is shown as it is. Looked for as [`Near::find`] does.
    fn free(&self, asked: &str, foreign: bool) -> Result<Free, Refusal> {
        if Path::new(self.from).is_absolute() {
            return Err(Refusal::Outside);
        }
        let text = as_text(self.project, self.allowed, self.from, asked).ok_or(Refusal::BadPath)?;
        let (folder, leaf) = (text.parent().ok_or(Refusal::BadPath)?, text.file_name().ok_or(Refusal::BadPath)?);
        // `x.md/` and `x/..` name folders.
        if asked.rsplit('/').next().map(OsStr::new) != Some(leaf) {
            return Err(Refusal::BadPath);
        }
        let rel = self.folder(folder)?;
        let real = rel.join(leaf);
        // The person is asked about this path, so it reads as what it is.
        if real.names().iter().any(|name| name.to_string_lossy().contains(unseen)) || own_temp(&leaf.to_string_lossy())
        {
            return Err(Refusal::BadPath);
        }
        if !may_go(&real, foreign) {
            return Err(Refusal::Denied);
        }
        let root = super::root(self.fence, self.project).map_err(|_| Refusal::Outside)?;
        let dir = root.open_at(&rel, DIR)?;
        if dir.real != rel {
            // A link took the folder's place just now.
            return Err(Refusal::Stale);
        }
        root.refuse_never(&real)?;
        match lstat_at(dir.fd.as_fd(), leaf)? {
            Some(_) => Err(Refusal::Exists),
            None => Ok(Free { root, dir, leaf: leaf.to_os_string(), real }),
        }
    }

    /// The picture that `asked` names. What it is, is told from the bytes that are given out, never from the name asked
    /// for: `x.png` may be a link to `.env`.
    pub fn picture(&self, asked: &str) -> Option<Picture> {
        for _ in 0..TRIES {
            let (spot, mut file) = self.find(asked)?;
            match read(&mut file, &spot.path) {
                Ok(got) => return got.map(|(mark, digest, kind)| Picture { spot, mark, digest, kind }),
                Err(Refusal::Stale) => {}
                Err(_) => return None,
            }
        }
        None
    }
}

/// A path in the project, as a window is told it.
fn path_of(real: &RelPath) -> Option<String> {
    let names: Option<Vec<&str>> = real.names().iter().map(|name| name.to_str()).collect();
    names.map(|names| names.join("/"))
}

/// Where `asked` points as text: from the folder of the file `from`, or from the project's with a `/` in front. A `..`
/// is taken away here, before the disk is asked: `link/../x` is `x`, wherever the link leads. `None`: no path, or one
/// that climbs out of the folder the file is opened through (the project, or the one that was allowed), also when it
/// comes in again: what is found then would tell the names of the folders above.
fn as_text(project: &Path, allowed: &[Allowed], from: &str, asked: &str) -> Option<PathBuf> {
    if asked.len() > PATH_BYTES || asked.contains('\0') {
        return None;
    }
    let (base, from) = match asked.starts_with('/') {
        true => (project.to_path_buf(), String::new()),
        false => allowed::spot(project, allowed, from).map(|spot| (spot.folder, spot.path))?,
    };
    let mut names: Vec<&str> = from.split('/').filter(|name| !name.is_empty()).collect();
    // The file itself: what is left is its folder.
    names.pop();
    let mut named = false;
    for name in asked.split('/') {
        match name {
            "" | "." => {}
            ".." => drop(names.pop()?),
            _ => {
                names.push(name);
                named = true;
            }
        }
    }
    (named && names.len() <= PATH_NAMES).then(|| base.join(names.join("/")))
}

/// A picture's bytes as they go by: what the file is, their digest, and which picture it is. `None`: no picture, told by
/// its first bytes before the rest is read. Those are of the very bytes that the digest is of, so what is sent later is
/// what was looked at here.
fn read(file: &mut File, path: &str) -> Result<Option<(Mark, [u8; 32], FilePictureType)>, Refusal> {
    let mark = Mark::of(file)?;
    if mark.size > PICTURE_MAX {
        return Err(Refusal::TooBig);
    }
    let unchanged = |file: &File| match Mark::of(file)?.revision == mark.revision {
        true => Ok(()),
        false => Err(Refusal::Stale),
    };
    let mut bytes = Read::by_ref(file).take(mark.size);
    let mut head = Vec::with_capacity(HEAD);
    Read::by_ref(&mut bytes).take(HEAD as u64).read_to_end(&mut head).map_err(|e| Refusal::from_io(&e))?;
    let Some(kind) = kind_of(&head, path) else {
        // Not of a file that was being written.
        return unchanged(file).map(|()| None);
    };
    let (mut digest, mut length) = (Digest::default(), head.len() as u64);
    digest.feed(&head);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match bytes.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                digest.feed(&buf[..n]);
                length += n as u64;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(Refusal::from_io(&e)),
        }
    }
    unchanged(file)?;
    match length == mark.size {
        true => Ok(Some((mark, digest.without(0), kind))),
        false => Err(Refusal::Stale),
    }
}

/// Which picture a file is by its first bytes. An SVG is text and has none: there the file's own name says it, which is
/// that of the file itself and no link's.
fn kind_of(head: &[u8], path: &str) -> Option<FilePictureType> {
    let svg = Path::new(path).extension().is_some_and(|e| e.eq_ignore_ascii_case("svg"));
    by_bytes(head).or_else(|| svg.then_some(FilePictureType::Svg))
}

/// Which picture these are the first bytes of.
pub fn by_bytes(head: &[u8]) -> Option<FilePictureType> {
    match head {
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', ..] => Some(FilePictureType::Png),
        [0xff, 0xd8, 0xff, ..] => Some(FilePictureType::Jpeg),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some(FilePictureType::Gif),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some(FilePictureType::Webp),
        _ => is_avif(head).then_some(FilePictureType::Avif),
    }
}

/// Whether the file's first box says AVIF: as what it is (its major brand), or among what it can be read as.
fn is_avif(head: &[u8]) -> bool {
    let [a, b, c, d, b'f', b't', b'y', b'p', ..] = head else { return false };
    let end = usize::try_from(u32::from_be_bytes([*a, *b, *c, *d])).unwrap_or(0).min(head.len());
    let brands = head.get(8..end).unwrap_or_default().as_chunks::<4>().0.iter().enumerate();
    // The second is the version of the first.
    brands.filter(|(n, _)| *n != 1).any(|(_, brand)| brand == b"avif" || brand == b"avis")
}

/// How often a pane's page asks which files are there: so many times at once, then so many a second.
pub const ASKS: u32 = 10;
pub const ASKS_A_SECOND: u32 = 2;
/// How many lookups of a pane go on at once. More wait: a document shows all its pictures at a time.
pub const AT_ONCE: usize = 4;

struct Turn {
    asks: Bucket,
    places: Arc<Semaphore>,
}

/// What each pane's page has used of its share. Of the pane, not the window: a page loaded again begins with nothing
/// new.
#[derive(Default)]
pub struct Turns {
    panes: Mutex<HashMap<FileId, Turn>>,
}

impl Turns {
    fn of<R>(&self, pane: FileId, work: impl FnOnce(&mut Turn) -> R) -> R {
        let mut panes = self.panes.lock().expect("turns lock");
        let new = || Turn { asks: Bucket::new(ASKS, ASKS_A_SECOND), places: Arc::new(Semaphore::new(AT_ONCE)) };
        work(panes.entry(pane).or_insert_with(new))
    }

    /// Forgets the panes that are not there any more.
    pub fn keep(&self, there: impl Fn(FileId) -> bool) {
        self.panes.lock().expect("turns lock").retain(|id, _| there(*id));
    }

    /// Counts one more question of the pane's page about which files are there.
    pub fn ask(&self, pane: FileId) -> Result<(), WireError> {
        self.of(pane, |turn| turn.asks.take(Instant::now())).map_err(|retry_ms| {
            let mut e = WireError::new(ErrorCode::Limited, format!("too many questions, retry in {retry_ms} ms"));
            e.retry_ms = Some(retry_ms);
            e
        })
    }

    /// A place for one lookup of the pane, held till the looking really ends: that may be long after its caller was
    /// told `timeout`, on a disk that does not answer.
    pub async fn place(&self, pane: FileId) -> OwnedSemaphorePermit {
        let places = self.of(pane, |turn| turn.places.clone());
        places.acquire_owned().await.expect("never closed")
    }

    #[cfg(test)]
    fn panes(&self) -> Vec<FileId> {
        self.panes.lock().unwrap().keys().copied().collect()
    }
}

#[cfg(test)]
#[path = "beside_tests.rs"]
mod tests;
