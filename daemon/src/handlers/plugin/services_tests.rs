use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol::{
    ActionTarget, CallFrom, CallPayload, ErrorCode, FromPrincipal, PluginId, PluginScope, ProjectId, WireError,
};
use serde_json::{Value, json};

use crate::access::Identity;
use crate::outbox::{Limits, Outbox};
use crate::plugins::click::{Click, Use};
use crate::plugins::effects::GESTURE_MS;
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, ManyRecords, Script};
use crate::plugins::ports::{HostKey, Hosts, PluginRecords as _};
use crate::plugins::record::{PluginRecord, test_record};
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::ports::Time;
use crate::ports::fake::FixedClock;
use crate::router::{Answer, Ask, Caller, ConnectionId, Router};
use crate::state::{Fake, State};

const CAL: &str = "dev.example.cal";
const CAL2: &str = "dev.example.cal2";
const INBOX: &str = "dev.example.inbox";
const PLAIN: &str = "dev.example.plain";
/// When the tests' clock starts.
const NOW: i64 = 1_000_000;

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
    launch: Arc<FakeLaunch>,
    clock: Arc<FixedClock>,
    told: Arc<Told>,
}

/// The windows that heard that nothing came of a click, and of whom.
#[derive(Default)]
struct Told(Mutex<Vec<(ConnectionId, PluginId)>>);

impl crate::plugins::ports::Effects for Told {
    fn send(&self, _: ConnectionId, effect: agentloft_protocol::Effect, _: &PluginId) -> Result<bool, WireError> {
        panic!("no effect here: {effect:?}")
    }
    fn nothing_came(&self, connection: ConnectionId, by: &PluginId) {
        self.0.lock().unwrap().push((connection, by.clone()));
    }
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
        launch.clone(),
        wire.clone(),
        Arc::new(crate::ports::SystemClock),
        Timings::from_knobs(&Default::default()),
    );
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let clock = Arc::new(FixedClock(Mutex::new(Time(NOW))));
    let told = Arc::new(Told::default());
    let (r2, s3, c2, t2) = (registry.clone(), sup.clone(), clock.clone(), told.clone());
    let fake = crate::state::fake_with(&["p1"], crate::terminal::fake::FakeScript::default(), move |ports, _| {
        ports.plugins.registry = r2;
        ports.plugins.hosts = s3;
        ports.plugins.clock = c2;
        ports.plugins.effects = t2;
    });
    for r in records {
        fake.mem.set_plugin(Arc::new(r));
    }
    let mut router = Router::default();
    super::super::register(&mut router);
    Rig { fake, router, sup, registry, seen, launch, clock, told }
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
    assert_eq!(one, json!({"provider": {"plugin": CAL, "name": CAL, "version": "1.2"}}));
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
    let first =
        agentloft_protocol::ListSignal::Snapshot(json!({"provider": {"plugin": CAL, "name": CAL, "version": "1.2"}}));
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
        handed: None,
        agent: None,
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
        handed: None,
        agent: None,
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

// ---- one provider by name ---------------------------------------------------------------------------------------

impl Rig {
    fn add(&self, record: PluginRecord) {
        self.registry.add(record.clone());
        self.fake.mem.set_plugin(Arc::new(record));
    }

    /// Who was called, in order.
    fn called(&self) -> Vec<String> {
        self.seen.lock().unwrap().calls.iter().map(|(k, _)| k.plugin.0.clone()).collect()
    }
}

/// `to` names the provider: for a service a plugin collects, any that is on in the project; for one it only uses, the
/// project's pick, which is the one it would get anyway.
#[tokio::test(start_paused = true)]
async fn a_call_names_its_provider() {
    const ONLY_COLLECTS: &str = "dev.example.reader";
    const ONLY_USES: &str = "dev.example.user";
    let r = rig();
    r.add(record(ONLY_COLLECTS, PluginScope::Project, json!({"collects": ["calendar"]})));
    r.add(record(ONLY_USES, PluginScope::Project, json!({"uses": {"calendar": "^1.0"}})));
    let mut off = record("dev.example.off", PluginScope::App, json!({"provides": {"calendar": "1.0"}}));
    off.on = [ProjectId("p2".into())].into();
    r.add(off);
    let call = |who: &str, to: Option<&str>| {
        let mut params = json!({"name": "calendar", "method": "today", "args": {}});
        if let Some(to) = to {
            params["to"] = json!(to);
        }
        r.start(crate::state::plugin(who, Some("p1")), "host.services.call", params, None)
    };
    for (who, to, why) in [
        (ONLY_COLLECTS, "dev.example.off", "not on in this project"),
        (ONLY_COLLECTS, PLAIN, "provides nothing"),
        (ONLY_COLLECTS, "dev.example.nobody", "not installed"),
        (ONLY_USES, CAL2, "on, but not the project's pick"),
        (ONLY_USES, PLAIN, "provides nothing"),
    ] {
        let err = call(who, Some(to)).await.unwrap().expect_err(why);
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("noProvider")), "{why}");
    }
    // Collecting alone names the provider in each call; a plugin with neither calls none.
    let err = call(ONLY_COLLECTS, None).await.unwrap().unwrap_err();
    assert_eq!(err.reason.as_deref(), Some("undeclared"));
    let err = call(CAL2, Some(CAL)).await.unwrap().unwrap_err();
    assert_eq!(err.code, ErrorCode::Refused);
    assert!(r.called().is_empty(), "no provider was asked: {:?}", r.called());

    for (who, to) in [(ONLY_COLLECTS, CAL2), (ONLY_COLLECTS, CAL), (ONLY_USES, CAL), (INBOX, CAL2)] {
        call(who, Some(to)).await.unwrap().unwrap();
        assert_eq!(r.called().pop().as_deref(), Some(to), "{who}");
    }
}

// ---- a click handed on ------------------------------------------------------------------------------------------

fn from(principal: FromPrincipal, client: Option<u32>) -> CallFrom {
    CallFrom {
        principal,
        client,
        project: Some(ProjectId("p1".into())),
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    }
}

fn owner() -> Option<CallFrom> {
    Some(from(FromPrincipal::Owner, Some(3)))
}

fn click_at(ms: i64) -> Option<Arc<Click>> {
    Some(Arc::new(Click::new(Time(NOW + ms))))
}

/// A call to `method` of the calendar, with the click handed on.
fn handing(method: &str) -> Value {
    json!({"name": "calendar", "method": method, "args": {}, "hand": true})
}

impl Rig {
    /// A call `cause` made, carrying `act`, waits at `k`'s backend: its id there.
    async fn waiting(&self, k: &HostKey, cause: Option<CallFrom>, act: Option<Arc<Click>>) -> u32 {
        let before = self.pending_at(k);
        let what = CallPayload::Action { action: "wait".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
        let call = self.sup.call_with(k.clone(), what, cause, act, Instant::now() + Duration::from_secs(600));
        tokio::spawn(call);
        until(|| self.pending_at(k).len() > before.len()).await;
        *self.pending_at(k).iter().find(|n| !before.contains(n)).unwrap()
    }

    /// The calls waiting at a backend.
    fn pending_at(&self, k: &HostKey) -> Vec<u32> {
        (1..400).filter(|n| self.sup.pending(k, agentloft_protocol::CallId(*n)).is_some()).collect()
    }

    async fn for_call(&self, k: &HostKey, cause: u32, params: Value) -> Result<Value, WireError> {
        let who = crate::state::plugin(&k.plugin.0, k.project.as_ref().map(|p| p.0.as_str()));
        self.start(who, "host.services.call", params, Some(cause)).await.unwrap()
    }
}

/// Only the owner's own click, from the very window, at most 2 s old and not used, is handed on: nothing else reaches the
/// provider with `hand`.
#[tokio::test(start_paused = true)]
async fn only_the_owners_own_fresh_click_is_handed_on() {
    let r = rig();
    let me = key(INBOX, Some("p1"));
    let refused = |answer: Result<Value, WireError>, why: &str| {
        let err = answer.expect_err(why);
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("noClick")), "{why}");
    };
    let own = r.call(inbox(), "host.services.call", handing("today")).await;
    refused(own, "the plugin's own work");

    let used = click_at(0).unwrap();
    assert!(used.take(Time(NOW), Use::File(ProjectId("p1".into()), "a.md".into())));
    let asked = click_at(0).unwrap();
    assert!(asked.take(Time(NOW), Use::Other));
    let guest = FromPrincipal::Guest { access: agentloft_protocol::GuestAccess::Write };
    let agent = FromPrincipal::Agent { terminal: agentloft_protocol::TerminalId(1) };
    let plugin = FromPrincipal::Plugin { plugin: PluginId(PLAIN.into()) };
    let for_guest =
        CallFrom { guest: Some(agentloft_protocol::GuestAccess::Write), ..from(FromPrincipal::Owner, Some(3)) };
    for (cause, act, why) in [
        (None, None, "a timer"),
        (None, click_at(0), "a timer, whatever it carries"),
        (Some(from(guest, Some(3))), click_at(0), "a guest"),
        (Some(for_guest), click_at(0), "a guest's further up"),
        (Some(from(agent, None)), click_at(0), "an agent"),
        (Some(from(FromPrincipal::LocalShell, None)), click_at(0), "a shell"),
        (Some(from(plugin, Some(3))), click_at(0), "another plugin"),
        (Some(from(FromPrincipal::Owner, None)), click_at(0), "the owner in no window"),
        (owner(), None, "the owner, with no click: a page loading, a command"),
        (owner(), click_at(-GESTURE_MS - 1), "over 2 s old"),
        (owner(), Some(used), "used for a file"),
        (owner(), Some(asked), "used for a question"),
    ] {
        let cause = r.waiting(&me, cause, act).await;
        refused(r.for_call(&me, cause, handing("today")).await, why);
    }
    assert!(r.called().is_empty(), "no provider heard of any: {:?}", r.called());
}

/// One click, one provider: handing it on uses it up, also for the page's own files. The provider's caller stays the
/// plugin, and the window of the click is a field of its own.
#[tokio::test(start_paused = true)]
async fn a_click_is_handed_on_once() {
    let r = rig();
    let (me, cal) = (key(INBOX, Some("p1")), key(CAL, None));
    let click = click_at(0).unwrap();
    let cause = r.waiting(&me, owner(), Some(click.clone())).await;
    let first = {
        let who = inbox();
        r.start(who, "host.services.call", handing("slow"), Some(cause))
    };
    until(|| r.called().len() == 1).await;
    let got = r.seen.lock().unwrap().calls[0].1.clone().unwrap();
    assert_eq!(got.principal, FromPrincipal::Plugin { plugin: PluginId(INBOX.into()) });
    assert_eq!((got.client, got.handed, got.guest), (None, Some(3), None));
    // What the provider was given is good there, for what a handed click allows and nothing else.
    let there = r.sup.click_of(&cal, agentloft_protocol::CallId(r.pending_at(&cal)[0])).expect("the handed click");
    for other in [Use::Other, Use::File(ProjectId("p1".into()), "a.md".into())] {
        assert!(!there.is_good(Time(NOW), &other), "{other:?}");
    }
    assert!(there.is_good(Time(NOW), &Use::Handed));

    let mut again = handing("today");
    again["to"] = json!(CAL2);
    for (params, why) in [(handing("today"), "the same provider"), (again, "another provider")] {
        let err = r.for_call(&me, cause, params).await.expect_err(why);
        assert_eq!(err.reason.as_deref(), Some("noClick"), "{why}");
    }
    assert!(
        !click.is_good(Time(NOW), &Use::Other)
            && !click.is_good(Time(NOW), &Use::File(ProjectId("p1".into()), "a".into()))
    );
    assert_eq!(r.called().len(), 1);
    // The provider's answer changes nothing: it reached it, so it is used.
    assert_eq!(first.await.unwrap().unwrap_err().code, ErrorCode::Timeout);
    assert_eq!(r.for_call(&me, cause, handing("today")).await.unwrap_err().reason.as_deref(), Some("noClick"));
    // Without `hand` the same call goes on, and carries nothing.
    r.for_call(&me, cause, json!({"name": "calendar", "method": "today", "args": {}})).await.unwrap();
    assert_eq!(r.seen.lock().unwrap().calls.last().unwrap().1.as_ref().unwrap().handed, None);
}

/// The provider cannot hand it on again, and what it calls or emits for it carries none of it.
#[tokio::test(start_paused = true)]
async fn a_handed_click_goes_no_further() {
    const MIDDLE: &str = "dev.example.middle";
    let r = rig();
    r.add(record(MIDDLE, PluginScope::App, json!({"provides": {"mail": "1.0"}, "uses": {"calendar": "^1.0"}})));
    r.add(record("dev.example.asker", PluginScope::Project, json!({"uses": {"mail": "^1.0"}})));
    r.registry.pick("p1", "mail", MIDDLE);
    let (asker, middle) = (key("dev.example.asker", Some("p1")), key(MIDDLE, None));
    let cause = r.waiting(&asker, owner(), click_at(0)).await;
    let params = json!({"name": "mail", "method": "slow", "args": {}, "hand": true});
    let who = crate::state::plugin("dev.example.asker", Some("p1"));
    let waits = r.start(who, "host.services.call", params, Some(cause));
    until(|| r.called().len() == 1).await;
    let there = r.pending_at(&middle)[0];
    assert_eq!(r.sup.pending(&middle, agentloft_protocol::CallId(there)).unwrap().handed, Some(3));

    let mut on = handing("today");
    on["project"] = json!("p1");
    let err = r.for_call(&middle, there, on.clone()).await.unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("noClick")));
    on["hand"] = json!(false);
    r.for_call(&middle, there, on).await.unwrap();
    let last = r.seen.lock().unwrap().calls.last().unwrap().1.clone().unwrap();
    assert_eq!((last.client, last.handed), (None, None));
    waits.abort();
}

/// A call that never reached the provider gives the click back: refused before it, a provider that does not start, or a
/// caller that gave up meanwhile. The click is no younger for it.
#[tokio::test(start_paused = true)]
async fn a_call_that_never_arrives_gives_the_click_back() {
    let r = rig();
    let me = key(INBOX, Some("p1"));
    let click = click_at(0).unwrap();
    let cause = r.waiting(&me, owner(), Some(click.clone())).await;
    let mut nobody = handing("today");
    nobody["to"] = json!(PLAIN);
    assert_eq!(r.for_call(&me, cause, nobody).await.unwrap_err().reason.as_deref(), Some("noProvider"));
    assert!(click.is_good(Time(NOW), &Use::Other), "it was not taken");

    r.launch.fail.store(true, std::sync::atomic::Ordering::SeqCst);
    r.for_call(&me, cause, handing("today")).await.unwrap_err();
    assert!(click.is_good(Time(NOW), &Use::Other), "the provider did not start");
    r.launch.fail.store(false, std::sync::atomic::Ordering::SeqCst);

    // Dropped while the provider starts (the caller's own deadline, its cancel).
    r.launch.script.lock().unwrap().ready = false;
    let gave_up = r.start(inbox(), "host.services.call", handing("today"), Some(cause));
    until(|| r.launch.starts.lock().unwrap().iter().filter(|k| k.plugin.0 == CAL).count() == 1).await;
    assert!(!click.is_good(Time(NOW), &Use::Other), "on its way");
    gave_up.abort();
    let _ = gave_up.await;
    assert!(click.is_good(Time(NOW), &Use::Other), "nobody waits for it any more");
    assert!(!click.is_good(Time(NOW + GESTURE_MS + 1), &Use::Other), "and it is as old as it was");
    assert!(r.called().is_empty());
}

/// A provider that does nothing with the click: its window hears that it was used, once the call is over. Not where the
/// call never got there, or something came of the click.
#[tokio::test(start_paused = true)]
async fn the_window_hears_of_a_click_that_came_to_nothing() {
    let r = rig();
    let (me, cal) = (key(INBOX, Some("p1")), key(CAL, None));
    let told = || r.told.0.lock().unwrap().clone();
    let cause = r.waiting(&me, owner(), click_at(0)).await;
    r.launch.fail.store(true, std::sync::atomic::Ordering::SeqCst);
    r.for_call(&me, cause, handing("today")).await.unwrap_err();
    r.launch.fail.store(false, std::sync::atomic::Ordering::SeqCst);
    let cause = r.waiting(&me, owner(), click_at(0)).await;
    let waits = r.start(inbox(), "host.services.call", handing("slow"), Some(cause));
    until(|| r.called().len() == 1).await;
    let there = r.sup.click_of(&cal, agentloft_protocol::CallId(r.pending_at(&cal)[0])).unwrap();
    assert!(there.take(Time(NOW), Use::Handed));
    drop(there);
    waits.abort();
    let _ = waits.await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(told(), []);

    let cause = r.waiting(&me, owner(), click_at(0)).await;
    r.for_call(&me, cause, handing("today")).await.unwrap();
    until(|| !told().is_empty()).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(told(), [(ConnectionId(3), PluginId(CAL.into()))], "the click's window, once");
}

/// The 2 s count from the press's last message, not from the hand-over: a provider that starts slowly gets a click that is
/// older by that.
#[tokio::test(start_paused = true)]
async fn a_handed_click_is_as_old_as_the_press() {
    let r = rig();
    let (me, cal) = (key(INBOX, Some("p1")), key(CAL, None));
    let click = click_at(0).unwrap();
    click.again(Time(NOW + 500));
    *r.clock.0.lock().unwrap() = Time(NOW + 1_500);
    let cause = r.waiting(&me, owner(), Some(click)).await;
    let waits = r.start(inbox(), "host.services.call", handing("slow"), Some(cause));
    until(|| r.called().len() == 1).await;
    let there = r.sup.click_of(&cal, agentloft_protocol::CallId(r.pending_at(&cal)[0])).unwrap();
    assert!(there.is_good(Time(NOW + 500 + GESTURE_MS), &Use::Handed));
    assert!(!there.is_good(Time(NOW + 500 + GESTURE_MS + 1), &Use::Handed));
    waits.abort();
}
