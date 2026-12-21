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
        // Under /tmp, not the system temp folder: the daemon's socket path in it must stay under 104 bytes.
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        // A counter, not the clock: macOS gives the clock in microseconds, and tests that start together would share it.
        loop {
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = PathBuf::from("/tmp").join(format!("agentloft-{tag}-{}-{n}", std::process::id()));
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

/// Kills what a failed test left behind, so no sleep outlives it.
struct Reaper(Vec<u32>);

impl Drop for Reaper {
    fn drop(&mut self) {
        for pid in &self.0 {
            let _ = Command::new("kill").args(["-9", &pid.to_string()]).stderr(Stdio::null()).status();
        }
    }
}

/// A daemon that said where it listens: its address, and the token file's token (the trusted owner device).
struct Running {
    addr: String,
    token: String,
    dir: PathBuf,
}

impl Running {
    /// The project of the test's folder, added through `project.add` (adding it again answers the same project).
    async fn project(&self) -> String {
        let mut ws = hello(self).await;
        let added = request(&mut ws, 1, "project.add", json!({"folder": self.dir})).await;
        added["result"]["id"].as_str().unwrap_or_else(|| panic!("project.add: {added}")).to_string()
    }
}

fn start(dir: &Path, extra: &[&str], stderr: Stdio) -> (Child, Running) {
    start_with(dir, extra, stderr, &[])
}

/// `start`, with `envs` added to the daemon's environment.
fn start_with(dir: &Path, extra: &[&str], stderr: Stdio, envs: &[(&str, &str)]) -> (Child, Running) {
    let data = dir.join("data");
    let mut daemon = Command::new(env!("CARGO_BIN_EXE_agentloft-daemon"))
        .args(["--exit-with-stdin", "--port", "0"])
        .env("AGENTLOFT_DATA_DIR", &data)
        .envs(envs.iter().copied())
        .args(extra)
        .env("HOME", dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr)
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
    (daemon, Running { addr, token, dir: dir.to_path_buf() })
}

async fn hello(d: &Running) -> Ws {
    let connect = tokio_tungstenite::connect_async(format!("ws://{}/ws", d.addr));
    let (mut ws, _) = tokio::time::timeout(Duration::from_secs(10), connect).await.expect("connects").unwrap();
    ws.send(Message::text(
        json!({"type": "hello", "token": d.token, "protocol": agentloft_protocol::PROTOCOL_VERSION}).to_string(),
    ))
    .await
    .unwrap();
    welcome(&mut ws).await;
    ws
}

async fn welcome<S>(ws: &mut tokio_tungstenite::WebSocketStream<S>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("a welcome").unwrap().unwrap();
}

/// Waits at most 10 s for the daemon to exit.
fn exited(daemon: &mut Child) -> std::process::ExitStatus {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = daemon.try_wait().unwrap() {
            return status;
        }
        assert!(Instant::now() < deadline, "the daemon exits");
        std::thread::sleep(Duration::from_millis(50));
    }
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
async fn open_sleepers(d: &Running, dir: &Path) -> Vec<u32> {
    let project = d.project().await;
    let mut ws = hello(d).await;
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
        json!({"project": project, "launch": {"kind": "command", "argv": ["sh", "-c", script]}, "cols": 80, "rows": 24}),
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
    let status = exited(daemon);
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
    let (mut daemon, d) = start(&dir.0, &[], Stdio::inherit());
    let pids = open_sleepers(&d, &dir.0).await;
    let _reaper = Reaper(pids.clone());
    drop(daemon.stdin.take()); // stdin closes
    wait_gone(&mut daemon, &pids);
}

#[tokio::test]
async fn sigterm_leaves_no_process_a_terminal_started() {
    let dir = TempDir::new("exit-term");
    let (mut daemon, d) = start(&dir.0, &[], Stdio::inherit());
    let pids = open_sleepers(&d, &dir.0).await;
    let _reaper = Reaper(pids.clone());
    Command::new("kill").args(["-TERM", &daemon.id().to_string()]).status().unwrap();
    wait_gone(&mut daemon, &pids);
    let _ = daemon.stdin.take().map(|mut s| s.flush());
}

#[tokio::test]
async fn a_viewer_that_stops_reading_is_resynced_under_the_cap_from_the_command_line() {
    let dir = TempDir::new("outbox-cap");
    let (mut daemon, d) = start(&dir.0, &["--outbox-cap-bytes", "65536"], Stdio::piped());
    let addr = d.addr.clone();
    let project = d.project().await;
    let (lines_tx, lines) = std::sync::mpsc::channel();
    let stderr = daemon.stderr.take().unwrap();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if lines_tx.send(line).is_err() {
                break;
            }
        }
    });

    let mut owner = hello(&d).await;
    // Far more output than the kernel's socket buffers between the daemon and this viewer can hold (on Linux they can
    // grow to megabytes, and a 2 MB flood never filled the outbox there), yet bounded: about 170 MB, cut short when the
    // terminal closes.
    let argv = json!(["sh", "-c", "read go; seq 1 20000000; sleep 300"]);
    let open = request(
        &mut owner,
        1,
        "terminal.open",
        json!({"project": project, "launch": {"kind": "command", "argv": argv}, "cols": 80, "rows": 24}),
    )
    .await;
    let terminal = open["result"]["terminal"].as_u64().expect("opened");
    // A viewer whose socket takes little and that never reads after attaching.
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(16 * 1024).unwrap();
    let connect = async {
        let stream = socket.connect(addr.parse().unwrap()).await.unwrap();
        tokio_tungstenite::client_async(format!("ws://{addr}/ws"), stream).await.unwrap()
    };
    let (mut slow, _) = tokio::time::timeout(Duration::from_secs(10), connect).await.expect("connects");
    slow.send(Message::text(
        json!({"type": "hello", "token": d.token, "protocol": agentloft_protocol::PROTOCOL_VERSION}).to_string(),
    ))
    .await
    .unwrap();
    welcome(&mut slow).await;
    let attached =
        request(&mut slow, 1, "terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached["result"].is_object(), "{attached}");
    // The flood starts only now, and this viewer reads nothing from here on.
    let go = request(&mut slow, 2, "terminal.input", json!({"terminal": terminal, "data": "go\r"})).await;
    assert!(go["result"].is_object(), "{go}");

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
    assert!(line.ends_with("reason=full"), "{line}");
    request(&mut owner, 2, "terminal.close", json!({"terminal": terminal})).await;
    drop(daemon.stdin.take());
    assert!(exited(&mut daemon).success());
    drop(slow);
}

/// The principals file is gone: the daemon refuses the flag rather than ignoring it.
#[test]
fn principals_is_an_unknown_argument() {
    let dir = TempDir::new("principals");
    let out = Command::new(env!("CARGO_BIN_EXE_agentloft-daemon"))
        .args(["--principals", "p.json", "--port", "0"])
        .env("AGENTLOFT_DATA_DIR", dir.0.join("data"))
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("unknown argument --principals"));
}

#[test]
fn the_build_profile_flag_names_this_build() {
    let out = Command::new(env!("CARGO_BIN_EXE_agentloft-daemon")).arg("--build-profile").output().unwrap();
    assert!(out.status.success());
    let expect = if cfg!(debug_assertions) { "debug\n" } else { "release\n" };
    assert_eq!(String::from_utf8_lossy(&out.stdout), expect);
}

/// A viewer of an exiting daemon is told its terminal's end, then gets a close frame saying why (not a dropped socket).
#[tokio::test]
async fn an_exiting_daemon_tells_its_clients_why() {
    let dir = TempDir::new("exit-close");
    let (mut daemon, d) = start(&dir.0, &[], Stdio::inherit());
    let project = d.project().await;
    let mut ws = hello(&d).await;
    let open = request(
        &mut ws,
        1,
        "terminal.open",
        json!({"project": project, "launch": {"kind": "command", "argv": ["cat"]}, "cols": 80, "rows": 24}),
    )
    .await;
    let terminal = open["result"]["terminal"].as_u64().expect("opened");
    let attached = request(&mut ws, 2, "terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached["result"].is_object(), "{attached}");
    drop(daemon.stdin.take());
    let (mut exit, mut close) = (None, None);
    while close.is_none() {
        let next = tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("a frame within 10 s");
        match next {
            Some(Ok(Message::Text(text))) => {
                let v: Value = serde_json::from_str(&text).unwrap();
                if v["topic"] == "terminal.changed" && v["data"]["state"]["kind"] == "exited" {
                    exit = Some(v["data"].clone());
                }
            }
            Some(Ok(Message::Close(frame))) => close = Some(frame.expect("a close frame with a code")),
            Some(Ok(_)) => {}
            other => panic!("the socket ended without a close frame: {other:?}"),
        }
    }
    let close = close.unwrap();
    assert_eq!((u16::from(close.code), close.reason.as_str()), (1001, "daemon exiting"));
    assert_eq!(exit.expect("its end before the close")["terminal"], terminal);
    assert!(exited(&mut daemon).success());
}

/// `daemon.stop` answers first, then every terminal ends, every connection closes with `DAEMON_STOPPED` and the
/// daemon exits 0; the next start brings the tab back.
#[tokio::test]
async fn a_requested_stop_exits_zero() {
    let dir = TempDir::new("stop");
    let (mut daemon, d) = start(&dir.0, &[], Stdio::inherit());
    let pids = open_sleepers(&d, &dir.0).await;
    let _reaper = Reaper(pids.clone());
    let mut ws = hello(&d).await;
    let stopped = request(&mut ws, 1, "daemon.stop", json!({})).await;
    assert_eq!(stopped["result"], json!({}), "{stopped}");
    let close = loop {
        match tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("a frame within 10 s") {
            Some(Ok(Message::Close(frame))) => break frame.expect("a close frame with a code"),
            Some(Ok(_)) => {}
            other => panic!("the socket ended without a close frame: {other:?}"),
        }
    };
    let code = (u16::from(close.code), close.reason.as_str());
    assert_eq!(code, (agentloft_protocol::close::DAEMON_STOPPED, "daemon stopped"));
    wait_gone(&mut daemon, &pids);

    let (mut again, _) = start(&dir.0, &[], Stdio::piped());
    // Read to the end on a thread: a closed pipe would fail the daemon's last stderr lines.
    let stderr = BufReader::new(again.stderr.take().unwrap());
    let (tx, lines) = std::sync::mpsc::channel();
    std::thread::spawn(move || stderr.lines().map_while(Result::ok).for_each(|l| drop(tx.send(l))));
    let restored = lines.iter().find(|l| l.contains("restored tabs")).expect("a restore line");
    assert!(restored.contains("1 stopped"), "{restored}");
    drop(again.stdin.take());
    assert!(exited(&mut again).success());
}

/// `--paths` prints where things are and exits: no data folder, store, log or socket is made.
#[test]
fn paths_starts_nothing() {
    let dir = TempDir::new("paths");
    let data = dir.0.join("data");
    let out = Command::new(env!("CARGO_BIN_EXE_agentloft-daemon"))
        .args(["--paths", "--port", "7999"])
        .env("AGENTLOFT_DATA_DIR", &data)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(out.status.success(), "{out:?}");
    let told: Value = serde_json::from_slice(&out.stdout).unwrap();
    let socket = data.join("run/aloft.sock");
    assert_eq!(told, json!({"data": data, "socket": socket, "port": 7999}));
    assert!(!data.exists(), "nothing was made");
}

/// A second daemon run with its exit code and stderr.
fn beside(dir: &Path, port: u16) -> (Option<i32>, String) {
    let mut second = Command::new(env!("CARGO_BIN_EXE_agentloft-daemon"))
        .args(["--exit-with-stdin", "--port", &port.to_string()])
        .env("AGENTLOFT_DATA_DIR", dir.join("data"))
        .env("HOME", dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let status = exited(&mut second);
    let mut err = String::new();
    std::io::Read::read_to_string(&mut second.stderr.take().unwrap(), &mut err).unwrap();
    (status.code(), err)
}

/// Started again beside a live daemon (the port or the store taken, and our socket answers): "already running",
/// exit 0, and the first one is untouched. The port held by anything else is still a failure (exit 2).
#[tokio::test]
async fn already_running_is_not_a_failure() {
    let dir = TempDir::new("twice");
    let (mut first, d) = start(&dir.0, &[], Stdio::inherit());
    let port: u16 = d.addr.rsplit_once(':').unwrap().1.parse().unwrap();
    for (why, on) in [("the port", port), ("the store", 0)] {
        let (code, err) = beside(&dir.0, on);
        assert_eq!(code, Some(0), "{why}: {err}");
        assert!(err.contains("already running"), "{why}: {err}");
    }
    hello(&d).await; // the first one still answers

    let other = TempDir::new("taken");
    let (code, err) = beside(&other.0, port);
    assert_eq!(code, Some(2), "another data folder's daemon on the port: {err}");
    let foreign = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let (code, err) = beside(&other.0, foreign.local_addr().unwrap().port());
    assert_eq!(code, Some(2), "another program on the port: {err}");
    drop(first.stdin.take());
    assert!(exited(&mut first).success());
}

#[tokio::test]
async fn a_tab_is_given_the_daemons_data_folder_and_no_other_of_its_variables() {
    let dir = TempDir::new("child-env");
    let (mut daemon, d) = start_with(&dir.0, &[], Stdio::null(), &[("AGENTLOFT_OTHER", "kept-from-children")]);
    let project = d.project().await;
    let mut ws = hello(&d).await;
    let out = dir.0.join("env");
    // `aloft` in a tab finds its daemon through AGENTLOFT_DATA_DIR: a throwaway daemon's tab must reach it, not the
    // default data folder's daemon.
    let script = format!(
        "printf '%s|%s|%s\\n' \"$AGENTLOFT_DATA_DIR\" \"${{AGENTLOFT_OTHER-none}}\" \"${{AGENTLOFT_TOKEN+set}}\" > {0}.part; mv {0}.part {0}",
        out.display()
    );
    let open = json!({"project": project, "launch": {"kind": "command", "argv": ["sh", "-c", script]}, "cols": 80, "rows": 24});
    let answer = request(&mut ws, 1, "terminal.open", open).await;
    assert!(answer["result"]["terminal"].is_number(), "{answer}");
    let deadline = Instant::now() + Duration::from_secs(10);
    let seen = loop {
        if let Ok(text) = std::fs::read_to_string(&out) {
            break text;
        }
        assert!(Instant::now() < deadline, "the tab wrote its environment");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let expected = format!("{}|none|set\n", dir.0.join("data").display());
    assert_eq!(seen, expected, "the data folder, no other AGENTLOFT_ variable of the daemon's, and its own token");
    drop(daemon.stdin.take());
    exited(&mut daemon);
}
