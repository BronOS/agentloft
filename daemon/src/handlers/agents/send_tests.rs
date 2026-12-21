//! The gate's ports over the daemon's state: an outcome is an answered call that starts its backend, never one to a
//! plugin that is off; a tab no adapter claims is no agent's.

use agentloft_protocol::{SendId, SendOutcomeKind, SendReason};

use super::*;
use crate::plugins::fake::RecordingHosts;
use crate::plugins::host_fake::ManyRecords;
use crate::plugins::record::test_record;

fn outcome() -> SendOutcomeData {
    SendOutcomeData {
        id: SendId("send-1".into()),
        terminal: Some(TerminalId(1)),
        outcome: SendOutcomeKind::Refused,
        reason: Some(SendReason::Refused(SendRefusal::NotAnAgent)),
        placement: None,
        view: None,
    }
}

fn rig(on: &[&str]) -> (crate::state::Fake, Arc<RecordingHosts>) {
    let hosts = Arc::new(RecordingHosts::default());
    let registry = Arc::new(ManyRecords::new("/data".into()));
    registry.add(test_record("sender", PluginScope::App, on, Default::default()));
    let (h, r) = (hosts.clone(), registry);
    let f = crate::state::fake_with(&["p1"], crate::terminal::fake::FakeScript::default(), move |ports, _| {
        ports.plugins.hosts = h;
        ports.plugins.registry = r;
    });
    (f, hosts)
}

fn sent_outcomes(hosts: &RecordingHosts) -> Vec<(HostKey, SendOutcomeData)> {
    let calls = hosts.calls.lock().unwrap();
    calls
        .iter()
        .filter_map(|c| match &c.what {
            CallPayload::SendOutcome(d) => Some((c.key.clone(), d.clone())),
            _ => None,
        })
        .collect()
}

/// The outcome is an answered call, so a backend that idled out is started for it, as a timer's call is.
#[tokio::test]
async fn an_outcome_starts_the_sender() {
    let (f, hosts) = rig(&["p1"]);
    hosts.cold.store(true, std::sync::atomic::Ordering::SeqCst);
    let key = HostKey { plugin: PluginId("sender".into()), project: None };
    ports(&f.state).to_plugin(&key, outcome());
    tokio::task::yield_now().await;
    assert_eq!(sent_outcomes(&hosts), vec![(key, outcome())]);
    assert!(!hosts.cold.load(std::sync::atomic::Ordering::SeqCst), "a call, which starts the backend");
}

/// A plugin that is off gets no outcome: nothing starts it.
#[tokio::test]
async fn an_outcome_never_starts_an_off_plugin() {
    let (f, hosts) = rig(&[]);
    hosts.cold.store(true, std::sync::atomic::Ordering::SeqCst);
    let p = ports(&f.state);
    p.to_plugin(&HostKey { plugin: PluginId("sender".into()), project: None }, outcome());
    p.to_plugin(&HostKey { plugin: PluginId("unknown".into()), project: None }, outcome());
    let (on, _) = rig(&["p1"]);
    ports(&on.state)
        .to_plugin(&HostKey { plugin: PluginId("sender".into()), project: Some(ProjectId("p2".into())) }, outcome());
    tokio::task::yield_now().await;
    assert!(sent_outcomes(&hosts).is_empty());
    assert!(hosts.cold.load(std::sync::atomic::Ordering::SeqCst), "never started");
}

/// A running terminal that no adapter claims is no agent's to the gate, an unknown one neither.
#[tokio::test]
async fn a_tab_no_adapter_claims_is_no_agent() {
    let (f, _) = rig(&["p1"]);
    let r = crate::router();
    let open = serde_json::json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    crate::viewers::testing::Conn::new(&f.state, crate::state::owner(), 9)
        .call(&r, &f.state, "terminal.open", open)
        .unwrap();
    let p = ports(&f.state);
    assert!(f.state.terminal(TerminalId(1)).is_some(), "the shell runs");
    assert!(p.agent(TerminalId(1)).is_none());
    assert!(p.agent(TerminalId(404)).is_none());
}

/// A backend's sendText answer may carry a typed line; one no agent would take fails before the person sees it.
#[test]
fn a_send_text_answer_s_typed_line_is_checked_before_the_picker() {
    use serde_json::json;
    assert_eq!(typed_of(&json!({"text": "notes"})).unwrap(), None);
    assert_eq!(typed_of(&json!({"text": "notes", "typed": null})).unwrap(), None);
    let line = "These are my notes on your reply above; please address each one.";
    assert_eq!(typed_of(&json!({"text": "notes", "typed": line})).unwrap().as_deref(), Some(line));
    for bad in [
        json!(""),
        json!("/clear"),
        json!("see @x"),
        json!("a\nb"),
        json!("a\u{202e}b"),
        json!("x".repeat(201)),
        json!(3),
    ] {
        let err = typed_of(&json!({"text": "notes", "typed": bad})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Failed, "{bad}");
    }
}
