//! Helpers for the agents' integration tests, over `common` and `plugins`: a daemon with QA's adapter ready over the
//! stand-in, its `qa-agent` command, and the owner's view of a tab. A test file declares all three:
//! `mod agents; mod common; mod plugins;`.

#![allow(dead_code)]

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::common::{self, Folder};
use super::plugins;

pub const WAIT: Duration = Duration::from_secs(20);

/// What the plugin's command printed, as JSON.
pub fn printed(answer: &Value) -> Value {
    use base64::Engine;
    let out = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}"));
    let bytes = base64::engine::general_purpose::STANDARD.decode(out).unwrap_or_else(|e| panic!("{e}: {answer}"));
    serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("{e}: {answer}"))
}

/// `qa-agent argv…` in `project`, again while the backend restarts; what it printed.
pub async fn qa(d: &common::Daemon, project: &str, argv: &[&str]) -> Value {
    let deadline = Instant::now() + WAIT;
    loop {
        let answer = plugins::run_command(d, project, "qa-agent", argv).await;
        if answer["error"]["reason"] != "backendDown" || Instant::now() > deadline {
            return printed(&answer);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// The owner's view of one tab, until `done` holds for it (or the wait runs out).
pub async fn tab_when(d: &common::Daemon, terminal: u64, done: impl Fn(&Value) -> bool) -> Value {
    let mut ws = plugins::owner(d).await;
    let deadline = Instant::now() + WAIT;
    loop {
        let state = ws.call("state.sync", json!({})).await;
        let tabs = state["result"]["tabs"].as_array().cloned().unwrap_or_default();
        let tab = tabs.into_iter().find(|t| t["terminal"] == terminal).unwrap_or(Value::Null);
        if done(&tab) || Instant::now() > deadline {
            return tab;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A daemon with QA's adapter ready in a fresh project, running the stand-in: the folder, the daemon, the owner and the
/// project.
pub async fn with_adapter(tag: &str) -> (Folder, common::Daemon, common::Ws<tokio::net::TcpStream>, String) {
    with_adapter_knobs(tag, json!({})).await
}

/// [`with_adapter`] on a daemon started with these test knobs.
pub async fn with_adapter_knobs(
    tag: &str,
    knobs: Value,
) -> (Folder, common::Daemon, common::Ws<tokio::net::TcpStream>, String) {
    let folder = Folder::new(tag);
    let project_dir = folder.0.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(folder.0.join(".qa")).unwrap();
    std::fs::write(folder.0.join(".qa/auth.json"), "{}").unwrap();
    std::fs::write(folder.0.join(".qa/config.toml"), "[qa]\n").unwrap();
    let d = plugins::start(&folder.0, knobs);
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": project_dir})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let adapter = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.agent");
    let approved = plugins::link_and_approve(&d, &adapter, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let program = json!({"plugin": "test.agent", "key": "agent", "value": common::stand_in()});
    assert!(owner.call("plugin.settings.grant", program).await.get("result").is_some());
    let set = json!({"state": folder.0.join("stand-in-state")}).to_string();
    assert_eq!(qa(&d, &project, &["set", "standIn", &set]).await["ok"], true);
    let deadline = Instant::now() + WAIT;
    loop {
        let list = owner.call("agents.list", json!({})).await;
        let ready = list["result"]["agents"].as_array().is_some_and(|a| a.iter().any(|a| a["state"] == "ready"));
        assert!(ready || Instant::now() < deadline, "never ready: {list}");
        if ready {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    (folder, d, owner, project)
}
