//! The monospace font families installed on this machine, read from the font files themselves: each file's family
//! name and the advance widths of a few Latin glyphs. Only the tables that needs are read (the font folders hold
//! hundreds of megabytes), the scan stops at a deadline, and what it finds is kept for the daemon's life. A call never
//! waits for a scan: it answers what has been found so far, and starts a scan on its own thread unless one is running
//! or one has looked everywhere.

use std::collections::BTreeSet;
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use ttf_parser::{Face, RawFaceTables, name_id};

/// How long one scan may take; what it found by then is kept, and the next call scans again.
const SCAN_LIMIT: Duration = Duration::from_secs(3);
/// How deep the scan goes below a font folder (`/System/Library/Fonts/Supplemental` is one level).
const MAX_DEPTH: usize = 4;
/// Bounds on what one file may make the scan read: faces in a collection, tables in a face, bytes in a table.
const MAX_FACES: u32 = 64;
const MAX_TABLES: u16 = 128;
const MAX_TABLE: u32 = 16 << 20;
/// A face is monospace when it has all of these and they are equally wide (an icon font has none of them).
const PROBE: [char; 6] = ['i', 'M', 'W', '0', '.', ' '];
/// The suffix of a Nerd Font whose letters are monospace but whose icons are not: prompts drawn with them misalign in
/// a terminal, and Nerd Fonts says Propo is not for terminals.
const PROPORTIONAL_ICONS: &str = "Propo";

/// What one scan found, and whether it looked everywhere before its deadline.
#[cfg(test)]
#[derive(Debug, PartialEq)]
pub(super) struct Scan {
    pub families: Vec<String>,
    pub complete: bool,
}

/// What the scans have found, whether one looked everywhere, and whether one is running.
#[derive(Debug, Default)]
pub(super) struct Kept {
    found: BTreeSet<String>,
    complete: bool,
    scanning: bool,
}

/// The families found so far, at once: never waiting for the folders to be read.
pub fn families() -> Vec<String> {
    static KEPT: LazyLock<Arc<Mutex<Kept>>> = LazyLock::new(Arc::default);
    answer(&KEPT, |found| {
        let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from);
        let started = Instant::now();
        let complete = scan_each(&folders(home.as_deref()), started + SCAN_LIMIT, found);
        eprintln!("agentloft: font scan done in {} ms", started.elapsed().as_millis());
        complete
    })
}

/// Starts the first scan at daemon start, so the first `system.fonts` finds the list there.
#[cfg_attr(test, allow(dead_code))]
pub fn warm() {
    let _ = families();
}

/// What `kept` holds now. Unless a scan is running or one looked everywhere, `scan` is started on its own thread: it
/// hands each family to its argument as it finds it (a call made meanwhile answers those) and says whether it looked
/// everywhere before its deadline; one cut short is tried again on the next call.
pub(super) fn answer(
    kept: &Arc<Mutex<Kept>>,
    scan: impl FnOnce(&mut dyn FnMut(String)) -> bool + Send + 'static,
) -> Vec<String> {
    let mut k = lock(kept);
    if !k.complete && !k.scanning {
        let shared = kept.clone();
        let run = move || {
            let complete = scan(&mut |family| {
                lock(&shared).found.insert(family);
            });
            let mut k = lock(&shared);
            k.complete = complete;
            k.scanning = false;
        };
        match std::thread::Builder::new().name("font scan".into()).spawn(run) {
            Ok(_) => k.scanning = true,
            Err(e) => eprintln!("agentloft: cannot start the font scan: {e}"),
        }
    }
    k.found.iter().cloned().collect()
}

fn lock(kept: &Mutex<Kept>) -> MutexGuard<'_, Kept> {
    kept.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The font folders of macOS and Linux, the person's own included.
fn folders(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> =
        ["/System/Library/Fonts", "/Library/Fonts", "/usr/share/fonts", "/usr/local/share/fonts"]
            .map(PathBuf::from)
            .into();
    if let Some(home) = home {
        dirs.extend(["Library/Fonts", ".local/share/fonts", ".fonts"].map(|d| home.join(d)));
    }
    dirs
}

/// The monospace families in the font files under `dirs`, sorted and each once. A folder or file that cannot be read
/// is skipped; past `deadline` the scan stops with what it has, not complete.
#[cfg(test)]
pub(super) fn scan(dirs: &[PathBuf], deadline: Instant) -> Scan {
    let mut found = BTreeSet::new();
    let complete = scan_each(dirs, deadline, &mut |f| {
        found.insert(f);
    });
    Scan { families: found.into_iter().collect(), complete }
}

/// Hands each monospace family under `dirs` to `found` (a family may come more than once), and answers whether the
/// scan looked everywhere before `deadline`.
fn scan_each(dirs: &[PathBuf], deadline: Instant, found: &mut dyn FnMut(String)) -> bool {
    for dir in dirs {
        walk(dir, 0, deadline, found);
    }
    let complete = Instant::now() < deadline;
    if !complete {
        eprintln!("agentloft: the font scan stopped at its time limit; the list may be short");
    }
    complete
}

fn walk(dir: &Path, depth: usize, deadline: Instant, found: &mut dyn FnMut(String)) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if Instant::now() >= deadline {
            return;
        }
        let path = entry.path();
        // A link to a folder is not followed (no loops); a link to a font file is read.
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            if depth < MAX_DEPTH {
                walk(&path, depth + 1, deadline, found);
            }
        } else if is_font(&path) {
            monospace_families(&path).unwrap_or_default().into_iter().for_each(&mut *found);
        }
    }
}

fn is_font(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase();
    matches!(ext.as_str(), "ttf" | "otf" | "ttc" | "otc")
}

/// The family of each monospace face in one font file (a collection has several faces).
fn monospace_families(path: &Path) -> Option<Vec<String>> {
    let file = File::open(path).ok()?;
    let header = read(&file, 0, 12)?;
    let faces: Vec<u64> = if &header[..4] == b"ttcf" {
        let n = be32(&header, 8)?.min(MAX_FACES);
        let offsets = read(&file, 12, n as usize * 4)?;
        (0..n as usize).filter_map(|i| be32(&offsets, i * 4).map(u64::from)).collect()
    } else {
        vec![0]
    };
    Some(faces.into_iter().filter_map(|at| face_family(&file, at)).collect())
}

/// The family of the face whose table directory starts at `at`, if the face is monospace.
fn face_family(file: &File, at: u64) -> Option<String> {
    let dir = read(file, at, 12)?;
    let count = be16(&dir, 4)?.min(MAX_TABLES);
    let records = read(file, at + 12, usize::from(count) * 16)?;
    let mut tables: [(&[u8; 4], Option<Vec<u8>>); 7] =
        [b"head", b"hhea", b"maxp", b"cmap", b"hmtx", b"name", b"post"].map(|t| (t, None));
    for r in records.as_chunks::<16>().0 {
        if let Some(slot) = tables.iter_mut().find(|(tag, _)| &r[..4] == tag.as_slice()) {
            let (offset, length) = (be32(r, 8)?, be32(r, 12)?);
            if length <= MAX_TABLE {
                slot.1 = read(file, u64::from(offset), length as usize);
            }
        }
    }
    let [head, hhea, maxp, cmap, hmtx, name, post] = tables.map(|(_, data)| data);
    let face = Face::from_raw_tables(RawFaceTables {
        head: head.as_deref()?,
        hhea: hhea.as_deref()?,
        maxp: maxp.as_deref()?,
        cmap: cmap.as_deref(),
        hmtx: hmtx.as_deref(),
        name: name.as_deref(),
        post: post.as_deref(),
        ..Default::default()
    })
    .ok()?;
    if !monospace(&face) {
        return None;
    }
    family(&face).filter(|f| !f.is_empty() && !f.starts_with('.') && !f.ends_with(PROPORTIONAL_ICONS))
}

/// Every probe glyph present, and all of them the same width.
fn monospace(face: &Face) -> bool {
    let mut widths = PROBE.iter().map(|&c| face.glyph_index(c).and_then(|g| face.glyph_hor_advance(g)));
    let Some(Some(first)) = widths.next() else { return false };
    first > 0 && widths.all(|w| w == Some(first))
}

/// The family name a browser matches: the typographic family when the font has one, else the family; in English
/// when the font says which language its names are in.
fn family(face: &Face) -> Option<String> {
    for id in [name_id::TYPOGRAPHIC_FAMILY, name_id::FAMILY] {
        let mut names: Vec<_> = face.names().into_iter().filter(|n| n.name_id == id).collect();
        names.sort_by_key(|n| match (n.platform_id, n.language_id) {
            (ttf_parser::PlatformId::Windows, 0x0409) => 0,
            (ttf_parser::PlatformId::Unicode, _) => 1,
            (ttf_parser::PlatformId::Macintosh, 0) => 2,
            _ => 3,
        });
        let text = names.iter().find_map(|n| {
            n.to_string().or_else(|| n.name.is_ascii().then(|| String::from_utf8_lossy(n.name).into_owned()))
        });
        if let Some(text) = text {
            return Some(text.trim().to_string());
        }
    }
    None
}

fn read(file: &File, at: u64, len: usize) -> Option<Vec<u8>> {
    let mut buf = vec![0; len];
    file.read_exact_at(&mut buf, at).ok()?;
    Some(buf)
}

fn be16(b: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes(b.get(at..at + 2)?.try_into().ok()?))
}

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

#[cfg(test)]
mod tests;
