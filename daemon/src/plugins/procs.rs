//! A plugin's child processes (ADR 0026 "Processes"; ADR 0024 for the child token).
//!
//! Every child runs under the reaper shim: the daemon's own binary in its hidden `--reap` mode, which starts the
//! program and outlives it only to clean up. The daemon is never a subreaper itself (its terminals' orphans would come
//! to it and stay as zombies, and it could not tell whose they were); the shim is, for its own tree only:
//! - it starts the program in a process group of its own and passes INT, TERM and HUP on to that group;
//! - after a TERM, the program has [`GRACE`]; then everything left of the tree is killed;
//! - USR1 is the daemon's KILL (the shim cannot catch a real one, and its program would outlive it): the tree is
//!   killed at once;
//! - when the daemon's lifeline (a pipe the daemon holds the other end of) closes, the tree is killed at once, so a
//!   daemon that died leaves no language server behind;
//! - when the program exits, whatever it left (a job that started a session of its own, a double fork) is killed;
//! - it exits as the program did: the same code, or the same signal.
//!
//! On Linux every orphan of the tree comes back to the shim (`PR_SET_CHILD_SUBREAPER`), so nothing escapes it. macOS
//! has no subreaper: the shim kills the program's group and its own children, the same limit terminals have there.

pub mod children;
pub mod env;

use std::ffi::c_int;
use std::os::fd::RawFd;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

/// How long a program has after a TERM before the tree is killed.
pub const GRACE: Duration = Duration::from_secs(2);
/// The longest the shim keeps killing a tree that keeps forking.
const KILL_FOR: Duration = Duration::from_secs(5);

/// The write end of the shim's signal pipe: a signal handler writes the signal's number into it.
static SIGNAL_PIPE: AtomicI32 = AtomicI32::new(-1);

extern "C" fn on_signal(sig: c_int) {
    let fd = SIGNAL_PIPE.load(Ordering::Relaxed);
    let byte = sig as u8;
    // SAFETY: write is async-signal-safe; a full pipe drops the byte, and the loop reaps on every wake anyway.
    unsafe { libc::write(fd, (&byte as *const u8).cast(), 1) };
}

/// `--reap <lifeline-fd> -- argv…` as `crate::reap_args` checked it: the lifeline pipe's descriptor and the program.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reap {
    pub lifeline: RawFd,
    pub argv: Vec<String>,
}

/// The shim's `main`, for `agentloft-daemon --reap` (`main.rs` calls it before any runtime starts).
/// Returns the code to exit with when the program's end cannot be repeated as it was (a signal the shim could not
/// raise on itself), or 2 for a bad call, 127 for a program that did not start.
pub fn reap_main(reap: Reap) -> i32 {
    let usage = |why: &str| {
        eprintln!(
            "agentloft-daemon --reap: {why} (it is the daemon's, for a plugin's child: --reap <fd> -- <program> …)"
        );
        2
    };
    let Reap { lifeline, argv } = reap;
    if argv.is_empty() {
        return usage("no program");
    }
    let argv = &argv[..];
    // SAFETY: isatty and fstat only read the descriptors' state.
    let on_tty = unsafe { libc::isatty(0) == 1 || libc::isatty(1) == 1 || libc::isatty(2) == 1 };
    if on_tty {
        return usage("not on a terminal");
    }
    if !is_pipe(lifeline) {
        return usage("the lifeline is not a pipe");
    }
    match Shim::start(lifeline, argv) {
        Ok(shim) => shim.run(),
        Err(e) => {
            eprintln!("agentloft-daemon --reap: {}: {e}", argv[0]);
            127
        }
    }
}

fn is_pipe(fd: c_int) -> bool {
    // SAFETY: fstat writes into the zeroed struct only.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    unsafe { libc::fstat(fd, &mut st) == 0 && (st.st_mode & libc::S_IFMT) == libc::S_IFIFO }
}

fn cloexec_nonblock(fd: c_int, nonblock: bool) {
    // SAFETY: fcntl on a descriptor this process owns.
    unsafe {
        libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
        if nonblock {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
        }
    }
}

/// How the program ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ended {
    Code(i32),
    Signal(c_int),
}

struct Shim {
    lifeline: c_int,
    signals: c_int,
    /// The program's pid, which is its process group's id too.
    program: libc::pid_t,
    ended: Option<Ended>,
    /// When the grace after a TERM runs out.
    deadline: Option<Instant>,
}

impl Shim {
    fn start(lifeline: c_int, argv: &[String]) -> std::io::Result<Shim> {
        let mut fds = [0 as c_int; 2];
        // SAFETY: pipe fills the two descriptors; they are this process's from then on.
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        cloexec_nonblock(fds[0], true);
        cloexec_nonblock(fds[1], true);
        cloexec_nonblock(lifeline, false);
        SIGNAL_PIPE.store(fds[1], Ordering::Relaxed);
        for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGUSR1, libc::SIGCHLD] {
            // SAFETY: a handler that only writes one byte to a pipe; SA_RESTART so reads and waits resume.
            unsafe {
                let mut action: libc::sigaction = std::mem::zeroed();
                action.sa_sigaction = on_signal as *const () as usize;
                action.sa_flags = libc::SA_RESTART | if sig == libc::SIGCHLD { libc::SA_NOCLDSTOP } else { 0 };
                libc::sigemptyset(&mut action.sa_mask);
                libc::sigaction(sig, &action, std::ptr::null_mut());
            }
        }
        #[cfg(target_os = "linux")]
        // SAFETY: marks this process as the reaper of its descendants' orphans; no memory is passed.
        unsafe {
            libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
        }
        use std::os::unix::process::CommandExt;
        let child = std::process::Command::new(&argv[0]).args(&argv[1..]).process_group(0).spawn()?;
        Ok(Shim { lifeline, signals: fds[0], program: child.id() as libc::pid_t, ended: None, deadline: None })
    }

    /// Waits for the program's end, a signal, the grace's end or the lifeline's; returns as the program ended.
    fn run(mut self) -> i32 {
        loop {
            self.reap();
            if self.ended.is_some() {
                // What the program left behind goes with it.
                self.kill_tree();
                return self.exit();
            }
            if self.deadline.is_some_and(|d| Instant::now() >= d) {
                self.kill_tree();
                continue;
            }
            let timeout = match self.deadline {
                Some(d) => d.saturating_duration_since(Instant::now()).as_millis().clamp(1, 1000) as c_int,
                None => 1000,
            };
            let mut fds = [
                libc::pollfd { fd: self.lifeline, events: libc::POLLIN, revents: 0 },
                libc::pollfd { fd: self.signals, events: libc::POLLIN, revents: 0 },
            ];
            // SAFETY: two valid pollfd entries.
            let n = unsafe { libc::poll(fds.as_mut_ptr(), 2, timeout) };
            if n <= 0 {
                continue;
            }
            if fds[1].revents != 0 {
                self.signals_arrived();
            }
            if fds[0].revents != 0 && self.lifeline_closed() {
                self.kill_tree();
            }
        }
    }

    fn signals_arrived(&mut self) {
        let mut buf = [0u8; 64];
        loop {
            // SAFETY: reads into a local buffer from the non-blocking signal pipe.
            let n = unsafe { libc::read(self.signals, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                return;
            }
            for &sig in &buf[..n as usize] {
                let sig = c_int::from(sig);
                if sig == libc::SIGCHLD {
                    continue;
                }
                if sig == libc::SIGUSR1 {
                    self.kill_tree();
                    continue;
                }
                // SAFETY: signals the program's own group (its pid is the group's id).
                unsafe { libc::killpg(self.program, sig) };
                if sig == libc::SIGTERM && self.deadline.is_none() {
                    self.deadline = Some(Instant::now() + GRACE);
                }
            }
        }
    }

    /// Whether the daemon's end of the lifeline is gone (EOF or an error); bytes on it are ignored.
    fn lifeline_closed(&self) -> bool {
        let mut buf = [0u8; 64];
        // SAFETY: reads into a local buffer; the lifeline is readable, so this does not block.
        let n = unsafe { libc::read(self.lifeline, buf.as_mut_ptr().cast(), buf.len()) };
        n <= 0
    }

    /// Reaps every child that has ended; records the program's end.
    fn reap(&mut self) -> bool {
        loop {
            let mut status: c_int = 0;
            // SAFETY: waitpid writes the status of one ended child of this process.
            let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
            if pid == 0 {
                return true;
            }
            if pid < 0 {
                return false;
            }
            if pid == self.program {
                self.ended = Some(if libc::WIFSIGNALED(status) {
                    Ended::Signal(libc::WTERMSIG(status))
                } else {
                    Ended::Code(libc::WEXITSTATUS(status))
                });
            }
        }
    }

    /// SIGKILL to the program's group and to every process left in the tree, until none is left (or a tree that keeps
    /// forking has had [`KILL_FOR`]).
    fn kill_tree(&mut self) {
        let until = Instant::now() + KILL_FOR;
        loop {
            // SAFETY: signals the program's group and this process's children, which are all the shim's to end.
            unsafe { libc::killpg(self.program, libc::SIGKILL) };
            for pid in children(std::process::id() as libc::pid_t) {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
            let left = self.reap();
            if !left || Instant::now() >= until {
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Ends the shim as the program ended.
    fn exit(&self) -> i32 {
        match self.ended {
            Some(Ended::Code(code)) => code,
            Some(Ended::Signal(sig)) => {
                // SAFETY: the default action for the program's signal, unblocked, then raised on the shim itself.
                unsafe {
                    libc::signal(sig, libc::SIG_DFL);
                    let mut set: libc::sigset_t = std::mem::zeroed();
                    libc::sigemptyset(&mut set);
                    libc::sigaddset(&mut set, sig);
                    libc::sigprocmask(libc::SIG_UNBLOCK, &set, std::ptr::null_mut());
                    libc::raise(sig);
                }
                128 + sig
            }
            None => 128 + libc::SIGKILL,
        }
    }
}

/// The processes whose parent is `parent`.
#[cfg(target_os = "linux")]
fn children(parent: libc::pid_t) -> Vec<libc::pid_t> {
    let Ok(dir) = std::fs::read_dir("/proc") else { return Vec::new() };
    dir.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<libc::pid_t>().ok())
        .filter(|pid| parent_of(*pid) == Some(parent))
        .collect()
}

/// A process's parent, from `/proc/<pid>/stat` (the field after the name, which is in parentheses and may hold
/// anything, so the last `)` is the boundary).
#[cfg(target_os = "linux")]
fn parent_of(pid: libc::pid_t) -> Option<libc::pid_t> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(1)?.parse().ok()
}

#[cfg(target_os = "macos")]
fn children(parent: libc::pid_t) -> Vec<libc::pid_t> {
    let mut pids = vec![0 as libc::pid_t; 1024];
    let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as c_int;
    // SAFETY: fills at most `bytes` of the buffer and answers how many bytes it wrote.
    let n = unsafe { libc::proc_listchildpids(parent, pids.as_mut_ptr().cast(), bytes) };
    pids.truncate((n.max(0) as usize) / std::mem::size_of::<libc::pid_t>());
    pids.retain(|p| *p > 0);
    pids
}

/// In the child before exec: the lifeline's read end as fd 3, kept across exec. `dup2` onto itself keeps the
/// close-on-exec flag, so a pipe that already is fd 3 has it cleared instead.
pub(crate) fn lifeline_at_3(fd: i32) -> std::io::Result<()> {
    // SAFETY: in the child between fork and exec; fcntl and dup2 are async-signal-safe.
    let r = if fd == 3 { unsafe { libc::fcntl(3, libc::F_SETFD, 0) } } else { unsafe { libc::dup2(fd, 3) } };
    if r < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
}

#[cfg(test)]
mod tests;
