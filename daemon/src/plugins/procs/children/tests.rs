use std::path::Path;
use std::time::{Duration, Instant};

use agentloft_protocol::ProjectId;

use super::*;

const LIMIT: Duration = Duration::from_secs(20);

/// The shim as the test binary's reap entry (`procs::tests::reap_entry`), its arguments after the harness's `--`.
/// The harness prints a header on stdout, so the program's stdout is passed as fd 4 and the harness's goes to
/// /dev/null; the entry puts fd 4 back as stdout before the program starts.
fn test_shim() -> Shim {
    let script = r#"exec "$0" plugins::procs::tests::reap_entry --exact --nocapture --test-threads=1 -q -- "$@" 4>&1 >/dev/null"#;
    Shim {
        exe: "/bin/sh".into(),
        args: vec![
            "-c".into(),
            script.into(),
            std::env::current_exe().unwrap().into_os_string().into_string().unwrap(),
        ],
        env: vec![("AGENTLOFT_TEST_REAP_ARGS".into(), "argv".into())],
    }
}

/// Waits for a program's end on the wall clock (a paused tokio clock would end a tokio timeout at once).
fn wait_exit(exit: &watch::Receiver<Option<Exit>>) -> Exit {
    let until = Instant::now() + LIMIT;
    loop {
        if let Some(e) = *exit.borrow() {
            return e;
        }
        assert!(Instant::now() < until, "no end in time");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn key(project: &str) -> HostKey {
    HostKey { plugin: PluginId("dev.example.p".into()), project: Some(ProjectId(project.into())) }
}

fn sh(script: &str, cwd: &Path) -> Program {
    Program {
        path: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        cwd: cwd.to_path_buf(),
        env: vec![("PATH".into(), "/usr/bin:/bin".into())],
        stdin: false,
    }
}

async fn ended(started: &mut Started) -> Exit {
    tokio::time::timeout(LIMIT, started.exit.wait_for(Option::is_some)).await.expect("an end in time").unwrap().unwrap()
}

fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists. A zombie counts as gone.
    let exists = unsafe { libc::kill(pid, 0) == 0 };
    exists
        && !std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .is_ok_and(|s| s.rsplit(')').next().unwrap().trim_start().starts_with('Z'))
}

/// Waits until `file` in `dir` holds a pid.
async fn pid_in(dir: &Path, file: &str) -> i32 {
    let until = Instant::now() + LIMIT;
    loop {
        if let Some(pid) = std::fs::read_to_string(dir.join(file)).ok().and_then(|s| s.trim().parse().ok()) {
            return pid;
        }
        assert!(Instant::now() < until, "no pid in {file}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn gone(pid: i32) {
    let until = Instant::now() + LIMIT;
    while alive(pid) {
        assert!(Instant::now() < until, "{pid} still runs");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn exec_says_truncated() {
    let dir = tempfile::tempdir().unwrap();
    let children = Children::new(test_shim()).unwrap();
    let big = sh("head -c 3000000 /dev/zero; printf err >&2", dir.path());
    let out = tokio::time::timeout(LIMIT, children.exec(&key("p"), &big, Vec::new(), EXEC_MAX)).await.unwrap().unwrap();
    assert_eq!(out.stdout.len(), EXEC_MAX);
    assert_eq!(out.stderr, b"err");
    assert!(out.truncated);
    assert_eq!(out.exit.code, Some(0), "the rest was read and dropped, so it ran to its end");
    // A smaller cap, and the input on stdin.
    let cat = sh("cat; exit 3", dir.path());
    let out = children.exec(&key("p"), &cat, b"hello".to_vec(), 4).await.unwrap();
    assert_eq!((out.stdout.as_slice(), out.truncated, out.exit.code), (&b"hell"[..], true, Some(3)));
    let out = children.exec(&key("p"), &cat, b"hi".to_vec(), 4).await.unwrap();
    assert_eq!((out.stdout.as_slice(), out.truncated), (&b"hi"[..], false));
}

#[tokio::test(start_paused = true)]
async fn child_caps_refuse() {
    let dir = tempfile::tempdir().unwrap();
    let children = Children::new(test_shim()).unwrap();
    let sleep = sh("exec sleep 30", dir.path());
    let mut all = Vec::new();
    for i in 0..LIVE_PER_HOST {
        all.push(children.spawn(&key("a"), &sleep).unwrap_or_else(|e| panic!("start {i}: {e:?}")));
    }
    let e = children.spawn(&key("a"), &sleep).err().expect("the 17th live program of a host");
    assert_eq!(e.code, ErrorCode::Limited);
    for p in ["b", "c", "d"] {
        // Not the start rate: that is the next test's.
        tokio::time::advance(MINUTE).await;
        for _ in 0..LIVE_PER_HOST {
            all.push(children.spawn(&key(p), &sleep).unwrap());
        }
    }
    let e = children.spawn(&key("e"), &sleep).err().expect("the 65th live program of a plugin");
    assert_eq!(e.code, ErrorCode::Limited);
    // Ending one frees its place.
    children.kill(&key("a"), all[0].child, KillSignal::Kill).unwrap();
    wait_exit(&all[0].exit);
    tokio::time::advance(MINUTE).await;
    all.push(children.spawn(&key("a"), &sleep).unwrap());
    for p in ["a", "b", "c", "d"] {
        children.kill_all(&key(p));
    }
    for s in &all[1..] {
        wait_exit(&s.exit);
    }
}

/// A start's place is taken under the same lock as its count: one made while another is still starting (its
/// environment being made, its shim forking) cannot pass the cap with it.
#[tokio::test(start_paused = true)]
async fn two_starts_at_once_never_pass_the_cap() {
    let dir = tempfile::tempdir().unwrap();
    let children = Children::new(test_shim()).unwrap();
    let sleep = sh("exec sleep 30", dir.path());
    let mut all = Vec::new();
    for _ in 0..LIVE_PER_HOST - 1 {
        all.push(children.spawn(&key("a"), &sleep).unwrap());
    }
    let mut inner = None;
    let outer = children.spawn_with(&key("a"), &sleep, |_| {
        inner = Some(children.spawn(&key("a"), &sleep));
        Ok(sleep.env.clone())
    });
    let inner = inner.expect("the second start ran");
    assert!(outer.is_ok() != inner.is_ok(), "exactly one of the two got the last place");
    assert_eq!(inner.err().map(|e| e.code), Some(ErrorCode::Limited));
    all.push(outer.unwrap());
    children.kill_all(&key("a"));
    for s in &all {
        wait_exit(&s.exit);
    }
}

#[tokio::test(start_paused = true)]
async fn the_61st_start_in_a_minute_is_limited() {
    let dir = tempfile::tempdir().unwrap();
    let children = Children::new(test_shim()).unwrap();
    let quick = sh("exit 0", dir.path());
    for _ in 0..SPAWNS_PER_MINUTE {
        let s = children.spawn(&key("a"), &quick).unwrap();
        wait_exit(&s.exit);
    }
    let e = children.spawn(&key("b"), &quick).err().expect("the 61st start of the plugin in a minute");
    assert_eq!(e.code, ErrorCode::Limited);
    assert!(e.retry_ms.is_some_and(|ms| ms > 0 && ms <= 60_000), "{e:?}");
    tokio::time::advance(MINUTE).await;
    children.spawn(&key("b"), &quick).unwrap();
}

#[tokio::test]
async fn a_setsid_child_dies_on_stop() {
    let dir = tempfile::tempdir().unwrap();
    let children = Children::new(test_shim()).unwrap();
    let script = "setsid sh -c 'echo $$ > away; exec sleep 30' & echo $$ > main; wait";
    let mut s = children.spawn(&key("a"), &sh(script, dir.path())).unwrap();
    let (main, away) = (pid_in(dir.path(), "main").await, pid_in(dir.path(), "away").await);
    assert_eq!(children.live(&key("a")), 1);
    children.kill_all(&key("a"));
    let exit = ended(&mut s).await;
    assert!(exit.signal.is_some() || exit.code.is_some(), "{exit:?}");
    gone(main).await;
    gone(away).await;
    assert_eq!(children.live(&key("a")), 0);
}

#[tokio::test]
async fn kill_signals_reach_the_program() {
    let dir = tempfile::tempdir().unwrap();
    let children = Children::new(test_shim()).unwrap();
    let mut s = children
        .spawn(&key("a"), &sh("trap 'exit 7' INT; echo $$ > r; while :; do sleep 0.05; done", dir.path()))
        .unwrap();
    pid_in(dir.path(), "r").await.to_string();
    children.kill(&key("a"), s.child, KillSignal::Int).unwrap();
    assert_eq!(ended(&mut s).await.code, Some(7));
    let e = children.kill(&key("a"), s.child, KillSignal::Term).unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused, "an ended program");
    let other = children.spawn(&key("a"), &sh("exec sleep 30", dir.path())).unwrap();
    assert_eq!(
        children.kill(&key("b"), other.child, KillSignal::Kill).unwrap_err().code,
        ErrorCode::Refused,
        "another host's"
    );
    children.kill(&key("a"), other.child, KillSignal::Kill).unwrap();
}

#[tokio::test]
async fn a_killed_daemon_leaves_no_child() {
    let dir = tempfile::tempdir().unwrap();
    let children = Children::new(test_shim()).unwrap();
    let mut s = children
        .spawn(&key("a"), &sh("setsid sh -c 'echo $$ > away; exec sleep 30' & echo $$ > main; wait", dir.path()))
        .unwrap();
    let (main, away) = (pid_in(dir.path(), "main").await, pid_in(dir.path(), "away").await);
    // The daemon's end of the lifeline closes with it.
    let exit = s.exit.clone();
    drop(children);
    gone(main).await;
    gone(away).await;
    let mut exit = exit;
    tokio::time::timeout(LIMIT, exit.wait_for(Option::is_some)).await.unwrap().unwrap();
    let _ = &mut s;
}
