use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol::{
    ActionTarget, CallFrom, CallPayload, ErrorCode, FromPrincipal, PluginId, PluginScope, ProjectId, WireError,
};
use serde_json::{Value, json};

use crate::access::Identity;
use crate::outbox::{Limits, Outbox};
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, ManyRecords, Script};
use crate::plugins::ports::{HostKey, Hosts, PluginRecords as _};
use crate::plugins::record::{PluginRecord, test_record};
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::router::{Answer, Ask, Caller, ConnectionId, Router};
use crate::state::{Fake, State};

const CAL: &str = "dev.example.cal";
const CAL2: &str = "dev.example.cal2";
const INBOX: &str = "dev.example.inbox";
const PLAIN: &str = "dev.example.plain";

/// What the backends saw: each service call (who got it, its `From`) and each event (who got it).
#[derive(Default)]
struct Seen {
    calls: Vec<(HostKey, Option<CallFrom>)>,
    events: Vec<(HostKey, String)>,
    /// Each event's call id.
    event_calls: Vec<u32>,
    signals: Vec<Value>,
}

struct Rig {
    fake: Fake,
    router: Router<State>,
    sup: Arc<Supervisor>,
    registry: Arc<ManyRecords>,
    seen: Arc<Mutex<Seen>>,
}

fn record(id: &str, scope: PluginScope, services: Value) -> PluginRecord {
    let mut r = test_record(id, scope, &["p1"], Default::default());
    Arc::make_mut(&mut r.manifest).contributes.services = serde_json::from_value(services).unwrap();
    r
}

/// Two app providers of `calendar` (`cal`, `cal2`), a project plugin that uses and collects it (`inbox`), and an
/// app plugin with no services (`plain`), all on in `p1`.
fn rig() -> Rig {
    let registry = Arc::new(ManyRecords::new("/data".into()));
    let records = [
        record(CAL, PluginScope::App, json!({"provides": {"calendar": "1.2"}})),
        record(CAL2, PluginScope::App, json!({"provides": {"calendar": "1.0"}})),
        record(INBOX, PluginScope::Project, json!({"uses": {"calendar": "^1.0"}, "collects": ["calendar"]})),
        record(PLAIN, PluginScope::App, json!(null)),
    ];
    for r in &records {
        registry.add(r.clone());
    }
    registry.pick("p1", "calendar", CAL);
    let seen = Arc::new(Mutex::new(Seen::default()));
    let s2 = seen.clone();
    let launch = Arc::new(FakeLaunch::default());
    *launch.script.lock().unwrap() = Script::on(move |key, c| match &c.what {
        CallPayload::Service { method, args, .. } => {
            s2.lock().unwrap().calls.push((key.clone(), c.from.clone()));
            if method == "slow" {
                return Act::Ignore;
            }
            Act::Reply(Ok(json!({"by": key.plugin, "args": args})))
        }
        CallPayload::Signal { data, .. } => {
            s2.lock().unwrap().signals.push(data.clone());
            Act::Ignore
        }
        CallPayload::ServiceEvent { event, .. } => {
            let mut seen = s2.lock().unwrap();
            seen.events.push((key.clone(), event.clone()));
            seen.event_calls.push(c.call.0);
            if event == "hold" {
                return Act::Ignore;
            }
            Act::Reply(Ok(json!({})))
        }
        CallPayload::Action { action, .. } if action == "wait" => Act::Ignore,
        _ => Act::Reply(Ok(json!({}))),
    });
    let wire = Arc::new(DirectWire::default());
    let sup = Supervisor::new(
        registry.clone(),
        launch,
        wire.clone(),
        Arc::new(crate::ports::SystemClock),
        Timings::from_knobs(&Default::default()),
    );
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let (r2, s3) = (registry.clone(), sup.clone());
    let fake = crate::state::fake_with(&["p1"], crate::terminal::fake::FakeScript::default(), move |ports, _| {
        ports.plugins.registry = r2;
        ports.plugins.hosts = s3;
    });
    for r in records {
        fake.mem.set_plugin(Arc::new(r));
    }
    let mut router = Router::default();
    super::super::register(&mut router);
    Rig { fake, router, sup, registry, seen }
}

fn inbox() -> Identity {
    crate::state::plugin(INBOX, Some("p1"))
}

fn key(plugin: &str, project: Option<&str>) -> HostKey {
    HostKey { plugin: PluginId(plugin.into()), project: project.map(|p| ProjectId(p.into())) }
}

impl Rig {
    fn start(
        &self,
        who: Identity,
        method: &str,
        params: Value,
        cause: Option<u32>,
    ) -> tokio::task::JoinHandle<Result<Value, WireError>> {
        let c = Caller::new(who.clone(), ConnectionId(9), Outbox::new(who, self.fake.state.clone(), Limits::default()));
        let answer = self.router.handle(&self.fake.state, &c, method, params, Ask { cause, timeout_ms: None }).answer;
        c.run_after_response();
        tokio::spawn(async move {
            match answer {
                Answer::Now(r) => r,
                Answer::Later { future, .. } => {
                    // As the server does: the work left for after the answer runs once it is sent.
                    let (result, after) = future.await;
                    for f in after {
                        f();
                    }
                    result
                }
            }
        })
    }

    async fn call(&self, who: Identity, method: &str, params: Value) -> Result<Value, WireError> {
        self.start(who, method, params, None).await.unwrap()
    }

    /// Starts a backend with a call it answers.
    async fn run(&self, k: HostKey) {
        let what = CallPayload::Action { action: "go".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
        self.sup.call(k, what, None, Instant::now() + Duration::from_secs(10)).await.unwrap();
    }
}

async fn until(what: impl Fn() -> bool) {
    for _ in 0..10_000 {
        if what() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    panic!("never happened");
}

#[tokio::test(start_paused = true)]
async fn a_service_sees_its_caller() {
    let r = rig();
    r.call(inbox(), "host.services.call", json!({"name": "calendar", "method": "today", "args": {"a": 1}}))
        .await
        .unwrap();
    let (_, from) = r.seen.lock().unwrap().calls[0].clone();
    let from = from.unwrap();
    assert_eq!(from.principal, FromPrincipal::Plugin { plugin: PluginId(INBOX.into()) });
    assert_eq!(from.project, Some(ProjectId("p1".into())));
    assert_eq!(from.chain, vec![PluginId(INBOX.into())]);
}

#[tokio::test(start_paused = true)]
async fn an_app_plugin_serves_a_project_plugin() {
    let r = rig();
    let out = r
        .call(inbox(), "host.services.call", json!({"name": "calendar", "method": "today", "args": {"a": 1}}))
        .await
        .unwrap();
    assert_eq!(out["result"], json!({"by": CAL, "args": {"a": 1}}), "the project's pick, at its app backend");
    assert_eq!(r.seen.lock().unwrap().calls[0].0, key(CAL, None));
    // A new pick is followed.
    r.registry.pick("p1", "calendar", CAL2);
    let out = r
        .call(inbox(), "host.services.call", json!({"name": "calendar", "method": "today", "args": {}}))
        .await
        .unwrap();
    assert_eq!(out["result"]["by"], CAL2);
}

#[tokio::test(start_paused = true)]
async fn an_undeclared_service_is_refused() {
    let r = rig();
    // `plain` uses nothing; `cal` provides calendar but does not use it.
    for who in [crate::state::plugin(PLAIN, None), crate::state::plugin(CAL, None)] {
        let params = json!({"name": "calendar", "method": "m", "args": {}, "project": "p1"});
        let err = r.call(who, "host.services.call", params).await.unwrap_err();
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("undeclared")));
    }
    let err =
        r.call(inbox(), "host.services.call", json!({"name": "mail", "method": "m", "args": {}})).await.unwrap_err();
    assert_eq!(err.reason.as_deref(), Some("undeclared"));
    // An app plugin names the project.
    let err = r
        .call(crate::state::plugin(PLAIN, None), "host.services.collect", json!({"name": "calendar"}))
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::BadParams);
    assert!(r.seen.lock().unwrap().calls.is_empty());
}

#[tokio::test(start_paused = true)]
async fn only_a_provider_emits() {
    let r = rig();
    // `inbox` uses calendar; it does not provide it.
    let event = json!({"name": "calendar", "event": "e", "data": {}, "project": "p1"});
    let err = r.call(inbox(), "host.services.emit", event).await.unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("undeclared")));
    assert!(r.seen.lock().unwrap().calls.is_empty());
}

#[tokio::test(start_paused = true)]
async fn available_collect_and_watch_name_the_providers() {
    let r = rig();
    let one = r.call(inbox(), "host.services.available", json!({"name": "calendar"})).await.unwrap();
    assert_eq!(one, json!({"provider": {"plugin": CAL, "version": "1.2"}}));
    let all = r.call(inbox(), "host.services.collect", json!({"name": "calendar"})).await.unwrap();
    assert_eq!(all["providers"].as_array().unwrap().len(), 2);
    // A watch needs the backend running; its first signal is the snapshot, the next follows the pick.
    let err = r.call(inbox(), "host.services.watch", json!({"name": "calendar"})).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Unavailable);
    let me = key(INBOX, Some("p1"));
    r.run(me.clone()).await;
    let sub = r.call(inbox(), "host.services.watch", json!({"name": "calendar"})).await.unwrap()["sub"].clone();
    until(|| r.seen.lock().unwrap().signals.len() == 1).await;
    // The shape the host library reads (`ListSignal::Snapshot`, as every watch of a whole state).
    let first = agentloft_protocol::ListSignal::Snapshot(json!({"provider": {"plugin": CAL, "version": "1.2"}}));
    assert_eq!(r.seen.lock().unwrap().signals[0], serde_json::to_value(first).unwrap());
    r.registry.pick("p1", "calendar", CAL2);
    until(|| r.seen.lock().unwrap().signals.len() == 2).await;
    assert_eq!(r.seen.lock().unwrap().signals[1]["snapshot"]["provider"]["plugin"], CAL2);
    // A change that moves no pick sends nothing; an unwatch ends it.
    r.registry.pick("p1", "calendar", CAL2);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(r.seen.lock().unwrap().signals.len(), 2);
    r.call(inbox(), "host.unwatch", json!({"sub": sub})).await.unwrap();
    r.registry.pick("p1", "calendar", CAL);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(r.seen.lock().unwrap().signals.len(), 2);
}

#[tokio::test(start_paused = true)]
async fn service_caps_refuse() {
    let r = rig();
    // 32 in flight to one provider; the 33rd is limited.
    let slow: Vec<_> = (0..32)
        .map(|_| {
            r.start(inbox(), "host.services.call", json!({"name": "calendar", "method": "slow", "args": {}}), None)
        })
        .collect();
    until(|| r.seen.lock().unwrap().calls.len() == 32).await;
    let err = r
        .call(inbox(), "host.services.call", json!({"name": "calendar", "method": "m", "args": {}}))
        .await
        .unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Limited, Some("busy")));
    for s in slow {
        assert_eq!(s.await.unwrap().unwrap_err().code, ErrorCode::Timeout);
    }
    // Args past 1 MiB.
    let big = "x".repeat(agentloft_protocol::MAX_PLUGIN_MESSAGE);
    let err = r
        .call(inbox(), "host.services.call", json!({"name": "calendar", "method": "m", "args": big}))
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Limited);
    // 50 events a second from one emitter; the 51st waits for the next second.
    let cal = crate::state::plugin(CAL, None);
    let emit = json!({"name": "calendar", "event": "e", "data": {}, "project": "p1"});
    for _ in 0..50 {
        r.call(cal.clone(), "host.services.emit", emit.clone()).await.unwrap();
    }
    let err = r.call(cal.clone(), "host.services.emit", emit.clone()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Limited);
    assert!(err.retry_ms.is_some());
    tokio::time::sleep(Duration::from_secs(1)).await;
    r.call(cal, "host.services.emit", emit).await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_event_reaches_running_users_and_starts_none() {
    let r = rig();
    let cal = crate::state::plugin(CAL, None);
    let emit = json!({"name": "calendar", "event": "first", "data": {}, "project": "p1"});
    r.call(cal.clone(), "host.services.emit", emit).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(r.seen.lock().unwrap().events.is_empty(), "no user running: none started");
    assert!(r.sup.status(&PluginId(INBOX.into())).is_empty());
    r.run(key(INBOX, Some("p1"))).await;
    let emit = json!({"name": "calendar", "event": "second", "data": {}, "project": "p1"});
    r.call(cal.clone(), "host.services.emit", emit).await.unwrap();
    until(|| !r.seen.lock().unwrap().events.is_empty()).await;
    assert_eq!(r.seen.lock().unwrap().events, vec![(key(INBOX, Some("p1")), "second".to_string())]);
    // `to` another plugin: inbox hears nothing.
    let to = json!({"name": "calendar", "event": "third", "data": {}, "project": "p1", "to": PLAIN});
    r.call(cal, "host.services.emit", to).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(r.seen.lock().unwrap().events.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_guest_cause_holds_down_a_service_chain() {
    let r = rig();
    // A guest's act is pending at inbox.
    let guest = CallFrom {
        principal: FromPrincipal::Guest { access: agentloft_protocol::GuestAccess::Read },
        client: Some(7),
        project: Some(ProjectId("p1".into())),
        chain: Vec::new(),
        guest: None,
    };
    let (sup, k) = (r.sup.clone(), key(INBOX, Some("p1")));
    let what = CallPayload::Action { action: "wait".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
    tokio::spawn(async move { sup.call(k, what, Some(guest), Instant::now() + Duration::from_secs(60)).await });
    let mut cause = None;
    for _ in 0..10_000 {
        cause = (1..20).find(|n| r.sup.pending(&key(INBOX, Some("p1")), agentloft_protocol::CallId(*n)).is_some());
        if cause.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    let cause = cause.expect("the guest's call is pending");
    // Made for it, inbox's service call reaches the provider with the guest's access and client; the principal is
    // still inbox, and the provider's backend is narrowed as for the guest.
    let params = json!({"name": "calendar", "method": "today", "args": {}});
    r.start(inbox(), "host.services.call", params.clone(), Some(cause)).await.unwrap().unwrap();
    let from = r.seen.lock().unwrap().calls[0].1.clone().unwrap();
    assert_eq!(from.principal, FromPrincipal::Plugin { plugin: PluginId(INBOX.into()) });
    assert_eq!((from.guest, from.client), (Some(agentloft_protocol::GuestAccess::Read), Some(7)));
    assert_eq!(crate::access::Cause::of(&from), crate::access::Cause::Guest);
    // Inbox's own call carries none of it.
    r.call(inbox(), "host.services.call", params).await.unwrap();
    let own = r.seen.lock().unwrap().calls[1].1.clone().unwrap();
    assert_eq!((own.guest, own.client), (None, None));
    assert_eq!(crate::access::Cause::of(&own), crate::access::Cause::Plugin);
}

/// An event's handler may use ctx: the event is a pending call to the user, so a request `for` it passes, as the
/// emitter's act.
#[tokio::test(start_paused = true)]
async fn a_ctx_call_inside_an_event_handler_is_the_emitters_act() {
    let r = rig();
    let me = key(INBOX, Some("p1"));
    r.run(me.clone()).await;
    let emit = json!({"name": "calendar", "event": "hold", "data": {}, "project": "p1"});
    r.call(crate::state::plugin(CAL, None), "host.services.emit", emit).await.unwrap();
    until(|| !r.seen.lock().unwrap().event_calls.is_empty()).await;
    let call = r.seen.lock().unwrap().event_calls[0];
    let from = r.sup.pending(&me, agentloft_protocol::CallId(call)).expect("the event is pending while it runs");
    assert_eq!(from.principal, FromPrincipal::Plugin { plugin: PluginId(CAL.into()) });
    let asked = r.start(inbox(), "host.services.available", json!({"name": "calendar"}), Some(call)).await.unwrap();
    assert!(asked.is_ok(), "a ctx call for the event: {asked:?}");
}

/// A call a guest's act caused stays in the guest's project: an app plugin on in two projects, handling the guest of
/// p1, may not call (or emit to) a service in p2 for that guest, where p1's guests never see the provider.
#[tokio::test(start_paused = true)]
async fn a_guest_cause_stays_in_its_project() {
    const APP: &str = "dev.example.app";
    let r = rig();
    r.fake.mem.seed_project("p2", "p2", "/srv/p2".into());
    let mut user =
        record(APP, PluginScope::App, json!({"uses": {"calendar": "^1.0"}, "provides": {"calendar": "1.0"}}));
    user.on = ["p1", "p2"].iter().map(|p| ProjectId(p.to_string())).collect();
    let mut cal2 = record(CAL2, PluginScope::App, json!({"provides": {"calendar": "1.0"}}));
    cal2.on = [ProjectId("p2".into())].into();
    for rec in [user, cal2] {
        r.registry.add(rec.clone());
        r.fake.mem.set_plugin(Arc::new(rec));
    }
    r.registry.pick("p2", "calendar", CAL2);
    let guest = CallFrom {
        principal: FromPrincipal::Guest { access: agentloft_protocol::GuestAccess::Read },
        client: Some(7),
        project: Some(ProjectId("p1".into())),
        chain: Vec::new(),
        guest: None,
    };
    let (sup, k) = (r.sup.clone(), key(APP, None));
    let what = CallPayload::Action { action: "wait".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
    tokio::spawn(async move { sup.call(k, what, Some(guest), Instant::now() + Duration::from_secs(60)).await });
    let mut cause = None;
    for _ in 0..10_000 {
        cause = (1..20).find(|n| r.sup.pending(&key(APP, None), agentloft_protocol::CallId(*n)).is_some());
        if cause.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    let cause = cause.expect("the guest's call is pending");
    let app = crate::state::plugin(APP, None);
    let in_p2 = json!({"name": "calendar", "method": "today", "args": {}, "project": "p2"});
    let err = r.start(app.clone(), "host.services.call", in_p2.clone(), Some(cause)).await.unwrap().unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("otherProject")), "{err:?}");
    let emit = json!({"name": "calendar", "event": "e", "data": {}, "project": "p2"});
    let err = r.start(app.clone(), "host.services.emit", emit, Some(cause)).await.unwrap().unwrap_err();
    assert_eq!(err.reason.as_deref(), Some("otherProject"));
    assert!(r.seen.lock().unwrap().calls.is_empty(), "no provider was asked");
    // The guest's own project, and the plugin's own work in p2, pass.
    let in_p1 = json!({"name": "calendar", "method": "today", "args": {}, "project": "p1"});
    r.start(app.clone(), "host.services.call", in_p1, Some(cause)).await.unwrap().unwrap();
    r.start(app, "host.services.call", in_p2, None).await.unwrap().unwrap();
}
