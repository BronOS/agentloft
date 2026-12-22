use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use agentloft_protocol::{AgentNote, AgentStatus, MAX_HOOK_PAYLOAD, PluginId, TerminalId};
use serde_json::{Value, json};

use super::*;
use crate::agents::test_rig::{HOOK_WAIT, claim, hook, rig};
use crate::plugins::host_fake::Act;

const T: TerminalId = TerminalId(1);

fn big(n: usize) -> Value {
    // A JSON string of exactly `n` bytes, quotes included.
    Value::String("x".repeat(n - 2))
}

#[test]
fn event_names_follow_the_rule() {
    for ok in ["Stop", "PreToolUse", "a", "x.y-z_1"] {
        assert!(HookIn::new(ok.into(), None, false).is_some(), "{ok}");
    }
    for bad in ["", "1Stop", "Stop now", "a/b", &"S".repeat(65)] {
        assert!(HookIn::new(bad.into(), None, false).is_none(), "{bad}");
    }
}

#[test]
fn hook_queues_are_capped_in_bytes() {
    let mut q = Queue::default();
    let one = |event: &str| HookIn::new(event.into(), Some(big(MAX_HOOK_PAYLOAD)), false).unwrap();
    assert!(!q.push(1, one("a")));
    assert!(q.push(1, one("b")), "two full payloads are over the cap: the spell is logged");
    assert!(q.items[0].hook.cut && q.items[0].hook.payload.is_none(), "the oldest payload is cut first");
    assert!(!q.push(1, one("c")), "once per spell");
    assert!(q.bytes <= MAX_QUEUED_BYTES, "{}", q.bytes);
    assert_eq!(q.items.len(), 3, "a payload goes before a hook");
    assert!(q.items[1].hook.cut && q.items[2].hook.payload.is_some(), "the newest is whole");
    // In hooks: the oldest go.
    let mut q = Queue::default();
    for n in 0..(MAX_HOOKS + 6) {
        q.push(1, HookIn::new(format!("e{n}"), None, false).unwrap());
    }
    assert_eq!(q.items.len(), MAX_HOOKS);
    assert_eq!(q.items[0].hook.event, "e6");
    // The hook whose call is out is never dropped or cut under it.
    let mut q = Queue::default();
    q.push(1, one("out"));
    q.in_flight = Some(q.items[0].seq);
    q.push(1, one("b"));
    q.push(1, one("c"));
    assert_eq!(q.items[0].hook.event, "out");
    assert!(q.items[0].hook.payload.is_some());
    assert!(q.bytes <= MAX_QUEUED_BYTES);
}

/// A hook goes only to the adapter that claims its terminal, and only that adapter's answer sets its status.
#[tokio::test(start_paused = true)]
async fn only_the_claiming_adapter_sets_status() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.two", "two"));
    r.on(|g| Act::Reply(Ok(json!({"status": if g.adapter.0 == "a.two" { "needsYou" } else { "busy" }}))));
    r.agents.hook(T, None, hook("Notification", None));
    r.until("needsYou", |r| r.shows(1).0 == AgentStatus::NeedsYou).await;
    let got = r.got();
    assert_eq!(got.len(), 1);
    assert_eq!((got[0].adapter.0.as_str(), got[0].terminal), ("a.two", T));
    assert!(r.launch.starts.lock().unwrap().iter().all(|k| k.plugin.0 == "a.two"), "a.one never started");
}

/// A quick program's first hooks come before its tab is known as running: they are kept, in order, and reach the
/// adapter once it is. Over an earlier run that ended too; another run's hook, or a start that failed, leaves nothing.
#[tokio::test(start_paused = true)]
async fn a_hook_before_its_run_is_known_is_kept() {
    let r = rig();
    r.on(|g| Act::Reply(Ok(json!({"status": if g.event == "Start" { "busy" } else { "waiting" }}))));
    for run in [1, 2] {
        let before = r.got().len();
        {
            let _starting = r.agents.starting(T, run);
            r.agents.hook(T, None, hook("Start", None));
            r.agents.hook(T, Some(run + 7), hook("Stranger", None));
            r.agents.hook(T, Some(run), hook("Ready", None));
            r.settle().await;
            assert_eq!(r.got().len(), before, "nothing is sent for a tab not known yet");
            r.agents.started(T, run, &claim("a.one", "one"));
        }
        r.until("waiting", |r| r.shows(1).0 == AgentStatus::Waiting).await;
        assert_eq!(r.events()[before..], ["Start", "Ready"]);
        r.agents.ended(T, run);
    }
    // The program did not start: its hooks go with it, and the next run gets none of them.
    let before = r.got().len();
    drop({
        let failed = r.agents.starting(T, 3);
        r.agents.hook(T, None, hook("Start", None));
        failed
    });
    r.agents.started(T, 3, &claim("a.one", "one"));
    r.settle().await;
    assert_eq!(r.got().len(), before);
}

/// A hook of an old run changes nothing, also when the run changes while its call is out.
#[tokio::test(start_paused = true)]
async fn a_stale_run_s_hook_is_ignored() {
    let r = rig();
    r.agents.started(T, 2, &claim("a.one", "one"));
    r.agents.hook(T, Some(1), hook("Old", None));
    r.settle().await;
    assert!(r.events().is_empty(), "an old run's hook is not sent");
    // The run changes while the adapter works on run 2's hook, and run 3 has a hook of its own at once.
    let agents = Arc::downgrade(&r.agents);
    r.on(move |g| {
        if g.event == "New" {
            return Act::Reply(Ok(json!({"status": "waiting", "sessionId": "s-new"})));
        }
        if let Some(a) = agents.upgrade() {
            a.started(T, 3, &claim("a.one", "one"));
            a.hook(T, Some(3), hook("New", None));
        }
        Act::Reply(Ok(json!({"status": "busy", "sessionId": "s-old", "title": "old"})))
    });
    r.agents.hook(T, Some(2), hook("Stop", None));
    r.until("both hooks", |r| r.events() == ["Stop", "New"]).await;
    r.until("run 3's report", |r| r.shows(1).0 == AgentStatus::Waiting).await;
    r.settle().await;
    assert_eq!(r.shows(1), (AgentStatus::Waiting, None), "run 2's answer set nothing");
    let sessions: Vec<_> = r.tabs.sessions.lock().unwrap().iter().map(|s| (s.1, s.2.as_str().to_string())).collect();
    assert_eq!(sessions, [(3, "s-new".to_string())]);
    assert!(r.tabs.titles.lock().unwrap().is_empty());
    let reports: Vec<_> =
        r.gate.reports.lock().unwrap().iter().filter(|r| r.2.adapter_report).map(|r| (r.1, r.2.status)).collect();
    assert_eq!(reports, [(3, AgentStatus::Waiting)]);
}

#[tokio::test(start_paused = true)]
async fn a_hook_changes_only_its_own_terminal() {
    let r = rig();
    let t2 = TerminalId(2);
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.agents.started(t2, 1, &claim("a.one", "one"));
    r.on(|_| Act::Reply(Ok(json!({"status": "busy", "sessionId": "abc-1", "title": "Working"}))));
    r.agents.hook(T, None, hook("PreToolUse", None));
    r.until("busy", |r| r.shows(1).0 == AgentStatus::Busy).await;
    r.settle().await;
    assert_eq!(r.shows(2), (AgentStatus::Starting, None));
    let sessions = r.tabs.sessions.lock().unwrap().clone();
    assert_eq!(sessions.len(), 1);
    assert_eq!((sessions[0].0, sessions[0].1, sessions[0].2.as_str()), (T, 1, "abc-1"));
    assert_eq!(r.tabs.titles.lock().unwrap().clone(), [(T, "Working".to_string())]);
    assert_eq!(r.got().iter().map(|g| g.terminal).collect::<Vec<_>>(), [T]);
    // A bad session id is ignored, and said once.
    r.on(|_| Act::Reply(Ok(json!({"sessionId": "-rf"}))));
    r.agents.hook(t2, None, hook("Stop", None));
    r.agents.hook(t2, None, hook("Stop", None));
    r.until("both", |r| r.events().len() == 3).await;
    r.settle().await;
    assert_eq!(r.tabs.sessions.lock().unwrap().len(), 1);
    assert_eq!(r.notes.lock().unwrap().len(), 1);
}

/// The adapter crashes on a hook: the hooks that came meanwhile wait, and once it is back all of them reach it in
/// order, the one it crashed on first (tried again once).
#[tokio::test(start_paused = true)]
async fn hooks_replay_in_order_after_the_adapter_returns() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.agents.hook(T, None, hook("Start", None));
    r.until("started", |r| r.events().len() == 1).await;
    let crashed = Arc::new(AtomicBool::new(false));
    let c = crashed.clone();
    r.on(move |g| {
        if g.event == "h1" && !c.swap(true, Ordering::SeqCst) {
            return Act::Exit(1);
        }
        Act::Reply(Ok(json!({"status": "busy"})))
    });
    r.agents.hook(T, None, hook("h1", None));
    r.until("the crash", |r| r.events().len() >= 2).await;
    for n in 2..=4 {
        r.agents.hook(T, None, hook(&format!("h{n}"), None));
    }
    let mut saw_away = false;
    for _ in 0..6000 {
        let (status, why) = r.shows(1);
        saw_away |=
            status == AgentStatus::Unknown && matches!(why, Some(AgentNote::AdapterRestarting | AgentNote::Replaying));
        if r.events().len() >= 6 && status == AgentStatus::Busy {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(r.events(), ["Start", "h1", "h1", "h2", "h3", "h4"]);
    assert!(saw_away, "the status said the adapter was away");
    assert_eq!(r.shows(1), (AgentStatus::Busy, None));
    assert!(r.launch.starts.lock().unwrap().len() >= 2, "it was started again");
    assert!(r.agents.lock().tabs[&T].hold.is_some(), "held again once back");
}

/// The gate re-arms on the adapter's own busy then waiting, the replayed ones too: after the adapter crashes mid-turn
/// (on the busy hook, or on the waiting one with the busy heard before), the replay's end tells the gate busy then
/// waiting as the adapter's report, so a text queued meanwhile is delivered.
#[tokio::test(start_paused = true)]
async fn a_replay_re_arms_the_gate() {
    // The gate's rule: after a delivery it re-arms on the adapter's busy, then its waiting.
    let armed = |reports: &[(TerminalId, u32, Effective)]| {
        let (mut armed, mut busy) = (false, false);
        for (_, _, e) in reports.iter().filter(|(_, _, e)| e.adapter_report) {
            match e.status {
                AgentStatus::Busy => (armed, busy) = (false, true),
                AgentStatus::Waiting if busy => (armed, busy) = (true, false),
                _ => {}
            }
        }
        armed
    };
    for crash_on in ["submit", "stop"] {
        let r = rig();
        r.agents.started(T, 1, &claim("a.one", "one"));
        let crashed = Arc::new(AtomicBool::new(false));
        let c = crashed.clone();
        r.on(move |g| {
            if g.event == crash_on && !c.swap(true, Ordering::SeqCst) {
                return Act::Exit(1);
            }
            let status = if g.event == "submit" { "busy" } else { "waiting" };
            Act::Reply(Ok(json!({ "status": status })))
        });
        r.agents.hook(T, None, hook("submit", None));
        if crash_on == "stop" {
            r.until("busy", |r| r.shows(1).0 == AgentStatus::Busy).await;
        }
        r.agents.hook(T, None, hook("stop", None));
        r.until(&format!("{crash_on}: replayed"), |r| r.events().len() == 3 && r.shows(1).0 == AgentStatus::Waiting)
            .await;
        r.settle().await;
        let reports = r.gate.reports.lock().unwrap().clone();
        assert!(armed(&reports), "{crash_on}: the gate re-arms: {reports:?}");
    }
}

/// The gate hears each adapter report with the time its hook reached the daemon, when a replay drains it later too:
/// a turn whose hooks came before the person's Enter is never taken for theirs.
#[tokio::test(start_paused = true)]
async fn reports_carry_their_hook_s_arrival() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    let crashed = Arc::new(AtomicBool::new(false));
    let c = crashed.clone();
    r.on(move |g| {
        if g.event == "submit" && !c.swap(true, Ordering::SeqCst) {
            return Act::Exit(1);
        }
        let status = if g.event == "submit" { "busy" } else { "waiting" };
        Act::Reply(Ok(json!({ "status": status })))
    });
    r.agents.hook(T, None, hook("submit", None));
    r.agents.hook(T, None, hook("stop", None));
    let sent = std::time::Instant::now();
    r.until("replayed", |r| r.events().len() == 3 && r.shows(1).0 == AgentStatus::Waiting).await;
    r.settle().await;
    let reports = r.gate.reports.lock().unwrap().clone();
    let stamps = r.gate.stamps.lock().unwrap().clone();
    let heard: Vec<_> = reports.iter().zip(&stamps).filter(|((_, _, e), _)| e.adapter_report).collect();
    assert!(heard.iter().any(|((_, _, e), _)| e.status == AgentStatus::Busy), "{reports:?}");
    for ((_, _, e), at) in heard {
        let at = at.unwrap_or_else(|| panic!("{e:?} without its hook's arrival"));
        assert!(at <= sent, "{e:?} stamped when the replay drained, not when its hook arrived");
    }
}

/// `aloft hook` is answered at once: an adapter that never answers holds up nothing but its own queue, one hook at a
/// time, each tried twice within core's limit and then dropped with a line in its log.
#[tokio::test(start_paused = true)]
async fn hook_answers_before_the_adapter() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    let calls = Arc::new(AtomicU32::new(0));
    let n = calls.clone();
    r.on(move |_| {
        n.fetch_add(1, Ordering::SeqCst);
        Act::Ignore
    });
    let before = tokio::time::Instant::now();
    r.agents.hook(T, None, hook("a", None));
    r.agents.hook(T, None, hook("b", None));
    assert_eq!(tokio::time::Instant::now(), before, "queued without waiting");
    r.until("the first call", |r| r.events().len() == 1).await;
    tokio::time::sleep(HOOK_WAIT / 2).await;
    assert_eq!(r.events(), ["a"], "one at a time");
    r.until("both tried twice", |r| r.events().len() == 4).await;
    assert_eq!(r.events(), ["a", "a", "b", "b"]);
    r.until("both dropped", |r| r.notes.lock().unwrap().len() == 2).await;
    assert!(r.agents.lock().tabs[&T].queue.is_empty());
}

/// A reply of a full 1 MiB reaches the adapter whole, through the real link.
#[tokio::test(start_paused = true)]
async fn a_long_reply_reaches_the_adapter() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    let text = "y".repeat(MAX_HOOK_PAYLOAD - json!({"last_assistant_message": ""}).to_string().len());
    let payload = json!({"last_assistant_message": text});
    assert_eq!(payload.to_string().len(), MAX_HOOK_PAYLOAD);
    r.agents.hook(T, None, hook("Stop", Some(payload.clone())));
    r.until("the reply", |r| r.events().len() == 1).await;
    let got = r.got().remove(0);
    assert_eq!((got.payload, got.cut), (Some(payload), false));
}

/// Over the cap, the payload is left out and the hook still goes, as `cut`.
#[tokio::test(start_paused = true)]
async fn an_oversize_payload_is_cut_not_lost() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    let over = HookIn::new("Stop".into(), Some(json!({"m": "z".repeat(MAX_HOOK_PAYLOAD)})), false).unwrap();
    assert!(over.cut && over.payload.is_none());
    r.agents.hook(T, None, over);
    r.until("the hook", |r| r.events().len() == 1).await;
    let got = r.got().remove(0);
    assert_eq!((got.event.as_str(), got.payload, got.cut), ("Stop", None, true));
}

/// No tab, no claim, no run: nothing is sent.
#[tokio::test(start_paused = true)]
async fn a_hook_with_no_agent_changes_nothing() {
    let r = rig();
    r.agents.hook(TerminalId(9), None, hook("Stop", None));
    r.settle().await;
    assert!(r.events().is_empty());
    assert!(r.launch.starts.lock().unwrap().is_empty());
    assert_eq!(r.agents.view(TerminalId(9)).map(|v| v.status), None);
    let _ = PluginId("unused".into());
}

#[test]
fn argv_is_the_aloft_beside_the_daemon() {
    let argv = argv();
    assert_eq!(argv.len(), 2);
    assert!(argv[0].ends_with("/aloft") && std::path::Path::new(&argv[0]).is_absolute(), "{argv:?}");
    assert!(!argv[0].contains("/deps/"), "{argv:?}");
    assert_eq!(argv[1], "hook");
}
