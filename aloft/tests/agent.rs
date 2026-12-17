//! `aloft` run inside a terminal the daemon started: it connects as that terminal's agent (its `AGENTLOFT_TOKEN`), not
//! as the local shell, so a sign-in link (access.widen) is refused; the token dies with the run. A real daemon in this
//! process with real ptys, and the real `aloft` binary in the tab.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::json;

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
        let dir = PathBuf::from(format!("/tmp/aloft-agent-{}-{nanos}-{}", std::process::id(), unique()));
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

#[tokio::test(flavor = "multi_thread")]
async fn aloft_in_a_tab_is_its_agent_and_is_refused_a_link() {
    let folder = Folder::new();
    let data = folder.0.join("data");
    let socket = start_daemon(&data).await;
    let mut shell = aloft::connect(&socket, "").await.unwrap();
    let project = aloft::call(&mut shell, "project.add", json!({"folder": folder.0})).await.unwrap();
    let project = project["id"].as_str().unwrap().to_string();
    let (out, token, go) = (folder.0.join("out"), folder.0.join("token"), folder.0.join("go"));

    // The tab's program: `aloft open --print`, its exit status, then its token; it ends when the test says so.
    let script = format!(
        "{aloft} open --print > {out} 2>&1; echo \"exit=$?\" >> {out}; printf '%s\\n' \"$AGENTLOFT_TOKEN\" > {token}; \
         while [ ! -e {go} ]; do sleep 0.05; done",
        aloft = env!("CARGO_BIN_EXE_aloft"),
        out = out.display(),
        token = token.display(),
        go = go.display(),
    );
    let launch = json!({"kind": "command", "argv": ["/bin/sh", "-c", script]});
    let open = json!({"project": project, "launch": launch, "cols": 80, "rows": 24});
    let terminal = aloft::call(&mut shell, "terminal.open", open).await.unwrap()["terminal"].clone();

    let said = read_when(&out, "exit=").await;
    assert!(said.contains("exit=1"), "refused: {said}");
    assert!(!said.contains("/open#"), "no link reached an agent: {said}");
    let token = read_when(&token, "\n").await.trim().to_string();
    assert!(!token.is_empty(), "the tab got a token");

    // While the run lives, the token is its agent: it connects, and is refused what the local shell may do.
    let mut agent = aloft::connect(&socket, &token).await.expect("the agent connects");
    let err = aloft::call(&mut agent, "access.pairLink", json!({})).await.unwrap_err();
    assert!(!err.contains("does not know"), "known, and refused for what it is: {err}");
    drop(agent);

    // The program ends; its tab closes ("Close a tab when its program exits" is on by default), and the run's token
    // is gone with it.
    std::fs::write(&go, "").unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match aloft::connect(&socket, &token).await {
            Err(e) => {
                assert!(e.contains("does not know"), "{e}");
                break;
            }
            Ok(_) => assert!(Instant::now() < deadline, "the token still works after the run ended"),
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // The token is forgotten first and the tab closed after, so the tab may still be listed (exited) for a moment.
    loop {
        let state = aloft::call(&mut shell, "state.sync", json!({})).await.unwrap();
        let tab = state["tabs"].as_array().unwrap().iter().find(|t| t["terminal"] == terminal).cloned();
        let Some(tab) = tab else { break };
        assert!(Instant::now() < deadline, "the tab closed with its run: {tab}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // And the local shell, with no token, still gets its link: the refusal above was the agent's.
    let link = aloft::call(&mut shell, "access.pairLink", json!({})).await.unwrap();
    assert!(link["link"].as_str().is_some_and(|l| l.contains("/open#")), "{link}");
}

/// An agent's overlay is in its own project: `aloft overlay` in a tab opens there and waits as at a shell, `--project` is a usage
/// error, and the daemon refuses its own `overlay.open` naming another project, sent raw past `aloft`'s checks.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_cannot_name_another_project() {
    let folder = Folder::new();
    let socket = start_daemon(&folder.0.join("data")).await;
    let mut shell = aloft::connect(&socket, "").await.unwrap();
    let add = async |shell: &mut aloft::Ws, name: &str| {
        std::fs::create_dir(folder.0.join(name)).unwrap();
        let p = aloft::call(shell, "project.add", json!({"folder": folder.0.join(name)})).await.unwrap();
        p["id"].as_str().unwrap().to_string()
    };
    let (mine, other) = (add(&mut shell, "mine").await, add(&mut shell, "other").await);
    let (usage, waited, token, go) =
        (folder.0.join("usage"), folder.0.join("waited"), folder.0.join("token"), folder.0.join("go"));
    let script = format!(
        "{aloft} overlay --project {other} -- true > {usage} 2>&1; echo \"exit=$?\" >> {usage}; \
         {aloft} overlay --wait -- sh -c 'exit 4' > {waited} 2>&1; echo \"exit=$?\" >> {waited}; \
         printf '%s\\n' \"$AGENTLOFT_TOKEN\" > {token}; while [ ! -e {go} ]; do sleep 0.05; done",
        aloft = env!("CARGO_BIN_EXE_aloft"),
        other = folder.0.join("other").display(),
        usage = usage.display(),
        waited = waited.display(),
        token = token.display(),
        go = go.display(),
    );
    let launch = json!({"kind": "command", "argv": ["/bin/sh", "-c", script]});
    let open = json!({"project": mine, "launch": launch, "cols": 80, "rows": 24});
    aloft::call(&mut shell, "terminal.open", open).await.unwrap();

    let said = read_when(&usage, "exit=").await;
    assert!(said.contains("exit=2") && said.contains("--project"), "a usage error: {said}");
    let said = read_when(&waited, "exit=").await;
    let lines: Vec<&str> = said.lines().collect();
    assert_eq!(lines.len(), 3, "{said}");
    assert!(lines[0].starts_with("{\"terminal\":"), "{said}");
    assert_eq!(lines[1..], ["{\"code\":4}", "exit=0"], "{said}");

    let token = read_when(&token, "\n").await.trim().to_string();
    let mut agent = aloft::connect(&socket, &token).await.unwrap();
    let launch = json!({"kind": "command", "argv": ["sleep", "300"]});
    let err = aloft::call(&mut agent, "overlay.open", json!({"project": other, "launch": launch})).await.unwrap_err();
    assert!(err.starts_with("refused:"), "{err}");
    let opened = aloft::call(&mut agent, "overlay.open", json!({"project": mine, "launch": launch})).await;
    let terminal = opened.unwrap_or_else(|e| panic!("its own project: {e}"))["terminal"].clone();
    assert!(aloft::call(&mut agent, "overlay.close", json!({"terminal": terminal})).await.is_ok());
    std::fs::write(&go, "").unwrap();
}
