//! The reaper shim, run for real: the test binary runs itself as the shim (`reap_entry`, which does nothing unless the
//! variable below names its arguments), the way the daemon will run its own binary with `--reap`.

use std::io::Read;
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use super::*;

/// Names the shim's arguments (JSON) for the child run of this test binary.
const ENTRY: &str = "AGENTLOFT_TEST_REAP_ARGS";
/// Every wait in these tests ends within this, so a red test fails in seconds rather than hanging.
const LIMIT: Duration = Duration::from_secs(20);

/// Not a test of its own: the shim's `main` when this binary is run as one.
#[test]
fn reap_entry() {
    let Ok(args) = std::env::var(ENTRY) else { return };
    // "argv": the shim's arguments are the harness's free arguments after its first `--` (how children.rs starts it).
    let args: Vec<String> = if args == "argv" {
        // SAFETY: the program's stdout came as fd 4 (the harness wrote its header to /dev/null): back to fd 1.
        unsafe {
            libc::dup2(4, 1);
            libc::close(4);
        }
        std::env::args().skip_while(|a| a != "--").skip(1).collect()
    } else {
        serde_json::from_str(&args).unwrap()
    };
    // The arguments after `--reap`, checked as main.rs checks them.
    let reap = crate::reap_args(&[vec!["--reap".to_string()], args].concat(), false, |_| true).unwrap().unwrap();
    std::process::exit(reap_main(reap));
}

/// A running shim, with the daemon's end of its lifeline.
struct Running {
    shim: Child,
    lifeline: Option<OwnedFd>,
    dir: tempfile::TempDir,
}

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.shim.kill();
        let _ = self.shim.wait();
    }
}

/// A pipe whose ends no other child inherits (tests run side by side, each starting processes): as the daemon makes
/// its lifelines.
fn pipe() -> (OwnedFd, OwnedFd) {
    children::cloexec_pipe().unwrap()
}

/// Starts the shim on `sh -c script`, in a fresh folder (the script's cwd, holding its pid files). The lifeline's
/// read end becomes the shim's fd 3, as the daemon will pass it.
fn shim(script: &str) -> Running {
    let dir = tempfile::tempdir().unwrap();
    let (read, write) = pipe();
    let args = serde_json::to_string(&["3", "--", "/bin/sh", "-c", script]).unwrap();
    let read_fd = read.as_raw_fd();
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", "plugins::procs::tests::reap_entry", "--nocapture", "--test-threads=1", "-q"])
        .env(ENTRY, args)
        .current_dir(dir.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .process_group(0);
    // SAFETY: dup2 in the child before exec only; the read end becomes fd 3 there.
    unsafe {
        cmd.pre_exec(move || lifeline_at_3(read_fd));
    }
    let shim = cmd.spawn().unwrap();
    drop(read);
    Running { shim, lifeline: Some(write), dir }
}

/// Waits until `file` in `dir` holds a pid (written by the script), and returns it.
fn pid_in(dir: &Path, file: &str) -> i32 {
    let path: PathBuf = dir.join(file);
    let until = Instant::now() + LIMIT;
    loop {
        if let Some(pid) = std::fs::read_to_string(&path).ok().and_then(|s| s.trim().parse().ok()) {
            return pid;
        }
        assert!(Instant::now() < until, "no pid in {file}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Whether `pid` is a live process (a zombie counts as gone: it is only waiting to be reaped).
#[cfg(target_os = "linux")]
pub(in crate::plugins::procs) fn alive(pid: i32) -> bool {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => {
            let state = stat[stat.rfind(')').unwrap() + 1..].split_whitespace().next().unwrap().to_string();
            state != "Z" && state != "X"
        }
        Err(_) => false,
    }
}

/// Whether `pid` is a live process (a zombie counts as gone: it is only waiting to be reaped).
#[cfg(target_os = "macos")]
pub(in crate::plugins::procs) fn alive(pid: i32) -> bool {
    const SZOMB: u32 = 5;
    // SAFETY: `info` is written by proc_pidinfo, which answers how many bytes it wrote.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let n = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size)
    };
    n == size && info.pbi_status != SZOMB
}

fn gone(pid: i32) {
    let until = Instant::now() + LIMIT;
    while alive(pid) {
        assert!(Instant::now() < until, "process {pid} still alive");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn ended(r: &mut Running) -> std::process::ExitStatus {
    let until = Instant::now() + LIMIT;
    loop {
        if let Some(status) = r.shim.try_wait().unwrap() {
            return status;
        }
        if Instant::now() >= until {
            let _ = r.shim.kill();
            let _ = r.shim.wait();
            let mut err = String::new();
            let _ = r.shim.stderr.take().unwrap().read_to_string(&mut err);
            panic!("the shim did not end: {err}");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// A script that leaves a process the program cannot see any more: a double fork into a session of its own.
const ESCAPE: &str = concat!(setsid!(), " sh -c 'sleep 300 & echo $! > escaped; wait' & echo $$ > program; sleep 300");

#[test]
fn a_double_forked_child_dies_on_stop() {
    let mut r = shim(ESCAPE);
    let escaped = pid_in(r.dir.path(), "escaped");
    let program = pid_in(r.dir.path(), "program");
    assert!(alive(escaped) && alive(program));
    unsafe { libc::kill(r.shim.id() as i32, libc::SIGTERM) };
    let status = ended(&mut r);
    assert_eq!(status.signal(), Some(libc::SIGTERM), "the shim ends as the program did: {status:?}");
    gone(program);
    gone(escaped);
}

#[test]
fn a_closed_lifeline_kills_the_tree() {
    let mut r = shim(ESCAPE);
    let escaped = pid_in(r.dir.path(), "escaped");
    let program = pid_in(r.dir.path(), "program");
    // The daemon is gone: its end of the lifeline closes.
    r.lifeline.take();
    let status = ended(&mut r);
    assert_eq!(status.signal(), Some(libc::SIGKILL), "{status:?}");
    gone(program);
    gone(escaped);
}

/// Linux only: on macOS an orphan whose parent has ended belongs to launchd, and nothing can find it (no subreaper).
#[cfg(target_os = "linux")]
#[test]
fn what_a_program_leaves_behind_goes_with_it() {
    let mut r = shim(concat!(
        setsid!(),
        " sh -c 'sleep 300 & echo $! > escaped; wait' & sleep 0.2; while [ ! -s escaped ]; do sleep 0.05; done; exit 7",
    ));
    let escaped = pid_in(r.dir.path(), "escaped");
    let status = ended(&mut r);
    assert_eq!(status.code(), Some(7));
    gone(escaped);
}

#[test]
fn a_term_reaches_the_program_and_it_has_its_grace() {
    let mut r = shim("trap 'echo bye > stopped; exit 3' TERM; echo $$ > program; while :; do sleep 0.05; done");
    pid_in(r.dir.path(), "program");
    unsafe { libc::kill(r.shim.id() as i32, libc::SIGTERM) };
    let status = ended(&mut r);
    assert_eq!(status.code(), Some(3));
    assert_eq!(std::fs::read_to_string(r.dir.path().join("stopped")).unwrap(), "bye\n");
}

#[test]
fn a_program_that_ignores_term_is_killed_after_its_grace() {
    let mut r = shim("trap '' TERM; echo $$ > program; while :; do sleep 0.05; done");
    let program = pid_in(r.dir.path(), "program");
    unsafe { libc::kill(r.shim.id() as i32, libc::SIGTERM) };
    let status = ended(&mut r);
    assert_eq!(status.signal(), Some(libc::SIGKILL), "{status:?}");
    gone(program);
}

#[test]
fn the_shim_exits_as_the_program_did() {
    let mut r = shim("exit 42");
    assert_eq!(ended(&mut r).code(), Some(42));
    let mut r = shim("kill -HUP $$");
    assert_eq!(ended(&mut r).signal(), Some(libc::SIGHUP));
}

#[test]
fn a_bad_call_is_refused() {
    assert_eq!(reap_main(Reap { lifeline: 3, argv: Vec::new() }), 2, "no program");
    // A descriptor that is not a pipe (a file).
    let file = tempfile::tempfile().unwrap();
    assert_eq!(reap_main(Reap { lifeline: file.as_raw_fd(), argv: vec!["/bin/true".into()] }), 2);
}

#[test]
fn a_program_that_does_not_start_is_127() {
    let mut r = shim("unused");
    // The program is sh here; a missing program is the shim's own spawn failing: run that through a second shim.
    let _ = ended(&mut r);
    let dir = tempfile::tempdir().unwrap();
    let (read, _write) = pipe();
    let read_fd = read.as_raw_fd();
    let args = serde_json::to_string(&["3", "--", "/nonexistent/program"]).unwrap();
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", "plugins::procs::tests::reap_entry", "--nocapture", "--test-threads=1", "-q"])
        .env(ENTRY, args)
        .current_dir(dir.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        cmd.pre_exec(move || lifeline_at_3(read_fd));
    }
    assert_eq!(cmd.status().unwrap().code(), Some(127));
}
