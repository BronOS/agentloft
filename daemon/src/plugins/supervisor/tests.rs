use std::sync::atomic::Ordering;

use agentloft_protocol::ActionTarget;
use serde_json::json;

use super::*;
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, OneRecord, Script};

struct Rig {
    sup: Arc<Supervisor>,
    launch: Arc<FakeLaunch>,
    registry: Arc<OneRecord>,
    key: HostKey,
}

fn rig(script: Script) -> Rig {
    rig_timed(script, Timings::from_knobs(&Default::default()))
}

fn rig_timed(script: Script, timings: Timings) -> Rig {
    let registry = Arc::new(OneRecord::app("dev.example.t", "/pkg".into(), "/data/app".into()));
    let launch = Arc::new(FakeLaunch::default());
    *launch.script.lock().unwrap() = script;
    let wire = Arc::new(DirectWire::default());
    let sup =
        Supervisor::new(registry.clone(), launch.clone(), wire.clone(), Arc::new(crate::ports::SystemClock), timings);
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let key = HostKey { plugin: PluginId("dev.example.t".into()), project: None };
    Rig { sup, launch, registry, key }
}

fn action() -> CallPayload {
    CallPayload::Action { action: "go".into(), target: ActionTarget::Project(ProjectId("p1".into())) }
}

fn soon() -> Instant {
    Instant::now() + Duration::from_secs(10)
}

fn state(r: &Rig) -> HostState {
    r.sup.status(&r.key.plugin).first().map_or(HostState::Absent, |s| s.state)
}

/// Waits (on the paused clock) until the backend is in `want`.
async fn until(r: &Rig, want: HostState) {
    let mut changes = r.sup.changes();
    for _ in 0..1000 {
        if state(r) == want {
            return;
        }
        let _ = tokio::time::timeout(Duration::from_secs(600), changes.recv()).await;
    }
    panic!("never {want:?}: {:?}", r.sup.status(&r.key.plugin));
}

#[tokio::test(start_paused = true)]
async fn lazy_start_on_a_call_and_its_answer() {
    let r = rig(Script::on(|_, c| match &c.what {
        CallPayload::Action { action, .. } => Act::Reply(Ok(json!({"did": action}))),
        _ => Act::Reply(Ok(json!({}))),
    }));
    assert_eq!(state(&r), HostState::Absent);
    let answer = r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    assert_eq!(answer, json!({"did": "go"}));
    assert_eq!(state(&r), HostState::Ready);
    assert_eq!(r.launch.starts.lock().unwrap().len(), 1);
    assert_eq!(r.registry.reloads.load(Ordering::SeqCst), 1, "a linked plugin is re-read before each start");
    // A second call reuses the running backend.
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    assert_eq!(r.launch.starts.lock().unwrap().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn an_event_does_not_start_a_host() {
    let r = rig(Script::default());
    r.sup.notify(&r.key, CallPayload::ViewShown { instance: agentloft_protocol::InstanceId(1) }, None);
    r.sup.signal(&r.key, SubId(1), json!({}));
    assert!(r.launch.starts.lock().unwrap().is_empty());
    assert!(r.sup.hold(&r.key, HoldKind::Timer("t".into())).is_err(), "a hold never starts one either");
}

/// A window's calls wait for nothing slow: while a start still checks its runtime, an event to that backend returns.
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_first_start_holds_up_no_event() {
    let r = rig(Script::default());
    let launch = r.launch.clone();
    let slow = launch.preparing.lock().unwrap();
    let call = tokio::spawn(r.sup.call(r.key.clone(), action(), None, soon()));
    while r.registry.reloads.load(Ordering::SeqCst) == 0 {
        std::thread::sleep(Duration::from_millis(1));
    }
    let (sup, key, (done, told)) = (r.sup.clone(), r.key.clone(), std::sync::mpsc::channel());
    std::thread::spawn(move || {
        sup.notify(&key, CallPayload::ViewShown { instance: agentloft_protocol::InstanceId(1) }, None);
        done.send(())
    });
    let returned = told.recv_timeout(Duration::from_secs(5));
    assert!(launch.starts.lock().unwrap().is_empty(), "not started yet");
    drop(slow);
    returned.expect("the event waited for the start");
    call.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_missing_ready_is_a_crash() {
    let r = rig(Script { ready: false, ..Script::default() });
    let err = r.sup.call(r.key.clone(), action(), None, Instant::now() + Duration::from_secs(30)).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Unavailable, "{err:?}");
    until(&r, HostState::Absent).await;
    let s = &r.sup.status(&r.key.plugin)[0];
    assert_eq!(s.last_exit.as_ref().unwrap().why, "no host.ready in time");
}

#[tokio::test(start_paused = true)]
async fn idle_stop_after_the_last_hold() {
    let stops = Arc::new(Mutex::new(Vec::new()));
    let seen = stops.clone();
    let r = rig(Script::on(move |_, c| {
        if let CallPayload::Stop { reason } = c.what {
            seen.lock().unwrap().push(reason);
        }
        Act::Reply(Ok(json!({})))
    }));
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let hold = r.sup.hold(&r.key, HoldKind::Timer("t".into())).unwrap();
    let t0 = tokio::time::Instant::now();
    tokio::time::sleep(IDLE * 3).await;
    assert_eq!(state(&r), HostState::Ready, "held: no idle stop");
    drop(hold);
    let t1 = tokio::time::Instant::now();
    until(&r, HostState::Absent).await;
    assert!(t1.elapsed() >= IDLE, "stopped only after the idle time");
    assert!(t0.elapsed() >= IDLE * 4);
    assert_eq!(*stops.lock().unwrap(), [StopReason::Idle], "the stop hook ran, with its reason");
}

/// Every kind of hold keeps a ready host from its idle stop, not only a timer's; the last one gone, it stops.
#[tokio::test(start_paused = true)]
async fn every_kind_of_hold_keeps_a_host_up() {
    use agentloft_protocol::{ChildId, HoldId, InstanceId, SubId};
    let kinds = [
        HoldKind::View(InstanceId(1)),
        HoldKind::Watch(SubId(2)),
        HoldKind::Timer("t".into()),
        HoldKind::Process(ChildId(3)),
        HoldKind::Asked(HoldId(4)),
        HoldKind::Agent(agentloft_protocol::TerminalId(5)),
        HoldKind::SignIn,
    ];
    for kind in kinds {
        let r = rig(Script::on(|_, _| Act::Reply(Ok(json!({})))));
        r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
        let what = format!("{kind:?}");
        let hold = r.sup.hold(&r.key, kind).unwrap();
        tokio::time::sleep(IDLE * 3).await;
        assert_eq!(state(&r), HostState::Ready, "{what} keeps it up");
        drop(hold);
        tokio::time::timeout(IDLE * 3, until(&r, HostState::Absent)).await.expect(&what);
    }
}

#[tokio::test(start_paused = true)]
async fn a_host_that_ignores_stop_is_killed() {
    let r = rig(Script {
        ignore_term: true,
        ..Script::on(|_, c| match c.what {
            CallPayload::Stop { .. } => Act::Ignore,
            _ => Act::Reply(Ok(json!({}))),
        })
    });
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let t = tokio::time::Instant::now();
    r.sup.stop(&r.key.plugin, None, StopReason::Disabled).await;
    assert!(t.elapsed() >= STOP_GRACE + TERM_GRACE, "the stop call's grace, then TERM's");
    let s = &r.sup.status(&r.key.plugin)[0];
    assert_eq!(s.state, HostState::Absent);
    assert_eq!(s.last_exit.as_ref().unwrap().signal.as_deref(), Some("KILL"));
}

fn crashing() -> Rig {
    rig(Script::on(|_, c| match c.what {
        CallPayload::Action { .. } => Act::Exit(1),
        _ => Act::Reply(Ok(json!({}))),
    }))
}

/// Started by a check, then held by a view, so it comes back after each crash.
async fn held(r: &Rig) -> HoldGuard {
    r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.unwrap();
    r.sup.hold(&r.key, HoldKind::View(agentloft_protocol::InstanceId(1))).unwrap()
}

/// One crash, then the wait until it is ready again, in whole seconds.
async fn crash_and_wait(r: &Rig) -> u64 {
    let err = r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap_err();
    assert_eq!(err.reason.as_deref(), Some(reason::BACKEND_DOWN));
    until(r, HostState::Absent).await;
    let t = tokio::time::Instant::now();
    until(r, HostState::Ready).await;
    t.elapsed().as_secs()
}

#[tokio::test(start_paused = true)]
async fn restart_waits_1_5_30() {
    let r = crashing();
    let _view = held(&r).await;
    let mut waits = Vec::new();
    for _ in 0..3 {
        waits.push(crash_and_wait(&r).await);
    }
    assert_eq!(waits, [1, 5, 30]);
    assert_eq!(r.sup.status(&r.key.plugin)[0].restarts, 3);
}

#[tokio::test(start_paused = true)]
async fn the_fourth_crash_in_five_minutes_is_failed() {
    let r = crashing();
    let _view = held(&r).await;
    for _ in 0..3 {
        crash_and_wait(&r).await;
    }
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(&r, HostState::Failed).await;
    let err = r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Unavailable);
    assert_eq!(r.launch.starts.lock().unwrap().len(), 4, "a failed plugin is not started again");
    // Restart from the plugin's page clears it.
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    until(&r, HostState::Ready).await;
}

/// A restart after a crash that is refused (the plugin being turned off, no longer on) is no crash: the retries end,
/// and the backend is not pushed to failed.
#[tokio::test(start_paused = true)]
async fn a_refused_restart_is_no_crash() {
    let r = crashing();
    let _view = held(&r).await;
    let _off = r.sup.turning_off(&r.key.plugin, None);
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(&r, HostState::Absent).await;
    tokio::time::sleep(Duration::from_secs(600)).await;
    assert_eq!(state(&r), HostState::Absent, "not failed");
    assert_eq!(r.launch.starts.lock().unwrap().len(), 1, "never started again while refused");
    assert_eq!(r.sup.status(&r.key.plugin)[0].restarts, 1, "one try, then no more");
}

#[tokio::test(start_paused = true)]
async fn crashes_older_than_five_minutes_do_not_count() {
    let r = crashing();
    let _view = held(&r).await;
    for _ in 0..3 {
        crash_and_wait(&r).await;
    }
    tokio::time::sleep(CRASH_WINDOW).await;
    crash_and_wait(&r).await;
    assert_eq!(state(&r), HostState::Ready);
}

#[tokio::test(start_paused = true)]
async fn without_a_hold_a_crashed_host_waits_for_the_next_call() {
    let r = crashing();
    r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.unwrap();
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap_err();
    until(&r, HostState::Absent).await;
    tokio::time::sleep(Duration::from_secs(120)).await;
    assert_eq!(r.launch.starts.lock().unwrap().len(), 1, "no restart with nothing held");
    r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.unwrap();
    assert_eq!(r.launch.starts.lock().unwrap().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_stop_hook_runs_inside_its_grace() {
    let stops = Arc::new(Mutex::new(Vec::new()));
    let seen = stops.clone();
    let r = rig(Script::on(move |_, c| {
        if let CallPayload::Stop { reason } = c.what {
            seen.lock().unwrap().push((reason, c.deadline));
        }
        Act::Reply(Ok(json!({})))
    }));
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let t = tokio::time::Instant::now();
    r.sup.stop(&r.key.plugin, None, StopReason::Update).await;
    assert!(t.elapsed() < STOP_GRACE, "an answered stop does not wait out the grace");
    let got = stops.lock().unwrap().clone();
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].0, StopReason::Update);
    assert_eq!(got[0].1, Some(STOP_GRACE.as_millis() as u32), "the handler is told its grace");
    assert_eq!(r.sup.status(&r.key.plugin)[0].last_exit.as_ref().unwrap().why, "stopped: update");
}

#[tokio::test(start_paused = true)]
async fn lazy_start_on_each_trigger() {
    // The five triggers: a view, an action, a command, a service call, a due timer.
    let payloads = [
        CallPayload::ViewConnect {
            instance: agentloft_protocol::InstanceId(1),
            placement: agentloft_protocol::PlacementId(1),
            view: "v".into(),
            host: agentloft_protocol::ViewHost::Zone,
            params: None,
            shown: true,
        },
        action(),
        CallPayload::Command { run: 1, name: "c".into(), argv: vec![], stdin: None, cwd: "/".into() },
        CallPayload::Service { name: "s".into(), method: "m".into(), args: json!({}) },
        CallPayload::Timer { name: "t".into() },
    ];
    for what in payloads {
        let r = rig(Script::default());
        r.sup.call(r.key.clone(), what.clone(), None, soon()).await.unwrap();
        assert_eq!(r.launch.starts.lock().unwrap().len(), 1, "{what:?} starts it");
    }
}

#[tokio::test(start_paused = true)]
async fn a_bad_frame_is_a_crash() {
    let r = rig(Script::on(|_, c| match c.what {
        CallPayload::Action { .. } => Act::BadFrame,
        _ => Act::Reply(Ok(json!({}))),
    }));
    let err = r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap_err();
    assert_eq!(err.reason.as_deref(), Some(reason::BACKEND_DOWN), "{err:?}");
    until(&r, HostState::Absent).await;
    let why = r.sup.status(&r.key.plugin)[0].last_exit.clone().unwrap().why;
    assert!(why.starts_with("a bad frame"), "{why}");
}

#[tokio::test(start_paused = true)]
async fn a_call_ends_at_its_deadline_and_the_backend_hears_abort() {
    let aborted = Arc::new(Mutex::new(Vec::new()));
    let seen = aborted.clone();
    let r = rig(Script::on(move |_, c| match c.what {
        CallPayload::Action { .. } => Act::Ignore,
        CallPayload::Abort { call } => {
            seen.lock().unwrap().push(call);
            Act::Ignore
        }
        _ => Act::Reply(Ok(json!({}))),
    }));
    let err = r.sup.call(r.key.clone(), action(), None, Instant::now() + Duration::from_secs(3)).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Timeout);
    for _ in 0..100 {
        if !aborted.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(aborted.lock().unwrap().len(), 1);
    assert!(r.sup.pending(&r.key, aborted.lock().unwrap()[0]).is_none(), "no longer pending");
}

/// A call that arrives while an idle backend is stopping waits for the stop, then starts it again.
#[tokio::test(start_paused = true)]
async fn a_call_during_an_idle_stop_starts_the_backend_again() {
    let stopping = Arc::new(Mutex::new(false));
    let seen = stopping.clone();
    let r = rig(Script::on(move |_, c| match c.what {
        // The stop hook takes its whole grace.
        CallPayload::Stop { .. } => {
            *seen.lock().unwrap() = true;
            Act::Ignore
        }
        _ => Act::Reply(Ok(json!({"ok": true}))),
    }));
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    until(&r, HostState::Stopping).await;
    assert!(*stopping.lock().unwrap());
    let answer = r.sup.call(r.key.clone(), action(), None, Instant::now() + Duration::from_secs(30)).await.unwrap();
    assert_eq!(answer, json!({"ok": true}));
    assert_eq!(r.launch.starts.lock().unwrap().len(), 2);
    assert_eq!(state(&r), HostState::Ready);
}

/// A call is never lost to an idle stop that lands as it arrives: on other threads, with the idle time near zero, each
/// call either finds the backend running and keeps it so, or waits for the stop and starts it again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_racing_the_idle_stop_is_answered() {
    let knobs = crate::plugins::knobs::Knobs { idle_ms: Some(1), ..Default::default() };
    let r = rig_timed(Script::on(|_, _| Act::Reply(Ok(json!({"ok": true})))), Timings::from_knobs(&knobs));
    let mut failed = Vec::new();
    for i in 0..2000u64 {
        let call = r.sup.call(r.key.clone(), action(), None, soon());
        match tokio::time::timeout(Duration::from_secs(10), call).await.expect("in time") {
            Ok(answer) => assert_eq!(answer, json!({"ok": true})),
            Err(e) => failed.push(e.message),
        }
        tokio::time::sleep(Duration::from_micros(200 * (i % 9))).await;
    }
    assert!(r.launch.starts.lock().unwrap().len() > 1, "the idle stop ran between calls");
    assert_eq!(failed, Vec::<String>::new());
}

/// A call that starts its backend keeps the idle stop off while it waits for the backend to be ready: even with no idle
/// time at all, the backend it started is not stopped under it.
#[tokio::test(start_paused = true)]
async fn a_call_waiting_on_its_start_is_not_idle_stopped() {
    let knobs = crate::plugins::knobs::Knobs { idle_ms: Some(0), ..Default::default() };
    let r = rig_timed(Script::on(|_, _| Act::Reply(Ok(json!({"ok": true})))), Timings::from_knobs(&knobs));
    let answer = r.sup.call(r.key.clone(), action(), None, soon()).await.map_err(|e| e.message);
    assert_eq!(answer, Ok(json!({"ok": true})));
    assert_eq!(r.launch.starts.lock().unwrap().len(), 1, "started once, never stopped under the call");
}

/// A call waiting on a start, when that start is stopped and the stop is over before the call looks again (nothing
/// holds the backend, so nothing starts it): the call starts it again, as for a stop it saw.
#[tokio::test(start_paused = true)]
async fn a_call_outlives_a_stop_that_ended_before_it_looked() {
    use futures_util::FutureExt as _;
    let r = rig(Script { ready: false, ..Script::default() });
    // The call is polled by hand: once it waits for the start, the stop runs to its end before it is polled again.
    let mut call = r.sup.call(r.key.clone(), action(), None, Instant::now() + Duration::from_secs(30));
    for _ in 0..100 {
        assert!((&mut call).now_or_never().is_none());
        if state(&r) == HostState::Starting {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert_eq!(state(&r), HostState::Starting);
    *r.launch.script.lock().unwrap() = Script::on(|_, _| Act::Reply(Ok(json!({"ok": true}))));
    r.sup.stop(&r.key.plugin, None, StopReason::Restart).await;
    assert_eq!(state(&r), HostState::Absent, "stopped, and nothing started it");
    let answer = call.await.map_err(|e| e.message);
    assert_eq!(answer, Ok(json!({"ok": true})));
    assert_eq!(r.launch.starts.lock().unwrap().len(), 2);
}

/// Calls on other threads while the backend is restarted over and over: a call that finds no stop under way and then
/// meets one begun just after is answered once the backend is back, never told it is stopping.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_racing_restarts_is_answered() {
    let r = Arc::new(rig(Script::on(|_, _| Act::Reply(Ok(json!({"ok": true}))))));
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (rr, stop) = (r.clone(), done.clone());
    let restarts = tokio::spawn(async move {
        while !stop.load(Ordering::Relaxed) {
            rr.sup.restart(&rr.key.plugin, StopReason::Restart).await;
            tokio::time::sleep(Duration::from_micros(300)).await;
        }
    });
    let mut stopping = Vec::new();
    for _ in 0..3000 {
        let call = r.sup.call(r.key.clone(), action(), None, soon());
        if let Err(e) = tokio::time::timeout(Duration::from_secs(10), call).await.expect("in time")
            && e.message.contains("stopping")
        {
            stopping.push(e.message);
        }
    }
    done.store(true, Ordering::Relaxed);
    restarts.await.unwrap();
    assert_eq!(stopping, Vec::<String>::new());
}

/// A call waiting for its backend to start, when that start is stopped (a restart, after a setting is granted), waits
/// for the stop and starts the backend again: it is answered, never told the backend is not running.
#[tokio::test(start_paused = true)]
async fn a_call_waiting_on_a_start_outlives_a_restart() {
    let r = rig(Script { ready: false, ..Script::default() });
    let call = tokio::spawn(r.sup.call(r.key.clone(), action(), None, Instant::now() + Duration::from_secs(30)));
    until(&r, HostState::Starting).await;
    *r.launch.script.lock().unwrap() = Script::on(|_, _| Act::Reply(Ok(json!({"ok": true}))));
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    let answer = call.await.unwrap().map_err(|e| e.message);
    assert_eq!(answer, Ok(json!({"ok": true})));
    assert_eq!(r.launch.starts.lock().unwrap().len(), 2);
}

/// A caller that gives up (its future dropped: cancelled, or its connection gone) leaves no pending call, and the
/// backend hears `abort` for it.
#[tokio::test(start_paused = true)]
async fn a_call_given_up_is_aborted_at_the_backend() {
    let (aborted, calls) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Mutex::new(Vec::new())));
    let (seen, asked) = (aborted.clone(), calls.clone());
    let r = rig(Script::on(move |_, c| match c.what {
        CallPayload::Action { .. } => {
            asked.lock().unwrap().push(c.call);
            Act::Ignore
        }
        CallPayload::Abort { call } => {
            seen.lock().unwrap().push(call);
            Act::Ignore
        }
        _ => Act::Reply(Ok(json!({}))),
    }));
    let sup = r.sup.clone();
    let key = r.key.clone();
    let call = tokio::spawn(async move { sup.call(key, action(), None, soon()).await });
    for _ in 0..1000 {
        if !calls.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    let id = calls.lock().unwrap()[0];
    call.abort();
    for _ in 0..1000 {
        if !aborted.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert_eq!(*aborted.lock().unwrap(), vec![id]);
    assert!(r.sup.status(&r.key.plugin)[0].holds.iter().all(|h| h.kind != "call"), "no call holds it");
}

#[tokio::test(start_paused = true)]
async fn hold_cap() {
    let r = rig(Script::default());
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    for i in 0..MAX_ASKED_HOLDS {
        r.sup.hold_asked(&r.key, format!("h{i}")).unwrap();
    }
    assert_eq!(r.sup.hold_asked(&r.key, "one more".into()).unwrap_err().code, ErrorCode::Limited);
    let s = &r.sup.status(&r.key.plugin)[0];
    assert_eq!(s.holds.iter().filter(|h| h.kind == "asked").count(), MAX_ASKED_HOLDS);
    r.sup.release(&r.key, HoldId(1)).unwrap();
    assert!(r.sup.release(&r.key, HoldId(1)).is_err(), "once");
    r.sup.hold_asked(&r.key, "again".into()).unwrap();
}

/// The cap on explicit holds is the plugin's, across its backends: a project-scope plugin on many projects does
/// not get the cap once per project (row 28).
#[tokio::test(start_paused = true)]
async fn the_hold_cap_counts_every_backend_of_the_plugin() {
    let record = crate::plugins::record::test_record(
        "dev.example.t",
        agentloft_protocol::PluginScope::Project,
        &["p1", "p2"],
        Default::default(),
    );
    let registry = Arc::new(OneRecord::of(record, "/pkg".into(), "/data".into()));
    let launch = Arc::new(FakeLaunch::default());
    let wire = Arc::new(DirectWire::default());
    let timings = Timings::from_knobs(&Default::default());
    let sup = Supervisor::new(registry, launch, wire.clone(), Arc::new(crate::ports::SystemClock), timings);
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let key = |p: &str| HostKey { plugin: PluginId("dev.example.t".into()), project: Some(ProjectId(p.into())) };
    for p in ["p1", "p2"] {
        sup.call(key(p), action(), None, soon()).await.unwrap();
    }
    for i in 0..MAX_ASKED_HOLDS {
        sup.hold_asked(&key("p1"), format!("h{i}")).unwrap();
    }
    assert_eq!(sup.hold_asked(&key("p2"), "one more".into()).unwrap_err().code, ErrorCode::Limited);
    sup.release(&key("p1"), HoldId(1)).unwrap();
    sup.hold_asked(&key("p2"), "now".into()).unwrap();
}

#[tokio::test(start_paused = true)]
async fn daemon_exit_leaves_no_host() {
    let r = rig(Script {
        ignore_term: true,
        ..Script::on(|_, c| match c.what {
            CallPayload::Stop { .. } => Act::Ignore,
            _ => Act::Reply(Ok(json!({}))),
        })
    });
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let t = tokio::time::Instant::now();
    r.sup.stop_all(Instant::now() + Duration::from_secs(8)).await;
    assert!(t.elapsed() <= Duration::from_secs(8));
    assert_eq!(state(&r), HostState::Absent);
}

/// The plugin's log says when the daemon started, stopped, crashed and restarted its backend, and why.
#[tokio::test(start_paused = true)]
async fn the_log_says_each_start_stop_crash_and_restart() {
    let r = crashing();
    let view = held(&r).await;
    crash_and_wait(&r).await;
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    until(&r, HostState::Ready).await;
    drop(view);
    r.sup.stop(&r.key.plugin, None, StopReason::Disabled).await;
    let notes = r.launch.notes.lock().unwrap().clone();
    assert_eq!(
        notes,
        [
            "started",
            "crashed: exited (exit code 1); it restarts in 1 s",
            "restarted after a crash",
            "stopped: restart (signal TERM)",
            "restarted",
            "stopped: turned off (signal TERM)",
        ]
    );
}

/// A failure and the restart that clears it are in the log too.
#[tokio::test(start_paused = true)]
async fn the_log_says_why_a_backend_failed() {
    let r = crashing();
    let _view = held(&r).await;
    for _ in 0..3 {
        crash_and_wait(&r).await;
    }
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(&r, HostState::Failed).await;
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    until(&r, HostState::Ready).await;
    let notes = r.launch.notes.lock().unwrap().clone();
    let tail: Vec<&str> = notes.iter().rev().take(3).rev().map(String::as_str).collect();
    assert_eq!(
        tail,
        [
            "crashed: exited (exit code 1); failed: 4 crashes within 5 minutes, restart it from its page",
            "restart asked: the failure is cleared",
            "restarted",
        ]
    );
}

/// A stop whose caller is dropped (a closed connection, a cancel, a timeout) still ends the backend.
#[tokio::test(start_paused = true)]
async fn a_dropped_stop_still_ends_the_backend() {
    let r = rig(Script::on(|_, c| match c.what {
        CallPayload::Stop { .. } => Act::Ignore,
        _ => Act::Reply(Ok(json!({}))),
    }));
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let cut = tokio::time::timeout(Duration::from_millis(10), r.sup.stop(&r.key.plugin, None, StopReason::Restart));
    assert!(cut.await.is_err(), "the stop hook is still running when its caller goes");
    assert_eq!(state(&r), HostState::Stopping);
    until(&r, HostState::Absent).await;
    let s = &r.sup.status(&r.key.plugin)[0];
    assert!(s.holds.is_empty(), "no call left behind: {:?}", s.holds);
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
}

/// A second stop during a stop waits for it: it returns only once the backend has ended.
#[tokio::test(start_paused = true)]
async fn a_second_stop_waits_for_the_first() {
    let r = rig(Script::on(|_, c| match c.what {
        CallPayload::Stop { .. } => Act::Ignore,
        _ => Act::Reply(Ok(json!({}))),
    }));
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let first = tokio::spawn(r.sup.stop(&r.key.plugin, None, StopReason::Idle));
    until(&r, HostState::Stopping).await;
    r.sup.stop(&r.key.plugin, None, StopReason::Disabled).await;
    assert_eq!(state(&r), HostState::Absent, "the second stop returned before the backend ended");
    first.await.unwrap();
}

/// A restart whose caller is dropped mid-stop still starts the backend again when it is held.
#[tokio::test(start_paused = true)]
async fn a_dropped_restart_still_restarts() {
    let r = rig(Script::on(|_, c| match c.what {
        CallPayload::Stop { .. } => Act::Ignore,
        _ => Act::Reply(Ok(json!({}))),
    }));
    let _view = held(&r).await;
    let cut = tokio::time::timeout(Duration::from_millis(10), r.sup.restart(&r.key.plugin, StopReason::Restart));
    assert!(cut.await.is_err());
    assert_eq!(state(&r), HostState::Stopping);
    until(&r, HostState::Ready).await;
    assert_eq!(r.launch.starts.lock().unwrap().len(), 2);
}

/// An answer above the cap answers its call `limited` (`tooBig`) at once: the caller never waits for the deadline.
#[tokio::test(start_paused = true)]
async fn a_too_big_answer_answers_the_call() {
    let big = "a".repeat(crate::plugins::ports::MAX_PLUGIN_DATA + 1);
    let r = rig(Script::on(move |_, c| match &c.what {
        CallPayload::Action { .. } => Act::Reply(Ok(json!(big))),
        _ => Act::Reply(Ok(json!({}))),
    }));
    let t = tokio::time::Instant::now();
    let err = r.sup.call(r.key.clone(), action(), None, Instant::now() + Duration::from_secs(30)).await.unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Limited, Some(reason::TOO_BIG)), "{err:?}");
    assert!(t.elapsed() < Duration::from_secs(30), "answered before the deadline");
    assert!(r.sup.status(&r.key.plugin)[0].holds.is_empty(), "nothing left pending");
}

/// Subscription ids never repeat across a backend's runs, so a late signal or end of an old run's subscription never
/// lands on one of the new run's.
#[tokio::test(start_paused = true)]
async fn subscription_ids_never_repeat_across_runs() {
    let r = rig(Script::default());
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let old = r.sup.subs(&r.key).unwrap();
    let first = old.add(|| {}).unwrap();
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let new = r.sup.subs(&r.key).unwrap();
    let second = new.add(|| {}).unwrap();
    assert_ne!(first, second, "the new run reuses the old run's id");
    assert!(!new.remove(first), "the old run's id ends nothing of the new run");
    assert!(new.is_open(second));
}

/// A restart from the plugin's page of a failed backend that nothing holds announces its new state.
#[tokio::test(start_paused = true)]
async fn a_restart_of_a_failed_backend_announces_it() {
    let r = crashing();
    let view = held(&r).await;
    for _ in 0..3 {
        crash_and_wait(&r).await;
    }
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(&r, HostState::Failed).await;
    drop(view);
    let mut changes = r.sup.changes();
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    let changed = tokio::time::timeout(Duration::from_secs(1), changes.recv()).await.expect("a change").unwrap();
    assert_eq!(changed.host.state, HostState::Absent);
}

/// `restarts` counts the restarts after crashes in a row: a start by need or a person's Restart is not one, so a
/// window shows "restarting" only after a crash.
#[tokio::test(start_paused = true)]
async fn only_a_crash_makes_a_start_a_restart() {
    let r = crashing();
    let view = held(&r).await;
    crash_and_wait(&r).await;
    assert_eq!(r.sup.status(&r.key.plugin)[0].restarts, 1);
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    until(&r, HostState::Ready).await;
    assert_eq!(r.sup.status(&r.key.plugin)[0].restarts, 0, "a person's restart");
    crash_and_wait(&r).await;
    drop(view);
    r.sup.stop(&r.key.plugin, None, StopReason::Idle).await;
    r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.unwrap();
    assert_eq!(r.sup.status(&r.key.plugin)[0].restarts, 0, "a start by need");
}

/// A restart after a crash that cannot start (Deno gone, a broken linked manifest) is a crash too: retried after the
/// backoff, and failed past the limit, never silent.
#[tokio::test(start_paused = true)]
async fn a_restart_that_cannot_start_counts_as_a_crash() {
    let r = crashing();
    let _view = held(&r).await;
    r.launch.fail.store(true, Ordering::SeqCst);
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(&r, HostState::Failed).await;
    let notes = r.launch.notes.lock().unwrap().clone();
    assert!(notes.iter().filter(|n| n.starts_with("did not start")).count() >= 3, "{notes:#?}");
}

async fn failed(r: &Rig) {
    let view = held(r).await;
    for _ in 0..3 {
        crash_and_wait(r).await;
    }
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(r, HostState::Failed).await;
    drop(view);
}

/// Row 9: a page attached while its backend has failed holds it anyway, so the person's "Start again" starts the
/// backend the page waits for. Only a page's hold is taken on a failed backend; any other still needs it running.
#[tokio::test(start_paused = true)]
async fn a_page_holds_a_failed_backend_so_start_again_starts_it() {
    let r = crashing();
    failed(&r).await;
    assert!(r.sup.hold(&r.key, HoldKind::Timer("t".into())).is_err(), "only a page's hold");
    let page = r.sup.hold(&r.key, HoldKind::View(agentloft_protocol::InstanceId(9))).expect("a page holds it anyway");
    let starts = r.launch.starts.lock().unwrap().len();
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    until(&r, HostState::Ready).await;
    assert_eq!(r.launch.starts.lock().unwrap().len(), starts + 1, "started for the page");
    drop(page);
}

/// A stop that panics midway still ends: the backend is absent (its process killed), not stuck stopping, and the
/// next call starts it again.
#[tokio::test(start_paused = true)]
async fn a_stop_that_panics_still_ends() {
    let registry = Arc::new(OneRecord::app("dev.example.t", "/pkg".into(), "/data/app".into()));
    let launch = Arc::new(FakeLaunch::default());
    let wire = Arc::new(DirectWire::default());
    let timings = Timings::from_knobs(&Default::default());
    let sup =
        Supervisor::new(registry.clone(), launch.clone(), wire.clone(), Arc::new(crate::ports::SystemClock), timings);
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let r = Rig { sup, launch, registry, key: HostKey { plugin: PluginId("dev.example.t".into()), project: None } };
    r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.unwrap();
    wire.panic_on_close.store(true, std::sync::atomic::Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(60), r.sup.stop(&r.key.plugin, None, StopReason::Restart))
        .await
        .expect("the stop ends");
    assert_eq!(state(&r), HostState::Absent, "not stuck stopping");
    wire.panic_on_close.store(false, std::sync::atomic::Ordering::SeqCst);
    r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.expect("started again");
    assert_eq!(r.launch.starts.lock().unwrap().len(), 2);
}

/// An update, a turn-off or an uninstall ends a failure: the new code (or the next install) starts afresh.
#[tokio::test(start_paused = true)]
async fn an_update_or_an_uninstall_clears_a_failure() {
    for why in [StopReason::Update, StopReason::Disabled] {
        let r = rig(Script::default());
        *r.launch.script.lock().unwrap() = Script::on(|_, c| match c.what {
            CallPayload::Action { .. } => Act::Exit(1),
            _ => Act::Reply(Ok(json!({}))),
        });
        failed(&r).await;
        r.sup.stop(&r.key.plugin, None, why).await;
        let s = &r.sup.status(&r.key.plugin)[0];
        assert_eq!((s.state, s.restarts), (HostState::Absent, 0), "after {why:?}");
        r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.unwrap();
    }
    let r = crashing();
    failed(&r).await;
    // The stop before the removal is recorded (the stop hook saves what it keeps) forgets nothing yet.
    r.sup.stop(&r.key.plugin, None, StopReason::Uninstall).await;
    assert_eq!(r.sup.status(&r.key.plugin).len(), 1, "still known until the removal is recorded");
    r.registry.gone.store(true, std::sync::atomic::Ordering::SeqCst);
    r.sup.stop(&r.key.plugin, None, StopReason::Uninstall).await;
    assert!(r.sup.status(&r.key.plugin).is_empty(), "an uninstalled plugin's backend is forgotten");
}

struct OwnerOnly;

impl crate::access::Lookup for OwnerOnly {
    fn grant(&self, _: &crate::access::Identity) -> Option<crate::access::Grant> {
        Some(crate::access::Grant::Owner { trusted: true })
    }
}

impl crate::access::Resolve for OwnerOnly {
    fn resolve(&self, target: &agentloft_protocol::Target) -> Option<crate::access::Resolved> {
        matches!(target, agentloft_protocol::Target::None).then_some(crate::access::Resolved::None)
    }
}

/// The owners' clients hear each backend's change (`plugin.host`), and a failure once more as a notice.
#[tokio::test(start_paused = true)]
async fn the_owners_hear_each_change_and_a_failure_as_a_notice() {
    use crate::access::Identity;
    use crate::outbox::{Limits, Outbox};
    let r = crashing();
    let fanout = Arc::new(crate::ports::fake::RecordingFanout::default());
    let who = Identity::Owner { device: agentloft_protocol::DeviceId::local() };
    let owner = Outbox::new(who.clone(), Arc::new(OwnerOnly), Limits::default());
    fanout.add(who, owner.clone());
    announce(r.sup.changes(), fanout);
    failed(&r).await;
    for _ in 0..100 {
        tokio::task::yield_now().await;
    }
    let events: Vec<serde_json::Value> = owner.queued_text().iter().map(|t| serde_json::from_str(t).unwrap()).collect();
    let states: Vec<&str> = events
        .iter()
        .filter(|e| e["topic"] == "plugin.host")
        .map(|e| e["data"]["host"]["state"].as_str().unwrap())
        .collect();
    assert_eq!(states.last(), Some(&"failed"), "{states:?}");
    let notices: Vec<&serde_json::Value> = events.iter().filter(|e| e["topic"] == "notice.show").collect();
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert_eq!(notices[0]["data"]["plugin"], "dev.example.t");
    assert_eq!(notices[0]["data"]["level"], "error");
}

/// Between a turn-off's stop and the plugin recorded off, nothing starts the backend again.
#[tokio::test(start_paused = true)]
async fn nothing_starts_a_backend_being_turned_off() {
    let r = rig(Script::default());
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let off = r.sup.turning_off(&r.key.plugin, None);
    r.sup.stop(&r.key.plugin, None, StopReason::Disabled).await;
    let err = r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Refused, "{err:?}");
    assert_eq!(r.launch.starts.lock().unwrap().len(), 1);
    drop(off);
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
}

/// A linked plugin's folder is re-read before each start outside the host's lock (and off the async workers): a big
/// folder never holds up that host's replies, holds or status.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_linked_folder_is_read_outside_the_hosts_lock() {
    let r = rig(Script::default());
    let locked = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (sup, key, seen) = (Arc::downgrade(&r.sup), r.key.clone(), locked.clone());
    *r.registry.on_reload.lock().unwrap() = Some(Box::new(move || {
        let held = sup.upgrade().is_some_and(|s| s.host_locked(&key));
        seen.lock().unwrap().push(held);
    }));
    tokio::time::timeout(Duration::from_secs(10), r.sup.call(r.key.clone(), action(), None, soon()))
        .await
        .expect("in time")
        .unwrap();
    assert_eq!(*locked.lock().unwrap(), [false], "the host's lock was held while its folder was read");
}

/// At the daemon's exit a backend whose stop is already under way (its stop hook and TERM ignored) is killed by the
/// exit's deadline too, not left to its own graces.
#[tokio::test(start_paused = true)]
async fn the_daemon_exit_kills_a_backend_already_stopping() {
    let r = rig(Script {
        ignore_term: true,
        ..Script::on(|_, c| match c.what {
            CallPayload::Stop { .. } => Act::Ignore,
            _ => Act::Reply(Ok(json!({}))),
        })
    });
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    let stopping = r.sup.stop(&r.key.plugin, None, StopReason::Disabled);
    let stopping = tokio::spawn(stopping);
    until(&r, HostState::Stopping).await;
    let t = tokio::time::Instant::now();
    r.sup.stop_all(Instant::now() + Duration::from_secs(1)).await;
    stopping.await.unwrap();
    assert!(t.elapsed() < STOP_GRACE, "killed at the exit's deadline, not after the graces");
    assert_eq!(state(&r), HostState::Absent);
    assert_eq!(r.sup.status(&r.key.plugin)[0].last_exit.as_ref().unwrap().signal.as_deref(), Some("KILL"));
}

// ---- plugins that keep running ----------------------------------------------------------------------------------

/// `rig` with a registry whose plugin, on in `on`, asks for `keepRunning` as `keeps` says; looked after from here on.
fn keeping(script: Script, on: &[&str], keeps: bool) -> (Rig, Arc<crate::plugins::host_fake::ManyRecords>) {
    let r = rig(script);
    let many = Arc::new(crate::plugins::host_fake::ManyRecords::new("/data".into()));
    let wire = Arc::new(DirectWire::default());
    let clock = Arc::new(crate::ports::SystemClock);
    let timings = Timings::from_knobs(&Default::default());
    let sup = Supervisor::new(many.clone(), r.launch.clone(), wire.clone(), clock, timings);
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let r = Rig { sup, ..r };
    many.add(kept_record(on, keeps));
    r.sup.keep_running();
    (r, many)
}

fn kept_record(on: &[&str], keeps: bool) -> crate::plugins::record::PluginRecord {
    use crate::plugins::record::test_record;
    let mut record = test_record("dev.example.t", agentloft_protocol::PluginScope::App, on, Default::default());
    Arc::make_mut(&mut record.manifest).keep_running = keeps;
    record
}

fn starts(r: &Rig) -> usize {
    r.launch.starts.lock().unwrap().len()
}

fn stops_seen() -> (Script, Arc<Mutex<Vec<StopReason>>>) {
    let stops = Arc::new(Mutex::new(Vec::new()));
    let seen = stops.clone();
    let script = Script::on(move |_, c| {
        if let CallPayload::Stop { reason } = c.what {
            seen.lock().unwrap().push(reason);
        }
        Act::Reply(Ok(json!({})))
    });
    (script, stops)
}

/// Nobody calls it: it starts with the daemon, and has no idle stop. One backend, however many projects it is on in.
#[tokio::test(start_paused = true)]
async fn a_plugin_that_keeps_running_starts_by_itself_and_never_idles() {
    let (r, many) = keeping(Script::default(), &["p1"], true);
    until(&r, HostState::Ready).await;
    assert_eq!(r.sup.status(&r.key.plugin)[0].holds[0].kind, "keepRunning");
    tokio::time::sleep(IDLE * 5).await;
    many.add(kept_record(&["p1", "p2"], true));
    tokio::time::sleep(IDLE * 5).await;
    assert_eq!((state(&r), starts(&r), r.sup.status(&r.key.plugin).len()), (HostState::Ready, 1, 1));
}

/// Without `keepRunning` nothing starts it, and it stops when idle, as ever.
#[tokio::test(start_paused = true)]
async fn a_plugin_that_does_not_keep_running_still_idles() {
    let (r, _many) = keeping(Script::default(), &["p1"], false);
    tokio::time::sleep(IDLE * 2).await;
    assert_eq!(starts(&r), 0);
    r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap();
    until(&r, HostState::Absent).await;
    tokio::time::sleep(IDLE * 2).await;
    assert_eq!((state(&r), starts(&r)), (HostState::Absent, 1));
}

/// Switched on in a first project it starts; on nowhere, or no longer asking for it, it stops.
#[tokio::test(start_paused = true)]
async fn it_follows_the_plugin_being_on() {
    let (r, many) = keeping(Script::default(), &[], true);
    tokio::time::sleep(IDLE).await;
    assert_eq!(starts(&r), 0, "on nowhere");
    many.add(kept_record(&["p1"], true));
    until(&r, HostState::Ready).await;

    // The way it is switched off: held off while its backend stops and the record is written.
    let off = r.sup.turning_off(&r.key.plugin, None);
    r.sup.stop(&r.key.plugin, None, StopReason::Disabled).await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!((state(&r), starts(&r)), (HostState::Absent, 1), "not started again while it is being turned off");
    many.add(kept_record(&[], true));
    drop(off);
    tokio::time::sleep(IDLE * 2).await;
    assert_eq!((state(&r), starts(&r)), (HostState::Absent, 1), "and not after");

    many.add(kept_record(&["p2"], true));
    until(&r, HostState::Ready).await;
    many.add(kept_record(&["p2"], false));
    until(&r, HostState::Absent).await;
    assert_eq!(starts(&r), 2, "an update without it: idle, then stopped");
}

/// Off in one of two projects, its backend restarts; an update held off for a while starts it again, once, when it is over.
#[tokio::test(start_paused = true)]
async fn it_comes_back_after_a_restart_and_an_update() {
    let (script, stops) = stops_seen();
    let (r, many) = keeping(script, &["p1", "p2"], true);
    until(&r, HostState::Ready).await;
    many.add(kept_record(&["p1"], true));
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    until(&r, HostState::Ready).await;
    assert_eq!(starts(&r), 2);

    let off = r.sup.turning_off(&r.key.plugin, None);
    r.sup.stop(&r.key.plugin, None, StopReason::Update).await;
    many.add(kept_record(&["p1"], true));
    r.sup.stop(&r.key.plugin, None, StopReason::Update).await;
    assert_eq!(starts(&r), 2);
    drop(off);
    until(&r, HostState::Ready).await;
    tokio::time::sleep(IDLE * 2).await;
    assert_eq!((starts(&r), &stops.lock().unwrap()[..]), (3, &[StopReason::Restart, StopReason::Update][..]));
}

/// A crash is any held backend's: 1, 5 and 30 s, then failed, and a change of the records does not start it sooner.
#[tokio::test(start_paused = true)]
async fn its_crashes_wait_as_any_others() {
    let script = Script::on(|_, c| match c.what {
        CallPayload::Action { .. } => Act::Exit(1),
        _ => Act::Reply(Ok(json!({}))),
    });
    let (r, many) = keeping(script, &["p1"], true);
    until(&r, HostState::Ready).await;
    let mut waits = Vec::new();
    for _ in 0..3 {
        let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
        until(&r, HostState::Absent).await;
        let t = tokio::time::Instant::now();
        many.add(kept_record(&["p1"], true));
        until(&r, HostState::Ready).await;
        waits.push(t.elapsed().as_secs());
    }
    assert_eq!(waits, [1, 5, 30]);
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(&r, HostState::Failed).await;
    many.add(kept_record(&["p1", "p2"], true));
    tokio::time::sleep(IDLE * 2).await;
    assert_eq!((state(&r), starts(&r)), (HostState::Failed, 4), "until the person starts it again");
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    until(&r, HostState::Ready).await;
}

/// A call that starts it inside a wait, and a crash again: the first wait's end does not end the second one's.
#[tokio::test(start_paused = true)]
async fn an_older_wait_does_not_end_a_newer_one() {
    let script = Script::on(|_, c| match c.what {
        CallPayload::Action { .. } => Act::Exit(1),
        _ => Act::Reply(Ok(json!({}))),
    });
    let (r, many) = keeping(script, &["p1"], true);
    until(&r, HostState::Ready).await;
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(&r, HostState::Absent).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(&r, HostState::Absent).await;
    let t = tokio::time::Instant::now();
    assert_eq!(starts(&r), 2, "the call started it, and it crashed again");
    tokio::time::sleep(Duration::from_secs(2)).await;
    many.add(kept_record(&["p1"], true));
    until(&r, HostState::Ready).await;
    assert_eq!((t.elapsed().as_secs(), starts(&r)), (5, 3));
}

/// A first start that fails is tried again with the same waits, and nobody has to call it.
#[tokio::test(start_paused = true)]
async fn a_failed_first_start_is_tried_again() {
    let r = rig(Script::default());
    r.launch.fail.store(true, Ordering::SeqCst);
    let many = Arc::new(crate::plugins::host_fake::ManyRecords::new("/data".into()));
    let timings = Timings::from_knobs(&Default::default());
    let (wire, clock) = (Arc::new(DirectWire::default()), Arc::new(crate::ports::SystemClock));
    let sup = Supervisor::new(many.clone(), r.launch.clone(), wire.clone(), clock, timings);
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let r = Rig { sup, ..r };
    many.add(kept_record(&["p1"], true));
    r.sup.keep_running();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(state(&r), HostState::Absent);
    r.launch.fail.store(false, Ordering::SeqCst);
    until(&r, HostState::Ready).await;
}

/// The daemon's exit is the end of it.
#[tokio::test(start_paused = true)]
async fn nothing_starts_once_the_daemon_exits() {
    let (r, many) = keeping(Script::default(), &["p1"], true);
    until(&r, HostState::Ready).await;
    r.sup.stop_all(Instant::now() + Duration::from_secs(5)).await;
    many.add(kept_record(&["p1", "p2"], true));
    tokio::time::sleep(IDLE * 2).await;
    assert_eq!((state(&r), starts(&r)), (HostState::Absent, 1));
    let err = r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Refused, "nor for a call");
}
