use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol as proto;
use agentloft_protocol::{ActionTarget, CallPayload, PluginId, PluginScope, ProjectId, WireError};
use serde_json::{Value, json};

use crate::access::Identity;
use crate::outbox::{Limits, Outbox};
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, ManyRecords, Script};
use crate::plugins::ports::{HostKey, Hosts, PluginRecords as _, Views};
use crate::plugins::record::test_record;
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::router::{Answer, Ask, Caller, ConnectionId, Router};
use crate::state::{Fake, State};

const APP: &str = "dev.example.app";
const PROJ: &str = "dev.example.proj";

/// An owner client shows a view in these projects.
struct Shown(BTreeSet<ProjectId>);

/// Every other method is the stand-in's.
const NO: crate::plugins::fake::NotBuilt = crate::plugins::fake::NotBuilt;

impl Views for Shown {
    fn shown_projects(&self) -> BTreeSet<ProjectId> {
        self.0.clone()
    }
    fn removed(&self, _: &PluginId) {}
    fn open(&self, by: &HostKey, p: proto::HostViewsOpenParams) -> Result<proto::HostViewsOpenResult, WireError> {
        NO.open(by, p)
    }
    fn close(&self, placement: proto::PlacementId, how: &str) -> Result<(), WireError> {
        NO.close(placement, how)
    }
    fn raise(&self, placement: proto::PlacementId) -> Result<(), WireError> {
        NO.raise(placement)
    }
    fn set(&self, p: proto::HostViewsSetParams) -> Result<(), WireError> {
        NO.set(p)
    }
    fn list(&self, plugin: &PluginId, view: Option<&str>, project: Option<&ProjectId>) -> Vec<proto::PlacementInfo> {
        NO.list(plugin, view, project)
    }
    fn attach(
        &self,
        who: crate::plugins::ports::Attacher,
        placement: proto::PlacementId,
    ) -> Result<proto::ViewAttachResult, WireError> {
        NO.attach(who, placement)
    }
    fn detach(&self, c: ConnectionId, placement: proto::PlacementId, i: proto::InstanceId) -> Result<(), WireError> {
        NO.detach(c, placement, i)
    }
    fn shown(&self, c: ConnectionId, p: &proto::ViewShownParams) -> Result<(), WireError> {
        NO.shown(c, p)
    }
    fn dirty(&self, c: ConnectionId, p: &proto::ViewDirtyParams) -> Result<(), WireError> {
        NO.dirty(c, p)
    }
    fn disconnected(&self, c: ConnectionId) {
        NO.disconnected(c)
    }
    fn infos(&self) -> Vec<proto::ViewInfo> {
        NO.infos()
    }
}

struct Rig {
    fake: Fake,
    router: Router<State>,
    sup: Arc<Supervisor>,
    registry: Arc<ManyRecords>,
    signals: Arc<Mutex<Vec<Value>>>,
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
    *launch.script.lock().unwrap() = Script::on(move |_, c| match &c.what {
        CallPayload::Signal { data, .. } => {
            s2.lock().unwrap().push(data.clone());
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
    Rig { fake, router, sup, registry, signals }
}

impl Rig {
    async fn call(&self, who: Identity, method: &str) -> Result<Value, WireError> {
        let c = Caller::new(who.clone(), ConnectionId(9), Outbox::new(who, self.fake.state.clone(), Limits::default()));
        match self.router.handle(&self.fake.state, &c, method, json!({}), Ask { cause: None, timeout_ms: None }).answer
        {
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
    assert_eq!(ids(&r.signals.lock().unwrap()[0]), ["p2", "p1"]);
    r.registry.add(test_record(APP, PluginScope::App, &["p1", "p2", "p3"], Default::default()));
    until(|| r.signals.lock().unwrap().len() == 2).await;
    assert_eq!(ids(&r.signals.lock().unwrap()[1]), ["p2", "p3", "p1"], "by name: Beta, Gamma, p1");
}
