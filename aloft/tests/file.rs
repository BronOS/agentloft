//! `aloft file` against a real daemon in this process, on throwaway data: a file opens at its line from any folder of the
//! project, a refusal is an exit code, and an agent in a tab opens one too, in the background.

use std::path::{Path, PathBuf};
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
        let dir = PathBuf::from(format!("/tmp/aloft-fi-{}-{nanos}-{}", std::process::id(), unique()));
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
    let mut config = agentloft_daemon::parse_args(["--port".to_string(), "0".to_string()]).unwrap();
    // This process starts `aloft` itself, without a token, beside the daemon it runs: the person at a shell.
    config.hosted = true;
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

/// `aloft file <args>` at a shell in `cwd`: its exit code, output and errors.
async fn file(folder: &Folder, cwd: &str, args: &[&str]) -> (Option<i32>, String, String) {
    let out = tokio::process::Command::new(env!("CARGO_BIN_EXE_aloft"))
        .arg("file")
        .args(args)
        .current_dir(folder.0.join(cwd))
        .env("AGENTLOFT_DATA_DIR", folder.0.join("data"))
        .env_remove("AGENTLOFT_TOKEN")
        .output()
        .await
        .unwrap();
    let text = |bytes: Vec<u8>| String::from_utf8(bytes).unwrap();
    (out.status.code(), text(out.stdout), text(out.stderr))
}

/// A project `p` with a few files, its daemon, a shell's connection and the project's id.
async fn started() -> (Folder, PathBuf, aloft::Ws, String) {
    let folder = Folder::new();
    std::fs::create_dir_all(folder.0.join("p/src")).unwrap();
    std::fs::create_dir(folder.0.join("beside")).unwrap();
    for (name, text) in [
        ("p/src/a.rs", "fn a() {}\n"),
        ("p/log:12", "x"),
        ("p/b.md", "# b\n"),
        ("secret", "S"),
        ("beside/plan.md", "P"),
    ] {
        std::fs::write(folder.0.join(name), text).unwrap();
    }
    let socket = start_daemon(&folder.0.join("data")).await;
    let mut shell = aloft::connect(&socket, "").await.unwrap();
    let project = aloft::call(&mut shell, "project.add", json!({"folder": folder.0.join("p")})).await.unwrap();
    let project = project["id"].as_str().unwrap().to_string();
    (folder, socket, shell, project)
}

async fn files(shell: &mut aloft::Ws) -> Vec<Value> {
    aloft::call(shell, "state.sync", json!({})).await.unwrap()["files"].as_array().unwrap().clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shell_opens_a_file_at_its_line() {
    let (folder, _, mut shell, _) = started().await;
    let (code, out, err) = file(&folder, "p/src", &["open", "a.rs:7"]).await;
    assert_eq!((code, err.as_str()), (Some(0), ""));
    assert_eq!(out.lines().count(), 1, "{out}");
    let said: Value = serde_json::from_str(&out).unwrap();
    assert_eq!((&said["path"], &said["line"]), (&json!("src/a.rs"), &json!(7)));
    let open = files(&mut shell).await;
    assert_eq!((&open[0]["id"], &open[0]["line"], &open[0]["preview"]), (&said["file"], &json!(7), &json!(false)));

    // From a folder below, and by a name that only looks like a line.
    let (code, out, _) = file(&folder, "p/src", &["open", "../log:12"]).await;
    let said: Value = serde_json::from_str(&out).unwrap();
    assert_eq!((code, &said["path"], said.get("line")), (Some(0), &json!("log:12"), None));
    // From elsewhere, with the project named.
    let project = folder.0.join("p").display().to_string();
    let (code, out, _) = file(&folder, "p", &["open", "--project", &project, "b.md"]).await;
    assert_eq!(code, Some(0), "{out}");
    assert_eq!(files(&mut shell).await.len(), 3);

    for (args, exit, why) in [
        // Beside agentloft's own data: a folder nobody is asked about.
        (&["open", "../secret"][..], 1, "agentloft never shows its own data folder"),
        (&["open", "gone.md:3"], 1, "no such file"),
        (&["open", "src"], 1, "not a file"),
        (&["open"], 2, "usage"),
        (&["close", "1"], 2, "usage"),
    ] {
        let (code, out, err) = file(&folder, "p", args).await;
        assert_eq!((code, out.as_str()), (Some(exit), ""), "{args:?}");
        assert!(err.contains(why), "{args:?}: {err}");
    }
    assert_eq!(files(&mut shell).await.len(), 3);
}

/// A file outside the project opens a pane that asks the person, and the command says that it waits for them.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_outside_waits_for_the_person() {
    let (folder, _, mut shell, _) = started().await;
    let beside = folder.0.canonicalize().unwrap().join("beside");
    let (code, said, err) = file(&folder, "p", &["open", "../beside/plan.md"]).await;
    assert_eq!((code, err.as_str()), (Some(0), ""));
    let said: Vec<Value> = said.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let open = files(&mut shell).await;
    assert_eq!(said[0], json!({"file": open[0]["id"], "path": beside.join("plan.md")}));
    assert_eq!((said.len(), &said[1]["folder"], said[1]["waiting"].is_string()), (2, &json!(beside), true));
    assert_eq!(open[0]["asks"], json!(beside));
}

/// Whatever opens it, the answer names the file by its path in the project.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_opens_with_a_command_has_the_same_path() {
    let (folder, _, mut shell, _) = started().await;
    let opener = json!({"kind": "command", "argv": ["/bin/sleep", "300", "{file}"]});
    let choice = json!({"kind": ".rs", "choice": {"opener": opener, "place": "tab"}});
    aloft::call(&mut shell, "files.setType", choice).await.unwrap();
    let (code, out, err) = file(&folder, "p/src", &["open", "./a.rs:7"]).await;
    assert_eq!((code, err.as_str()), (Some(0), ""));
    let said: Value = serde_json::from_str(&out).unwrap();
    let state = aloft::call(&mut shell, "state.sync", json!({})).await.unwrap();
    let tab = state["tabs"].as_array().unwrap().iter().find(|t| t["file"]["path"] == "src/a.rs").cloned().unwrap();
    assert_eq!(said, json!({"terminal": tab["terminal"], "path": "src/a.rs"}));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_in_a_tab_opens_a_file_of_its_project() {
    let (folder, _, mut shell, project) = started().await;
    let out = folder.0.join("out");
    let script = format!(
        "{aloft} file open src/a.rs:2 > {out} 2>&1; echo \"exit=$?\" >> {out}; \
         {aloft} file open --project /tmp b.md >> {out} 2>&1; echo \"exit=$?\" >> {out}; echo done >> {out}",
        aloft = env!("CARGO_BIN_EXE_aloft"),
        out = out.display(),
    );
    let launch = json!({"kind": "command", "argv": ["/bin/sh", "-c", script]});
    let open = json!({"project": project, "launch": launch, "cols": 80, "rows": 24});
    let terminal = aloft::call(&mut shell, "terminal.open", open).await.unwrap()["terminal"].clone();
    let deadline = Instant::now() + Duration::from_secs(10);
    let said = loop {
        let said = std::fs::read_to_string(&out).unwrap_or_default();
        if said.contains("done") {
            break said;
        }
        assert!(Instant::now() < deadline, "{said}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let lines: Vec<&str> = said.lines().collect();
    assert!(lines[0].contains("\"src/a.rs\"") && lines[1] == "exit=0", "{said}");
    assert!(lines[2].contains("--project is for a shell") && said.contains("exit=2"), "{said}");
    let open = files(&mut shell).await;
    assert_eq!(open.len(), 1);
    assert_eq!((&open[0]["openedBy"], &open[0]["line"], &open[0]["preview"]), (&terminal, &json!(2), &json!(false)));
}

/// Typed at the prompt of the person's own shell, the file names that terminal, so its window can bring it in front. Run
/// by a program in that shell, as an agent started by hand there would, it does not.
#[tokio::test(flavor = "multi_thread")]
async fn what_the_person_types_in_a_tab_s_shell_is_theirs() {
    let (folder, _, mut shell, project) = started().await;
    let open = json!({"project": project, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    let terminal = aloft::call(&mut shell, "terminal.open", open).await.unwrap()["terminal"].clone();
    let attach = json!({"terminal": terminal, "cols": 80, "rows": 24});
    aloft::call(&mut shell, "terminal.attach", attach).await.unwrap();
    let aloft = env!("CARGO_BIN_EXE_aloft");
    let script = folder.0.join("run");
    std::fs::write(&script, format!("{aloft} file open b.md\n:\n")).unwrap();
    for (typed, path, by) in [
        (format!("{aloft} file open src/a.rs:2\r"), "src/a.rs", Some(&terminal)),
        (format!("/bin/sh {}\r", script.display()), "b.md", None),
    ] {
        aloft::call(&mut shell, "terminal.input", json!({"terminal": terminal, "data": typed})).await.unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let opened = loop {
            if let Some(f) = files(&mut shell).await.into_iter().find(|f| f["path"] == path) {
                break f;
            }
            assert!(Instant::now() < deadline, "{path} was not opened");
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        assert_eq!((&opened["openedBy"], opened.get("typedIn")), (&terminal, by), "{path}");
    }
}
