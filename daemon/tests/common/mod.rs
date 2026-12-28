//! The real daemon binary on a data folder of its own, and the clients the access tests need: a WebSocket that keeps
//! every frame it saw, a raw HTTP POST (so the Origin is exactly what the test writes), and the local socket.

#![allow(dead_code)]

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;

pub const WAIT: Duration = Duration::from_secs(10);

/// How long a test daemon may take to say where it listens.
pub const START: Duration = Duration::from_secs(30);

/// The folders a test daemon's PATH ends with, after its shims: the system's own, where no agent CLI is installed.
pub const SYSTEM_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

/// The stand-in agent, built beside the daemon (`testkit/stand-in-agent`). Fails, never skips, when it is not built.
pub fn stand_in() -> PathBuf {
    let path = Path::new(env!("CARGO_BIN_EXE_agentloft-daemon")).with_file_name("stand-in-agent");
    assert!(path.is_file(), "{} is missing: run `cargo build -p stand-in-agent`", path.display());
    if let Err(e) = stand_in_from(&path, &stand_in_sources()) {
        panic!("{e}");
    }
    path
}

/// The stand-in's own folder in the repository.
pub fn stand_in_sources() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../testkit/stand-in-agent")
}

/// What the stand-in is built from, as one hash: the build script's own function.
mod stand_in_sources {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../testkit/stand-in-agent/sources.rs"));
}

/// Whether the stand-in at `binary` was built from the sources in `sources`. Cargo builds it only when asked: one
/// built from other sources answers as that stand-in did. By the hash its build stamped into it, never by the files'
/// times: a checkout or a file cargo does not build from (its README, its own tests) changes those.
pub fn stand_in_from(binary: &Path, sources: &Path) -> Result<(), String> {
    let out = Command::new(binary).arg("--stand-in-sources").stdin(Stdio::null()).output().unwrap();
    let built = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let tree = stand_in_sources::hash(sources);
    if out.status.success() && built == tree {
        return Ok(());
    }
    Err(format!(
        "{} was built from other sources ({built:?}, these are {tree}): run `cargo build -p stand-in-agent`",
        binary.display()
    ))
}

/// Writes `<dir>/shims/claude` and `<dir>/shims/codex` (and `aloft`): wrapper scripts (never links, which a lookup by real path would
/// name `stand-in-agent`) that run the stand-in as that CLI, keeping its sessions in `<dir>/stand-in`. Answers the
/// folder. A test daemon's PATH starts with it, so `claude` and `codex` are never the real ones.
pub fn shims(dir: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let shims = dir.join("shims");
    let state = dir.join("stand-in");
    std::fs::create_dir_all(&shims).unwrap();
    let program = Path::new(env!("CARGO_BIN_EXE_agentloft-daemon")).with_file_name("stand-in-agent");
    for name in ["claude", "codex"] {
        let script =
            format!("#!/bin/sh\nexec '{}' --as {name} --state '{}' \"$@\"\n", program.display(), state.display());
        let file = shims.join(name);
        std::fs::write(&file, script).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    // `aloft`, as a person who installed agentloft has it on their PATH: an agent runs plugin commands with it.
    let aloft = shims.join("aloft");
    let script = format!("#!/bin/sh\nexec '{}' \"$@\"\n", program.with_file_name("aloft").display());
    std::fs::write(&aloft, script).unwrap();
    std::fs::set_permissions(&aloft, std::fs::Permissions::from_mode(0o755)).unwrap();
    shims
}

/// The daemon's arguments with the test knob `loginPath` set to `path` (unless the test set its own): the daemon then
/// finds programs on it, never on the login shell's PATH, which macOS's `path_helper` reorders. Every test daemon gets
/// test knobs, so none sees a bundled plugin it did not ask for.
pub fn with_login_path(args: &[&str], path: &str) -> Vec<String> {
    let mut out: Vec<String> = args.iter().map(|a| a.to_string()).collect();
    match out.iter().position(|a| a == "--plugin-test") {
        Some(i) => {
            let mut knobs: serde_json::Value = serde_json::from_str(&out[i + 1]).expect("--plugin-test takes JSON");
            let map = knobs.as_object_mut().expect("--plugin-test takes an object");
            map.entry("loginPath").or_insert_with(|| json!(path));
            out[i + 1] = knobs.to_string();
        }
        None => out.extend(["--plugin-test".to_string(), json!({ "loginPath": path }).to_string()]),
    }
    out
}

/// The PATH a test daemon and its `aloft` get: the shims, then [`SYSTEM_PATH`].
pub fn test_path(dir: &Path) -> String {
    format!("{}:{SYSTEM_PATH}", shims(dir).display())
}

/// A folder under /tmp (short enough for the socket path), removed on drop.
pub struct Folder(pub PathBuf);

impl Folder {
    /// A new folder, never one that exists: the clock alone does not tell tests that start together apart (macOS gives
    /// it in microseconds), and two daemons on one data folder leave one of them without its own.
    pub fn new(tag: &str) -> Folder {
        Folder::padded(tag, 0)
    }

    /// [`Folder::new`], its path exactly `len` bytes as the system spells it (macOS: `/private/tmp/…`), whatever the
    /// process id and the counter: for the tests that need a path near a limit.
    pub fn of_length(tag: &str, len: usize) -> Folder {
        let folder = Folder::padded(tag, len);
        assert_eq!(folder.0.as_os_str().len(), len, "{}", folder.0.display());
        folder
    }

    /// A new folder, its path padded with `x` to `len` bytes when it is shorter.
    fn padded(tag: &str, len: usize) -> Folder {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        loop {
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let name = format!("agentloft-{tag}-{}-{n}", std::process::id());
            let tmp = Path::new("/tmp").canonicalize().unwrap();
            let short = tmp.as_os_str().len() + 1 + name.len();
            let dir = tmp.join(format!("{name}{}", "x".repeat(len.saturating_sub(short))));
            match std::fs::create_dir(&dir) {
                Ok(()) => return Folder(dir.canonicalize().unwrap()),
                // Left by an earlier run whose process had this id: take the next.
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("{}: {e}", dir.display()),
            }
        }
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        // The daemon installs a plugin host's runtime read-only: give the folders their write bit back, or the removal
        // stops at them and leaves the folder in /tmp.
        fn writable(dir: &Path) {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
            for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                if entry.file_type().is_ok_and(|t| t.is_dir()) {
                    writable(&entry.path());
                }
            }
        }
        writable(&self.0);
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The daemon, stopped (stdin closed, then killed) when dropped. Its stderr is kept.
pub struct Daemon {
    child: Child,
    pub port: u16,
    pub data: PathBuf,
    pub token: String,
    pub stderr: Arc<Mutex<String>>,
}

impl Daemon {
    pub fn start(dir: &Path) -> Daemon {
        Daemon::start_with(dir, &[])
    }

    /// [`Daemon::start`], with these variables in the daemon's environment as well (a fake program on `PATH`).
    pub fn start_with(dir: &Path, envs: &[(&str, &std::ffi::OsStr)]) -> Daemon {
        Daemon::start_args(dir, envs, &[])
    }

    /// [`Daemon::start_with`], with these arguments as well (`--plugin-test`).
    pub fn start_args(dir: &Path, envs: &[(&str, &std::ffi::OsStr)], args: &[&str]) -> Daemon {
        let data = dir.join("data");
        // What is dropped on a terminal goes to the system's temporary folder: the test's own here.
        let tmp = dir.join(".tmp");
        std::fs::create_dir_all(&tmp).unwrap();
        let args = with_login_path(args, &test_path(dir));
        let mut child = Command::new(env!("CARGO_BIN_EXE_agentloft-daemon"))
            .args(["--exit-with-stdin", "--port", "0"])
            .args(&args)
            // Never the runner's PATH, where the real `claude` and `codex` may be: the shims and the system's folders.
            // A test's own PATH (a fake program) comes after and wins.
            .env("PATH", test_path(dir))
            .envs(envs.iter().copied())
            .env("AGENTLOFT_DATA_DIR", &data)
            .env("TMPDIR", &tmp)
            .env("HOME", dir)
            // Never the person's own shell (its rc files, its history written into `dir`): plain sh, as the e2e
            // fixture does.
            .env("SHELL", "/bin/sh")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = Arc::new(Mutex::new(String::new()));
        let pipe = child.stderr.take().unwrap();
        let keep = stderr.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                let mut s = keep.lock().unwrap();
                s.push_str(&line);
                s.push('\n');
            }
        });
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut line = String::new();
            let _ = BufReader::new(stdout).read_line(&mut line);
            let _ = tx.send(line);
        });
        // Longer than WAIT: a debug daemon's start, on a machine busy with other suites, has taken more than 10 s.
        let line = rx.recv_timeout(START);
        let port = match line
            .as_deref()
            .ok()
            .and_then(|l| l.trim().strip_prefix("listening "))
            .and_then(|addr| addr.rsplit_once(':'))
            .and_then(|(_, port)| port.parse().ok())
        {
            Some(port) => port,
            None => {
                // What the daemon said, and whether it is still there, so the failure reads its cause.
                std::thread::sleep(Duration::from_millis(200));
                let exit = child.try_wait().ok().flatten();
                let _ = child.kill();
                let _ = child.wait();
                panic!(
                    "the daemon did not say where it listens: {line:?}, exit {exit:?}, stderr:\n{}",
                    stderr.lock().unwrap()
                );
            }
        };
        let token = std::fs::read_to_string(data.join("local-token")).expect("the token file");
        Daemon { child, port, data, token, stderr }
    }

    pub fn origin(&self) -> String {
        format!("http://localhost:{}", self.port)
    }

    /// Closes stdin and waits (bounded) for the daemon to exit.
    pub fn stop(&mut self) {
        drop(self.child.stdin.take());
        let deadline = std::time::Instant::now() + WAIT;
        while self.child.try_wait().unwrap().is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Daemon {
    /// Stopped as a person stops it (it closes its terminals and waits for what they started), then killed if it is
    /// still there: whatever its terminals ran is gone before a `Folder` dropped after it is removed.
    fn drop(&mut self) {
        self.stop();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub type Tcp = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;
pub type Unix = tokio_tungstenite::WebSocketStream<tokio::net::UnixStream>;

/// A WebSocket that records every text frame it receives, and its close code.
pub struct Ws<S> {
    pub ws: tokio_tungstenite::WebSocketStream<S>,
    pub seen: Vec<String>,
    pub closed: Option<u16>,
    next_id: u32,
}

impl<S> Ws<S>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    fn new(ws: tokio_tungstenite::WebSocketStream<S>) -> Ws<S> {
        Ws { ws, seen: Vec::new(), closed: None, next_id: 1 }
    }

    /// The next text frame, or `None` once the socket closed (its code in `closed`).
    pub async fn next_text(&mut self) -> Option<Value> {
        loop {
            let msg = tokio::time::timeout(WAIT, self.ws.next()).await.expect("a frame within 10 s");
            match msg {
                Some(Ok(Message::Text(t))) => {
                    self.seen.push(t.as_str().to_string());
                    return Some(serde_json::from_str(t.as_str()).unwrap());
                }
                Some(Ok(Message::Close(frame))) => {
                    self.closed = Some(frame.map_or(1005, |f| u16::from(f.code)));
                    return None;
                }
                Some(Ok(_)) => continue,
                Some(Err(_)) | None => return None,
            }
        }
    }

    pub async fn hello(&mut self, token: &str) -> Value {
        let hello = json!({"type": "hello", "token": token, "protocol": agentloft_protocol::PROTOCOL_VERSION});
        self.ws.send(Message::text(hello.to_string())).await.unwrap();
        self.next_text().await.expect("an answer to hello")
    }

    /// A request; returns the whole answer (`result` or `error`), keeping the frames before it.
    pub async fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let req = json!({"type": "request", "id": id, "method": method, "params": params});
        self.ws.send(Message::text(req.to_string())).await.unwrap();
        loop {
            let v = self.next_text().await.unwrap_or_else(|| panic!("closed before answering {method}"));
            if v["id"] == id {
                return v;
            }
        }
    }

    /// Reads what arrives for `wait`, without failing when nothing does.
    pub async fn drain(&mut self, wait: Duration) {
        let _ = tokio::time::timeout(wait, async { while self.next_text().await.is_some() {} }).await;
    }
}

pub async fn tcp(d: &Daemon) -> Ws<tokio::net::TcpStream> {
    tcp_as(d, &format!("localhost:{}", d.port)).await
}

/// Waits until the agent's screen in `terminal` has bracketed paste on. It says that it waits from a hook, just before its
/// prompt: between the two it takes no text.
pub async fn at_its_prompt(d: &Daemon, terminal: u64) {
    let mut ws = tcp(d).await;
    ws.hello(&d.token).await;
    ws.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    let on = b"\x1b[?2004h";
    let mut seen: Vec<u8> = Vec::new();
    let shown = async {
        while !seen.windows(on.len()).any(|w| w == on) {
            match ws.ws.next().await {
                Some(Ok(Message::Binary(b))) => seen.extend_from_slice(&b),
                Some(Ok(_)) => {}
                other => panic!("closed before the prompt: {other:?}"),
            }
        }
    };
    tokio::time::timeout(WAIT, shown).await.expect("the prompt within 10 s");
}

/// A connection on loopback that asks for `host`, as through a proxy on this computer.
pub async fn tcp_as(d: &Daemon, host: &str) -> Ws<tokio::net::TcpStream> {
    tcp_at(&format!("127.0.0.1:{}", d.port), host).await
}

/// A connection to `at` that asks for `host`.
pub async fn tcp_at(at: &str, host: &str) -> Ws<tokio::net::TcpStream> {
    let stream = tokio::net::TcpStream::connect(at).await.unwrap();
    let url = format!("ws://{host}/ws");
    Ws::new(tokio_tungstenite::client_async(url, stream).await.unwrap().0)
}

pub async fn unix(d: &Daemon) -> Ws<tokio::net::UnixStream> {
    let stream = tokio::net::UnixStream::connect(d.data.join("run/aloft.sock")).await.unwrap();
    Ws::new(tokio_tungstenite::client_async("ws://localhost/ws", stream).await.unwrap().0)
}

/// `POST /auth/redeem` from our own origin: the status and the body.
pub async fn redeem(d: &Daemon, kind: &str, secret: &str) -> (u16, Vec<u8>) {
    let body = json!({"kind": kind, "secret": secret}).to_string();
    let head = format!(
        "POST /auth/redeem HTTP/1.1\r\nHost: localhost:{p}\r\nOrigin: http://localhost:{p}\r\nContent-Type: \
         application/json\r\nUser-Agent: Mozilla/5.0 Firefox/140.0\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len(),
        p = d.port
    );
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", d.port)).await.unwrap();
    s.write_all(head.as_bytes()).await.unwrap();
    s.write_all(body.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    let _ = tokio::time::timeout(WAIT, s.read_to_end(&mut out)).await;
    let split = out.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
    let status = String::from_utf8_lossy(&out[..split]).split(' ').nth(1).unwrap().parse().unwrap();
    (status, out[split..].to_vec())
}

/// The credential from a 200 redeem.
pub fn credential(answer: &(u16, Vec<u8>)) -> String {
    assert_eq!(answer.0, 200, "redeem: {}", String::from_utf8_lossy(&answer.1));
    serde_json::from_slice::<Value>(&answer.1).unwrap()["credential"].as_str().unwrap().to_string()
}

/// The secret in a link's fragment.
pub fn secret(link: &str) -> String {
    link.rsplit_once('#').expect("a link with a fragment").1.to_string()
}
