//! The send gate across an agent's life, with QA's adapter running the stand-in agent: a text sent while the agent
//! still starts waits for its first waiting; after the adapter goes away mid-turn, the hooks that came meanwhile are
//! replayed once it is back, and the gate re-arms on them as on live ones, so the next text is delivered.

mod agents;
mod common;
mod plugins;

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use agents::{WAIT, qa, tab_when, with_adapter};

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
