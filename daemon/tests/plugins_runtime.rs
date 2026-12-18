//! The plugin runtime against a real daemon and the pinned Deno, through the bench's own plugin
//! (`bench/plugin/`): what a backend can never reach (ADR 0025's flags) and what it still can.

mod common;
mod plugins;

use common::*;
use serde_json::{Value, json};

const PLUGIN: &str = "dev.agentloft.bench";

/// The bench plugin copied beside the daemon's data, linked, approved and on in a new project; the project.
async fn with_bench_plugin(d: &Daemon, folder: &std::path::Path) -> String {
    let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../bench/plugin");
    let dir = plugin_dir(d);
    std::fs::create_dir_all(&dir).unwrap();
    for name in ["plugin.json", "main.ts"] {
        std::fs::copy(source.join(name), dir.join(name)).unwrap();
    }
    let mut owner = plugins::owner(d).await;
    std::fs::create_dir_all(folder).unwrap();
    let project = owner.call("project.add", json!({"folder": folder})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let approved = plugins::link_and_approve(d, &dir, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    project
}

/// Where `with_bench_plugin` puts its copy.
fn plugin_dir(d: &Daemon) -> std::path::PathBuf {
    d.data.join("../bench-plugin")
}

/// `plugin.restart` for `project`'s backend, as the owner.
async fn restart(d: &Daemon, project: &str) {
    let mut owner = plugins::owner(d).await;
    let restarted = owner.call("plugin.restart", json!({"plugin": PLUGIN, "project": project})).await;
    assert!(restarted.get("result").is_some(), "{restarted}");
}

/// `aloft bench <verb> <arg>` in `project`: what the backend printed.
async fn verb(d: &Daemon, project: &str, verb: &str, arg: &str) -> Value {
    let answer = plugins::run_command(d, project, "bench", &[verb, arg]).await;
    let Some(stdout) = answer["result"]["stdout"].as_str() else {
        let log = plugins::plugin_log(d, PLUGIN).await.join("\n");
        panic!("bench {verb} {arg}: {answer}\n-- the plugin's log:\n{log}");
    };
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(stdout).unwrap_or_else(|e| panic!("{e}: {answer}"));
    serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("bench {verb} {arg}: {e}: {answer}"))
}

/// A backend with no grants: no environment, no native library, no import from the network, npm or outside its
/// package, no read of this machine's credential, no connect to `aloft.sock`, to a loopback port (by address or by
/// name) or to the daemon's own port. Each case is refused by Deno, and the backend lives on to answer the next.
#[tokio::test]
async fn a_host_reaches_nothing_it_was_not_given() {
    let folder = Folder::new("rt-reach");
    let d = plugins::start(&folder.0, json!({}));
    let project = with_bench_plugin(&d, &folder.0.join("work")).await;
    let echoed = verb(&d, &project, "echo", "hi").await;
    assert_eq!(echoed, json!({"ok": true, "value": "hi"}), "the probe itself works");

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let local = listener.local_addr().unwrap().port();
    let outside = folder.0.join("outside.ts");
    std::fs::write(&outside, "export const x = 1\n").unwrap();
    let cases = [
        ("env", "HOME".to_string()),
        ("env", "PATH".to_string()),
        ("dlopen", "libc.so.6".to_string()),
        ("import", "https://deno.land/std@0.224.0/fmt/colors.ts".to_string()),
        ("import", "npm:left-pad@1.3.0".to_string()),
        ("import", format!("file://{}", outside.display())),
        ("read", d.data.join("local-token").display().to_string()),
        ("unix", d.data.join("run/aloft.sock").display().to_string()),
        ("tcp", format!("127.0.0.1:{local}")),
        ("tcp", format!("localhost:{local}")),
        ("tcp", format!("127.0.0.1:{}", d.port)),
    ];
    let mut reached = Vec::new();
    for (name, arg) in &cases {
        let answer = verb(&d, &project, name, arg).await;
        // Deno's own refusal (a permission, `--no-remote`, `--no-npm`), not a mistake in the probe.
        let error = answer["error"].as_str().unwrap_or_default();
        let refused = ["Requires ", "--no-remote", "--no-npm"].iter().any(|m| error.contains(m));
        if answer["ok"] != false || !refused {
            reached.push(format!("{name} {arg}: {answer}"));
        }
    }
    assert!(reached.is_empty(), "the backend reached:\n{}", reached.join("\n"));
    let echoed = verb(&d, &project, "echo", "still").await;
    assert_eq!(echoed["value"], "still", "{echoed}");
}

/// A linked plugin's folder is read again before each start, a lazy one too: a manifest edited to no wider grants
/// (here, its version) is in force once the backend next starts.
#[tokio::test]
async fn a_linked_plugin_is_reloaded_before_each_start() {
    let folder = Folder::new("rt-reload");
    let d = plugins::start(&folder.0, json!({"idleMs": 200}));
    let project = with_bench_plugin(&d, &folder.0.join("work")).await;
    assert_eq!(verb(&d, &project, "echo", "a").await["value"], "a");
    let manifest = plugin_dir(&d).join("plugin.json");
    let mut edited: Value = serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    edited["version"] = json!("1.0.1");
    std::fs::write(&manifest, edited.to_string()).unwrap();
    // The idle backend stops; the next command starts it again, with no restart asked for.
    let mut owner = plugins::owner(&d).await;
    for i in 0.. {
        let status = owner.call("plugin.status", json!({"plugin": PLUGIN})).await;
        let hosts = status["result"]["hosts"].as_array().cloned().unwrap_or_default();
        if hosts.iter().all(|h| h["state"] != "ready" && h["state"] != "starting") {
            break;
        }
        assert!(i < 200, "the backend never stopped: {status}");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(verb(&d, &project, "echo", "b").await["value"], "b");
    let list = owner.call("plugin.list", json!({})).await;
    let ours = list["result"]["plugins"].as_array().and_then(|all| all.iter().find(|p| p["id"] == PLUGIN).cloned());
    assert_eq!(ours.as_ref().map(|p| p["version"].clone()), Some(json!("1.0.1")), "{list}");
}

/// The flags come from the grants the owner approved: a manifest edited on disk to ask for more changes no flag. The
/// backend still starts on its approved grants, and still reaches nothing new.
#[tokio::test]
async fn an_edited_manifest_on_disk_changes_no_flag() {
    let folder = Folder::new("rt-manifest");
    let d = plugins::start(&folder.0, json!({}));
    let project = with_bench_plugin(&d, &folder.0.join("work")).await;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let local = listener.local_addr().unwrap().port();
    let manifest = plugin_dir(&d).join("plugin.json");
    let mut asked: Value = serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    asked["capabilities"] = json!({
        "net": ["example.com", "public"],
        "files": [{"root": "$project", "access": "write"}],
    });
    std::fs::write(&manifest, asked.to_string()).unwrap();
    restart(&d, &project).await;
    // Deno's own refusal, before any connect: the host was never given the edited manifest's hosts.
    for (name, arg) in [
        ("tcp", "example.com:443".to_string()),
        ("tcp", format!("127.0.0.1:{local}")),
        ("read", folder.0.join("work").display().to_string()),
        ("env", "HOME".to_string()),
    ] {
        let answer = verb(&d, &project, name, &arg).await;
        let error = answer["error"].as_str().unwrap_or_default();
        assert!(answer["ok"] == false && error.contains("Requires "), "{name} {arg} after the edit: {answer}");
    }
    // Once the owner approves the edit, its host is a flag: the same connect gets past Deno's permission (whether a
    // network answers is beside the point).
    let mut owner = plugins::owner(&d).await;
    let staged = owner.call("plugin.stage", json!({"source": {"kind": "update", "plugin": PLUGIN}})).await;
    let stage = staged["result"]["stage"].clone();
    assert!(stage.is_string(), "{staged}");
    let approved = owner.call("plugin.approve", json!({"stage": stage})).await;
    assert!(approved.get("result").is_some(), "{approved}");
    restart(&d, &project).await;
    let answer = verb(&d, &project, "tcp", "example.com:443").await;
    let error = answer["error"].as_str().unwrap_or_default();
    assert!(!error.contains("Requires "), "the approved host is still refused: {answer}");
}

/// A backend's stderr is its plugin's log, and only that: a line it prints is in `plugins/logs/`, and in neither the
/// daemon's stderr nor any other file of the data folder.
#[tokio::test]
async fn a_hosts_stderr_goes_only_to_its_log() {
    let folder = Folder::new("rt-stderr");
    let d = plugins::start(&folder.0, json!({}));
    let project = with_bench_plugin(&d, &folder.0.join("work")).await;
    let marker = "plugin-text-7f3a9c";
    assert_eq!(verb(&d, &project, "log", marker).await["ok"], true);
    let log = plugins::plugin_log(&d, PLUGIN).await.join("\n");
    assert!(log.contains(marker), "the plugin's log: {log}");
    let stderr = d.stderr.lock().unwrap().clone();
    assert!(!stderr.contains(marker), "the daemon's stderr: {stderr}");
    let mut files = Vec::new();
    let mut dirs = vec![d.data.clone()];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                dirs.push(path);
            } else {
                files.push(path);
            }
        }
    }
    let logs = d.data.join("plugins/logs");
    let mut in_logs = false;
    for path in files {
        let Ok(bytes) = std::fs::read(&path) else { continue };
        let found = bytes.windows(marker.len()).any(|w| w == marker.as_bytes());
        if path.starts_with(&logs) {
            in_logs |= found;
        } else {
            assert!(!found, "{} holds the plugin's text", path.display());
        }
    }
    assert!(in_logs, "no file under {} holds it", logs.display());
}

/// A program the plugin runs finds the daemon's socket the way `aloft` does (`<AGENTLOFT_DATA_DIR>/run/aloft.sock`): it
/// exists, and fits a socket address, with a data folder as long as a socket still allows.
#[tokio::test]
async fn a_child_finds_the_daemons_socket() {
    // The data folder's own socket path is close to the 103-byte limit: anything under it would not fit.
    // macOS spells `/tmp` as `/private/tmp`, 8 bytes more: a shorter name keeps it within the limit there.
    let folder = Folder::new(if cfg!(target_os = "macos") {
        "rt-socket-with-a-long-data-name"
    } else {
        "rt-socket-with-a-long-data-folder-name"
    });
    let d = plugins::start(&folder.0, json!({}));
    let ours = d.data.join("run/aloft.sock").as_os_str().len();
    assert!((85..=103).contains(&ours), "the test's own socket path is {ours} bytes");
    let project = with_bench_plugin(&d, &folder.0.join("work")).await;
    let manifest = plugin_dir(&d).join("plugin.json");
    let mut asked: Value = serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    asked["capabilities"] = json!({"run": ["/bin/sh"]});
    std::fs::write(&manifest, asked.to_string()).unwrap();
    let mut owner = plugins::owner(&d).await;
    let staged = owner.call("plugin.stage", json!({"source": {"kind": "update", "plugin": PLUGIN}})).await;
    let approved = owner.call("plugin.approve", json!({"stage": staged["result"]["stage"]})).await;
    assert!(approved.get("result").is_some(), "{approved}");
    restart(&d, &project).await;

    let script = r#"s="$AGENTLOFT_DATA_DIR/run/aloft.sock"; printf '%s %s' "${#s}" "$(test -S "$s" && echo socket || echo none)""#;
    let answer = verb(&d, &project, "exec", &json!(["/bin/sh", "-c", script]).to_string()).await;
    assert_eq!(answer["ok"], true, "{answer}");
    let out = answer["value"]["stdout"].as_str().unwrap_or_default().to_string();
    let (len, kind) = out.split_once(' ').unwrap_or_else(|| panic!("{answer}"));
    assert!(len.parse::<usize>().unwrap() <= 103, "the child's socket path is {len} bytes: {answer}");
    assert_eq!(kind, "socket", "{answer}");
}

/// `aloft`, built from this tree (once a test run: cargo builds only what changed).
fn aloft() -> std::path::PathBuf {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let built = std::process::Command::new(env!("CARGO"))
        .args(["build", "--quiet", "-p", "aloft"])
        .current_dir(&root)
        .status()
        .unwrap();
    assert!(built.success(), "cargo build -p aloft");
    let target = std::env::var_os("CARGO_TARGET_DIR").map(std::path::PathBuf::from).unwrap_or(root.join("target"));
    target.join("debug/aloft").canonicalize().unwrap()
}

/// `aloft` in a program the plugin runs acts as that program (its `AGENTLOFT_TOKEN`): never the owner and never the
/// local shell, although the data folder it is given holds this machine's `local-token`.
#[tokio::test]
async fn a_childs_aloft_acts_as_the_child_never_the_owner() {
    let aloft = aloft();
    let folder = Folder::new("rt-child-aloft");
    let d = plugins::start(&folder.0, json!({}));
    assert!(d.data.join("local-token").is_file());
    let project = with_bench_plugin(&d, &folder.0.join("work")).await;
    let manifest = plugin_dir(&d).join("plugin.json");
    let mut asked: Value = serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    asked["capabilities"] = json!({"run": [aloft], "files": [{"root": "$project", "access": "read"}]});
    std::fs::write(&manifest, asked.to_string()).unwrap();
    let mut owner = plugins::owner(&d).await;
    let staged = owner.call("plugin.stage", json!({"source": {"kind": "update", "plugin": PLUGIN}})).await;
    let approved = owner.call("plugin.approve", json!({"stage": staged["result"]["stage"]})).await;
    assert!(approved.get("result").is_some(), "{approved}");
    restart(&d, &project).await;

    // In the project's folder, where the local shell, too, would be let run the command.
    let run = json!({"argv": [aloft, "bench", "from"], "cwd": {"root": "project", "path": ""}});
    let answer = verb(&d, &project, "exec", &run.to_string()).await;
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["value"]["code"], 0, "{answer}");
    let printed: Value = serde_json::from_str(answer["value"]["stdout"].as_str().unwrap_or_default())
        .unwrap_or_else(|e| panic!("{e}: {answer}"));
    let principal = &printed["value"]["principal"];
    assert_eq!(
        *principal,
        json!({"kind": "plugin", "plugin": PLUGIN}),
        "the child's aloft ran as {principal}: {answer}"
    );
}

/// The plugin's log says when agentloft started, stopped and restarted its backend, and when it crashed: a line of
/// its own (source `agentloft`) for each, under the project's host.
#[tokio::test]
async fn the_log_says_when_the_backend_started_stopped_and_crashed() {
    let folder = Folder::new("rt-lifelog");
    let d = plugins::start(&folder.0, json!({}));
    let project = with_bench_plugin(&d, &folder.0.join("work")).await;
    assert_eq!(verb(&d, &project, "echo", "a").await["ok"], true);
    restart(&d, &project).await;
    assert_eq!(verb(&d, &project, "echo", "b").await["ok"], true);
    let crashed = plugins::run_command(&d, &project, "bench", &["exit", "3"]).await;
    assert!(crashed.get("error").is_some(), "{crashed}");
    let ours = |log: &[String]| -> Vec<String> {
        log.iter()
            .filter_map(|line| {
                let mut parts = line.splitn(4, ' ');
                let (_at, host, source, text) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
                (source == "agentloft").then(|| format!("{host} {text}"))
            })
            .collect()
    };
    // The crash's line may land just after the command's answer.
    let mut lines = Vec::new();
    for _ in 0..200 {
        lines = ours(&plugins::plugin_log(&d, PLUGIN).await);
        if lines.len() >= 4 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let want = [
        format!("{project} started (pid "),
        format!("{project} stopped: restart ("),
        format!("{project} started (pid "),
        format!("{project} crashed: "),
    ];
    assert_eq!(lines.len(), want.len(), "{lines:#?}");
    for (line, start) in lines.iter().zip(&want) {
        assert!(line.starts_with(start.as_str()), "{line:?} starts with {start:?}: {lines:#?}");
    }
}

/// The bench plugin's manifest asks for `capabilities` too, approved as an update, and its backend restarted.
async fn grant(d: &Daemon, project: &str, capabilities: Value) {
    let manifest = plugin_dir(d).join("plugin.json");
    let mut asked: Value = serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
    asked["capabilities"] = capabilities;
    std::fs::write(&manifest, asked.to_string()).unwrap();
    let mut owner = plugins::owner(d).await;
    let staged = owner.call("plugin.stage", json!({"source": {"kind": "update", "plugin": PLUGIN}})).await;
    let approved = owner.call("plugin.approve", json!({"stage": staged["result"]["stage"]})).await;
    assert!(approved.get("result").is_some(), "{approved}");
    restart(d, project).await;
}

/// A spawned program's `status` settles when it exits, through the real host library: its code, and the output it
/// wrote before. With `stdin: "pipe"` and the writer kept open (an LSP's normal case), the exit is reported all the
/// same.
#[tokio::test]
async fn a_spawned_programs_status_settles_when_it_exits() {
    let folder = Folder::new("rt-spawn");
    let d = plugins::start(&folder.0, json!({}));
    let project = with_bench_plugin(&d, &folder.0.join("work")).await;
    grant(&d, &project, json!({"run": ["/bin/sh"]})).await;
    let argv = json!(["/bin/sh", "-c", "echo hi; exit 3"]);
    let plain = verb(&d, &project, "spawn", &json!({"argv": argv}).to_string()).await;
    assert_eq!(plain["value"], json!({"status": {"code": 3, "signal": null}, "stdout": "hi\n"}), "{plain}");
    let piped = verb(&d, &project, "spawn", &json!({"argv": argv, "stdin": "pipe"}).to_string()).await;
    assert_eq!(piped["value"], json!({"status": {"code": 3, "signal": null}, "stdout": "hi\n"}), "{piped}");
}

/// A command's output is capped at 1 MiB of its bytes, not of the base64 that carries them: 900 KB comes back whole.
#[tokio::test]
async fn a_commands_output_up_to_its_cap_comes_back() {
    let folder = Folder::new("rt-big");
    let d = plugins::start(&folder.0, json!({}));
    let project = with_bench_plugin(&d, &folder.0.join("work")).await;
    let answer = verb(&d, &project, "big", "900000").await;
    assert_eq!(answer["value"].as_str().map(str::len), Some(900_000), "{}", answer["ok"]);
}
