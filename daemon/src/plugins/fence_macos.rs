//! The fence's own walk, used where the kernel cannot resolve beneath a folder (macOS). It also builds on Linux,
//! where the property test runs it beside the kernel's `openat2` on the same trees and compares the two.
//!
//! One name at a time from the root's descriptor, each opened with `O_NOFOLLOW`. A name that is a link is read with
//! `readlinkat` and its target resolved on the stack of folders the walk holds open, never by path: `..` pops the
//! stack and may not pop the root, an absolute target is outside. A name swapped for a link between two steps fails
//! its `O_NOFOLLOW` open, and the walk reads the link instead; one swapped back meanwhile is tried again.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};

use libc::c_int;

use super::{MAX_LINKS, Refusal, openat, readlinkat};

/// Whether a name whose `O_NOFOLLOW` open failed as a link's does (`ELOOP`; `ENOTDIR` when a folder was wanted) is
/// worth another try: `readlinkat` found no link, so the name changed in between (a folder now, or a link again
/// after two swaps). A plain file in the middle of a path also fails with `ENOTDIR`, and stays refused.
fn swapped_back(here: BorrowedFd, name: &std::ffi::OsStr, opened: &std::io::Error, last: bool) -> bool {
    match opened.raw_os_error() {
        Some(libc::ELOOP) => true,
        Some(libc::ENOTDIR) if !last => {
            let Ok(c) = std::ffi::CString::new(name.as_bytes()) else { return false };
            // SAFETY: a zeroed `stat` is a valid buffer for the call to fill.
            let mut st: libc::stat = unsafe { std::mem::zeroed() };
            // SAFETY: a valid descriptor, C string and buffer.
            let r = unsafe {
                libc::fstatat(std::os::fd::AsRawFd::as_raw_fd(&here), c.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW)
            };
            r == 0 && matches!(st.st_mode & libc::S_IFMT, libc::S_IFDIR | libc::S_IFLNK)
        }
        _ => false,
    }
}

/// Opens `rel` beneath `root` with `flags` for the last name; answers the descriptor and the names it really is at.
pub(super) fn open(root: BorrowedFd, rel: &[OsString], flags: c_int) -> Result<(OwnedFd, Vec<OsString>), Refusal> {
    let mut held: Vec<(OwnedFd, OsString)> = Vec::new();
    let mut queue: VecDeque<OsString> = rel.iter().cloned().collect();
    let mut links = 0;
    let mut swaps = 0;
    loop {
        let Some(name) = queue.pop_front() else {
            // Nothing left to resolve: the answer is the folder the walk stands in (the root for an empty path, or
            // where a link to `.` or `..` led).
            let here = held.last().map_or(root, |(fd, _)| fd.as_fd());
            let fd = openat(here, ".".as_ref(), flags | libc::O_NOFOLLOW, 0).map_err(|e| Refusal::from_io(&e))?;
            return Ok((fd, held.into_iter().map(|(_, n)| n).collect()));
        };
        match name.as_bytes() {
            b"" | b"." => continue,
            b".." => {
                if held.pop().is_none() {
                    return Err(Refusal::Outside);
                }
                continue;
            }
            _ => {}
        }
        let last = queue.is_empty();
        let here = held.last().map_or(root, |(fd, _)| fd.as_fd());
        let want = if last { flags } else { libc::O_DIRECTORY | libc::O_RDONLY | libc::O_CLOEXEC };
        match openat(here, &name, want | libc::O_NOFOLLOW, 0) {
            Ok(fd) if last => {
                let mut names: Vec<OsString> = held.into_iter().map(|(_, n)| n).collect();
                names.push(name);
                return Ok((fd, names));
            }
            Ok(fd) => held.push((fd, name)),
            Err(opened) => match readlinkat(here, &name) {
                Ok(target) => {
                    links += 1;
                    if links > MAX_LINKS {
                        return Err(Refusal::Loop);
                    }
                    let bytes = target.as_bytes();
                    if bytes.is_empty() {
                        return Err(Refusal::NotFound);
                    }
                    if bytes[0] == b'/' {
                        return Err(Refusal::Outside);
                    }
                    // An empty last part (a target ending in `/`) keeps the name before it from being the last, so
                    // it must be a folder, as the kernel requires.
                    for part in bytes.split(|&b| b == b'/').rev() {
                        queue.push_front(OsString::from_vec(part.to_vec()));
                    }
                }
                Err(read) if read.raw_os_error() == Some(libc::EINVAL) && swapped_back(here, &name, &opened, last) => {
                    // It was a link when opened (`O_NOFOLLOW` refuses one with `ELOOP`, or `ENOTDIR` beside
                    // `O_DIRECTORY`) and is not one now. Try the name again.
                    swaps += 1;
                    if swaps > MAX_LINKS {
                        return Err(Refusal::Loop);
                    }
                    queue.push_front(name);
                }
                Err(_) => return Err(Refusal::from_io(&opened)),
            },
        }
    }
}
