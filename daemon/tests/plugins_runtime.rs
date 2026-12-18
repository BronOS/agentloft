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
    let dir = d.data.join("../bench-plugin");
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
