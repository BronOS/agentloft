//! A plugin's own command through `aloft <name>`, against a real daemon in this process: a core name always wins, and
//! a name no plugin has falls to usage.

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
    // The pinned Deno the daemon's own tests use (scripts/fetch-deno), named by the test knob: an in-process
    // daemon finds none beside the test binary.
    let deno = Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/runtime/deno");
    let deno = deno.canonicalize().unwrap_or_else(|e| panic!("{}: {e}: run scripts/fetch-deno", deno.display()));
    let knobs = json!({ "denoPath": deno }).to_string();
    let args = ["--port", "0", "--plugin-test", &knobs].map(str::to_string);
    let mut config = agentloft_daemon::parse_args(args).unwrap();
    // This process starts `aloft` itself, without a token, beside the daemon it runs: the person at a shell.
    config.hosted = true;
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

#[tokio::test]
async fn a_plugin_cannot_shadow_a_core_command() {
    let w = World::new().await;
    for core in aloft::CORE_COMMANDS {
        let m =
            manifest("dev.al.shadow", "1.0.0", json!({"contributes": {"commands": [{"name": core, "summary": "s"}]}}));
        let dir = w.plugin("shadow", &m);
        let refused = w.call("plugin.link", json!({"path": dir})).await.unwrap_err();
        assert!(refused.starts_with("refused") && refused.contains(core), "{core}: {refused}");
    }
}

#[tokio::test]
async fn a_name_no_plugin_has_falls_to_usage() {
    let w = World::new().await;
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let ran = aloft::command::fall_through(&w.socket, "", "nosuch", &[], None, &mut out, &mut err).await;
    assert_eq!(ran, Ok(None));
    assert!(out.is_empty() && err.is_empty());
}

/// What a plugin's command prints reaches the terminal inert: no clipboard write, no planted link.
#[tokio::test]
async fn a_plugin_command_runs_and_its_output_is_inert() {
    let w = World::new().await;
    let m = manifest("dev.al.echo", "1.0.0", json!({"contributes": {"commands": [{"name": "echo", "summary": "s"}]}}));
    let dir = w.plugin("echo", &m);
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'
export default definePlugin({
  activate(ctx) {
    ctx.commands.register('echo', async ({ argv }) => ({ stdout: 'ok \x1b]52;c;cHduZWQ=\x07' + argv.join(' ') + '\n' }))
  },
})
"#,
    )
    .unwrap();
    let state = w.call("state.sync", json!({})).await.unwrap();
    let project = state["projects"][0]["id"].clone();
    let staged = w.call("plugin.link", json!({"path": dir})).await.unwrap();
    w.call("plugin.approve", json!({"stage": staged["stage"], "enableIn": project})).await.unwrap();
    // fall_through reads stdin when it is not a terminal, as a test's is: run the command as it does, without it.
    let mut ws = aloft::connect(&w.socket, "").await.unwrap();
    let argv = ["a".to_string(), "b".to_string()];
    let never = std::future::pending::<()>();
    let ran = aloft::command::run(&mut ws, "echo", &argv, None, &w.folder.0.join("p"), never).await.unwrap();
    assert_eq!(ran.code, 0, "{}", String::from_utf8_lossy(&ran.stderr));
    assert_eq!(aloft::command::inert(&ran.stdout), "ok ]52;c;cHduZWQ=a b\n");
}

/// An error prints its one line and exits non-zero; usage is only for a usage mistake.
#[test]
fn an_error_is_one_line_without_usage() {
    let folder = Folder::new();
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_aloft"))
        .arg("nosuch")
        .env("AGENTLOFT_DATA_DIR", &folder.0)
        .env_remove("AGENTLOFT_TOKEN")
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert_ne!(out.status.code(), Some(0), "{err}");
    assert!(!err.contains("usage:"), "usage printed for an error: {err}");
    assert_eq!(err.lines().count(), 1, "{err}");
    let usage = std::process::Command::new(env!("CARGO_BIN_EXE_aloft")).arg("Bad_Name").output().unwrap();
    assert!(String::from_utf8_lossy(&usage.stderr).contains("usage:"), "a usage mistake still gets usage");
}

/// `aloft <name>` as a person runs it, in `dir` against the daemon on `data`, its stdin a pipe this keeps open unless `input` is given (then
/// written and closed); at most 30 s. The exit code and what it printed.
fn run_aloft(data: &Path, dir: &Path, args: &[&str], input: Option<&[u8]>) -> (Option<i32>, String, String) {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new(env!("CARGO_BIN_EXE_aloft"))
        .args(args)
        .current_dir(dir)
        .env("AGENTLOFT_DATA_DIR", data)
        .env_remove("AGENTLOFT_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take();
    if let Some(bytes) = input {
        let mut pipe = stdin.take().unwrap();
        pipe.write_all(bytes).unwrap();
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while child.try_wait().unwrap().is_none() {
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            panic!("aloft {args:?} still runs after 30 s, its stdin open");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    drop(stdin);
    let out = child.wait_with_output().unwrap();
    let text = |b: Vec<u8>| String::from_utf8(b).unwrap();
    (out.status.code(), text(out.stdout), text(out.stderr))
}

/// A tool's shell gives a pipe that never closes: a plugin command does not wait on it. stdin is sent only when the
/// person asks with --stdin.
#[tokio::test(flavor = "multi_thread")]
async fn stdin_is_sent_only_when_asked() {
    let w = World::new().await;
    let m = manifest("dev.al.cat", "1.0.0", json!({"contributes": {"commands": [{"name": "cat", "summary": "s"}]}}));
    let dir = w.plugin("cat", &m);
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'
export default definePlugin({
  activate(ctx) {
    ctx.commands.register('cat', async ({ stdin }) =>
      ({ stdout: 'in=' + (stdin ? new TextDecoder().decode(stdin) : 'none') + '\n' }))
  },
})
"#,
    )
    .unwrap();
    let state = w.call("state.sync", json!({})).await.unwrap();
    let project = state["projects"][0]["id"].clone();
    let staged = w.call("plugin.link", json!({"path": dir})).await.unwrap();
    w.call("plugin.approve", json!({"stage": staged["stage"], "enableIn": project})).await.unwrap();
    let here = w.folder.0.join("p");
    let data = w.folder.0.join("data");
    // Blocking waits, beside the daemon this process runs.
    let (d, h) = (data.clone(), here.clone());
    let (code, out, err) = tokio::task::spawn_blocking(move || run_aloft(&d, &h, &["cat"], None)).await.unwrap();
    assert_eq!((code, out.as_str()), (Some(0), "in=none\n"), "{err}");
    let ran = tokio::task::spawn_blocking(move || run_aloft(&data, &here, &["--stdin", "cat"], Some(b"hi")));
    let (code, out, err) = ran.await.unwrap();
    assert_eq!((code, out.as_str()), (Some(0), "in=hi\n"), "{err}");
}

/// The caller's own command goes on with what the plugin gave (ADR 0075), as a person runs it: in this folder, with its own input
/// and end, the value in the variable that was named and hidden in what it prints.
#[tokio::test(flavor = "multi_thread")]
async fn the_caller_s_own_command_goes_on() {
    let w = World::new().await;
    let m = manifest("dev.al.give", "1.0.0", json!({"contributes": {"commands": [{"name": "give", "summary": "s"}]}}));
    let dir = w.plugin("give", &m);
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'
export default definePlugin({
  activate(ctx) {
    ctx.commands.register('give', async ({ argv }) =>
      ({ stderr: 'given\n', code: 9, run: { env: { [argv[0]]: 'made-up-value' }, hide: ['made-up-value'] } }))
  },
})
"#,
    )
    .unwrap();
    let state = w.call("state.sync", json!({})).await.unwrap();
    let project = state["projects"][0]["id"].clone();
    let staged = w.call("plugin.link", json!({"path": dir})).await.unwrap();
    w.call("plugin.approve", json!({"stage": staged["stage"], "enableIn": project})).await.unwrap();
    let (data, here) = (w.folder.0.join("data"), w.folder.0.join("p"));
    let run = |args: &'static [&'static str], input: Option<&'static [u8]>| {
        let (data, here) = (data.clone(), here.clone());
        tokio::task::spawn_blocking(move || run_aloft(&data, &here, args, input))
    };
    let script = "cat; pwd; echo \"$1 ${#T} $T\"; echo \"$T\" >&2; exit 5";
    let args: &'static [&'static str] =
        Box::leak(Box::new(["give", "T", "--env", "T=x", "--", "sh", "-c", script, "sh", "a  b"]));
    let (code, out, err) = run(args, Some(b"typed\n")).await.unwrap();
    let folder = here.canonicalize().unwrap();
    assert_eq!(out, format!("typed\n{}\na  b 13 [hidden by give]\n", folder.display()), "{err}");
    assert_eq!((code, err.as_str()), (Some(5), "given\n[hidden by give]\n"));
    // A plugin that gives a variable nobody asked for, or answers a caller that typed no command: nothing runs.
    for args in [&["give", "PATH", "T=x", "--", "echo", "ran"][..], &["give", "T", "T=x"]] {
        let (code, out, err) = run(args, Some(b"")).await.unwrap();
        assert!(code != Some(0) && out.is_empty() && !err.contains("made-up"), "{args:?}: {code:?} {out} {err}");
    }
}
