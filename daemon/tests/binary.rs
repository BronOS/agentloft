//! The real daemon binary with real ptys: an exiting daemon leaves no process a terminal started, and a viewer that
//! stops reading is resynced under the outbox cap given on the command line.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

/// A fresh folder under the system temp dir, removed on drop.
struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> TempDir {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("agentloft-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir.canonicalize().unwrap())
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

/// Kills what a failed test left behind, so no sleep outlives it.
struct Reaper(Vec<u32>);

impl Drop for Reaper {
    fn drop(&mut self) {
        for pid in &self.0 {
            let _ = Command::new("kill").args(["-9", &pid.to_string()]).stderr(Stdio::null()).status();
        }
    }
}

fn start(dir: &Path, extra: &[&str], stderr: Stdio) -> (Child, String) {
    let principals = dir.join("principals.json");
    let projects = json!({"p1": {"name": "Exit", "dir": dir}});
    std::fs::write(&principals, json!({"tokens": {"owner": {"kind": "owner"}}, "projects": projects}).to_string())
        .unwrap();
    let mut daemon = Command::new(env!("CARGO_BIN_EXE_agentloft-daemon"))
        .args(["--principals", principals.to_str().unwrap(), "--exit-with-stdin"])
        .args(extra)
        .env("HOME", dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr)
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(daemon.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let addr = line.trim().strip_prefix("listening ").expect("listening <addr>").to_string();
    (daemon, addr)
}

async fn hello(addr: &str) -> Ws {
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}")).await.unwrap();
    ws.send(Message::text(json!({"type": "hello", "token": "owner", "protocol": 1}).to_string())).await.unwrap();
    ws.next().await.unwrap().unwrap(); // welcome
    ws
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Sends a request and returns its answer, skipping frames and events.
async fn request<S>(ws: &mut tokio_tungstenite::WebSocketStream<S>, id: u32, method: &str, params: Value) -> Value
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let msg = json!({"type": "request", "id": id, "method": method, "params": params});
    ws.send(Message::text(msg.to_string())).await.unwrap();
    loop {
        let next = tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("an answer").unwrap().unwrap();
        if let Message::Text(text) = next {
            let v: Value = serde_json::from_str(&text).unwrap();
            if v["id"] == id {
                return v;
            }
        }
    }
}

/// Opens a terminal whose shell starts two background sleeps and waits; returns the shell's and the sleeps' pids.
async fn open_sleepers(addr: &str, dir: &Path) -> Vec<u32> {
    let mut ws = hello(addr).await;
    let pidfile = dir.join("pids");
    // The sleeps ignore SIGHUP, so the pty's hangup alone cannot end them: only the daemon closing its terminals can.
    let script = format!(
        "trap '' HUP; sleep 300 & echo $! > {0}; sleep 300 & echo $! >> {0}; echo $$ >> {0}; wait",
        pidfile.display()
    );
    let answer = request(
        &mut ws,
        1,
        "terminal.open",
        json!({"project": "p1", "argv": ["sh", "-c", script], "cols": 80, "rows": 24}),
    )
    .await;
    assert!(answer["result"]["terminal"].is_number(), "{answer}");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let pids: Vec<u32> = std::fs::read_to_string(&pidfile)
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .collect();
        if pids.len() >= 3 {
            assert!(pids.iter().all(|p| alive(*p)), "all started");
            return pids;
        }
        assert!(Instant::now() < deadline, "the shell wrote its pids");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn wait_gone(daemon: &mut Child, pids: &[u32]) {
    let deadline = Instant::now() + Duration::from_secs(10);
    let status = loop {
        if let Some(status) = daemon.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "the daemon exits");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(status.success(), "a clean exit: {status:?}");
    // The daemon waited for its terminals before exiting; allow the kernel a moment to reap.
    let deadline = Instant::now() + Duration::from_secs(3);
    while pids.iter().any(|p| alive(*p)) {
        assert!(
            Instant::now() < deadline,
            "left running: {:?}",
            pids.iter().filter(|p| alive(**p)).collect::<Vec<_>>()
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[tokio::test]
async fn closing_stdin_leaves_no_process_a_terminal_started() {
    let dir = TempDir::new("exit-stdin");
    let (mut daemon, addr) = start(&dir.0, &[], Stdio::inherit());
    let pids = open_sleepers(&addr, &dir.0).await;
    let _reaper = Reaper(pids.clone());
    drop(daemon.stdin.take()); // stdin closes
    wait_gone(&mut daemon, &pids);
}

#[tokio::test]
async fn sigterm_leaves_no_process_a_terminal_started() {
    let dir = TempDir::new("exit-term");
    let (mut daemon, addr) = start(&dir.0, &[], Stdio::inherit());
    let pids = open_sleepers(&addr, &dir.0).await;
    let _reaper = Reaper(pids.clone());
    Command::new("kill").args(["-TERM", &daemon.id().to_string()]).status().unwrap();
    wait_gone(&mut daemon, &pids);
    let _ = daemon.stdin.take().map(|mut s| s.flush());
}

#[tokio::test]
async fn a_viewer_that_stops_reading_is_resynced_under_the_cap_from_the_command_line() {
    let dir = TempDir::new("outbox-cap");
    let (mut daemon, addr) = start(&dir.0, &["--outbox-cap-bytes", "65536"], Stdio::piped());
    let (lines_tx, lines) = std::sync::mpsc::channel();
    let stderr = daemon.stderr.take().unwrap();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if lines_tx.send(line).is_err() {
                break;
            }
        }
    });

    let mut owner = hello(&addr).await;
    let argv = json!(["sh", "-c", "seq 1 300000; sleep 300"]);
    let open =
        request(&mut owner, 1, "terminal.open", json!({"project": "p1", "argv": argv, "cols": 80, "rows": 24})).await;
    let terminal = open["result"]["terminal"].as_u64().expect("opened");
    // A viewer whose socket takes little and that never reads after attaching.
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(16 * 1024).unwrap();
    let stream = socket.connect(addr.parse().unwrap()).await.unwrap();
    let (mut slow, _) = tokio_tungstenite::client_async(format!("ws://{addr}"), stream).await.unwrap();
    slow.send(Message::text(json!({"type": "hello", "token": "owner", "protocol": 1}).to_string())).await.unwrap();
    slow.next().await.unwrap().unwrap(); // welcome
    let attached =
        request(&mut slow, 1, "terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached["result"].is_object(), "{attached}");

    let deadline = Instant::now() + Duration::from_secs(30);
    let line = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match lines.recv_timeout(left) {
            Ok(line) if line.starts_with("resync ") => break line,
            Ok(_) => {}
            Err(_) => panic!("no resync line within 30 s"),
        }
    };
    assert!(line.starts_with(&format!("resync terminal={terminal} connection=")), "{line}");
    // About 2 MB of output: past a 64 KiB cap, well within the default one.
    assert!(line.ends_with("reason=full"), "{line}");
    request(&mut owner, 2, "terminal.close", json!({"terminal": terminal})).await;
    drop(daemon.stdin.take());
    let _ = daemon.wait();
    drop(slow);
}
