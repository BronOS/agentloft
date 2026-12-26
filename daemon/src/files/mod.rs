//! Files opened in a project's windows (ADRs 0055, 0056): which file a path names, and what the daemon says of it.
//! Every lookup goes through the fence, so nothing outside the project's folder is opened. Blocking: off the async
//! workers.

use std::fs::File;
use std::io::Read;
use std::os::fd::{AsFd, AsRawFd};
use std::path::Path;

use agentloft_protocol::{FileReadOnly, FileText, WireError};

use crate::plugins::fence::{Refusal, RelPath, Root};
use crate::plugins::files::{fstat, revision};
use crate::plugins::ports::{Fence, Granted};

mod text;

/// The largest text that is edited.
pub const EDIT_MAX: u64 = 5 << 20;
/// How much of a text is shown.
pub const TEXT_MAX: u64 = 16 << 20;
/// The largest file a view gets as bytes.
pub const BYTES_MAX: u64 = 64 << 20;
/// How often a file that changes while it is read is read again.
const TRIES: usize = 3;

/// A project's folder, opened for reading its files.
pub fn root(fence: &dyn Fence, folder: &Path) -> Result<Root, WireError> {
    fence.root(&Granted { path: folder.to_path_buf(), write: false, also: Vec::new() })
}

/// The path a pane keeps for the file `typed` names: beneath the root, links followed, as the disk spells it, so one
/// file has one path. `typed` is relative to `folder`, or absolute in it.
pub fn find(root: &Root, folder: &Path, typed: &str) -> Result<String, Refusal> {
    let rel = match Path::new(typed) {
        path if path.is_absolute() => {
            let rest = path.strip_prefix(folder).or_else(|_| path.strip_prefix(root.real()));
            RelPath::parse(rest.map_err(|_| Refusal::Outside)?.to_str().ok_or(Refusal::BadPath)?)?
        }
        _ => RelPath::parse(typed)?,
    };
    let opened = root.open_at(&rel, libc::O_RDONLY | libc::O_NONBLOCK)?;
    let real = root.spelled(&opened);
    regular(&File::from(opened.fd))?;
    let names: Option<Vec<&str>> = real.names().iter().map(|n| n.to_str()).collect();
    Ok(names.ok_or(Refusal::BadPath)?.join("/"))
}

/// Refuses all but a regular file (a folder, a pipe, a device).
fn regular(file: &File) -> Result<(), Refusal> {
    match file.metadata().map_err(|e| Refusal::from_io(&e))?.is_file() {
        true => Ok(()),
        false => Err(Refusal::NotFile),
    }
}

/// Opens the file at a pane's `path`, never waiting for a pipe.
pub fn open(root: &Root, path: &str) -> Result<File, Refusal> {
    let file = File::from(root.open_at(&RelPath::parse(path)?, libc::O_RDONLY | libc::O_NONBLOCK)?.fd);
    regular(&file)?;
    Ok(file)
}

/// A file at one moment. Taken before its bytes are read, so the bytes are never older than what it says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mark {
    pub size: u64,
    pub revision: String,
    id: (u64, u64),
    /// How many names it has.
    names: u64,
}

impl Mark {
    pub fn of(file: &File) -> Result<Mark, Refusal> {
        let st = fstat(file.as_fd())?;
        // The widths differ between systems.
        #[allow(clippy::unnecessary_cast)]
        let (id, names) = ((st.st_dev as u64, st.st_ino as u64), st.st_nlink as u64);
        Ok(Mark { size: st.st_size as u64, revision: revision(&st), id, names })
    }

    /// Whether what was read since this mark still is this file's: nothing changed, or it only grew. A log an agent
    /// writes grows all the time, and must open all the same.
    pub fn holds(&self, now: &Mark) -> bool {
        self.revision == now.revision || (self.id == now.id && now.size > self.size)
    }
}

/// What a file is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Look {
    pub mark: Mark,
    /// `None`: no text.
    pub text: Option<FileText>,
    /// How many bytes of the text are shown: all, or as many whole characters as fit [`TEXT_MAX`].
    pub shown: u64,
    pub read_only: Option<FileReadOnly>,
}

/// Looks at the file at a pane's `path`. Refused as [`Refusal::Stale`] when it changes each time it is read.
pub fn look(root: &Root, path: &str) -> Result<Look, Refusal> {
    for _ in 0..TRIES {
        let mut file = open(root, path)?;
        let mark = Mark::of(&file)?;
        let (text, shown) = read_text(&mut file, mark.size)?;
        if mark.holds(&Mark::of(&file)?) {
            let read_only = read_only(root, path, &mark, text.as_ref())?;
            return Ok(Look { mark, text, shown, read_only });
        }
    }
    Err(Refusal::Stale)
}

/// What the first `size` bytes are as text, read up to [`TEXT_MAX`], and how many of them are shown.
fn read_text(file: &mut File, size: u64) -> Result<(Option<FileText>, u64), Refusal> {
    let mut src = file.take(size.min(TEXT_MAX));
    let mut scan = text::Scan::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut read = 0;
    while !scan.is_binary() {
        match src.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                scan.feed(&buf[..n]);
                read += n as u64;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(Refusal::from_io(&e)),
        }
    }
    let (text, left_out) = scan.end(size > TEXT_MAX);
    Ok((text, read - left_out as u64))
}

/// Why the person cannot edit the file; the one that says most first.
fn read_only(root: &Root, path: &str, mark: &Mark, text: Option<&FileText>) -> Result<Option<FileReadOnly>, Refusal> {
    Ok(match text {
        None => Some(FileReadOnly::NotText),
        Some(t) if !t.utf8 => Some(FileReadOnly::NotUtf8),
        Some(_) if mark.size > EDIT_MAX => Some(FileReadOnly::TooBig),
        Some(_) if mark.names > 1 => Some(FileReadOnly::HardLinks),
        Some(_) if !may_change(root, path)? => Some(FileReadOnly::NoWrite),
        Some(_) => None,
    })
}

/// Whether the system lets this user write the file and put another in its folder, as a save does. Only told: a save
/// finds out for itself.
fn may_change(root: &Root, path: &str) -> Result<bool, Refusal> {
    let (folder, name) = root.parent(&RelPath::parse(path)?)?;
    let writable = |name: &std::ffi::OsStr| {
        let name =
            std::ffi::CString::new(std::os::unix::ffi::OsStrExt::as_bytes(name)).map_err(|_| Refusal::BadPath)?;
        // SAFETY: a valid descriptor and C string.
        Ok(unsafe { libc::faccessat(folder.fd.as_raw_fd(), name.as_ptr(), libc::W_OK, 0) } == 0)
    };
    Ok(writable(&name)? && writable(".".as_ref())?)
}

#[cfg(test)]
mod tests;
