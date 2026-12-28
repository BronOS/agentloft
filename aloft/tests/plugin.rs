//! `aloft plugin` against a real daemon in this process, on throwaway data: an install shows what it asks for and
//! waits for a yes, without a terminal it needs `--yes`, a downgrade needs its own yes, and the list says what is in.

use aloft::plugin::{Answers, Ask, Cmd, execute};

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

/// A number no other call in this process gets, for folder names.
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
        let dir = PathBuf::from(format!("/tmp/aloft-pl-{}-{nanos}-{}", std::process::id(), unique()));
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

/// A daemon in this process on `data`; its socket.
async fn start_daemon(data: &Path) -> PathBuf {
    // Under test knobs the daemon sees no bundled plugin, so the list holds only what a test installs.
    let args = ["--port", "0", "--plugin-test", "{}"];
    let config = agentloft_daemon::parse_args(args.map(String::from)).unwrap();
    let env = vec![("PATH".to_string(), "/usr/bin:/bin".to_string())];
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

/// A daemon with one open project in `folder/p`.
struct World {
    folder: Folder,
    socket: PathBuf,
}

impl World {
    async fn new() -> World {
        let folder = Folder::new();
        let socket = start_daemon(&folder.0.join("data")).await;
        let mut shell = aloft::connect(&socket, "").await.unwrap();
        std::fs::create_dir(folder.0.join("p")).unwrap();
        aloft::call(&mut shell, "project.add", json!({"folder": folder.0.join("p")})).await.unwrap();
        World { folder, socket }
    }

    fn project(&self) -> PathBuf {
        self.folder.0.join("p")
    }

    /// A plugin folder `name` holding this manifest.
    fn plugin(&self, name: &str, manifest: &Value) -> PathBuf {
        let dir = self.folder.0.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
        std::fs::write(dir.join("main.ts"), "export default {}").unwrap();
        dir
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let mut shell = aloft::connect(&self.socket, "").await.unwrap();
        aloft::call(&mut shell, method, params).await
    }
}

fn manifest(id: &str, version: &str, extra: Value) -> Value {
    let mut m = json!({
        "api": 2, "id": id, "name": "N", "version": version, "sdk": "^1.0", "scope": "project", "main": "main.ts",
    });
    for (k, v) in extra.as_object().unwrap() {
        m[k] = v.clone();
    }
    m
}

/// Answers every question with `answer` and keeps the questions; at most 10, so a loop shows as a failure.
struct Asked {
    answer: Option<bool>,
    questions: Vec<String>,
}

impl Ask for Asked {
    fn ask(&mut self, question: &str) -> Option<bool> {
        assert!(self.questions.len() < 10, "asked too often: {:?}", self.questions);
        self.questions.push(question.to_string());
        self.answer
    }
}

async fn run(w: &World, cmd: Cmd, answer: Option<bool>) -> (Result<(), String>, Vec<String>, Vec<String>) {
    let mut out = Vec::new();
    let mut ask = Asked { answer, questions: Vec::new() };
    let done = execute(cmd, &w.socket, "", &mut out, &mut ask).await;
    let lines = String::from_utf8(out).unwrap().lines().map(str::to_string).collect();
    (done, lines, ask.questions)
}

fn link(dir: PathBuf, answers: Answers) -> Cmd {
    Cmd::Link { dir, answers }
}

#[tokio::test]
async fn an_install_shows_what_it_asks_for_and_waits_for_a_yes() {
    let w = World::new().await;
    let dir = w.plugin("one", &manifest("dev.al.one", "1.0.0", json!({"capabilities": {"run": ["git"]}})));
    let answers = Answers { project: Some(w.project()), ..Answers::default() };
    let (done, lines, asked) = run(&w, link(dir, answers), Some(true)).await;
    done.unwrap();
    assert_eq!(asked, ["Approve?"]);
    assert!(lines.iter().any(|l| l.contains("git")), "the permission is shown before the question: {lines:?}");
    assert_eq!(lines.last().unwrap(), "installed dev.al.one 1.0.0, on in this project");
    let (done, lines, _) = run(&w, Cmd::List, None).await;
    done.unwrap();
    assert_eq!(lines, ["dev.al.one\t1.0.0\tok\ton in 1 project"]);
}

#[tokio::test]
async fn a_no_or_no_terminal_installs_nothing() {
    let w = World::new().await;
    let dir = w.plugin("two", &manifest("dev.al.two", "1.0.0", json!({})));
    let (done, _, asked) = run(&w, link(dir.clone(), Answers::default()), Some(false)).await;
    assert_eq!(done.unwrap_err(), "not installed");
    assert_eq!(asked, ["Approve?"]);
    let (done, _, _) = run(&w, link(dir, Answers::default()), None).await;
    assert!(done.unwrap_err().contains("--yes"));
    let list = w.call("plugin.list", json!({})).await.unwrap();
    assert_eq!(list["plugins"], json!([]));
}

#[tokio::test]
async fn a_downgrade_needs_its_own_yes() {
    let w = World::new().await;
    let dir = w.plugin("down", &manifest("dev.al.down", "1.1.0", json!({})));
    let yes = Answers { yes: true, ..Answers::default() };
    run(&w, link(dir.clone(), yes.clone()), None).await.0.unwrap();
    w.plugin("down", &manifest("dev.al.down", "1.0.0", json!({})));
    let (done, _, _) = run(&w, link(dir.clone(), yes.clone()), None).await;
    assert!(done.unwrap_err().contains("--downgrade"));
    let (done, _, asked) = run(&w, link(dir.clone(), yes.clone()), Some(false)).await;
    assert_eq!(done.unwrap_err(), "not installed");
    assert_eq!(asked, ["This is older than 1.1.0. Install the older version?"]);
    let down = Answers { downgrade: true, ..yes };
    run(&w, link(dir, down), None).await.0.unwrap();
    let list = w.call("plugin.list", json!({})).await.unwrap();
    assert_eq!(list["plugins"][0]["version"], "1.0.0");
}
