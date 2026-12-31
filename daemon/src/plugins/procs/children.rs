//! A plugin's running programs: each under the reaper shim, with the daemon's lifeline as its fd 3, counted against
//! the caps, signalled by the shim (USR1 for KILL), and its end awaited on a thread of its own.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use agentloft_protocol::{ChildId, ErrorCode, KillSignal, PluginId, WireError};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::unix::pipe;
use tokio::sync::watch;

use crate::plugins::ports::HostKey;
use crate::plugins::supervisor::Exit;

/// Live programs a host may have.
pub const LIVE_PER_HOST: usize = 16;
/// Live programs a plugin may have, all its hosts together.
pub const LIVE_PER_PLUGIN: usize = 64;
/// Starts a plugin may make in a minute: against one that starts programs without end. A run of an agent takes several, since
/// its adapter is asked each time whether the person is signed in (ADR 0082): five for Codex.
pub const SPAWNS_PER_MINUTE: usize = 300;
/// `exec`'s output per stream, by default and at most.
pub const EXEC_MAX: usize = 1 << 20;

const MINUTE: Duration = Duration::from_secs(60);

/// What to run: a program already resolved on the fixed PATH, in a folder already checked, with the child's whole
/// environment.
#[derive(Debug, Clone)]
pub struct Program {
    pub path: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(OsString, OsString)>,
    /// Whether it gets a stdin pipe (else /dev/null).
    pub stdin: bool,
}

/// How the shim is started: the daemon's own binary with `--reap`, or a test binary's entry.
#[derive(Debug, Clone)]
pub struct Shim {
    pub exe: PathBuf,
    /// Before the lifeline's descriptor and `--`.
    pub args: Vec<String>,
    /// Added to the program's environment (a test's entry point).
    pub env: Vec<(OsString, OsString)>,
}

impl Shim {
    /// The daemon itself, in its `--reap` mode.
    pub fn daemon() -> std::io::Result<Shim> {
        Ok(Shim { exe: std::env::current_exe()?, args: vec!["--reap".into()], env: Vec::new() })
    }
}

/// A started program's pipes and end.
pub struct Started {
    pub child: ChildId,
    pub pid: u32,
    pub stdin: Option<pipe::Sender>,
    pub stdout: pipe::Receiver,
    pub stderr: pipe::Receiver,
    /// `Some` once it ended.
    pub exit: watch::Receiver<Option<Exit>>,
}

struct Live {
    key: HostKey,
    shim: i32,
    exit: watch::Receiver<Option<Exit>>,
}

#[derive(Default)]
struct Table {
    live: HashMap<u32, Live>,
    /// Places taken by starts still under way (counted against the caps with the live ones).
    starting: HashMap<u32, HostKey>,
    next: u32,
    starts: HashMap<PluginId, VecDeque<tokio::time::Instant>>,
}

/// Every plugin's programs.
pub struct Children {
    shim: Shim,
    /// The read end every shim gets as fd 3, and the write end held until the daemon ends: then every tree dies.
    lifeline: (OwnedFd, OwnedFd),
    table: Mutex<Table>,
}

fn limited(what: &str) -> WireError {
    WireError::new(ErrorCode::Limited, what.to_string())
}

pub(super) fn cloexec_pipe() -> std::io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0; 2];
    // SAFETY: pipe fills both descriptors, which are owned from here on; close-on-exec is set before any fork of
    // ours could see them (Linux at once; macOS has no pipe2, so right after).
    #[cfg(target_os = "linux")]
    let r = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) };
    #[cfg(not(target_os = "linux"))]
    let r = unsafe {
        let r = libc::pipe(fds.as_mut_ptr());
        if r == 0 {
            libc::fcntl(fds[0], libc::F_SETFD, libc::FD_CLOEXEC);
            libc::fcntl(fds[1], libc::F_SETFD, libc::FD_CLOEXEC);
        }
        r
    };
    if r != 0 {
        return Err(std::io::Error::last_os_error());
    }
    use std::os::fd::FromRawFd;
    // SAFETY: fresh descriptors from pipe2.
    Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

impl Children {
    pub fn new(shim: Shim) -> std::io::Result<Children> {
        Ok(Children { shim, lifeline: cloexec_pipe()?, table: Mutex::default() })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Table> {
        self.table.lock().expect("children lock")
    }

    /// Live programs of `key`'s host.
    pub fn live(&self, key: &HostKey) -> usize {
        self.lock().live.values().filter(|l| &l.key == key && l.exit.borrow().is_none()).count()
    }

    /// Starts `program` for `key`'s host, within the caps.
    pub fn spawn(&self, key: &HostKey, program: &Program) -> Result<Started, WireError> {
        self.spawn_with(key, program, |_| Ok(program.env.clone()))
    }

    /// As [`Children::spawn`], the environment made once the program's id is known (its token names it).
    pub fn spawn_with(
        &self,
        key: &HostKey,
        program: &Program,
        env_for: impl FnOnce(ChildId) -> Result<Vec<(OsString, OsString)>, WireError>,
    ) -> Result<Started, WireError> {
        let mut table = self.lock();
        table.live.retain(|_, l| l.exit.borrow().is_none());
        let keys = || table.live.values().map(|l| &l.key).chain(table.starting.values());
        let of_host = keys().filter(|k| *k == key).count();
        let of_plugin = keys().filter(|k| k.plugin == key.plugin).count();
        if of_host >= LIVE_PER_HOST {
            return Err(limited(&format!("at most {LIVE_PER_HOST} programs at once")));
        }
        if of_plugin >= LIVE_PER_PLUGIN {
            return Err(limited(&format!("at most {LIVE_PER_PLUGIN} programs of a plugin at once")));
        }
        let now = tokio::time::Instant::now();
        let starts = table.starts.entry(key.plugin.clone()).or_default();
        while starts.front().is_some_and(|t| now.duration_since(*t) >= MINUTE) {
            starts.pop_front();
        }
        if starts.len() >= SPAWNS_PER_MINUTE {
            let wait = MINUTE.saturating_sub(now.duration_since(*starts.front().expect("full")));
            let mut e = limited(&format!("at most {SPAWNS_PER_MINUTE} starts a minute"));
            e.retry_ms = Some(u32::try_from(wait.as_millis()).unwrap_or(u32::MAX).max(1));
            return Err(e);
        }
        starts.push_back(now);
        table.next = table.next.wrapping_add(1).max(1);
        let child = ChildId(table.next);
        table.starting.insert(child.0, key.clone());
        drop(table);
        // Its place goes back unless it ends up live.
        let _place = Place { children: self, child };
        let env = env_for(child)?;

        let failed = |e: std::io::Error| WireError::new(ErrorCode::Failed, format!("the program did not start: {e}"));
        let lifeline = self.lifeline.0.as_raw_fd();
        let mut cmd = Command::new(&self.shim.exe);
        cmd.args(&self.shim.args)
            .arg("3")
            .arg("--")
            .arg(&program.path)
            .args(&program.args)
            .env_clear()
            .envs(env)
            .envs(self.shim.env.iter().cloned())
            .current_dir(&program.cwd)
            .stdin(if program.stdin { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        // SAFETY: only dup2 or fcntl between fork and exec.
        unsafe {
            cmd.pre_exec(move || super::lifeline_at_3(lifeline));
        }
        let mut shim = cmd.spawn().map_err(failed)?;
        let pid = shim.id();
        let (stdin, stdout, stderr) = (shim.stdin.take(), shim.stdout.take(), shim.stderr.take());
        let (Some(stdout), Some(stderr)) = (stdout, stderr) else { unreachable!("both are piped") };
        let exit = watch::channel(None).0;
        let ended = exit.subscribe();
        std::thread::Builder::new()
            .name("plugin-child".into())
            .spawn(move || {
                let got = shim.wait().ok().map_or(Exit::default(), |s| Exit { code: s.code(), signal: s.signal() });
                exit.send_replace(Some(got));
            })
            .map_err(failed)?;
        let pipes = (|| -> std::io::Result<_> {
            let stdin = stdin.map(|s| pipe::Sender::from_owned_fd(OwnedFd::from(s))).transpose()?;
            let stdout = pipe::Receiver::from_owned_fd(OwnedFd::from(stdout))?;
            let stderr = pipe::Receiver::from_owned_fd(OwnedFd::from(stderr))?;
            Ok((stdin, stdout, stderr))
        })();
        let mut table = self.lock();
        table.starting.remove(&child.0);
        table.live.insert(child.0, Live { key: key.clone(), shim: pid as i32, exit: ended.clone() });
        drop(table);
        let (stdin, stdout, stderr) = pipes.map_err(|e| {
            let _ = self.kill(key, child, KillSignal::Kill);
            failed(e)
        })?;
        Ok(Started { child, pid, stdin, stdout, stderr, exit: ended })
    }

    /// Signals one of `key`'s programs (its whole tree, through the shim).
    pub fn kill(&self, key: &HostKey, child: ChildId, signal: KillSignal) -> Result<(), WireError> {
        let table = self.lock();
        let live = table
            .live
            .get(&child.0)
            .filter(|l| &l.key == key && l.exit.borrow().is_none())
            .ok_or_else(|| WireError::new(ErrorCode::Refused, "no such program running"))?;
        let sig = match signal {
            KillSignal::Term => libc::SIGTERM,
            KillSignal::Int => libc::SIGINT,
            KillSignal::Hup => libc::SIGHUP,
            KillSignal::Kill => libc::SIGUSR1,
        };
        // SAFETY: the shim is unreaped while its exit is unset (its thread sets it after the wait), so the pid is
        // still the shim's.
        unsafe { libc::kill(live.shim, sig) };
        Ok(())
    }

    /// Kills every program of `key`'s host (it ended or was stopped).
    pub fn kill_all(&self, key: &HostKey) {
        let table = self.lock();
        for live in table.live.values().filter(|l| &l.key == key && l.exit.borrow().is_none()) {
            // SAFETY: as in kill.
            unsafe { libc::kill(live.shim, libc::SIGUSR1) };
        }
    }

    /// Runs `program` to its end with `input` on its stdin, keeping at most `max` bytes of each output stream (the
    /// rest is read and dropped, so the program is never blocked on a full pipe).
    pub async fn exec(
        &self,
        key: &HostKey,
        program: &Program,
        input: Vec<u8>,
        max: usize,
    ) -> Result<Output, WireError> {
        self.exec_with(key, program, input, max, |_| Ok(program.env.clone())).await
    }

    /// As [`Children::exec`], the environment made once the program's id is known.
    pub async fn exec_with(
        &self,
        key: &HostKey,
        program: &Program,
        input: Vec<u8>,
        max: usize,
        env_for: impl FnOnce(ChildId) -> Result<Vec<(OsString, OsString)>, WireError>,
    ) -> Result<Output, WireError> {
        let mut program = program.clone();
        program.stdin = !input.is_empty();
        let started = self.spawn_with(key, &program, env_for)?;
        let Started { child, stdin, stdout, stderr, mut exit, .. } = started;
        // A caller that gives up (its deadline, its connection) drops this future: the program's tree dies with it.
        let mut on_drop = KillOnDrop { children: self, key, child, armed: true };
        let feed = async move {
            if let Some(mut stdin) = stdin {
                let _ = stdin.write_all(&input).await;
            }
        };
        let max = max.min(EXEC_MAX);
        let ((), (out, cut_out), (err, cut_err)) = tokio::join!(feed, capped(stdout, max), capped(stderr, max));
        let ended = exit.wait_for(Option::is_some).await.ok().and_then(|e| *e).unwrap_or_default();
        on_drop.armed = false;
        Ok(Output { exit: ended, stdout: out, stderr: err, truncated: cut_out || cut_err })
    }
}

/// A start's place in the caps, given back when the start fails.
struct Place<'a> {
    children: &'a Children,
    child: ChildId,
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        self.children.lock().starting.remove(&self.child.0);
    }
}

/// Kills a program whose `exec` was given up before its end.
struct KillOnDrop<'a> {
    children: &'a Children,
    key: &'a HostKey,
    child: ChildId,
    armed: bool,
}

impl Drop for KillOnDrop<'_> {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.children.kill(self.key, self.child, KillSignal::Kill);
        }
    }
}

/// What `exec` gives back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Output {
    pub exit: Exit,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub truncated: bool,
}

/// Reads to the end, keeping at most `max` bytes; true when some were dropped.
async fn capped(mut from: impl AsyncRead + Unpin, max: usize) -> (Vec<u8>, bool) {
    let mut kept = Vec::new();
    let mut cut = false;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match from.read(&mut buf).await {
            Ok(0) | Err(_) => return (kept, cut),
            Ok(n) => {
                let room = max - kept.len();
                kept.extend_from_slice(&buf[..n.min(room)]);
                cut |= n > room;
            }
        }
    }
}

#[cfg(test)]
mod tests;
