//! The real pty, through `portable-pty`. Each program is a session leader (portable-pty calls `setsid`), so its
//! session is everything it started that did not start a session of its own: every job of a shell, each in a process
//! group of its own, and `nohup` jobs too. Closing the terminal ends the whole session.

use std::io::{self, Read, Write};
use std::os::fd::BorrowedFd;
#[cfg(target_os = "macos")]
use std::os::unix::ffi::OsStringExt;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};

use super::{Foreground, Kill, Killer, PtyBackend, PtyProcess, SpawnSpec, Waiter};

/// How long a process group gets after SIGHUP before SIGKILL.
const HANGUP_GRACE: Duration = Duration::from_millis(500);
/// How long a kill waits at most for the killed processes to be gone.
const KILL_WAIT: Duration = Duration::from_millis(500);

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

/// The person's login shell, as a shell tab starts it: the environment's SHELL, else the user database's.
pub fn login_shell(env: &[(String, String)]) -> String {
    let mut cmd = CommandBuilder::new_default_prog();
    cmd.env_clear();
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd.get_shell()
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
        // Never portable-pty's own writer: dropped, it types a newline and an end of file into the terminal, and a
        // program that still reads would take the person's unsent line as entered.
        let Some(fd) = self.master.as_raw_fd() else { return Box::new(Failed("the pty has no descriptor".into())) };
        // SAFETY: `fd` is the master's, which `self` keeps open past this call.
        match unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned() {
            Ok(own) => Box::new(std::fs::File::from(own)),
            Err(e) => Box::new(Failed(e.to_string())),
        }
    }

    fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        self.master.resize(pty_size(cols, rows)).map_err(other)
    }

    fn killer(&mut self) -> Killer {
        Arc::new(SessionKill(self.session))
    }

    fn pid(&self) -> Option<u32> {
        u32::try_from(self.session).ok()
    }

    fn tty_name(&self) -> Option<std::path::PathBuf> {
        self.master.tty_name()
    }

    fn foreground(&self) -> Option<Foreground> {
        let group = self.master.process_group_leader().filter(|&g| g > 0 && g != self.session)?;
        Some(Foreground { program: name_of(group) })
    }

    fn front_folder(&self) -> Option<PathBuf> {
        let group = self.master.process_group_leader().filter(|&g| g > 0);
        // The group's leader may have ended before the rest of it.
        group.and_then(folder_of).or_else(|| folder_of(self.session))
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

/// Kills a program's session: every process whose session id is the program's pid.
struct SessionKill(i32);

impl SessionKill {
    /// Whether the session may be signalled: once the program is reaped, a process with its pid is someone else's,
    /// and its session too. (While any process of the old session lives, the pid is not given out again.)
    fn ours(&self, leader_gone: bool) -> bool {
        // SAFETY: signal 0 checks for existence and sends nothing; EPERM means it exists but is not ours to signal.
        let exists =
            unsafe { libc::kill(self.0, 0) } == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
        !(leader_gone && exists)
    }
}

impl Kill for SessionKill {
    fn hangup(&self, leader_gone: bool) -> io::Result<()> {
        if self.ours(leader_gone) {
            signal_session(self.0, libc::SIGHUP);
        }
        Ok(())
    }

    fn finish(&self, leader_gone: bool) -> io::Result<()> {
        let deadline = Instant::now() + HANGUP_GRACE;
        while self.ours(leader_gone) && !members(self.0).is_empty() {
            if Instant::now() >= deadline {
                signal_session(self.0, libc::SIGKILL);
                // A signal is sent before it is acted on: wait (a little) until they are gone, so whoever waits for
                // this finds nothing left.
                let gone = Instant::now() + KILL_WAIT;
                while !members(self.0).is_empty() && Instant::now() < gone {
                    thread::sleep(Duration::from_millis(5));
                }
                return Ok(());
            }
            thread::sleep(Duration::from_millis(10));
        }
        Ok(())
    }
}

/// Ends a session this process did not start in this run (a program an earlier daemon left running): SIGHUP to
/// every process of the session `session` leads, then SIGKILL to what is left after `grace`. Answers whether
/// nothing of it is left. Never the daemon's own session, nor a session id that cannot be a program's.
pub fn kill_session(session: i32, grace: Duration) -> bool {
    // SAFETY: getsid(0) only reads this process's session id.
    if session <= 1 || session == unsafe { libc::getsid(0) } {
        return false;
    }
    signal_session(session, libc::SIGHUP);
    let deadline = Instant::now() + grace;
    while !members(session).is_empty() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    if !members(session).is_empty() {
        signal_session(session, libc::SIGKILL);
        let gone = Instant::now() + KILL_WAIT;
        while !members(session).is_empty() && Instant::now() < gone {
            thread::sleep(Duration::from_millis(5));
        }
    }
    members(session).is_empty()
}

fn signal_session(session: i32, signal: i32) {
    // The program's own group first, as a floor should listing the processes find nothing.
    // SAFETY: killpg and kill only send a signal; a group or process gone meanwhile answers ESRCH.
    unsafe { libc::killpg(session, signal) };
    for pid in members(session) {
        unsafe { libc::kill(pid, signal) };
    }
}

/// The processes whose session is `session` (the leader's pid), found by asking every process for its session id:
/// a process id that was reused belongs to another session, so it is never signalled. A process that has exited and
/// waits for its parent to collect it is not one of them: nothing of it runs, and no signal makes it go.
fn members(session: i32) -> Vec<i32> {
    all_pids()
        .into_iter()
        // SAFETY: getsid only reads a process's session id; a process that is gone answers -1.
        .filter(|&pid| pid > 0 && unsafe { libc::getsid(pid) } == session)
        .filter(|&pid| !exited(pid))
        .collect()
}

/// Whether `pid` has exited and is not collected yet. Linux still answers `getsid` for such a process; macOS does not.
#[cfg(target_os = "macos")]
fn exited(_pid: i32) -> bool {
    false
}

/// Whether `pid` has exited and is not collected yet: its state in `/proc/<pid>/stat`, the field after the command's
/// name (which may itself hold parentheses).
#[cfg(not(target_os = "macos"))]
fn exited(pid: i32) -> bool {
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { return false };
    stat.rsplit_once(')').is_some_and(|(_, rest)| rest.trim_start().starts_with(['Z', 'X']))
}

/// The name of the program `pid` runs.
#[cfg(target_os = "macos")]
fn name_of(pid: i32) -> Option<String> {
    let mut name = [0u8; 64];
    // SAFETY: proc_name writes at most the buffer's size and answers how many bytes it wrote.
    let n = unsafe { libc::proc_name(pid, name.as_mut_ptr().cast(), name.len() as u32) };
    let name = String::from_utf8_lossy(name.get(..usize::try_from(n).ok()?)?).into_owned();
    (!name.is_empty()).then_some(name)
}

/// The name of the program `pid` runs.
#[cfg(not(target_os = "macos"))]
fn name_of(pid: i32) -> Option<String> {
    let name = std::fs::read(format!("/proc/{pid}/comm")).ok()?;
    let name = String::from_utf8_lossy(&name).trim_end().to_owned();
    (!name.is_empty()).then_some(name)
}

/// The folder `pid` works in.
#[cfg(target_os = "macos")]
fn folder_of(pid: i32) -> Option<PathBuf> {
    let mut paths = std::mem::MaybeUninit::<libc::proc_vnodepathinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
    // SAFETY: proc_pidinfo writes at most `size` bytes, the buffer's own, and answers how many it wrote.
    let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDVNODEPATHINFO, 0, paths.as_mut_ptr().cast(), size) };
    if n != size {
        return None;
    }
    // SAFETY: zeroed is a valid value of this plain data, and the call filled all of it.
    let paths = unsafe { paths.assume_init() };
    let bytes = paths.pvi_cdir.vip_path.as_flattened().iter().map(|&c| c as u8);
    let path: Vec<u8> = bytes.take_while(|&b| b != 0).collect();
    (!path.is_empty()).then(|| PathBuf::from(std::ffi::OsString::from_vec(path)))
}

/// The folder `pid` works in.
#[cfg(not(target_os = "macos"))]
fn folder_of(pid: i32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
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
