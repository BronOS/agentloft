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
//! has no subreaper: the shim remembers every process it sees below itself (each loop, at most a second apart, and
//! before it passes a signal on), and at the kill stops then kills the program's group, every process below itself and
//! every remembered one still alive, with what is below those. A process in a session of its own goes too while its
//! parent is there, or once a look has seen it; one made and orphaned between two looks (a daemon's `( cmd & )`, a
//! quick double fork) belongs to launchd, out of reach (`docs/backlog/macos-reaper-misses-a-quick-orphan.md`).

/// The tests' way to start a command in a session of its own: Linux has `setsid(1)`, macOS has none.
#[cfg(all(test, target_os = "linux"))]
macro_rules! setsid {
    () => {
        "setsid"
    };
}
#[cfg(all(test, target_os = "macos"))]
macro_rules! setsid {
    () => {
        r#"perl -MPOSIX -e "POSIX::setsid() or die; exec @ARGV""#
    };
}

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
    /// macOS: every process seen below the shim, with its start (a pid used again is another process), so one
    /// orphaned since (it belongs to launchd now) is still found at the kill.
    #[cfg(target_os = "macos")]
    seen: Vec<(libc::pid_t, Start)>,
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
        Ok(Shim {
            lifeline,
            signals: fds[0],
            program: child.id() as libc::pid_t,
            ended: None,
            deadline: None,
            #[cfg(target_os = "macos")]
            seen: Vec::new(),
        })
    }

    /// Waits for the program's end, a signal, the grace's end or the lifeline's; returns as the program ended.
    fn run(mut self) -> i32 {
        loop {
            self.reap();
            #[cfg(target_os = "macos")]
            self.remember();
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
                // What is below now is remembered before the signal may end its parents.
                #[cfg(target_os = "macos")]
                self.remember();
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
            // macOS has no subreaper: what left the group is found while its parents are still there, frozen first so
            // that none forks or is orphaned between the walk and the kill.
            #[cfg(target_os = "macos")]
            let tree = {
                self.seen.retain(|(pid, start)| started(*pid) == Some(*start));
                freeze_tree(self.program, self.seen.iter().map(|(pid, _)| *pid).collect())
            };
            #[cfg(not(target_os = "macos"))]
            let tree = children(std::process::id() as libc::pid_t);
            // macOS: a walk that found a live process is followed by another, until one finds none (a fork under way
            // at the stop finishes after it). On Linux the orphans come back to the shim, which `reap` counts.
            #[cfg(target_os = "macos")]
            let found_live = tree.iter().any(|pid| started(*pid).is_some());
            #[cfg(not(target_os = "macos"))]
            let found_live = false;
            // SAFETY: signals the program's group and the shim's tree, which are all the shim's to end.
            unsafe { libc::killpg(self.program, libc::SIGKILL) };
            for pid in tree {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
            let left = self.reap() || found_live;
            if !left || Instant::now() >= until {
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// macOS: records every process below the shim and below what it remembers, forgetting those that ended.
    #[cfg(target_os = "macos")]
    fn remember(&mut self) {
        self.seen.retain(|(pid, start)| started(*pid) == Some(*start));
        let mut todo: Vec<libc::pid_t> = self.seen.iter().map(|(pid, _)| *pid).collect();
        todo.push(std::process::id() as libc::pid_t);
        while let Some(parent) = todo.pop() {
            for pid in children(parent) {
                if self.seen.iter().any(|(p, _)| *p == pid) {
                    continue;
                }
                if let Some(start) = started(pid) {
                    self.seen.push((pid, start));
                    todo.push(pid);
                }
            }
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

/// The processes whose parent is `parent`.
#[cfg(target_os = "macos")]
fn children(parent: libc::pid_t) -> Vec<libc::pid_t> {
    let mut len = 256;
    loop {
        let mut pids = vec![0 as libc::pid_t; len];
        let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as c_int;
        // SAFETY: fills at most `bytes` of the buffer; unlike `proc_listpids` it answers a count of pids, not bytes.
        let n = unsafe { libc::proc_listchildpids(parent, pids.as_mut_ptr().cast(), bytes) };
        // A full buffer may have left some out (the call says nothing of it): ask again with more room.
        if n.max(0) as usize >= len && len < 1 << 16 {
            len *= 4;
            continue;
        }
        pids.truncate(n.max(0) as usize);
        pids.retain(|p| *p > 0);
        return pids;
    }
}

/// When a process started, which tells a pid used again from the process once seen under it.
#[cfg(target_os = "macos")]
type Start = (u64, u64);

#[cfg(target_os = "macos")]
fn started(pid: libc::pid_t) -> Option<Start> {
    // SAFETY: `info` is written by proc_pidinfo, which answers how many bytes it wrote.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as c_int;
    let n = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size)
    };
    // A zombie has ended: only its parent's wait is left.
    const SZOMB: u32 = 5;
    (n == size && info.pbi_status != SZOMB).then_some((info.pbi_start_tvsec, info.pbi_start_tvusec))
}

/// Every process below the shim and below `orphans` (remembered ones launchd holds now), each stopped (SIGSTOP) as it
/// is found, walked again until a walk finds none new: a stopped process neither forks nor exits, so what is returned
/// is the whole tree as it stands. The program's group is stopped first, in one call.
#[cfg(target_os = "macos")]
fn freeze_tree(program: libc::pid_t, orphans: Vec<libc::pid_t>) -> Vec<libc::pid_t> {
    // SAFETY: signals the program's group and processes once below the shim (their start checked), the shim's to end.
    unsafe { libc::killpg(program, libc::SIGSTOP) };
    for pid in &orphans {
        unsafe { libc::kill(*pid, libc::SIGSTOP) };
    }
    let shim = std::process::id() as libc::pid_t;
    let mut found: std::collections::HashSet<libc::pid_t> = orphans.iter().copied().collect();
    for _ in 0..64 {
        let mut new = false;
        let mut walked = std::collections::HashSet::new();
        let mut todo = vec![shim];
        todo.extend(&orphans);
        while let Some(parent) = todo.pop() {
            if !walked.insert(parent) {
                continue;
            }
            for pid in children(parent) {
                if found.insert(pid) {
                    // SAFETY: a process below the shim, the shim's to end.
                    unsafe { libc::kill(pid, libc::SIGSTOP) };
                    new = true;
                }
                todo.push(pid);
            }
        }
        if !new {
            break;
        }
    }
    found.into_iter().collect()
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
