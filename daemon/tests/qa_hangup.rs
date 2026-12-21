//! A program that ignores SIGHUP and closes every terminal fd still ends with its terminal. On Linux the pty's output
//! ends as soon as no process holds the terminal open, before the program exits; a close must still kill the group then,
//! not only wait for it. Also: a close of a well-behaved program does not take the whole grace period.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> TempDir {
        // Under /tmp, not the system temp folder: the daemon's socket path in it must stay under 104 bytes.
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        // A counter, not the clock: macOS gives the clock in microseconds, and tests that start together would share it.
        loop {
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = PathBuf::from("/tmp").join(format!("agentloft-qa-{tag}-{}-{n}", std::process::id()));
            match std::fs::create_dir(&dir) {
                Ok(()) => return TempDir(dir.canonicalize().unwrap()),
                // Left by an earlier run whose process had this id: take the next.
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("{}: {e}", dir.display()),
            }
        }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn alive(pid: u32) -> bool {
    Command::new("kill").args(["-0", &pid.to_string()]).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

/// Kills whatever a failed test left behind.
struct Reaper(Vec<u32>);

impl Drop for Reaper {
    fn drop(&mut self) {
        for pid in &self.0 {
            let _ = Command::new("kill").args(["-9", &pid.to_string()]).stderr(Stdio::null()).status();
        }
    }
}

/// Kills the daemon if a test fails before it exits.
struct Daemon(Child);

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// A daemon that said where it listens: its address, the token file's token (the trusted owner device) and the
/// test's folder.
struct Running {
    addr: String,
    token: String,
    dir: PathBuf,
}

fn start(dir: &Path) -> (Daemon, Running) {
    let data = dir.join("data");
    let mut daemon = Command::new(env!("CARGO_BIN_EXE_agentloft-daemon"))
        .args(["--exit-with-stdin", "--port", "0"])
        .env("AGENTLOFT_DATA_DIR", &data)
        .env("HOME", dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let stdout = daemon.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout).read_line(&mut line);
        let _ = tx.send(line);
    });
    let line = rx.recv_timeout(Duration::from_secs(10)).expect("the daemon says where it listens");
    let addr = line.trim().strip_prefix("listening ").expect("listening <addr>").to_string();
    let token = std::fs::read_to_string(data.join("local-token")).expect("the token file");
    (Daemon(daemon), Running { addr, token, dir: dir.to_path_buf() })
}

/// Connects as the owner and adds the test's folder as a project; returns the socket and the project's id.
async fn hello(d: &Running) -> (Ws, String) {
    let connect = tokio_tungstenite::connect_async(format!("ws://{}/ws", d.addr));
    let (mut ws, _) = tokio::time::timeout(Duration::from_secs(10), connect).await.expect("connects").unwrap();
    ws.send(Message::text(
        json!({"type": "hello", "token": d.token, "protocol": agentloft_protocol::PROTOCOL_VERSION}).to_string(),
    ))
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("a welcome").unwrap().unwrap();
    let added = request(&mut ws, 900, "project.add", json!({"folder": d.dir}), &mut Vec::new()).await;
    let project = added["result"]["id"].as_str().unwrap_or_else(|| panic!("project.add: {added}")).to_string();
    (ws, project)
}

/// Sends a request and returns its answer; events seen on the way are pushed to `events`.
async fn request(ws: &mut Ws, id: u32, method: &str, params: Value, events: &mut Vec<(Value, Instant)>) -> Value {
    let msg = json!({"type": "request", "id": id, "method": method, "params": params});
    ws.send(Message::text(msg.to_string())).await.unwrap();
    loop {
        let next = tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("an answer").unwrap().unwrap();
        if let Message::Text(text) = next {
            let v: Value = serde_json::from_str(&text).unwrap();
            if v["id"] == id {
                return v;
            }
            if v["type"] == "event" {
                events.push((v, Instant::now()));
            }
        }
    }
}

/// Waits at most `limit` for the end of `terminal` (`terminal.changed`, exited).
async fn exit_event(
    ws: &mut Ws,
    terminal: u64,
    events: &mut Vec<(Value, Instant)>,
    limit: Duration,
) -> Option<Instant> {
    let deadline = Instant::now() + limit;
    loop {
        if let Some((_, at)) = events.iter().find(|(e, _)| {
            e["topic"] == "terminal.changed"
                && e["data"]["terminal"] == terminal
                && e["data"]["state"]["kind"] == "exited"
        }) {
            return Some(*at);
        }
        let left = deadline.checked_duration_since(Instant::now())?;
        match tokio::time::timeout(left, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                let v: Value = serde_json::from_str(&text).unwrap();
                if v["type"] == "event" {
                    events.push((v, Instant::now()));
                }
            }
            Ok(Some(Ok(_))) => {}
            _ => return None,
        }
    }
}

/// Opens a shell that ignores SIGHUP, starts a sleep that does too, then lets go of the terminal: no process holds
/// the pty any more, but both keep running. Returns the terminal id and the two pids.
async fn open_detached(ws: &mut Ws, project: &str, dir: &Path, events: &mut Vec<(Value, Instant)>) -> (u64, Vec<u32>) {
    let pidfile = dir.join("pids");
    let script = format!(
        "trap '' HUP; exec </dev/null >/dev/null 2>&1; sleep 300 & echo $! > {0}; echo $$ >> {0}; wait",
        pidfile.display()
    );
    let open = json!({"project": project, "launch": {"kind": "command", "argv": ["sh", "-c", script]}, "cols": 80, "rows": 24});
    let answer = request(ws, 1, "terminal.open", open, events).await;
    let terminal = answer["result"]["terminal"].as_u64().expect("opened");
    let attach = json!({"terminal": terminal, "cols": 80, "rows": 24});
    request(ws, 2, "terminal.attach", attach, events).await;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let pids: Vec<u32> = std::fs::read_to_string(&pidfile)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .collect();
        if pids.len() >= 2 {
            assert!(pids.iter().all(|p| alive(*p)), "both started");
            // Give the pty's reader time to see the output end.
            tokio::time::sleep(Duration::from_millis(500)).await;
            return (terminal, pids);
        }
        assert!(Instant::now() < deadline, "the shell wrote its pids");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn gone_within(pids: &[u32], limit: Duration) -> Result<(), Vec<u32>> {
    let deadline = Instant::now() + limit;
    loop {
        let left: Vec<u32> = pids.iter().copied().filter(|p| alive(*p)).collect();
        if left.is_empty() {
            return Ok(());
        }
        if Instant::now() > deadline {
            return Err(left);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[tokio::test]
async fn a_program_that_let_go_of_its_terminal_ends_on_close() {
    let dir = TempDir::new("hup-close");
    let (_daemon, d) = start(&dir.0);
    let (mut ws, project) = hello(&d).await;
    let mut events = Vec::new();
    let (terminal, pids) = open_detached(&mut ws, &project, &dir.0, &mut events).await;
    let _reaper = Reaper(pids.clone());
    request(&mut ws, 3, "terminal.close", json!({"terminal": terminal}), &mut events).await;
    assert!(exit_event(&mut ws, terminal, &mut events, Duration::from_secs(5)).await.is_some(), "its end sent");
    assert_eq!(gone_within(&pids, Duration::from_secs(3)), Ok(()), "left running after terminal.close");
}

#[tokio::test]
async fn a_program_that_let_go_of_its_terminal_ends_with_the_daemon() {
    let dir = TempDir::new("hup-exit");
    let (mut daemon, d) = start(&dir.0);
    let (mut ws, project) = hello(&d).await;
    let mut events = Vec::new();
    let (_, pids) = open_detached(&mut ws, &project, &dir.0, &mut events).await;
    let _reaper = Reaper(pids.clone());
    drop(daemon.0.stdin.take());
    let deadline = Instant::now() + Duration::from_secs(10);
    while daemon.0.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "the daemon exits");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(gone_within(&pids, Duration::from_secs(3)), Ok(()), "left running after the daemon exited");
}

#[tokio::test]
async fn closing_a_program_that_exits_on_hangup_takes_no_grace_period() {
    let dir = TempDir::new("grace");
    let (_daemon, d) = start(&dir.0);
    let (mut ws, project) = hello(&d).await;
    let mut events = Vec::new();
    let open = json!({"project": project, "launch": {"kind": "command", "argv": ["cat"]}, "cols": 80, "rows": 24});
    let terminal =
        request(&mut ws, 1, "terminal.open", open, &mut events).await["result"]["terminal"].as_u64().unwrap();
    request(&mut ws, 2, "terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24}), &mut events).await;
    let asked = Instant::now();
    request(&mut ws, 3, "terminal.close", json!({"terminal": terminal}), &mut events).await;
    let at = exit_event(&mut ws, terminal, &mut events, Duration::from_secs(5)).await.expect("its end sent");
    let took = at.duration_since(asked);
    assert!(took < Duration::from_millis(400), "cat ends on the hangup; the close took {took:?}");
}
