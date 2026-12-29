//! A plugin's preview images (ADR 0074): `card.png` and `screenshot.png` at its root. They are a stranger's files, so each
//! is a regular file of the package, opened through the fence and no link, looked at by its size before its bytes and by
//! its bytes before its name: a PNG, whole, not animated, and within its [`Limits`]. One that is not is as if there were
//! none, with one line in the plugin's log.
//!
//! These calls block (they read files). What [`Pictures::of`] told of a file it tells again without reading it, for as
//! long as the file is the same.

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use agentloft_protocol::{Picture, PictureKind, PluginId};
use sha2::{Digest as _, Sha256};

use super::fence::{Refusal, RelPath};
use super::page_files::{DataFolder, package_root};
use crate::agents::Note;
use crate::files::Mark;
use crate::ports::Clock;

/// What a picture may be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub bytes: u64,
    /// The fewest pixels, across and down.
    pub least: (u32, u32),
    /// The most of them, across and down. A browser holds 4 bytes for each.
    pub most: (u32, u32),
}

/// A card is drawn up to 260 pixels wide, on a screen with up to three for each.
pub const CARD: Limits = Limits { bytes: 512 << 10, least: (320, 200), most: (2560, 1600) };
/// A screenshot may stand upright: a side panel's does.
pub const SCREENSHOT: Limits = Limits { bytes: 2 << 20, least: (480, 300), most: (3840, 2400) };

fn limits(kind: PictureKind) -> Limits {
    match kind {
        PictureKind::Card => CARD,
        PictureKind::Screenshot => SCREENSHOT,
    }
}

pub fn file_name(kind: PictureKind) -> &'static str {
    match kind {
        PictureKind::Card => "card.png",
        PictureKind::Screenshot => "screenshot.png",
    }
}

/// Why a file of that name is no picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    /// A link, a folder, a pipe, or nothing the daemon can open.
    NoFile,
    /// More bytes than the limit.
    Bytes,
    NotPng,
    Animated,
    /// Too few or too many pixels.
    Pixels(u32, u32),
}

impl Why {
    /// The line in the plugin's log.
    fn line(self, kind: PictureKind) -> String {
        let l = limits(kind);
        let why = match self {
            Why::NoFile => "it is not a file of the plugin's folder that can be read (a link is not taken)".to_string(),
            Why::Bytes => format!("it is above {} KiB", l.bytes >> 10),
            Why::NotPng => "it is not a whole PNG".to_string(),
            Why::Animated => "it is animated".to_string(),
            Why::Pixels(w, h) => format!(
                "it has {w}x{h} pixels; it needs at least {}x{} and at most {}x{}",
                l.least.0, l.least.1, l.most.0, l.most.1
            ),
        };
        format!("{} is not shown: {why}", file_name(kind))
    }
}

/// The width and height of a PNG that is one from its first byte to its last: every chunk whole and with its sum, one
/// header at the start, some picture, and nothing after the end.
fn png(bytes: &[u8]) -> Result<(u32, u32), Why> {
    let mut rest = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n").ok_or(Why::NotPng)?;
    let number = |b: &[u8]| u32::from_be_bytes(b.try_into().expect("four bytes"));
    let mut size = None;
    let mut drawn = false;
    loop {
        let (length, after) = rest.split_at_checked(4).ok_or(Why::NotPng)?;
        let length = number(length) as usize;
        let (body, after) = length.checked_add(4).and_then(|n| after.split_at_checked(n)).ok_or(Why::NotPng)?;
        let (sum, after) = after.split_at_checked(4).ok_or(Why::NotPng)?;
        let mut crc = flate2::Crc::new();
        crc.update(body);
        if crc.sum() != number(sum) {
            return Err(Why::NotPng);
        }
        let (kind, data) = body.split_at(4);
        match (kind, size) {
            (b"IHDR", None) if length == 13 => size = Some((number(&data[..4]), number(&data[4..8]))),
            (b"IHDR", _) | (_, None) => return Err(Why::NotPng),
            (b"acTL" | b"fcTL" | b"fdAT", _) => return Err(Why::Animated),
            (b"IDAT", _) => drawn |= length > 0,
            (b"IEND", Some(size)) if drawn && length == 0 && after.is_empty() => return Ok(size),
            (b"IEND", _) => return Err(Why::NotPng),
            _ => {}
        }
        rest = after;
    }
}

/// The size of the picture in `bytes`, if it may be shown as `kind`.
pub fn check(bytes: &[u8], kind: PictureKind) -> Result<(u32, u32), Why> {
    let Limits { bytes: most_bytes, least, most } = limits(kind);
    if bytes.len() as u64 > most_bytes {
        return Err(Why::Bytes);
    }
    let (w, h) = png(bytes)?;
    // Either way up.
    let within = |w: u32, h: u32| w >= least.0 && h >= least.1 && w <= most.0 && h <= most.1;
    let fits = within(w, h) || (kind == PictureKind::Screenshot && within(h, w));
    if fits { Ok((w, h)) } else { Err(Why::Pixels(w, h)) }
}

/// One picture's place in a package.
#[derive(Clone)]
pub struct PictureFile {
    package: PathBuf,
    /// A linked plugin's: the package is the person's own folder.
    linked: bool,
    kind: PictureKind,
    never: Option<Arc<DataFolder>>,
}

impl PictureFile {
    /// The file as it is now. `None`: there is none.
    fn open(&self) -> Option<Result<(File, Mark), Why>> {
        let root = package_root(&self.package, self.linked, self.never.as_deref())?;
        let name = RelPath::parse(file_name(self.kind)).expect("a plain name");
        let opened = match root.open_at(&name, libc::O_RDONLY | libc::O_NONBLOCK) {
            Ok(opened) => opened,
            Err(Refusal::NotFound) => return None,
            Err(_) => return Some(Err(Why::NoFile)),
        };
        // What was opened is somewhere else in the package: the name is a link.
        let itself = opened.real == name;
        let file = File::from(opened.fd);
        let regular = file.metadata().is_ok_and(|m| m.is_file());
        let mark = Mark::of(&file).ok().filter(|_| itself && regular);
        Some(mark.map(|mark| (file, mark)).ok_or(Why::NoFile))
    }

    fn read(&self, file: File, mark: &Mark) -> Result<(Vec<u8>, (u32, u32)), Why> {
        let most = limits(self.kind).bytes;
        if mark.size > most {
            return Err(Why::Bytes);
        }
        let mut bytes = Vec::with_capacity(mark.size as usize);
        // One more than it may have: a file that grew since is seen to be too large.
        file.take(most + 1).read_to_end(&mut bytes).map_err(|_| Why::NoFile)?;
        let size = check(&bytes, self.kind)?;
        Ok((bytes, size))
    }

    /// Its bytes, which are the very ones that were looked at. `None`: there is nothing to show.
    pub fn bytes(&self) -> Option<Vec<u8>> {
        let (file, mark) = self.open()?.ok()?;
        self.read(file, &mark).ok().map(|(bytes, _)| bytes)
    }
}

/// What was told of a picture, and of which file.
struct Told {
    package: PathBuf,
    /// `None`: a file that could not be opened.
    mark: Option<Mark>,
    of: Result<Picture, Why>,
}

pub struct Pictures {
    never: Option<Arc<DataFolder>>,
    note: Note,
    told: Mutex<HashMap<(PluginId, PictureKind), Told>>,
}

impl Pictures {
    pub fn over(data: &Path, bundled: &[PathBuf], clock: Arc<dyn Clock>) -> Pictures {
        Pictures {
            never: Some(Arc::new(DataFolder::open(data, bundled.to_vec()))),
            note: crate::state::adapter_note(data, clock),
            told: Mutex::default(),
        }
    }

    pub fn file(&self, package: PathBuf, linked: bool, kind: PictureKind) -> PictureFile {
        PictureFile { package, linked, kind, never: self.never.clone() }
    }

    /// The pictures of `plugin`, whose package is at `package` (`linked`: the person's own folder).
    pub fn of(&self, plugin: &PluginId, package: &Path, linked: bool) -> Option<agentloft_protocol::Pictures> {
        let [card, screenshot] =
            [PictureKind::Card, PictureKind::Screenshot].map(|kind| self.one(plugin, package, linked, kind));
        (card.is_some() || screenshot.is_some()).then_some(agentloft_protocol::Pictures { card, screenshot })
    }

    fn one(&self, plugin: &PluginId, package: &Path, linked: bool, kind: PictureKind) -> Option<Picture> {
        let key = (plugin.clone(), kind);
        let at = self.file(package.to_path_buf(), linked, kind);
        let Some(opened) = at.open() else {
            self.told.lock().expect("pictures").remove(&key);
            return None;
        };
        let mark = opened.as_ref().ok().map(|(_, mark)| mark.clone());
        if let Some(told) = self.told.lock().expect("pictures").get(&key)
            && told.package == package
            && told.mark == mark
        {
            return told.of.as_ref().ok().cloned();
        }
        let of = opened.and_then(|(file, mark)| at.read(file, &mark)).map(|(bytes, (width, height))| {
            let hash = Sha256::digest(&bytes);
            Picture { width, height, revision: hash[..8].iter().map(|b| format!("{b:02x}")).collect() }
        });
        if let Err(why) = &of {
            (self.note)(plugin, &why.line(kind));
        }
        let shown = of.as_ref().ok().cloned();
        self.told.lock().expect("pictures").insert(key, Told { package: package.to_path_buf(), mark, of });
        shown
    }
}

#[cfg(test)]
#[path = "pictures_tests.rs"]
mod tests;
