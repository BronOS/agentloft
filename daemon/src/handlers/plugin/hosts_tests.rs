use std::sync::Arc;
use std::time::{Duration, Instant};

use agentloft_protocol::{ActionTarget, CallPayload, ErrorCode, PluginId, PluginScope, ProjectId, StopReason};
use serde_json::{Value, json};

use crate::access::Rights;
use crate::outbox::{Limits, Outbox};
use crate::plugins::fake::RecordingHosts;
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, OneRecord, Script};
use crate::plugins::ports::{HostKey, Hosts};
use crate::plugins::record::test_record;
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::router::{Answer, Ask, Caller, ConnectionId, Router};
use crate::state::{State, fake_with_plugins};

const APP: &str = "dev.example.t";

fn router() -> Router<State> {
    let mut r = Router::default();
    super::super::register(&mut r);
    r
}

async fn call(
    r: &Router<State>,
    s: &Arc<State>,
    who: crate::access::Identity,
    method: &str,
    params: Value,
) -> Result<Value, agentloft_protocol::WireError> {
    let c = Caller::new(who.clone(), ConnectionId(3), Outbox::new(who, s.clone(), Limits::default()));
    match r.handle(s, &c, method, params, Ask { cause: None, timeout_ms: None }).answer {
        Answer::Now(r) => r,
        Answer::Later { future, .. } => future.await.0,
    }
}

#[tokio::test]
async fn restart_stops_the_plugins_backends_for_restart() {
    let hosts = Arc::new(RecordingHosts::default());
    let record = test_record(APP, PluginScope::App, &["p1"], Rights::default());
    let f = fake_with_plugins(&["p1"], vec![record], hosts.clone());
    let r = router();
    call(&r, &f.state, crate::state::owner(), "plugin.restart", json!({"plugin": APP})).await.unwrap();
    assert_eq!(*hosts.stops.lock().unwrap(), vec![(PluginId(APP.into()), None, StopReason::Restart)]);
    // A guest, or the plugin itself, restarts nothing; an unknown plugin is refused.
    let guest = crate::state::guest(1);
    assert_eq!(
        call(&r, &f.state, guest, "plugin.restart", json!({"plugin": APP})).await.unwrap_err().code,
        ErrorCode::Refused
    );
    let me = crate::state::plugin(APP, None);
    assert_eq!(
        call(&r, &f.state, me, "plugin.restart", json!({"plugin": APP})).await.unwrap_err().code,
        ErrorCode::Refused
    );
    let none = call(&r, &f.state, crate::state::owner(), "plugin.restart", json!({"plugin": "dev.example.none"})).await;
    assert_eq!(none.unwrap_err().code, ErrorCode::Refused);
    assert_eq!(hosts.stops.lock().unwrap().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn status_shows_a_running_backend_and_a_restart_stops_an_unheld_one() {
    let registry = Arc::new(OneRecord::app(APP, "/pkg".into(), "/data/app".into()));
    let launch = Arc::new(FakeLaunch::default());
    *launch.script.lock().unwrap() = Script::on(|_, _| Act::Reply(Ok(json!({}))));
    let wire = Arc::new(DirectWire::default());
    let sup = Supervisor::new(
        registry,
        launch.clone(),
        wire.clone(),
        Arc::new(crate::ports::SystemClock),
        Timings::from_knobs(&Default::default()),
    );
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let record = test_record(APP, PluginScope::App, &["p1"], Rights::default());
    let f = fake_with_plugins(&["p1"], vec![record], sup.clone());
    let r = router();
    let none = call(&r, &f.state, crate::state::owner(), "plugin.status", json!({"plugin": APP})).await.unwrap();
    assert_eq!(none, json!({"hosts": []}));
    let key = HostKey { plugin: PluginId(APP.into()), project: None };
    let what = CallPayload::Action { action: "go".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
    sup.call(key.clone(), what, None, Instant::now() + Duration::from_secs(10)).await.unwrap();
    let status = call(&r, &f.state, crate::state::owner(), "plugin.status", json!({"plugin": APP})).await.unwrap();
    assert_eq!(status["hosts"][0]["state"], "ready", "{status}");
    // A guest of the project sees no backend.
    let guest = call(&r, &f.state, crate::state::guest(1), "plugin.status", json!({"plugin": APP})).await;
    assert_eq!(guest.unwrap_err().code, ErrorCode::Refused);
    // A restart with nothing holding it stops the backend; the next trigger starts it again.
    call(&r, &f.state, crate::state::owner(), "plugin.restart", json!({"plugin": APP})).await.unwrap();
    let after = call(&r, &f.state, crate::state::owner(), "plugin.status", json!({"plugin": APP})).await.unwrap();
    assert_ne!(after["hosts"][0]["state"], "ready", "{after}");
    assert_eq!(launch.starts.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn the_log_tail_is_the_plugins_own_lines() {
    use crate::plugins::log::{PluginLog, Source};
    use crate::plugins::ports::PluginRecords as _;
    let dir = tempfile::tempdir().unwrap();
    let logs = agentloft_protocol::paths::plugin_dirs(dir.path()).logs;
    use crate::ports::Time;
    let at: Time = Time(1_766_031_567_000);
    let mut log = PluginLog::open(&logs, &PluginId(APP.into())).unwrap();
    for i in 0..300 {
        log.write(at, None, Source::Stderr, &format!("line {i}"));
    }
    let mut other = PluginLog::open(&logs, &PluginId("dev.example.other".into())).unwrap();
    other.write(at, None, Source::Stderr, "not yours");
    let record = test_record(APP, PluginScope::App, &["p1"], Rights::default());
    let data = dir.path().to_path_buf();
    let f = crate::state::fake_with(&["p1"], crate::terminal::fake::FakeScript::default(), move |ports, _| {
        let records = Arc::new(crate::ports::fake::MemModel::default());
        ports.plugins.work = Arc::new(crate::plugins::work::Work::at(data, records));
    });
    f.mem.set_plugin(Arc::new(record));
    let r = router();
    let tail = call(&r, &f.state, crate::state::owner(), "plugin.log", json!({"plugin": APP})).await.unwrap();
    let lines = tail["lines"].as_array().unwrap();
    assert_eq!(lines.len(), super::DEFAULT_LINES);
    assert!(lines.last().unwrap().as_str().unwrap().ends_with("line 299"), "{:?}", lines.last());
    assert!(lines.iter().all(|l| !l.as_str().unwrap().contains("not yours")));
    let five =
        call(&r, &f.state, crate::state::owner(), "plugin.log", json!({"plugin": APP, "lines": 5})).await.unwrap();
    assert_eq!(five["lines"].as_array().unwrap().len(), 5);
    let many = call(&r, &f.state, crate::state::owner(), "plugin.log", json!({"plugin": APP, "lines": 1001})).await;
    assert_eq!(many.unwrap_err().code, ErrorCode::BadParams);
    let guest = call(&r, &f.state, crate::state::guest(1), "plugin.log", json!({"plugin": APP})).await;
    assert_eq!(guest.unwrap_err().code, ErrorCode::Refused);
}

#[tokio::test(start_paused = true)]
async fn a_restart_with_a_project_restarts_only_that_backend() {
    const PROJ: &str = "dev.example.proj";
    let record = test_record(PROJ, PluginScope::Project, &["p1", "p2"], Rights::default());
    let registry = Arc::new(OneRecord::of(record.clone(), "/pkg".into(), "/data".into()));
    let launch = Arc::new(FakeLaunch::default());
    *launch.script.lock().unwrap() = Script::on(|_, _| Act::Reply(Ok(json!({}))));
    let wire = Arc::new(DirectWire::default());
    let sup = Supervisor::new(
        registry,
        launch.clone(),
        wire.clone(),
        Arc::new(crate::ports::SystemClock),
        Timings::from_knobs(&Default::default()),
    );
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let f = fake_with_plugins(&["p1", "p2"], vec![record], sup.clone());
    let r = router();
    // Both backends running and held.
    let mut holds = Vec::new();
    for (n, p) in ["p1", "p2"].into_iter().enumerate() {
        let key = HostKey { plugin: PluginId(PROJ.into()), project: Some(ProjectId(p.into())) };
        let what = CallPayload::Action { action: "go".into(), target: ActionTarget::Project(ProjectId(p.into())) };
        sup.call(key.clone(), what, None, Instant::now() + Duration::from_secs(5)).await.unwrap();
        holds.push(sup.hold(&key, crate::plugins::ports::HoldKind::Timer(format!("t{n}"))).unwrap());
    }
    let started =
        || launch.starts.lock().unwrap().iter().filter_map(|k| k.project.clone()).map(|p| p.0).collect::<Vec<_>>();
    assert_eq!(started(), ["p1", "p2"]);
    let restart = json!({"plugin": PROJ, "project": "p1"});
    call(&r, &f.state, crate::state::owner(), "plugin.restart", restart).await.unwrap();
    assert_eq!(started(), ["p1", "p2", "p1"], "only p1's backend");
    call(&r, &f.state, crate::state::owner(), "plugin.restart", json!({"plugin": PROJ})).await.unwrap();
    let mut last: Vec<String> = started()[3..].to_vec();
    last.sort();
    assert_eq!(last, ["p1", "p2"], "without a project: all of them");
}
