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
