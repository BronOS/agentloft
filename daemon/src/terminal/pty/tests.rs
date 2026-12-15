//! The real pty, with real processes (`sh`, `sleep`): no program of the person's is run.

use std::path::Path;
use std::time::{Duration, Instant};

use super::NativePty;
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
        &NativePty,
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

#[tokio::test]
async fn close_ends_the_whole_process_group() {
    let terminal =
        Terminal::spawn(&NativePty, Box::new(AlacrittyGrid::new(80, 24)), spec("echo group $$; sleep 300 & sleep 300"))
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
