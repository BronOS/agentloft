//! The send gate with a real agent: QA's adapter runs the stand-in agent, which reports waiting through its hook
//! with bracketed paste on; a text sent to it is delivered as one paste and one Enter, and the agent takes it.

mod common;
mod plugins;

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use common::Folder;

const WAIT: Duration = Duration::from_secs(20);

/// What the plugin's command printed, as JSON.
fn printed(answer: &Value) -> Value {
    use base64::Engine;
    let out = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}"));
    let bytes = base64::engine::general_purpose::STANDARD.decode(out).unwrap_or_else(|e| panic!("{e}: {answer}"));
    serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("{e}: {answer}"))
}

/// `qa-agent argv…` in `project`, again while the backend restarts; what it printed.
async fn qa(d: &common::Daemon, project: &str, argv: &[&str]) -> Value {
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
async fn tab_when(d: &common::Daemon, terminal: u64, done: impl Fn(&Value) -> bool) -> Value {
    let mut ws = plugins::owner(d).await;
    let deadline = Instant::now() + WAIT;
    loop {
        let state = ws.call("state.sync", json!({})).await;
        let tabs = state["result"]["tabs"].as_array().cloned().unwrap_or_default();
        let tab = tabs.into_iter().find(|t| t["terminal"] == terminal).unwrap_or(Value::Null);
        if done(&tab) || Instant::now() > deadline {
            return tab;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// The `agents.outcome` events a connection has seen.
fn outcomes<S>(ws: &common::Ws<S>) -> Vec<Value> {
    ws.seen
        .iter()
        .filter_map(|t| serde_json::from_str::<Value>(t).ok())
        .filter(|v| v["topic"] == "agents.outcome")
        .map(|v| v["data"].clone())
        .collect()
}

/// A text sent to a waiting agent is delivered, and the agent takes it as its next turn.
#[tokio::test]
async fn a_text_for_a_waiting_agent_is_delivered() {
    let folder = Folder::new("gate-deliver");
    let project_dir = folder.0.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(folder.0.join(".qa")).unwrap();
    std::fs::write(folder.0.join(".qa/auth.json"), "{}").unwrap();
    std::fs::write(folder.0.join(".qa/config.toml"), "[qa]\n").unwrap();
    let mut d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": project_dir})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let adapter = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.agent");
    let approved = plugins::link_and_approve(&d, &adapter, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let program = json!({"plugin": "test.agent", "key": "agent", "value": common::stand_in()});
    assert!(owner.call("plugin.settings.grant", program).await.get("result").is_some());
    let state = folder.0.join("stand-in-state");
    let set = json!({"state": state}).to_string();
    assert_eq!(qa(&d, &project, &["set", "standIn", &set]).await["ok"], true);
    // The adapter's check is in: the agent can be started.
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

    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 80, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let waiting = tab_when(&d, terminal, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(waiting["agent"]["status"], "waiting", "{waiting}");

    // Two in a row: the second waits for the agent's turn on the first to end, then goes in.
    for text in ["hello there", "and again"] {
        let sent = owner.call("agents.send", json!({"terminal": terminal, "text": text})).await;
        let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
        assert!(sent["result"].get("refused").is_none(), "{sent}");
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline && !outcomes(&owner).iter().any(|o| o["send"] == id.as_str()) {
            owner.drain(Duration::from_millis(200)).await;
        }
        let queue = owner.call("agents.queue", json!({"terminal": terminal})).await;
        let got = outcomes(&owner);
        assert_eq!(
            got.iter().find(|o| o["send"] == id.as_str()).map(|o| o["outcome"].clone()),
            Some(json!("delivered")),
            "{text}: outcomes {got:?}, queue {queue}, tab {}",
            tab_when(&d, terminal, |_| true).await
        );
    }
    d.stop();
}
