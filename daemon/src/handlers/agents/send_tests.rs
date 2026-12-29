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

/// A direct press types the line the view declared, and only when the window showed that very line: one that changed
/// after it showed is refused (`changed`), never the new one typed; no declared line, no line.
#[test]
fn a_press_types_the_declared_line_the_window_showed() {
    use agentloft_protocol::{ErrorCode, SendPress};

    use super::pressed_line;
    let held = Some("please address each one.".to_string());
    let press = |typed: Option<&str>| SendPress { typed: typed.map(str::to_string) };
    assert_eq!(pressed_line(&press(held.as_deref()), held.clone()).unwrap(), held);
    assert_eq!(pressed_line(&press(None), None).unwrap(), None);
    for (shown, now) in [(Some("an older line"), held.clone()), (None, held.clone()), (held.as_deref(), None)] {
        let e = pressed_line(&press(shown), now.clone()).expect_err("changed");
        assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("changed")), "{shown:?} {now:?}");
    }
}

/// On a press the backend's sendText cannot change the line: it gives none or the declared one; any other fails. Off a
/// press (the picker) its line is the one typed.
#[test]
fn a_press_s_line_is_not_the_backend_s_to_change() {
    use agentloft_protocol::ErrorCode;

    use super::line_for;
    let held = Some("please address each one.".to_string());
    let other = Some("another line".to_string());
    assert_eq!(line_for(Some(held.clone()), None).unwrap(), held);
    assert_eq!(line_for(Some(held.clone()), held.clone()).unwrap(), held);
    assert_eq!(line_for(Some(None), None).unwrap(), None);
    for (pressed, given) in [(Some(held.clone()), other.clone()), (Some(None), other.clone())] {
        assert_eq!(line_for(pressed, given).expect_err("another line").code, ErrorCode::Failed);
    }
    assert_eq!(line_for(None, other.clone()).unwrap(), other);
    assert_eq!(line_for(None, None).unwrap(), None);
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

/// Only core's two lines are typed with a view that has `notes`, whole and as they are; both are lines every agent takes.
#[test]
fn only_core_s_two_lines_are_typed_with_an_item() {
    for line in [ITEM_LINE, ITEM_NOTES_LINE] {
        assert!(is_item_line(line));
        assert_eq!(crate::agents::gate::typed_fault(line), None);
    }
    for other in ["", "Read it", "read it and wait for my question.", "Read it and wait for my question. Then run it."]
    {
        assert!(!is_item_line(other), "{other}");
    }
}

/// An item goes up to 40 KiB of UTF-8, cut between two characters and said to be cut; one without words is none.
#[test]
fn an_item_is_cut_between_two_characters() {
    use serde_json::json;
    let of = |text: &str| item_of(&json!({ "text": text })).unwrap();
    // Two bytes each: 20,480 of them are 40 KiB.
    let whole = "\u{44f}".repeat(ITEM_MAX / 2);
    let got = of(&whole);
    assert_eq!((got.text == whole, got.cut), (true, false));
    // One byte before them puts the limit inside the last one.
    let odd = format!("x{whole}");
    let got = of(&odd);
    assert_eq!((got.text.len(), got.cut), (ITEM_MAX - 1, true));
    assert!(odd.starts_with(&got.text) && got.text.ends_with('\u{44f}'));
    let got = of(&"\u{1f4e7}".repeat(ITEM_MAX));
    assert_eq!((got.text.len(), got.cut), (ITEM_MAX, true));
    for bad in [json!({}), json!({ "text": 3 }), json!({ "text": "" }), json!({ "text": " \n" }), json!("text")] {
        assert_eq!(item_of(&bad).unwrap_err().code, agentloft_protocol::ErrorCode::Failed, "{bad}");
    }
}
