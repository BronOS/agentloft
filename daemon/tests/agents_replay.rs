//! The send gate across an agent's life, with QA's adapter running the stand-in agent: a text sent while the agent
//! still starts waits for its first waiting; after the adapter goes away mid-turn, the hooks that came meanwhile are
//! replayed once it is back, and the gate re-arms on them as on live ones, so the next text is delivered.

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
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Sends `text` as the owner; its outcome (or null when none came in `within`).
async fn send(owner: &mut common::Ws<tokio::net::TcpStream>, terminal: u64, text: &str, within: Duration) -> Value {
    let sent = owner.call("agents.send", json!({"terminal": terminal, "text": text})).await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    let deadline = Instant::now() + within;
    loop {
        let got = owner
            .seen
            .iter()
            .filter_map(|t| serde_json::from_str::<Value>(t).ok())
            .find(|v| v["topic"] == "agents.outcome" && v["data"]["send"] == id.as_str());
        if let Some(v) = got {
            return v["data"]["outcome"].clone();
        }
        if Instant::now() > deadline {
            return Value::Null;
        }
        owner.drain(Duration::from_millis(100)).await;
    }
}

/// The pids of the adapter's backend: the pinned Deno running `test.agent` for this daemon.
fn adapter_pids(d: &common::Daemon) -> Vec<i32> {
    let ps = std::process::Command::new("ps").args(["-axo", "pid=,command="]).output().unwrap();
    let data = d.data.display().to_string();
    String::from_utf8_lossy(&ps.stdout)
        .lines()
        .filter(|l| l.contains(&data) && l.contains("deno") && l.contains("test.agent"))
        .filter_map(|l| l.split_whitespace().next()?.parse().ok())
        .collect()
}

/// A daemon with QA's adapter ready in a fresh project, running the stand-in: the folder, the daemon, the owner and the
/// project.
async fn with_adapter(tag: &str) -> (Folder, common::Daemon, common::Ws<tokio::net::TcpStream>, String) {
    let folder = Folder::new(tag);
    let project_dir = folder.0.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(folder.0.join(".qa")).unwrap();
    std::fs::write(folder.0.join(".qa/auth.json"), "{}").unwrap();
    std::fs::write(folder.0.join(".qa/config.toml"), "[qa]\n").unwrap();
    let d = plugins::start(&folder.0, json!({}));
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

/// The adapter's backend is killed while the agent is busy on a delivered text, the turn ends meanwhile, and once the
/// adapter is back a second text is delivered.
#[tokio::test]
async fn the_gate_re_arms_after_the_adapter_returns_mid_turn() {
    let (_folder, mut d, mut owner, project) = with_adapter("gate-replay").await;
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 80, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let tab = tab_when(&d, terminal, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(tab["agent"]["status"], "waiting", "{tab}");

    assert_eq!(send(&mut owner, terminal, "sleep 20000", WAIT).await, "delivered");
    let tab = tab_when(&d, terminal, |t| t["agent"]["status"] == "busy").await;
    assert_eq!(tab["agent"]["status"], "busy", "{tab}");

    let pids = adapter_pids(&d);
    assert!(!pids.is_empty(), "the adapter's backend runs");
    for pid in pids {
        // SAFETY: kill only sends a signal, to a process of this test's daemon.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    // The person ends the turn while the adapter is away: its hook waits and is replayed once the adapter is back.
    tokio::time::sleep(Duration::from_millis(20)).await;
    owner.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    owner.call("terminal.input", json!({"terminal": terminal, "data": "\u{1b}"})).await;
    let tab = tab_when(&d, terminal, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(tab["agent"]["status"], "waiting", "{tab}");

    let second = send(&mut owner, terminal, "second text", Duration::from_secs(10)).await;
    assert_eq!(second, "delivered", "{}", tab_when(&d, terminal, |_| true).await);
    d.stop();
}

/// A text sent to an agent tab that is still starting (as to a new tab the person just asked for) is queued, then
/// delivered once the agent first waits.
#[tokio::test]
async fn a_text_for_a_starting_agent_waits_for_its_first_waiting() {
    let (_folder, mut d, mut owner, project) = with_adapter("gate-start").await;
    // The adapter answers each hook late (within core's wait): the tab stays starting meanwhile.
    assert_eq!(qa(&d, &project, &["set", "hookMs", "1200"]).await["ok"], true);
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 80, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let sent = owner.call("agents.send", json!({"terminal": terminal, "text": "hello while starting"})).await;
    assert!(sent["result"].get("refused").is_none(), "{sent}");
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    let tab = tab_when(&d, terminal, |_| true).await;
    assert_eq!(tab["agent"]["status"], "starting", "sent while it starts: {tab}");
    assert_eq!(tab["agent"]["queued"], 1, "{tab}");

    let deadline = Instant::now() + WAIT;
    let outcome = loop {
        let got = owner
            .seen
            .iter()
            .filter_map(|t| serde_json::from_str::<Value>(t).ok())
            .find(|v| v["topic"] == "agents.outcome" && v["data"]["send"] == id.as_str());
        if let Some(v) = got {
            break v["data"]["outcome"].clone();
        }
        assert!(Instant::now() < deadline, "no outcome: {}", tab_when(&d, terminal, |_| true).await);
        owner.drain(Duration::from_millis(100)).await;
    };
    assert_eq!(outcome, "delivered");
    d.stop();
}
