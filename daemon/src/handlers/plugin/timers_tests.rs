use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{CallPayload, ErrorCode, PluginScope, WireError};
use serde_json::{Value, json};

use crate::access::Identity;
use crate::outbox::{Limits, Outbox};
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, ManyRecords, Script};
use crate::plugins::ports::PluginRecords as _;
use crate::plugins::record::test_record;
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::plugins::work::timers::{TIMERS_PER_PLUGIN, Timers};
use crate::ports::{Clock, Time};
use crate::router::{Caller, ConnectionId, Router};
use crate::state::{Fake, State};

const APP: &str = "dev.example.app";

/// A wall clock that moves with tokio's (paused) one.
struct TokioClock(tokio::time::Instant);

impl Clock for TokioClock {
    fn now(&self) -> Time {
        Time(1_766_000_000_000 + i64::try_from(self.0.elapsed().as_millis()).unwrap())
    }
}

struct Rig {
    fake: Fake,
    router: Router<State>,
    timers: Arc<Timers>,
    fired: Arc<Mutex<Vec<String>>>,
    wire: Arc<DirectWire>,
    sup: Arc<Supervisor>,
}

fn rig() -> Rig {
    rig_with(true)
}

/// `serving`: the daemon already serves the backends' links (else a start is refused until `serve`).
fn rig_with(serving: bool) -> Rig {
    let store = Arc::new(crate::store::Store::memory().unwrap());
    store
        .write(|tx| {
            tx.execute(
                "INSERT INTO plugins (id, version, source_json, first_source, state) VALUES (?1, '1.0.0', '{}', '{}', 'removed')",
                [APP],
            )
        })
        .unwrap();
    let registry = Arc::new(ManyRecords::new("/data".into()));
    let record = test_record(APP, PluginScope::App, &["p1"], Default::default());
    registry.add(record.clone());
    let fired = Arc::new(Mutex::new(Vec::new()));
    let f2 = fired.clone();
    let launch = Arc::new(FakeLaunch::default());
    *launch.script.lock().unwrap() = Script::on(move |_, c| {
        if let CallPayload::Timer { name } = &c.what {
            f2.lock().unwrap().push(name.clone());
        }
        Act::Reply(Ok(json!({})))
    });
    let wire = Arc::new(DirectWire::default());
    let sup = Supervisor::new(
        registry.clone(),
        launch,
        wire.clone(),
        Arc::new(crate::ports::SystemClock),
        Timings::from_knobs(&Default::default()),
    );
    if serving {
        let _ = wire.supervisor.set(Arc::downgrade(&sup));
    }
    let clock = Arc::new(TokioClock(tokio::time::Instant::now()));
    let timers = Timers::new(store, clock, registry.clone(), sup.clone(), None);
    let t2 = timers.clone();
    let (w2, s2) = (wire.clone(), sup.clone());
    let fake = crate::state::fake_with(&["p1"], crate::terminal::fake::FakeScript::default(), move |ports, _| {
        ports.plugins.registry = registry;
        ports.plugins.hosts = sup;
        ports.plugins.work = Arc::new(crate::plugins::work::Work::with_timers(t2));
    });
    fake.mem.set_plugin(Arc::new(record));
    let mut router = Router::default();
    super::super::register(&mut router);
    Rig { fake, router, timers, fired, wire: w2, sup: s2 }
}

impl Rig {
    fn serve(&self) {
        let _ = self.wire.supervisor.set(Arc::downgrade(&self.sup));
    }
}

impl Rig {
    fn call(&self, method: &str, params: Value) -> Result<Value, WireError> {
        let who = crate::state::plugin(APP, None);
        let c = Caller::new(who.clone(), ConnectionId(9), Outbox::new(who, self.fake.state.clone(), Limits::default()));
        self.router.dispatch(&self.fake.state, &c, method, params)
    }
}

#[tokio::test(start_paused = true)]
async fn kept_timers() {
    let r = rig();
    tokio::spawn(r.timers.clone().run());
    let err = r.call("host.timers.every", json!({"name": "t", "seconds": 59})).unwrap_err();
    assert_eq!(err.code, ErrorCode::BadParams, "under 60 s");
    for i in 0..TIMERS_PER_PLUGIN {
        r.call("host.timers.every", json!({"name": format!("t{i}"), "seconds": 60 + i})).unwrap();
    }
    let err = r.call("host.timers.every", json!({"name": "one more", "seconds": 60})).unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Limited, Some("tooMany")));
    // The same name again (a backend's next start) is not one more; a cancelled one frees its place.
    r.call("host.timers.every", json!({"name": "t0", "seconds": 60})).unwrap();
    for i in 1..TIMERS_PER_PLUGIN {
        r.call("host.timers.cancel", json!({"name": format!("t{i}")})).unwrap();
    }
    r.call("host.timers.cancel", json!({"name": "never kept"})).unwrap();
    assert_eq!(r.timers.all().len(), 1);
    // Nothing runs until it is due; then the daemon starts the backend with a `timer` call, and again a period later.
    tokio::time::sleep(Duration::from_secs(59)).await;
    assert!(r.fired.lock().unwrap().is_empty());
    tokio::time::sleep(Duration::from_secs(2)).await;
    for _ in 0..1000 {
        if !r.fired.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert_eq!(*r.fired.lock().unwrap(), ["t0"]);
    tokio::time::sleep(Duration::from_secs(58)).await;
    assert_eq!(r.fired.lock().unwrap().len(), 1, "not before its period");
    for _ in 0..10_000 {
        if r.fired.lock().unwrap().len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert_eq!(*r.fired.lock().unwrap(), ["t0", "t0"]);
}

#[tokio::test(start_paused = true)]
async fn the_stand_in_keeps_no_timer() {
    let f = crate::state::fake_with(&["p1"], crate::terminal::fake::FakeScript::default(), |_, _| {});
    f.mem.set_plugin(Arc::new(test_record(APP, PluginScope::App, &["p1"], Default::default())));
    let mut router = Router::default();
    super::super::register(&mut router);
    let who: Identity = crate::state::plugin(APP, None);
    let c = Caller::new(who.clone(), ConnectionId(9), Outbox::new(who, f.state.clone(), Limits::default()));
    let err = router.dispatch(&f.state, &c, "host.timers.every", json!({"name": "t", "seconds": 60})).unwrap_err();
    assert_eq!(err.code, ErrorCode::Unavailable);
}

/// A timer due while its start is refused (the daemon not serving links yet, at start, when a timer missed while it was
/// down is due) is not put off a whole period: it fires soon after the daemon serves.
#[tokio::test(start_paused = true)]
async fn a_timer_whose_start_is_refused_fires_soon_after() {
    let r = rig_with(false);
    tokio::spawn(r.timers.clone().run());
    r.call("host.timers.every", json!({"name": "t", "seconds": 600})).unwrap();
    tokio::time::sleep(Duration::from_secs(601)).await;
    assert!(r.fired.lock().unwrap().is_empty(), "its start was refused");
    r.serve();
    for _ in 0..60_000 {
        if !r.fired.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    assert_eq!(*r.fired.lock().unwrap(), ["t"], "fired within a minute, not a period later");
}
