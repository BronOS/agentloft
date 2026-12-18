use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol::{ActionTarget, CallPayload, PluginId, PluginScope, ProjectId, WireError};
use serde_json::{Value, json};

use crate::access::Identity;
use crate::outbox::{Limits, Outbox};
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, ManyRecords, Script};
use agentloft_protocol::{
    HostViewsOpenParams, HostViewsOpenResult, HostViewsSetParams, InstanceId, PlacementId, PlacementInfo,
    ViewAttachResult, ViewDirtyParams, ViewInfo, ViewShownParams,
};

use crate::plugins::fake::NotBuilt;
use crate::plugins::ports::{Attacher, HostKey, Hosts, PluginRecords as _, Views};
use crate::plugins::record::test_record;
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::router::{Answer, Ask, Caller, ConnectionId, Router};
use crate::state::{Fake, State};

const APP: &str = "dev.example.app";
const PROJ: &str = "dev.example.proj";

/// An owner client shows a view in these projects.
struct Shown(BTreeSet<ProjectId>);

impl Views for Shown {
    fn shown_projects(&self) -> BTreeSet<ProjectId> {
        self.0.clone()
    }
    fn removed(&self, _: &PluginId) {}
    fn open(&self, k: &HostKey, p: HostViewsOpenParams) -> Result<HostViewsOpenResult, WireError> {
        NotBuilt.open(k, p)
    }
    fn close(&self, p: PlacementId, how: &str) -> Result<(), WireError> {
        NotBuilt.close(p, how)
    }
    fn raise(&self, p: PlacementId) -> Result<(), WireError> {
        NotBuilt.raise(p)
    }
    fn set(&self, p: HostViewsSetParams) -> Result<(), WireError> {
        NotBuilt.set(p)
    }
    fn list(&self, plugin: &PluginId, view: Option<&str>, project: Option<&ProjectId>) -> Vec<PlacementInfo> {
        NotBuilt.list(plugin, view, project)
    }
    fn attach(&self, who: Attacher, p: PlacementId) -> Result<ViewAttachResult, WireError> {
        NotBuilt.attach(who, p)
    }
    fn detach(&self, c: ConnectionId, p: PlacementId, i: InstanceId) -> Result<(), WireError> {
        NotBuilt.detach(c, p, i)
    }
    fn shown(&self, c: ConnectionId, p: &ViewShownParams) -> Result<(), WireError> {
        NotBuilt.shown(c, p)
    }
    fn dirty(&self, c: ConnectionId, p: &ViewDirtyParams) -> Result<(), WireError> {
        NotBuilt.dirty(c, p)
    }
    fn disconnected(&self, c: ConnectionId) {
        NotBuilt.disconnected(c)
    }
    fn infos(&self) -> Vec<ViewInfo> {
        NotBuilt.infos()
    }
}

struct Rig {
    fake: Fake,
    router: Router<State>,
    sup: Arc<Supervisor>,
    registry: Arc<ManyRecords>,
    signals: Arc<Mutex<Vec<Value>>>,
    /// The ids of the timer calls the backend got.
    timers: Arc<Mutex<Vec<u32>>>,
}

/// Projects p1, p2 (at /srv/p2, a view shown there) and p3; the app plugin is on in p1 and p2, the project plugin in
/// p1 and p2.
fn rig() -> Rig {
    let registry = Arc::new(ManyRecords::new("/data".into()));
    let records = [
        test_record(APP, PluginScope::App, &["p1", "p2"], Default::default()),
        test_record(PROJ, PluginScope::Project, &["p1", "p2"], Default::default()),
    ];
    for r in &records {
        registry.add(r.clone());
    }
    let signals = Arc::new(Mutex::new(Vec::new()));
    let s2 = signals.clone();
    let launch = Arc::new(FakeLaunch::default());
    let timers = Arc::new(Mutex::new(Vec::new()));
    let t2 = timers.clone();
    *launch.script.lock().unwrap() = Script::on(move |_, c| match &c.what {
        CallPayload::Signal { data, .. } => {
            s2.lock().unwrap().push(data.clone());
            Act::Ignore
        }
        // A timer's handler is still running.
        CallPayload::Timer { .. } => {
            t2.lock().unwrap().push(c.call.0);
            Act::Ignore
        }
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
        ports.plugins.views = Arc::new(Shown([ProjectId("p2".into())].into()));
    });
    fake.mem.seed_project("p2", "Beta", "/srv/p2".into());
    fake.mem.seed_project("p3", "Gamma", "/srv/p3".into());
    for r in records {
        fake.mem.set_plugin(Arc::new(r));
    }
    let mut router = Router::default();
    super::super::register(&mut router);
    Rig { fake, router, sup, registry, signals, timers }
}

impl Rig {
    async fn call(&self, who: Identity, method: &str) -> Result<Value, WireError> {
        self.call_for(who, method, None).await
    }

    /// A request made `for` a pending call.
    async fn call_for(&self, who: Identity, method: &str, cause: Option<u32>) -> Result<Value, WireError> {
        let c = Caller::new(who.clone(), ConnectionId(9), Outbox::new(who, self.fake.state.clone(), Limits::default()));
        match self.router.handle(&self.fake.state, &c, method, json!({}), Ask { cause, timeout_ms: None }).answer {
            Answer::Now(r) => r,
            Answer::Later { future, .. } => {
                let (result, after) = future.await;
                for f in after {
                    f();
                }
                result
            }
        }
    }
}

/// A watch's signal is `{snapshot: [...]}`, the shape `ctx.projects.watch` reads (`ListSignal`).
fn snapshot_ids(signal: &Value) -> Vec<String> {
    signal["snapshot"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap().to_owned()).collect()
}

fn ids(list: &Value) -> Vec<String> {
    list["projects"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap().to_owned()).collect()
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
async fn a_plugin_lists_the_projects_it_is_on_in() {
    let r = rig();
    let list = r.call(crate::state::plugin(APP, None), "host.projects.list").await.unwrap();
    assert_eq!(ids(&list), ["p2", "p1"], "by name: Beta, then p1; p3 is not on");
    let beta = &list["projects"][0];
    assert_eq!((beta["name"].as_str(), beta["folder"].as_str()), (Some("Beta"), Some("/srv/p2")));
    assert_eq!((beta["open"].as_bool(), beta["shown"].as_bool()), (Some(true), Some(true)));
    assert_eq!(list["projects"][1]["shown"], false);
    // A project backend sees its own project only.
    let own = r.call(crate::state::plugin(PROJ, Some("p1")), "host.projects.list").await.unwrap();
    assert_eq!(ids(&own), ["p1"]);
}

#[tokio::test(start_paused = true)]
async fn the_watch_signals_the_list_then_each_change() {
    let r = rig();
    let me = HostKey { plugin: PluginId(APP.into()), project: None };
    let what = CallPayload::Action { action: "go".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
    r.sup.call(me, what, None, Instant::now() + Duration::from_secs(10)).await.unwrap();
    r.call(crate::state::plugin(APP, None), "host.projects.watch").await.unwrap();
    until(|| r.signals.lock().unwrap().len() == 1).await;
    assert_eq!(snapshot_ids(&r.signals.lock().unwrap()[0]), ["p2", "p1"]);
    r.registry.add(test_record(APP, PluginScope::App, &["p1", "p2", "p3"], Default::default()));
    until(|| r.signals.lock().unwrap().len() == 2).await;
    assert_eq!(snapshot_ids(&r.signals.lock().unwrap()[1]), ["p2", "p3", "p1"], "by name: Beta, Gamma, p1");
}

#[tokio::test(start_paused = true)]
async fn the_watch_follows_a_rename_and_a_close() {
    use crate::ports::{ProjectChange, Projects as _};
    let r = rig();
    let me = HostKey { plugin: PluginId(APP.into()), project: None };
    let what = CallPayload::Action { action: "go".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
    r.sup.call(me, what, None, Instant::now() + Duration::from_secs(10)).await.unwrap();
    r.call(crate::state::plugin(APP, None), "host.projects.watch").await.unwrap();
    until(|| r.signals.lock().unwrap().len() == 1).await;
    let rename = ProjectChange { name: Some("Alpha".into()), color: None, open: None };
    r.fake.mem.update(&ProjectId("p1".into()), rename).unwrap();
    until(|| r.signals.lock().unwrap().len() == 2).await;
    assert_eq!(snapshot_ids(&r.signals.lock().unwrap()[1]), ["p1", "p2"], "Alpha sorts first now");
    let close = ProjectChange { name: None, color: None, open: Some(false) };
    r.fake.mem.update(&ProjectId("p2".into()), close).unwrap();
    until(|| r.signals.lock().unwrap().len() == 3).await;
    let p2 = r.signals.lock().unwrap()[2]["snapshot"].as_array().unwrap().iter().find(|p| p["id"] == "p2").cloned();
    assert_eq!(p2.unwrap()["open"], false);
}

#[tokio::test(start_paused = true)]
async fn a_call_the_daemon_started_can_be_named_for() {
    let r = rig();
    let me = HostKey { plugin: PluginId(APP.into()), project: None };
    // A timer fires: the daemon's own call, no one's act behind it, its handler still running.
    let (sup, key) = (r.sup.clone(), me.clone());
    let what = CallPayload::Timer { name: "tick".into() };
    tokio::spawn(async move { sup.call(key, what, None, Instant::now() + Duration::from_secs(60)).await });
    until(|| !r.timers.lock().unwrap().is_empty()).await;
    let id = r.timers.lock().unwrap()[0];
    // Its handler's requests name it: they act as the plugin itself, with no client.
    r.call_for(crate::state::plugin(APP, None), "host.projects.list", Some(id)).await.unwrap();
    let from = r.sup.pending(&me, agentloft_protocol::CallId(id)).unwrap();
    assert_eq!(
        (from.principal, from.client),
        (agentloft_protocol::FromPrincipal::Plugin { plugin: PluginId(APP.into()) }, None)
    );
}
