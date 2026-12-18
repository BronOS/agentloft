use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};

use agentloft_protocol::{ActionTarget, PluginScope};
use serde_json::json;

use super::*;
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, Script};
use crate::plugins::ports::Reloaded;
use crate::plugins::record::{PluginRecord, test_record};

/// One plugin, on in p1.
struct OneRecord(Arc<PluginRecord>, AtomicU32);

impl Registry for OneRecord {
    fn record(&self, id: &PluginId) -> Option<Arc<PluginRecord>> {
        (id == &self.0.id).then(|| self.0.clone())
    }
    fn on_in(&self, _: &ProjectId) -> Vec<PluginId> {
        vec![self.0.id.clone()]
    }
    fn package_dir(&self, _: &PluginId) -> Option<PathBuf> {
        Some("/pkg".into())
    }
    fn data_dir(&self, _: &PluginId, _: Option<&ProjectId>) -> Option<PathBuf> {
        Some("/data/app".into())
    }
    fn setting_root(&self, _: &PluginId, _: Option<&ProjectId>, _: &str) -> Option<super::super::ports::Granted> {
        None
    }
    fn project_root(&self, _: &PluginId, _: &ProjectId) -> Option<super::super::ports::Granted> {
        None
    }
    fn provider(&self, _: &ProjectId, _: &str) -> Option<PluginId> {
        None
    }
    fn command(&self, _: &str) -> Option<PluginId> {
        None
    }
    fn reload_linked(&self, _: &PluginId) -> Result<Reloaded, WireError> {
        self.1.fetch_add(1, Ordering::SeqCst);
        Ok(Reloaded::Current)
    }
    fn changes(&self) -> watch::Receiver<u64> {
        watch::channel(0).1
    }
}

struct Rig {
    sup: Arc<Supervisor>,
    launch: Arc<FakeLaunch>,
    registry: Arc<OneRecord>,
    key: HostKey,
}

fn rig(script: Script) -> Rig {
    let record = test_record("dev.example.t", PluginScope::App, &["p1"], Default::default());
    let registry = Arc::new(OneRecord(Arc::new(record), AtomicU32::new(0)));
    let launch = Arc::new(FakeLaunch::default());
    *launch.script.lock().unwrap() = script;
    let wire = Arc::new(DirectWire::default());
    let timings = Timings::from_knobs(&Default::default());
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
    assert_eq!(r.registry.1.load(Ordering::SeqCst), 1, "a linked plugin is re-read before each start");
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

#[tokio::test(start_paused = true)]
async fn restart_waits_1_5_30_and_the_fourth_crash_in_five_minutes_is_failed() {
    let r = rig(Script::on(|_, c| match c.what {
        CallPayload::Action { .. } => Act::Exit(1),
        _ => Act::Reply(Ok(json!({}))),
    }));
    // Started by a check, then held by a view, so it comes back after each crash.
    r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.unwrap();
    let _view = r.sup.hold(&r.key, HoldKind::View(agentloft_protocol::InstanceId(1))).unwrap();
    let mut waits = Vec::new();
    for _ in 0..3 {
        let err = r.sup.call(r.key.clone(), action(), None, soon()).await.unwrap_err();
        assert_eq!(err.reason.as_deref(), Some(reason::BACKEND_DOWN));
        until(&r, HostState::Absent).await;
        let t = tokio::time::Instant::now();
        until(&r, HostState::Ready).await;
        waits.push(t.elapsed().as_secs());
    }
    assert_eq!(waits, [1, 5, 30]);
    assert_eq!(r.sup.status(&r.key.plugin)[0].restarts, 3);
    let _ = r.sup.call(r.key.clone(), action(), None, soon()).await;
    until(&r, HostState::Failed).await;
    let err = r.sup.call(r.key.clone(), CallPayload::Check {}, None, soon()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Unavailable);
    // Restart from the plugin's page clears it.
    r.sup.restart(&r.key.plugin, StopReason::Restart).await;
    until(&r, HostState::Ready).await;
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
