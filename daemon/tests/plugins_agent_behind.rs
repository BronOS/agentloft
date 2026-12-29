//! A service call names the agent whose command began it (ADR 0068), from outside: the real daemon and the real Deno, an
//! agent that runs `test.runtime`'s command, which calls `test.provider`.

mod common;
mod plugins;

use std::path::Path;
use std::time::{Duration, Instant};

use base64::Engine;
use common::*;
use serde_json::{Value, json};

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), &target).unwrap();
        }
    }
}

fn printed(answer: &Value) -> Value {
    let stdout = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}"));
    serde_json::from_slice(&base64::engine::general_purpose::STANDARD.decode(stdout).unwrap()).unwrap()
}

#[tokio::test]
async fn a_provider_hears_which_agent_is_behind_a_call() {
    let dir = Folder::new("agent-behind");
    let d = plugins::start(&dir.0, json!({"readyMs": 10_000}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": dir.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    for name in ["test.provider", "test.runtime"] {
        let folder = dir.0.join("plugins").join(name);
        copy_dir(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins").join(name), &folder);
        let approved = plugins::link_and_approve(&d, &folder, Some(&project)).await;
        assert!(approved.get("result").is_some(), "{name}: {approved}");
    }
    let file = dir.0.join("token");
    let script = format!("printf %s \"$AGENTLOFT_TOKEN\" > {}; exec sleep 300", file.display());
    let launch = json!({"kind": "command", "argv": ["sh", "-c", script]});
    let opened =
        owner.call("terminal.open", json!({"project": project, "launch": launch, "cols": 80, "rows": 24})).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let deadline = Instant::now() + WAIT;
    let token = loop {
        let token = std::fs::read_to_string(&file).unwrap_or_default();
        if !token.is_empty() {
            break token;
        }
        assert!(Instant::now() < deadline, "the tab's program wrote its token");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };

    // What a plugin says in its arguments is no word of the daemon's.
    let argv = json!(["service", "echo", r#"{"agent": 999}"#]);
    let run = |run: u32| json!({"run": run, "name": "probe", "argv": argv, "cwd": dir.0});
    let mut agent = unix(&d).await;
    agent.hello(&token).await;
    let by_agent = printed(&agent.call("command.run", run(1)).await);
    let from = &by_agent["result"]["from"];
    assert_eq!(from["agent"], terminal, "{by_agent}");
    assert_eq!(from["principal"], json!({"kind": "plugin", "plugin": "test.runtime"}), "{by_agent}");

    // The owner's own run has no agent behind it, at the same backend, right after the agent's.
    let mut params = run(2);
    params["project"] = json!(project);
    let by_owner = printed(&owner.call("command.run", params).await);
    assert_eq!(by_owner["result"]["args"]["agent"], 999, "{by_owner}");
    assert!(by_owner["result"]["from"].get("agent").is_none(), "{by_owner}");
}
