//! The real pty, through `portable-pty`. Each program is a session leader (portable-pty calls `setsid`), so its
//! session is everything it started that did not start a session of its own: every job of a shell, each in a process
//! group of its own, and `nohup` jobs too. Closing the terminal ends the whole session.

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
        Ok(Box::new(NativeProcess { master: pair.master, child: Some(child), session: pid as i32 }))
    }
}

struct NativeProcess {
    master: Box<dyn MasterPty + Send>,
    child: Option<Box<dyn Child + Send + Sync>>,
    /// The program's pid, which is its session's id.
    session: i32,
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
        let session = self.session;
        Arc::new(move || kill_session(session))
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

/// SIGHUP to every process of the session, then SIGKILL to what is left after a grace period.
fn kill_session(session: i32) -> io::Result<()> {
    signal_session(session, libc::SIGHUP);
    let deadline = Instant::now() + HANGUP_GRACE;
    while !members(session).is_empty() {
        if Instant::now() >= deadline {
            signal_session(session, libc::SIGKILL);
            return Ok(());
        }
        thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

fn signal_session(session: i32, signal: i32) {
    for pid in members(session) {
        // SAFETY: kill only sends a signal. A process that is gone meanwhile answers ESRCH, which is what we want.
        unsafe { libc::kill(pid, signal) };
    }
}

/// The processes whose session is `session` (the leader's pid), found by asking every process for its session id:
/// a process id that was reused belongs to another session, so it is never signalled.
fn members(session: i32) -> Vec<i32> {
    all_pids()
        .into_iter()
        // SAFETY: getsid only reads a process's session id; a process that is gone answers -1.
        .filter(|&pid| pid > 0 && unsafe { libc::getsid(pid) } == session)
        .collect()
}

#[cfg(target_os = "macos")]
fn all_pids() -> Vec<i32> {
    // SAFETY: with a null buffer proc_listallpids answers how many processes there are; then it fills at most the
    // buffer's size in bytes and answers how many it wrote.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    let mut pids = vec![0i32; count.max(0) as usize + 64];
    let bytes = (pids.len() * std::mem::size_of::<i32>()) as libc::c_int;
    let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    pids.truncate(n.max(0) as usize);
    pids
}

#[cfg(not(target_os = "macos"))]
fn all_pids() -> Vec<i32> {
    let Ok(dir) = std::fs::read_dir("/proc") else { return Vec::new() };
    dir.filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok()).collect()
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
