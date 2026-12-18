//! The fence on Linux: the kernel resolves beneath the root (`openat2`, Linux 5.6), following links that stay
//! beneath it and failing with `EXDEV` on every way out, absolute link targets included. `libc` has the call's number,
//! not a wrapper, so it is a raw system call with the kernel's `struct open_how`.

use std::ffi::CStr;
use std::io;
use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd};

use libc::c_int;

use super::Refusal;

/// The kernel's `struct open_how` (`libc`'s is non-exhaustive, so it cannot be built here).
#[repr(C)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}

fn openat2(dir: BorrowedFd, path: &CStr, flags: c_int) -> io::Result<OwnedFd> {
    let how = OpenHow { flags: flags as u64, mode: 0, resolve: libc::RESOLVE_BENEATH | libc::RESOLVE_NO_MAGICLINKS };
    // SAFETY: `how` and `path` outlive the call, and the size passed is `how`'s, laid out as the kernel's.
    let fd = unsafe {
        libc::syscall(libc::SYS_openat2, dir.as_raw_fd(), path.as_ptr(), &how as *const OpenHow, size_of::<OpenHow>())
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: just opened, owned by nobody else.
    Ok(unsafe { OwnedFd::from_raw_fd(fd as c_int) })
}

/// Opens `path` beneath `dir`. `EAGAIN` (a rename raced a lookup) and `EINTR` are retried.
pub(super) fn open_beneath(dir: BorrowedFd, path: &CStr, flags: c_int) -> Result<Option<OwnedFd>, Refusal> {
    for _ in 0..64 {
        match openat2(dir, path, flags) {
            Ok(fd) => return Ok(Some(fd)),
            Err(e) if matches!(e.raw_os_error(), Some(libc::EAGAIN) | Some(libc::EINTR)) => continue,
            Err(e) => return Err(Refusal::from_io(&e)),
        }
    }
    // Every try raced a rename somewhere on the system (the kernel retries a `..` beneath a folder only that way):
    // the caller asks the walk, which does not depend on renames elsewhere.
    Ok(None)
}

/// Whether this kernel can open beneath a folder: an old kernel answers `ENOSYS`, a seccomp filter (a container, a
/// sandboxed package) `ENOSYS` or `EPERM`. Either way the plugin has no `ctx.files` here (fails closed).
pub(super) fn probe(dir: BorrowedFd) -> Result<(), Refusal> {
    match openat2(dir, c".", libc::O_DIRECTORY | libc::O_RDONLY | libc::O_CLOEXEC) {
        Ok(_) => Ok(()),
        Err(e) if matches!(e.raw_os_error(), Some(libc::ENOSYS) | Some(libc::EPERM)) => Err(Refusal::Platform),
        Err(_) => Err(Refusal::Failed),
    }
}
