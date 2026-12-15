//! The real pty, through `portable-pty`. Each program is a session leader (portable-pty calls `setsid`), so its
//! process group is everything it started that did not leave on its own, and closing the terminal ends all of it.

use std::io::{self, Read, Write};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};

use super::{Killer, PtyBackend, PtyProcess, SpawnSpec, Waiter};

/// How long a process group gets after SIGHUP before SIGKILL.
const HANGUP_GRACE: Duration = Duration::from_millis(500);

/// The system's ptys.
#[derive(Debug, Default, Clone, Copy)]
pub struct PortablePtyBackend;

impl PortablePtyBackend {
    pub fn new() -> Self {
        PortablePtyBackend
    }
}

impl PtyBackend for PortablePtyBackend {
    fn spawn(&self, spec: &SpawnSpec) -> io::Result<Box<dyn PtyProcess>> {
        let pair = native_pty_system().openpty(pty_size(spec.cols, spec.rows)).map_err(other)?;
        let mut cmd = match &spec.argv {
            Some(argv) if !argv.is_empty() => {
                let mut cmd = CommandBuilder::new(&argv[0]);
                cmd.args(&argv[1..]);
                cmd
            }
            Some(_) => return Err(io::Error::new(io::ErrorKind::InvalidInput, "an empty argv")),
            // The login shell (from the environment's SHELL, else the user database), started as a login shell.
            None => CommandBuilder::new_default_prog(),
        };
        cmd.env_clear();
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        cmd.cwd(&spec.cwd);
        let child = pair.slave.spawn_command(cmd).map_err(other)?;
        // The program holds the pty's other side now; keeping it open here would hide the program's end.
        drop(pair.slave);
        let pid = child.process_id().ok_or_else(|| io::Error::other("the program has no process id"))?;
        Ok(Box::new(NativeProcess { master: pair.master, child: Some(child), pgid: pid as i32 }))
    }
}

struct NativeProcess {
    master: Box<dyn MasterPty + Send>,
    child: Option<Box<dyn Child + Send + Sync>>,
    pgid: i32,
}

impl PtyProcess for NativeProcess {
    fn reader(&mut self) -> Box<dyn Read + Send> {
        match self.master.try_clone_reader() {
            Ok(reader) => reader,
            Err(e) => Box::new(Failed(e.to_string())),
        }
    }

    fn writer(&mut self) -> Box<dyn Write + Send> {
        match self.master.take_writer() {
            Ok(writer) => writer,
            Err(e) => Box::new(Failed(e.to_string())),
        }
    }

    fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        self.master.resize(pty_size(cols, rows)).map_err(other)
    }

    fn killer(&mut self) -> Killer {
        let pgid = self.pgid;
        Arc::new(move || kill_group(pgid))
    }

    fn waiter(&mut self) -> Waiter {
        let child = self.child.take();
        Box::new(move || {
            let mut child = child.ok_or_else(|| io::Error::other("the program's waiter was taken already"))?;
            let status = child.wait()?;
            Ok(if status.signal().is_some() { None } else { Some(status.exit_code() as i32) })
        })
    }
}

/// SIGHUP to the group, then SIGKILL to what is left after a grace period.
fn kill_group(pgid: i32) -> io::Result<()> {
    signal_group(pgid, libc::SIGHUP)?;
    let deadline = Instant::now() + HANGUP_GRACE;
    while group_alive(pgid) {
        if Instant::now() >= deadline {
            return signal_group(pgid, libc::SIGKILL);
        }
        thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

fn signal_group(pgid: i32, signal: i32) -> io::Result<()> {
    // SAFETY: killpg only sends a signal. A group that is gone answers ESRCH; on macOS, one whose members are all
    // zombies not reaped yet answers EPERM.
    if unsafe { libc::killpg(pgid, signal) } == 0 {
        return Ok(());
    }
    let e = io::Error::last_os_error();
    if matches!(e.raw_os_error(), Some(libc::ESRCH | libc::EPERM)) { Ok(()) } else { Err(e) }
}

/// Whether any process of the group is left (a zombie the reader has not reaped yet counts, until it is reaped).
fn group_alive(pgid: i32) -> bool {
    // SAFETY: signal 0 checks for existence and sends nothing.
    unsafe { libc::killpg(pgid, 0) == 0 }
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(1), cols: cols.max(1), pixel_width: 0, pixel_height: 0 }
}

fn other(e: impl std::fmt::Display) -> io::Error {
    io::Error::other(e.to_string())
}

/// A reader or writer the pty could not give: every call fails with why.
struct Failed(String);

impl Read for Failed {
    fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
        Err(io::Error::other(self.0.clone()))
    }
}

impl Write for Failed {
    fn write(&mut self, _: &[u8]) -> io::Result<usize> {
        Err(io::Error::other(self.0.clone()))
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests;
