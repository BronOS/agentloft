use std::sync::Arc;
use std::time::Duration;

use agentloft_protocol::{AgentNote, AgentStatus, DropReason, PluginId, TerminalId};
use serde_json::json;

use super::*;
use crate::agents::test_rig::{NO_STATUS, adapter_record, claim, hook, rig};
use crate::plugins::host_fake::Act;

const T: TerminalId = TerminalId(1);

/// Each rule, with every later rule's fact set too: the first that matches wins.
#[test]
fn precedence_follows_its_eight_rules() {
    use AgentStatus::*;
    let all = Facts {
        ended: true,
        resuming: true,
        claimed: false,
        adapter: Readiness::Off,
        replaying: true,
        silent: true,
        core_busy: true,
        report: Some(Waiting),
        prompt_up: true,
    };
    let rules: [(&str, Facts, AgentStatus, Option<AgentNote>); 12] = [
        ("ended", all, Exited, None),
        ("resuming", Facts { ended: false, ..all }, Starting, Some(AgentNote::Resuming)),
        ("not claimed", Facts { ended: false, resuming: false, ..all }, Unknown, Some(AgentNote::NoAdapter)),
        ("off", Facts { ended: false, resuming: false, claimed: true, ..all }, Unknown, Some(AgentNote::AdapterOff)),
        (
            "restarting",
            Facts { ended: false, resuming: false, claimed: true, adapter: Readiness::Restarting, ..all },
            Unknown,
            Some(AgentNote::AdapterRestarting),
        ),
        (
            "failed",
            Facts { ended: false, resuming: false, claimed: true, adapter: Readiness::Failed, ..all },
            Unknown,
            Some(AgentNote::AdapterFailed),
        ),
        (
            "replaying",
            Facts { ended: false, resuming: false, claimed: true, adapter: Readiness::Ready, ..all },
            Unknown,
            Some(AgentNote::Replaying),
        ),
        (
            "silent",
            Facts { ended: false, resuming: false, claimed: true, adapter: Readiness::Ready, replaying: false, ..all },
            Unknown,
            Some(AgentNote::NoStatusYet),
        ),
        ("core busy", Facts { claimed: true, report: Some(Waiting), core_busy: true, ..Facts::default() }, Busy, None),
        ("report", Facts { claimed: true, report: Some(NeedsYou), ..Facts::default() }, NeedsYou, None),
        ("a quiet run's prompt is up", Facts { claimed: true, prompt_up: true, ..Facts::default() }, Waiting, None),
        ("before the first report", Facts { claimed: true, ..Facts::default() }, Starting, None),
    ];
    for (rule, facts, status, why) in rules {
        let shown = precedence(&facts);
        assert_eq!((shown.status, shown.why), (status, why), "{rule}");
        assert_eq!(shown.adapter_report, rule == "report", "only the adapter's own report re-arms the gate: {rule}");
    }
}

#[test]
fn logged_once_is_bounded() {
    let mut once = Once::default();
    let p = PluginId("a".into());
    assert!(once.first(&p, "x") && !once.first(&p, "x"));
    for n in 0..10_000 {
        once.first(&p, &n.to_string());
    }
    assert!(once.0.len() <= ONCE_CAP);
}

#[test]
fn senders_are_the_plugins_on_with_the_right() {
    use agentloft_protocol::ProtocolRight;
    let mut may = adapter_record("p.may", "m", &["p1"]);
    may.rights.protocol.insert(ProtocolRight::AgentsSend);
    let mut off = adapter_record("p.off", "o", &[]);
    off.rights.protocol.insert(ProtocolRight::AgentsSend);
    let without = adapter_record("p.not", "n", &["p1"]);
    let got = may_send(&[Arc::new(may), Arc::new(off), Arc::new(without)]);
    assert_eq!(got.into_iter().collect::<Vec<_>>(), [PluginId("p.may".into())]);
}

/// Before it is wired, the status knows no agent and queues nothing.
#[tokio::test(start_paused = true)]
async fn unwired_it_fails_closed() {
    let agents = Arc::new(Agents::default());
    agents.started(T, 1, &claim("a.one", "one"));
    agents.hook(T, None, hook("Stop", None));
    agents.delivered(T, 1);
    assert!(agents.view(T).is_none());
    assert!(agents.lock().tabs.is_empty());
}

#[tokio::test(start_paused = true)]
async fn an_ended_run_is_exited() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.on(|_| Act::Reply(Ok(json!({"status": "busy"}))));
    r.agents.hook(T, None, hook("PreToolUse", None));
    r.until("busy", |r| r.shows(1).0 == AgentStatus::Busy).await;
    r.agents.ended(T, 1);
    assert_eq!(r.shows(1), (AgentStatus::Exited, None));
    // A hook after the end changes nothing.
    r.agents.hook(T, Some(1), hook("Stop", None));
    r.settle().await;
    assert_eq!(r.events(), ["PreToolUse"]);
    // A claimed tab with no run since the daemon started: exited, unless it is resuming.
    let t2 = TerminalId(2);
    r.tabs.claims.lock().unwrap().insert(t2, claim("a.one", "one"));
    assert_eq!(r.shows(2), (AgentStatus::Exited, None));
    r.agents.resuming(t2, 2);
    assert_eq!(r.shows(2), (AgentStatus::Starting, Some(AgentNote::Resuming)));
    let v = r.agents.view(t2).unwrap();
    assert_eq!((v.label.as_str(), v.mark.as_str(), v.adapter), ("Agent one", "A", Some(PluginId("a.one".into()))));
}

#[tokio::test(start_paused = true)]
async fn core_busy_ends_at_the_next_report() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    assert_eq!(r.shows(1), (AgentStatus::Starting, None));
    r.on(|_| Act::Reply(Ok(json!({"status": "waiting"}))));
    r.agents.hook(T, None, hook("Stop", None));
    r.until("waiting", |r| r.shows(1).0 == AgentStatus::Waiting).await;
    r.agents.delivered(T, 1);
    assert_eq!(r.shows(1), (AgentStatus::Busy, None), "core's own busy");
    // A hook whose answer reports nothing leaves core's busy.
    r.on(|_| Act::Reply(Ok(json!({}))));
    r.agents.hook(T, None, hook("Notification", None));
    r.until("the hook", |r| r.events().len() == 2).await;
    r.settle().await;
    assert_eq!(r.shows(1), (AgentStatus::Busy, None));
    r.on(|_| Act::Reply(Ok(json!({"status": "waiting"}))));
    r.agents.hook(T, None, hook("Stop", None));
    r.until("waiting again", |r| r.shows(1).0 == AgentStatus::Waiting).await;
    let reports = r.gate.reports.lock().unwrap().clone();
    let last = reports.last().unwrap();
    assert_eq!((last.0, last.1, last.2.status, last.2.adapter_report), (T, 1, AgentStatus::Waiting, true));
    let own: Vec<_> = reports.iter().filter(|r| r.2.adapter_report).map(|r| r.2.status).collect();
    assert_eq!(own, [AgentStatus::Waiting, AgentStatus::Waiting], "only the adapter's reports re-arm: {reports:?}");
}

#[tokio::test(start_paused = true)]
async fn an_unknown_status_is_ignored_and_logged_once() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.on(|_| Act::Reply(Ok(json!({"status": "starting\u{1b}]0;x\u{7}", "title": "t\u{1b}x"}))));
    for _ in 0..3 {
        r.agents.hook(T, None, hook("Stop", None));
    }
    r.until("three hooks", |r| r.events().len() == 3).await;
    r.settle().await;
    assert_eq!(r.shows(1), (AgentStatus::Starting, None), "core's words are core's alone");
    let notes = r.notes.lock().unwrap().clone();
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!(!notes[0].1.contains('\u{1b}') && !notes[0].1.contains('\u{7}'), "{notes:?}");
    let titles = r.tabs.titles.lock().unwrap().clone();
    assert!(titles.iter().all(|(_, t)| t == "tx"), "{titles:?}");
}

#[tokio::test(start_paused = true)]
async fn no_report_in_time_shows_unknown() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    tokio::time::sleep(NO_STATUS - Duration::from_secs(1)).await;
    assert_eq!(r.shows(1), (AgentStatus::Starting, None));
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(r.shows(1), (AgentStatus::Unknown, Some(AgentNote::NoStatusYet)));
    r.on(|_| Act::Reply(Ok(json!({"status": "needsYou"}))));
    r.agents.hook(T, None, hook("Notification", None));
    r.until("needsYou", |r| r.shows(1).0 == AgentStatus::NeedsYou).await;
}

/// A run that runs no hook before its first prompt shows starting until its terminal has bracketed paste on, then
/// waiting from core (so the gate may deliver the first text), never "no status yet", until its adapter reports.
#[tokio::test(start_paused = true)]
async fn a_quiet_run_waits_once_its_prompt_is_up() {
    use std::sync::atomic::Ordering::SeqCst;
    let r = rig();
    r.agents.started_with(T, 1, &claim("a.one", "one"), true);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(r.shows(1), (AgentStatus::Starting, None), "its prompt is not up yet");
    r.paste.store(true, SeqCst);
    r.until("waiting", |r| r.shows(1) == (AgentStatus::Waiting, None)).await;
    let last = r.gate.reports.lock().unwrap().last().cloned();
    assert_eq!(last, Some((T, 1, Effective { status: AgentStatus::Waiting, adapter_report: false })));
    tokio::time::sleep(NO_STATUS + Duration::from_secs(1)).await;
    assert_eq!(r.shows(1), (AgentStatus::Waiting, None), "never no status yet once its prompt is up");
    r.on(|_| Act::Reply(Ok(json!({"status": "busy"}))));
    r.agents.hook(T, None, hook("UserPromptSubmit", None));
    r.until("busy", |r| r.shows(1) == (AgentStatus::Busy, None)).await;
}

/// A quiet run whose prompt never comes up has no status in time, as any run; a run that runs its hooks from its start
/// shows starting until its first report, whatever its terminal does.
#[tokio::test(start_paused = true)]
async fn only_a_quiet_run_waits_on_its_prompt() {
    use std::sync::atomic::Ordering::SeqCst;
    let r = rig();
    r.agents.started_with(T, 1, &claim("a.one", "one"), true);
    tokio::time::sleep(NO_STATUS + Duration::from_secs(1)).await;
    assert_eq!(r.shows(1), (AgentStatus::Unknown, Some(AgentNote::NoStatusYet)));
    r.paste.store(true, SeqCst);
    r.until("waiting once its prompt is up", |r| r.shows(1) == (AgentStatus::Waiting, None)).await;
    let loud = TerminalId(2);
    r.agents.started(loud, 1, &claim("a.one", "one"));
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(r.shows(2), (AgentStatus::Starting, None));
}

/// Turned off where its agent runs: its hooks and texts go, and its backend is no longer held for the agent.
#[tokio::test(start_paused = true)]
async fn a_turned_off_adapter_drops_its_hooks_and_texts() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.agents.hook(T, None, hook("Start", None));
    r.until("the first hook", |r| r.events().len() == 1).await;
    r.registry.add(adapter_record("a.one", "one", &[]));
    r.until("off", |r| r.shows(1) == (AgentStatus::Unknown, Some(AgentNote::AdapterOff))).await;
    assert_eq!(r.gate.drops.lock().unwrap().clone(), [(T, DropReason::AdapterOff)]);
    assert!(r.agents.lock().tabs[&T].hold.is_none());
    r.agents.hook(T, None, hook("Stop", None));
    r.settle().await;
    assert_eq!(r.events(), ["Start"], "a hook while it is off is dropped");
    // On again: its agent's status comes back.
    r.registry.add(adapter_record("a.one", "one", &["p1"]));
    r.until("back", |r| r.shows(1).1.is_none()).await;
}

/// An app adapter turned off in one project: its agents there show `unknown` and lose their texts and hooks; its
/// agents in another project, served by the same backend, keep their status and their hooks.
#[tokio::test(start_paused = true)]
async fn off_in_one_project_leaves_the_other_s_agents() {
    let r = rig();
    let t2 = TerminalId(2);
    r.tabs.projects.lock().unwrap().insert(t2, ProjectId("p2".into()));
    r.registry.add(adapter_record("a.one", "one", &["p1", "p2"]));
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.agents.started(t2, 1, &claim("a.one", "one"));
    r.agents.hook(T, None, hook("Start", None));
    r.agents.hook(t2, None, hook("Start", None));
    r.until("both hooks", |r| r.events().len() == 2).await;
    r.until("both report", |r| r.shows(1).1.is_none() && r.shows(2).1.is_none()).await;
    let other = r.shows(2);
    r.registry.add(adapter_record("a.one", "one", &["p2"]));
    r.until("off in p1", |r| r.shows(1) == (AgentStatus::Unknown, Some(AgentNote::AdapterOff))).await;
    r.settle().await;
    assert_eq!(r.shows(2), other, "the other project's agent keeps its status");
    assert_eq!(r.gate.drops.lock().unwrap().clone(), [(T, DropReason::AdapterOff)]);
    assert!(r.agents.lock().tabs[&T].hold.is_none());
    assert!(r.agents.lock().tabs[&t2].hold.is_some(), "still held for the other project");
    r.agents.hook(T, None, hook("Gone", None));
    r.agents.hook(t2, None, hook("Stop", None));
    r.until("the other's hook", |r| r.events().len() == 3).await;
    r.settle().await;
    assert_eq!(r.events(), ["Start", "Start", "Stop"]);
}

/// Hooks waiting when the adapter is turned off are dropped, never replayed when it is on again.
#[tokio::test(start_paused = true)]
async fn hooks_waiting_at_a_turn_off_are_never_replayed() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.on(|_| Act::Ignore);
    for event in ["Start", "q1", "q2"] {
        r.agents.hook(T, None, hook(event, None));
    }
    r.until("the first call", |r| r.events().len() == 1).await;
    r.registry.add(adapter_record("a.one", "one", &[]));
    r.until("off", |r| r.shows(1).1 == Some(AgentNote::AdapterOff)).await;
    r.on(|_| Act::Reply(Ok(json!({}))));
    tokio::time::sleep(Duration::from_secs(5)).await;
    r.registry.add(adapter_record("a.one", "one", &["p1"]));
    r.until("back", |r| r.shows(1).1.is_none()).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(r.events(), ["Start"]);
}

/// The gate hears every change of the status, as the adapter's own report only when it is one; an ended run's texts
/// are dropped as closed.
#[tokio::test(start_paused = true)]
async fn the_gate_hears_every_status_change() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.agents.delivered(T, 1);
    r.on(|_| Act::Reply(Ok(json!({"status": "waiting"}))));
    r.agents.hook(T, None, hook("Stop", None));
    r.until("waiting", |r| r.shows(1).0 == AgentStatus::Waiting).await;
    r.agents.ended(T, 1);
    let heard: Vec<_> =
        r.gate.reports.lock().unwrap().iter().map(|(id, run, e)| (*id, *run, e.status, e.adapter_report)).collect();
    use AgentStatus::*;
    assert_eq!(heard, [(T, 1, Starting, false), (T, 1, Busy, false), (T, 1, Waiting, true), (T, 1, Exited, false)]);
    assert_eq!(r.gate.drops.lock().unwrap().clone(), [(T, DropReason::Closed)]);
}

/// A skill folder stays while a live run uses it, and goes once none does.
#[tokio::test(start_paused = true)]
async fn a_skill_folder_goes_when_no_run_uses_it() {
    let r = rig();
    let data = r.data.path();
    let folder = |h: &str| {
        let f = data.join("agents/a.one/skills/p1").join(h).join("agentloft");
        std::fs::create_dir_all(f.join("skills")).unwrap();
        f
    };
    let (a, b) = (folder("aaaa"), folder("bbbb"));
    let t2 = TerminalId(2);
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.agents.uses_skills(T, 1, a.clone());
    r.agents.started(t2, 1, &claim("a.one", "one"));
    r.agents.uses_skills(t2, 1, a.clone());
    r.agents.ended(T, 1);
    assert!(a.exists(), "another run still uses it");
    r.agents.started(t2, 2, &claim("a.one", "one"));
    r.agents.uses_skills(t2, 2, b.clone());
    assert!(!a.exists(), "no run uses it any more");
    r.agents.forget(t2);
    assert!(!b.exists());
}

/// At the wiring no run is live: every skill folder goes, and every home of a tab no longer kept; a closed tab's
/// home goes with it.
#[tokio::test(start_paused = true)]
async fn homes_and_skills_are_swept_when_wired_and_a_closed_tab_s_home_goes() {
    let r = rig();
    let data = r.data.path().to_path_buf();
    let mk = |rel: &str| std::fs::create_dir_all(data.join(rel)).unwrap();
    mk("agents/a.one/homes/1");
    mk("agents/a.one/homes/2");
    mk("agents/a.one/skills/p1/cccc/agentloft");
    r.tabs.kept.lock().unwrap().push(TerminalId(2));
    let agents = Arc::new(Agents::default());
    r.wire_into(&agents);
    assert!(!data.join("agents/a.one/homes/1").exists());
    assert!(data.join("agents/a.one/homes/2").exists());
    assert!(!data.join("agents/a.one/skills/p1/cccc").exists());
    agents.forget(TerminalId(2));
    assert!(!data.join("agents/a.one/homes/2").exists());
}

/// A run's skill folder is built and recorded in one step: another tab ending never removes it, and the last run
/// using it takes it along.
#[tokio::test(start_paused = true)]
async fn a_built_skill_folder_lives_while_a_run_uses_it() {
    let r = rig();
    let manifest = serde_json::json!({
        "api": 2, "id": "p.tools", "name": "Tools", "version": "1.0.0", "sdk": "^1.0.0", "scope": "app",
        "main": "main.ts", "contributes": {"skills": [{"dir": "skills/good"}]},
    });
    let mut record = crate::plugins::record::test_record("p.tools", PluginScope::App, &["p1"], Default::default());
    record.manifest = Arc::new(serde_json::from_value(manifest).unwrap());
    r.registry.add(record);
    let skill = r.data.path().join("packages/p.tools/skills/good");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(skill.join("SKILL.md"), "# Good").unwrap();
    let (one, p1) = (PluginId("a.one".into()), ProjectId("p1".into()));
    let t2 = TerminalId(2);
    for (id, run) in [(T, 1), (t2, 1)] {
        r.agents.started(id, run, &claim("a.one", "one"));
    }
    let a = r.agents.build_skills(T, 1, &one, &p1, false).unwrap().expect("a folder");
    let b = r.agents.build_skills(t2, 1, &one, &p1, false).unwrap().expect("a folder");
    assert_eq!(a, b, "the same skills, the same folder");
    assert!(a.join("skills/p.tools.good/SKILL.md").exists());
    r.agents.ended(T, 1);
    assert!(a.exists(), "the other run still uses it");
    r.agents.started(t2, 2, &claim("a.one", "one"));
    assert_eq!(r.agents.build_skills(t2, 2, &one, &p1, true).unwrap(), None, "isolated: none");
    assert!(!a.exists(), "no run uses it any more");
}

/// A text held only by the person's draft shows as waiting for the draft; a status note still wins over it.
#[tokio::test(start_paused = true)]
async fn a_text_held_by_the_draft_says_so() {
    let r = rig();
    r.agents.started(T, 1, &claim("a.one", "one"));
    r.agents.hook(T, None, hook("Start", None));
    r.until("its report", |r| r.events().len() == 1 && r.shows(1).1.is_none()).await;
    r.gate.held.lock().unwrap().insert(T);
    assert_eq!(r.shows(1).1, Some(AgentNote::WaitingForDraft));
    r.registry.add(adapter_record("a.one", "one", &[]));
    r.until("off", |r| r.shows(1).1 == Some(AgentNote::AdapterOff)).await;
}
