//! The terminal: raw mode (restored on every way out) and a read that waits at most a given time.

use std::sync::Mutex;
use std::time::Duration;

static SAVED: Mutex<Option<libc::termios>> = Mutex::new(None);

/// Puts stdin's terminal in raw mode, keeping output processing (a `\n` still moves to the line's start). Nothing
/// when stdin is not a terminal.
pub fn raw() {
    // SAFETY: plain termios calls on fd 0 with a zeroed struct the call fills.
    unsafe {
        if libc::isatty(0) != 1 {
            return;
        }
        let mut t: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(0, &mut t) != 0 {
            return;
        }
        *SAVED.lock().unwrap_or_else(|e| e.into_inner()) = Some(t);
        t.c_lflag &= !(libc::ICANON | libc::ECHO | libc::ISIG | libc::IEXTEN);
        t.c_iflag &= !(libc::ICRNL | libc::INLCR | libc::IXON | libc::ISTRIP | libc::BRKINT);
        t.c_cc[libc::VMIN] = 1;
        t.c_cc[libc::VTIME] = 0;
        libc::tcsetattr(0, libc::TCSANOW, &t);
    }
}

pub fn restore() {
    if let Some(t) = SAVED.lock().unwrap_or_else(|e| e.into_inner()).take() {
        // SAFETY: the struct tcgetattr filled.
        unsafe { libc::tcsetattr(0, libc::TCSANOW, &t) };
    }
}

pub enum Read {
    Bytes(usize),
    Timeout,
    /// End of input, or the terminal is gone.
    Closed,
}

pub fn read(buf: &mut [u8], wait: Duration) -> Read {
    let ms = wait.as_millis().min(i32::MAX as u128) as i32;
    let mut fds = libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 };
    // SAFETY: one pollfd for fd 0, then a read into a buffer of the given length.
    unsafe {
        let n = libc::poll(&mut fds, 1, ms);
        if n == 0 {
            return Read::Timeout;
        }
        if n < 0 {
            return if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                Read::Timeout
            } else {
                Read::Closed
            };
        }
        let r = libc::read(0, buf.as_mut_ptr().cast(), buf.len());
        if r > 0 {
            Read::Bytes(r as usize)
        } else if r < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
            Read::Timeout
        } else {
            Read::Closed
        }
    }
}
