//! `aloft overlay` against a real daemon in this process, with real ptys, on throwaway data: it opens, waits for one line,
//! closes only overlays, and hands the argv over as it is.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

/// A number no other call in this process gets: the clock alone can repeat (macOS counts microseconds), so two tests
/// running at once could name the same folder.
fn unique() -> u32 {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// A private folder under /tmp (short, for the socket path), removed on drop.
struct Folder(PathBuf);

impl Folder {
    fn new() -> Folder {
        use std::os::unix::fs::PermissionsExt;
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = PathBuf::from(format!("/tmp/aloft-ov-{}-{nanos}-{}", std::process::id(), unique()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        Folder(dir.canonicalize().unwrap())
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn start_daemon(data: &Path) -> PathBuf {
    let config = agentloft_daemon::parse_args(["--port".to_string(), "0".to_string()]).unwrap();
    // The children find the daemon's socket through the data folder, as `aloft` in a real tab does.
    let env = vec![
        ("AGENTLOFT_DATA_DIR".to_string(), data.display().to_string()),
        ("PATH".to_string(), "/usr/bin:/bin".to_string()),
    ];
    let spawner = agentloft_daemon::state::Spawner {
        backend: Some(std::sync::Arc::new(agentloft_daemon::terminal::pty::PortablePtyBackend)),
        grid: std::sync::Arc::new(agentloft_daemon::terminal::default_grid),
        env: std::sync::Arc::new(move || env.clone()),
    };
    let data = data.to_path_buf();
    let socket = agentloft_protocol::paths::socket_path(&data).unwrap();
    tokio::spawn(async move {
        if let Err(e) = agentloft_daemon::run(config, data, spawner).await {
            panic!("the daemon stopped: {}", e.message);
        }
    });
    for _ in 0..500 {
        if tokio::net::UnixStream::connect(&socket).await.is_ok() {
            return socket;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the daemon's socket did not appear");
}

/// Waits (at most 10 s) until `path` holds a line that ends the program's report.
async fn read_when(path: &Path, done: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let text = std::fs::read_to_string(path).unwrap_or_default();
        if text.contains(done) {
            return text;
        }
        assert!(Instant::now() < deadline, "{} never got {done:?}: {text:?}", path.display());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// A daemon with one project in `folder/p`, and the local shell connected to it.
struct World {
    folder: Folder,
    socket: PathBuf,
    shell: aloft::Ws,
    project: String,
}

impl World {
    async fn new() -> World {
        let folder = Folder::new();
        let socket = start_daemon(&folder.0.join("data")).await;
        let mut shell = aloft::connect(&socket, "").await.unwrap();
        std::fs::create_dir(folder.0.join("p")).unwrap();
        let project = aloft::call(&mut shell, "project.add", json!({"folder": folder.0.join("p")})).await.unwrap();
        let project = project["id"].as_str().unwrap().to_string();
        World { folder, socket, shell, project }
    }

    fn file(&self, name: &str) -> PathBuf {
        self.folder.0.join(name)
    }

    /// `aloft overlay <args>` at a shell in the project's folder, run to its end: the exit code and the lines printed.
    async fn overlay(&self, args: &[&str]) -> (i32, Vec<String>) {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let code = self.start(args, lines.clone()).await.unwrap();
        (code, lines.lock().unwrap().clone())
    }

    /// The same, started: the lines arrive in `lines` as it prints them.
    fn start(&self, args: &[&str], lines: Arc<Mutex<Vec<String>>>) -> tokio::task::JoinHandle<i32> {
        let mut all = vec!["--project".to_string(), self.folder.0.join("p").display().to_string()];
        if args.first() == Some(&"close") {
            all.clear();
        }
        all.extend(args.iter().map(|a| a.to_string()));
        let socket = self.socket.clone();
        // `run`'s printer is not `Send`: it runs on a thread of its own, as in the real `aloft`.
        tokio::task::spawn_blocking(move || {
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            rt.block_on(aloft::overlay::run(&all, &socket, "", &mut |l| lines.lock().unwrap().push(l.to_string())))
        })
    }

    async fn state(&mut self) -> Value {
        aloft::call(&mut self.shell, "state.sync", json!({})).await.unwrap()
    }

    /// The terminal's tab state (`running`, `exited`), `None` once it is gone.
    async fn tab_state(&mut self, terminal: u64) -> Option<String> {
        let state = self.state().await;
        let tab = state["tabs"].as_array().unwrap().iter().find(|t| t["terminal"] == terminal).cloned()?;
        Some(tab["state"]["kind"].as_str().unwrap().to_string())
    }

    async fn overlays(&mut self) -> Vec<u64> {
        let state = self.state().await;
        let layout =
            state["layouts"].as_array().unwrap().iter().find(|l| l["project"] == self.project.as_str()).cloned();
        let overlays = layout.map(|l| l["layout"]["overlays"].clone()).unwrap_or_default();
        overlays.as_array().cloned().unwrap_or_default().iter().filter_map(|o| o["terminal"].as_u64()).collect()
    }
}

fn terminal_of(line: &str) -> u64 {
    let v: Value = serde_json::from_str(line).unwrap_or_else(|e| panic!("{line}: {e}"));
    assert_eq!(v.as_object().map(|o| o.len()), Some(1), "{line}");
    v["terminal"].as_u64().unwrap_or_else(|| panic!("{line}"))
}

/// Waits (at most 10 s) for `lines` to hold `n` lines.
async fn lines_reach(lines: &Arc<Mutex<Vec<String>>>, n: usize) -> Vec<String> {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let now = lines.lock().unwrap().clone();
        if now.len() >= n {
            return now;
        }
        assert!(Instant::now() < deadline, "{n} lines never came: {now:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn ends(task: tokio::task::JoinHandle<i32>) -> i32 {
    tokio::time::timeout(Duration::from_secs(10), task).await.expect("it ended within 10 s").unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn opens_and_returns() {
    let mut w = World::new().await;
    let up = w.file("up");
    let script = format!("echo up > {}; exec sleep 300", up.display());
    let (code, lines) = w.overlay(&["--size", "80", "--title", "Up", "--", "sh", "-c", &script]).await;
    assert_eq!(code, 0);
    assert_eq!(lines.len(), 1, "{lines:?}");
    let terminal = terminal_of(&lines[0]);
    // It has returned; the program goes on, in the project's stack of overlays.
    read_when(&up, "up").await;
    assert_eq!(w.tab_state(terminal).await.as_deref(), Some("running"));
    assert_eq!(w.overlays().await, [terminal]);
    // `close` ends it.
    assert_eq!(w.overlay(&["close", &terminal.to_string()]).await, (0, vec![]));
    // The program ends on its signal, then the overlay leaves the stack.
    let deadline = Instant::now() + Duration::from_secs(10);
    while !w.overlays().await.is_empty() {
        assert!(Instant::now() < deadline, "the overlay was closed");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn waits_for_one_line() {
    let mut w = World::new().await;
    // A press: one line, and the program goes on.
    let lines = Arc::new(Mutex::new(Vec::new()));
    let task =
        w.start(&["--wait", "--button", "done=Done", "--button", "again=Again", "--", "sleep", "300"], lines.clone());
    let terminal = terminal_of(&lines_reach(&lines, 1).await[0]);
    let pressed = aloft::call(&mut w.shell, "frame.press", json!({"terminal": terminal, "button": "done"})).await;
    assert!(pressed.is_ok(), "{pressed:?}");
    assert_eq!(ends(task).await, 0);
    assert_eq!(lines.lock().unwrap()[1..], [r#"{"button":"done"}"#]);
    assert_eq!(w.tab_state(terminal).await.as_deref(), Some("running"), "a press does not end the program");
    assert_eq!(w.overlay(&["close", &terminal.to_string()]).await.0, 0);

    // An end: its code, printed, and aloft's own is 0.
    let (code, lines) = w.overlay(&["--wait", "--", "sh", "-c", "exit 3"]).await;
    assert_eq!(code, 0);
    terminal_of(&lines[0]);
    assert_eq!(lines[1..], [r#"{"code":3}"#]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_daemon_ends_the_wait() {
    let mut w = World::new().await;
    let lines = Arc::new(Mutex::new(Vec::new()));
    let task = w.start(&["--wait", "--", "sleep", "300"], lines.clone());
    lines_reach(&lines, 1).await;
    let stopped = aloft::call(&mut w.shell, "daemon.stop", json!({})).await;
    assert!(stopped.is_ok(), "{stopped:?}");
    assert_eq!(ends(task).await, 1);
    assert_eq!(lines.lock().unwrap().len(), 1, "no line for a daemon that went away");
}

#[tokio::test(flavor = "multi_thread")]
async fn close_refuses_a_tab() {
    let mut w = World::new().await;
    let launch = json!({"kind": "command", "argv": ["sleep", "300"]});
    let open = json!({"project": w.project, "launch": launch, "cols": 80, "rows": 24});
    let tab = aloft::call(&mut w.shell, "terminal.open", open).await.unwrap()["terminal"].as_u64().unwrap();
    assert_eq!(w.overlay(&["close", &tab.to_string()]).await, (1, vec![]));
    assert_eq!(w.tab_state(tab).await.as_deref(), Some("running"), "the tab goes on");
    assert_eq!(w.overlay(&["close", "999"]).await.0, 1, "nor a terminal that is not there");
}

#[tokio::test(flavor = "multi_thread")]
async fn arguments_are_not_split() {
    let w = World::new().await;
    let out = w.file("argv");
    let given = ["a b", "$HOME", "'q'", "\"d\"", "x;y", "*", "$(echo no)", "tab\there", ""];
    let script = format!("printf '%s\\n' \"$@\" > {}", out.display());
    let mut args = vec!["--wait", "--", "sh", "-c", &script, "sh"];
    args.extend(given);
    let (code, lines) = w.overlay(&args).await;
    assert_eq!((code, &lines[1..]), (0, &[r#"{"code":0}"#.to_string()][..]), "{lines:?}");
    let got = std::fs::read_to_string(&out).unwrap();
    assert_eq!(got, given.iter().map(|a| format!("{a}\n")).collect::<String>());
}
