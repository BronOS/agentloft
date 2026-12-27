//! The real pty, with real processes (`sh`, `sleep`): no program of the person's is run.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::PortablePtyBackend;
use crate::terminal::grid::AlacrittyGrid;
use crate::terminal::{Next, SpawnSpec, Terminal};

const WAIT: Duration = Duration::from_secs(10);

fn spec(script: &str) -> SpawnSpec {
    let dir = std::env::temp_dir();
    SpawnSpec {
        argv: Some(vec!["/bin/sh".into(), "-c".into(), script.into()]),
        cwd: dir.clone(),
        cols: 80,
        rows: 24,
        env: vec![("PATH".into(), "/usr/bin:/bin".into()), ("HOME".into(), dir.to_string_lossy().into_owned())],
    }
}

/// The output until it contains `want`.
async fn read_until(terminal: &Terminal, want: &str) -> String {
    let (snapshot, mut sub) = terminal.subscribe();
    let mut seen = String::from_utf8_lossy(&snapshot.bytes).into_owned();
    let deadline = tokio::time::Instant::now() + WAIT;
    while !seen.contains(want) {
        match tokio::time::timeout_at(deadline, sub.next()).await.expect("the output within the deadline") {
            Next::Chunk { bytes, .. } => seen.push_str(&String::from_utf8_lossy(&bytes)),
            Next::Closed => break,
            Next::Resized { .. } | Next::Lagged => {}
        }
    }
    seen
}

#[tokio::test]
async fn a_program_reads_input_and_its_exit_status_is_kept() {
    let terminal = Terminal::spawn(
        &PortablePtyBackend,
        Box::new(AlacrittyGrid::new(80, 24)),
        spec("printf ready; read line; printf 'got %s' \"$line\"; exit 3"),
    )
    .expect("spawn");
    read_until(&terminal, "ready").await;
    terminal.write(b"abc\r").expect("write");
    assert!(read_until(&terminal, "got abc").await.contains("got abc"));
    let mut exit = terminal.on_exit();
    let status = tokio::time::timeout(WAIT, exit.wait_for(|s| s.is_some())).await.expect("exit").expect("open");
    assert_eq!(*status, Some(Some(3)));
}

/// An interactive shell is idle at its prompt, busy while it runs a program (named), and idle again after it; a job in
/// the background is not in front.
#[tokio::test]
async fn a_shell_says_what_runs_in_front() {
    let mut shell = spec("");
    shell.argv = Some(vec!["/bin/sh".into(), "-i".into()]);
    shell.env.push(("PS1".into(), "ready> ".into()));
    let terminal = Terminal::spawn(&PortablePtyBackend, Box::new(AlacrittyGrid::new(80, 24)), shell).expect("spawn");
    let until = async |want: Option<&str>| {
        let deadline = Instant::now() + WAIT;
        loop {
            let front = terminal.foreground();
            if front.as_ref().map(|f| f.program.as_deref()) == want.map(Some) {
                return;
            }
            assert!(Instant::now() < deadline, "never {want:?}: {front:?}");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    read_until(&terminal, "ready> ").await;
    until(None).await;
    terminal.write(b"sleep 300\r").expect("write");
    until(Some("sleep")).await;
    terminal.write(b"\x03").expect("write");
    until(None).await;
    terminal.write(b"sleep 300 & echo back-$((40+2))\r").expect("write");
    read_until(&terminal, "back-42").await;
    until(None).await;
    terminal.close();
}

/// The folder of what is in front: the shell's own, after a `cd` too, and that of the program it runs.
#[tokio::test]
async fn a_terminal_says_the_folder_in_front() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    std::fs::create_dir_all(base.join("one/two")).unwrap();
    let mut shell = spec("");
    shell.argv = Some(vec!["/bin/sh".into(), "-i".into()]);
    shell.cwd = base.clone();
    shell.env.push(("PS1".into(), "ready> ".into()));
    let terminal = Terminal::spawn(&PortablePtyBackend, Box::new(AlacrittyGrid::new(80, 24)), shell).expect("spawn");
    let until = async |want: PathBuf| {
        let deadline = Instant::now() + WAIT;
        while terminal.front_folder().as_ref() != Some(&want) {
            assert!(Instant::now() < deadline, "never {want:?}: {:?}", terminal.front_folder());
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    read_until(&terminal, "ready> ").await;
    until(base.clone()).await;
    terminal.write(b"cd one\r").expect("write");
    until(base.join("one")).await;
    terminal.write(b"(cd two && exec sleep 300)\r").expect("write");
    until(base.join("one/two")).await;
    terminal.write(b"\x03").expect("write");
    until(base.join("one")).await;
    terminal.close();
}

#[tokio::test]
async fn close_ends_the_whole_process_group() {
    let terminal = Terminal::spawn(
        &PortablePtyBackend,
        Box::new(AlacrittyGrid::new(80, 24)),
        spec("echo group $$; sleep 300 & sleep 300"),
    )
    .expect("spawn");
    let seen = read_until(&terminal, "group ").await;
    let group: i32 = seen
        .split("group ")
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|n| n.parse().ok())
        .expect("the shell printed its process group");
    let deadline = Instant::now() + WAIT;
    while sleeps_in(group) < 2 {
        assert!(Instant::now() < deadline, "both sleeps start");
        std::thread::sleep(Duration::from_millis(20));
    }
    terminal.close();
    let deadline = Instant::now() + WAIT;
    while group_alive(group) {
        assert!(Instant::now() < deadline, "the process group is gone after close");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[tokio::test]
async fn close_ends_jobs_in_groups_of_their_own_and_nohup_jobs() {
    // Job control puts each job in a process group of its own, as an interactive shell does; nohup ignores SIGHUP.
    let terminal = Terminal::spawn(
        &PortablePtyBackend,
        Box::new(AlacrittyGrid::new(80, 24)),
        spec("set -m; sleep 300 & a=$!; nohup sleep 300 >/dev/null 2>&1 & echo \"jobs $a $! end\"; wait"),
    )
    .expect("spawn");
    let seen = read_until(&terminal, " end").await;
    let jobs: Vec<i32> = seen
        .split("jobs ")
        .nth(1)
        .unwrap_or_default()
        .split_whitespace()
        .take(2)
        .filter_map(|n| n.parse().ok())
        .collect();
    let _cleanup = KillOnDrop(jobs.clone());
    assert_eq!(jobs.len(), 2, "both jobs started: {seen:?}");
    for &job in &jobs {
        // SAFETY: both only read a process's ids.
        let (group, session) = unsafe { (libc::getpgid(job), libc::getsid(job)) };
        assert_ne!(group, session, "job {job} has a group of its own");
    }
    terminal.close();
    let deadline = Instant::now() + WAIT;
    while jobs.iter().any(|&job| process_alive(job)) {
        assert!(Instant::now() < deadline, "every job is gone after close");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// The pid a script printed as `job <pid> end`.
fn job_pid(seen: &str) -> i32 {
    seen.split("job ").nth(1).and_then(|rest| rest.split_whitespace().next()?.parse().ok()).expect("the job's pid")
}

#[tokio::test]
async fn close_ends_what_an_exited_program_left_behind() {
    let terminal = Terminal::spawn(
        &PortablePtyBackend,
        Box::new(AlacrittyGrid::new(80, 24)),
        // The job ignores SIGHUP from its fork on (a trap inside it may come after the shell exits, and the hangup
        // the shell's exit sends would end it first).
        spec("trap '' HUP; sleep 300 </dev/null >/dev/null 2>&1 & echo \"job $! end\""),
    )
    .expect("spawn");
    let job = job_pid(&read_until(&terminal, " end").await);
    let _cleanup = KillOnDrop(vec![job]);
    let mut exit = terminal.on_exit();
    tokio::time::timeout(WAIT, exit.wait_for(|s| s.is_some())).await.expect("the shell exits").expect("open");
    assert!(process_alive(job), "the job outlives the shell");
    terminal.close();
    let deadline = Instant::now() + WAIT;
    while process_alive(job) {
        assert!(Instant::now() < deadline, "the job is gone after close");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[tokio::test]
async fn the_exit_is_reported_once_what_ignored_the_hangup_is_killed() {
    // The daemon waits for the exit before it exits: by then nothing the terminal started may be left. The shell dies
    // on the hangup at once; the job ignores it (its trap is set before it prints its pid), so only the SIGKILL after
    // the grace period ends it, and the exit must wait for that.
    let terminal = Terminal::spawn(
        &PortablePtyBackend,
        Box::new(AlacrittyGrid::new(80, 24)),
        spec("sh -c 'trap \"\" HUP; echo \"job $$ end\"; exec sleep 300' </dev/null 2>&1 & wait"),
    )
    .expect("spawn");
    let job = job_pid(&read_until(&terminal, " end").await);
    let _cleanup = KillOnDrop(vec![job]);
    terminal.close();
    let mut exit = terminal.on_exit();
    tokio::time::timeout(WAIT, exit.wait_for(|s| s.is_some())).await.expect("the shell exits").expect("open");
    assert!(!process_alive(job), "the job is gone when the exit is reported (ps: {:?})", process_stat(job));
}

/// Kills what a failed test left running.
struct KillOnDrop(Vec<i32>);

impl Drop for KillOnDrop {
    fn drop(&mut self) {
        for &pid in &self.0 {
            if process_alive(pid) {
                // SAFETY: only sends a signal, to a process this test started.
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
        }
    }
}

/// Whether `pid` runs: a zombie is already dead, and on macOS a process marked `E` (trying to exit: a SIGKILL was
/// acted on, the teardown is still going, which takes longer on a loaded machine) runs nothing more either.
fn process_alive(pid: i32) -> bool {
    let stat = process_stat(pid);
    !stat.is_empty() && !stat.starts_with('Z') && !stat.contains('E')
}

/// `ps`'s state letters for `pid` (empty when it is gone).
fn process_stat(pid: i32) -> String {
    let out = std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().expect("ps");
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[tokio::test]
async fn close_kills_a_program_that_closed_the_pty_and_ignores_hangups() {
    // On Linux the pty's output ends once no process holds its other side; the program runs on regardless.
    let terminal = Terminal::spawn(
        &PortablePtyBackend,
        Box::new(AlacrittyGrid::new(80, 24)),
        spec("trap '' HUP; exec </dev/null >/dev/null 2>&1; exec sleep 300"),
    )
    .expect("spawn");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(terminal.on_exit().borrow().is_none(), "the program still runs");
    terminal.close();
    let mut exit = terminal.on_exit();
    let status = tokio::time::timeout(WAIT, exit.wait_for(|s| s.is_some())).await.expect("killed").expect("open");
    assert_eq!(*status, Some(None), "a signal ended it");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_flood_of_small_writes_does_not_lag_a_viewer_that_keeps_up() {
    // `seq` writes a line at a time: tens of thousands of small reads, which the terminal must gather into chunks.
    let terminal =
        Terminal::spawn(&PortablePtyBackend::new(), Box::new(AlacrittyGrid::new(80, 24)), spec("read go; seq 1 40000"))
            .expect("spawn");
    let (_, mut sub) = terminal.subscribe();
    terminal.write(b"\r").expect("write");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let (mut chunks, mut seen) = (0usize, Vec::new());
    loop {
        match tokio::time::timeout_at(deadline, sub.next()).await.expect("the flood ends within the deadline") {
            Next::Chunk { bytes, .. } => {
                chunks += 1;
                seen.extend_from_slice(&bytes);
            }
            Next::Lagged => panic!("lagged after {chunks} chunks"),
            Next::Resized { .. } => {}
            Next::Closed => break,
        }
    }
    // The echo of the line typed, then the numbers, each line ended by the pty as CR LF.
    let mut want = b"\r\n".to_vec();
    for n in 1..=40000 {
        want.extend_from_slice(format!("{n}\r\n").as_bytes());
    }
    // Under backpressure, the macOS tty can send the CR it adds before a LF twice (seen once in a few runs).
    let without_cr = |b: &[u8]| b.iter().copied().filter(|&c| c != b'\r').collect::<Vec<u8>>();
    let (seen, want) = (without_cr(&seen), without_cr(&want));
    if seen != want {
        let at = seen.iter().zip(&want).position(|(a, b)| a != b).unwrap_or(seen.len().min(want.len()));
        let around = |b: &[u8]| String::from_utf8_lossy(&b[at.saturating_sub(20)..(at + 20).min(b.len())]).into_owned();
        panic!(
            "{} bytes, {} expected; first difference at {at}: {:?} != {:?}",
            seen.len(),
            want.len(),
            around(&seen),
            around(&want)
        );
    }
    assert!(chunks < 1000, "{chunks} chunks: the reads were not gathered");
}

/// How many `sleep` processes the group holds (`ps`, as macOS and Linux both have it).
fn sleeps_in(group: i32) -> usize {
    let out = std::process::Command::new("ps").args(["-A", "-o", "pgid=,comm="]).output().expect("ps");
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| {
            let mut parts = l.split_whitespace();
            parts.next().and_then(|p| p.parse::<i32>().ok()) == Some(group)
                && parts.next().is_some_and(|c| Path::new(c).ends_with("sleep"))
        })
        .count()
}

/// Whether any process of the group is still alive (a zombie, already dead, does not count).
fn group_alive(group: i32) -> bool {
    let out = std::process::Command::new("ps").args(["-A", "-o", "pgid=,stat="]).output().expect("ps");
    String::from_utf8_lossy(&out.stdout).lines().any(|l| {
        let mut parts = l.split_whitespace();
        parts.next().and_then(|p| p.parse::<i32>().ok()) == Some(group) && !parts.next().unwrap_or("").starts_with('Z')
    })
}

/// What follows `key` in `seen`, up to `end`.
fn after<'a>(seen: &'a str, key: &str, end: char) -> &'a str {
    let rest = &seen[seen.find(key).expect(key) + key.len()..];
    &rest[..rest.find(end).expect("its end")]
}

/// A terminal knows its program's pid and pty as the program itself sees them, and when it turns bracketed paste on.
#[tokio::test]
async fn a_terminal_knows_its_programs_pid_tty_and_paste_mode() {
    let terminal = Terminal::spawn(
        &PortablePtyBackend,
        Box::new(AlacrittyGrid::new(80, 24)),
        spec("printf 'pid=%s tty=%s;' $$ \"$(tty)\"; echo plain; read go; printf '\\033[?2004h'; echo armed; sleep 30"),
    )
    .expect("spawn");
    let seen = read_until(&terminal, "plain").await;
    assert_eq!(terminal.pid(), Some(after(&seen, "pid=", ' ').parse::<u32>().expect("a pid")));
    let tty = terminal.tty_name().expect("a pty");
    assert_eq!(tty.to_string_lossy(), after(&seen, "tty=", ';'));
    assert!(!terminal.bracketed_paste(), "off until the program asks");
    terminal.write(b"go\r").expect("write");
    read_until(&terminal, "armed").await;
    assert!(terminal.bracketed_paste());
    terminal.close();
}

/// A session an earlier daemon left running is ended from its leader's pid alone, what ignores the hangup and its
/// jobs too; never the daemon's own session or one that cannot be a program's.
#[tokio::test]
async fn kill_session_ends_a_session_from_its_leaders_pid() {
    let terminal = Terminal::spawn(
        &PortablePtyBackend,
        Box::new(AlacrittyGrid::new(80, 24)),
        spec("trap '' HUP; sleep 300 & echo up; sleep 300"),
    )
    .expect("spawn");
    read_until(&terminal, "up").await;
    let session = terminal.pid().expect("a pid") as i32;
    assert!(!super::members(session).is_empty());
    let ended = tokio::task::spawn_blocking(move || super::kill_session(session, Duration::from_millis(200)));
    assert!(tokio::time::timeout(WAIT, ended).await.expect("within the wait").expect("joined"));
    assert!(super::members(session).is_empty(), "nothing of it is left");
    let mut exit = terminal.on_exit();
    tokio::time::timeout(WAIT, exit.wait_for(|s| s.is_some())).await.expect("its exit").expect("open");
    // SAFETY: getsid(0) only reads this process's session id.
    let own = unsafe { libc::getsid(0) };
    for never in [0, 1, -1, own] {
        assert!(!super::kill_session(never, Duration::ZERO), "{never}");
    }
}

/// A program that has exited but that its parent (here this test) has not collected is nothing left of its session.
#[test]
fn an_exited_program_not_collected_yet_is_gone() {
    use std::os::unix::process::CommandExt;
    let mut cmd = std::process::Command::new("sleep");
    cmd.arg("60");
    // SAFETY: setsid only makes the child the leader of a new session, as a pty's program is.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().unwrap();
    let session = child.id() as i32;
    let ended = super::kill_session(session, Duration::from_secs(5));
    let left = super::members(session);
    child.wait().unwrap();
    assert!(ended && left.is_empty(), "{left:?}");
}

/// A tab's close sends its program nothing: what the person typed and never entered stays unsent, also to a program
/// that outlives the hangup and still reads (`cat` gets a line only once an Enter or an end of file comes).
#[tokio::test]
async fn a_close_types_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("got");
    let terminal = Terminal::spawn(
        &PortablePtyBackend,
        Box::new(AlacrittyGrid::new(80, 24)),
        spec(&format!("trap '' HUP; echo up; cat > '{}'", file.display())),
    )
    .expect("spawn");
    read_until(&terminal, "up").await;
    terminal.write(b"draft").expect("write");
    // The pty echoes it: it is in the program's terminal, waiting for its Enter.
    read_until(&terminal, "draft").await;
    let mut exit = terminal.on_exit();
    terminal.close();
    tokio::time::timeout(WAIT, exit.wait_for(|s| s.is_some())).await.expect("its exit").expect("open");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "");
}
