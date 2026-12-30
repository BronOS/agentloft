//! What lies near an open file (ADR 0079): the files its page links to, and the pictures it shows. The page is a
//! plugin's and needs no right for it, so all of it goes through one function, [`Near::find`], and what is not there
//! and what is not allowed are one answer: nothing. No folder is asked about. Blocking: off the async workers, and only
//! so many at once for each pane ([`Turns`]).

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use agentloft_protocol::{ErrorCode, FileId, FilePictureType, WireError};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

use super::allowed::{self, Allowed, Spot};
use super::away::Away;
use super::{Digest, Mark, Refusal, TRIES, named, regular};
use crate::auth::front_door::Bucket;
use crate::plugins::fence::{PATH_BYTES, PATH_NAMES};
use crate::plugins::ports::Fence;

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
    match head {
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', ..] => Some(FilePictureType::Png),
        [0xff, 0xd8, 0xff, ..] => Some(FilePictureType::Jpeg),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some(FilePictureType::Gif),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some(FilePictureType::Webp),
        _ if is_avif(head) => Some(FilePictureType::Avif),
        _ => svg.then_some(FilePictureType::Svg),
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
    /// The pane's, and those of panes that are not there any more go.
    fn of<R>(&self, pane: FileId, there: impl Fn(FileId) -> bool, work: impl FnOnce(&mut Turn) -> R) -> R {
        let gone = |id: &FileId| *id != pane && !there(*id);
        let mut others: Vec<FileId> = self.panes.lock().expect("turns lock").keys().copied().collect();
        others.retain(gone);
        let mut panes = self.panes.lock().expect("turns lock");
        for id in others {
            panes.remove(&id);
        }
        let new = || Turn { asks: Bucket::new(ASKS, ASKS_A_SECOND), places: Arc::new(Semaphore::new(AT_ONCE)) };
        work(panes.entry(pane).or_insert_with(new))
    }

    /// Counts one more question of the pane's page about which files are there. `there` says which panes still are.
    pub fn ask(&self, pane: FileId, there: impl Fn(FileId) -> bool) -> Result<(), WireError> {
        self.of(pane, there, |turn| turn.asks.take(Instant::now())).map_err(|retry_ms| {
            let mut e = WireError::new(ErrorCode::Limited, format!("too many questions, retry in {retry_ms} ms"));
            e.retry_ms = Some(retry_ms);
            e
        })
    }

    /// A place for one lookup of the pane, held till the looking really ends: that may be long after its caller was
    /// told `timeout`, on a disk that does not answer.
    pub async fn place(&self, pane: FileId, there: impl Fn(FileId) -> bool) -> OwnedSemaphorePermit {
        let places = self.of(pane, there, |turn| turn.places.clone());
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
