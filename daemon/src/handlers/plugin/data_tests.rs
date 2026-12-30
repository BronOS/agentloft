//! The data handlers through the router, as a backend's link and the owner call them, over a real store (SQLite in
//! memory), the real plugin manager and a secret store in a temporary data folder: storage, secrets, settings and
//! their grants, notify.

use std::path::Path;
use std::sync::{Arc, Mutex};

use agentloft_protocol::{CallPayload, ErrorCode, PluginId, PluginSource, ProjectId, StopReason, SubId, WireError};
use serde_json::{Value, json};

use crate::access::Identity;
use crate::domain::SqlDomains;
use crate::outbox::{Limits, Outbox};
use crate::plugins::fake::RecordingHosts;
use crate::plugins::hub::Deps;
use crate::plugins::ports::{HoldGuard, HoldKind, HostKey, Hosts, Subs};
use crate::plugins::registry::{Install, Plugins, read_manifest};
use crate::router::{Answer, Ask, Caller, ConnectionId, Router};
use crate::state::State;

/// Backends that are all running: calls and signals recorded, one set of subscriptions.
#[derive(Default)]
pub(crate) struct Running {
    pub inner: RecordingHosts,
    pub subs: Arc<Subs>,
    pub restarts: Mutex<Vec<(PluginId, Option<ProjectId>)>>,
    /// Each stop asked, with the plugin's row as it was then (`"<state> <version>"`, none when gone).
    pub stops: Mutex<Vec<(PluginId, StopReason, Option<String>)>>,
    /// The registry the rows are read from, once the rig has it.
    pub registry: std::sync::OnceLock<Arc<Plugins>>,
    /// When set, each stop waits for a permit: a test holds a stop open.
    pub stop_gate: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    /// For each stop asked: whether a turn-off of its plugin was held then.
    pub off_held: Mutex<Vec<bool>>,
    /// For each stop asked: the projects its plugin was on then.
    pub on_at_stop: Mutex<Vec<(PluginId, Vec<ProjectId>)>>,
    offs: Arc<Mutex<Vec<(u64, PluginId)>>>,
    next_off: std::sync::atomic::AtomicU64,
}

impl Running {
    /// The data of every signal sent so far to `sub`.
    pub fn signals(&self, sub: SubId) -> Vec<Value> {
        self.inner
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter_map(|c| match &c.what {
                CallPayload::Signal { sub: s, data } if *s == sub => Some(data.clone()),
                _ => None,
            })
            .collect()
    }
}

impl Hosts for Running {
    fn call(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<agentloft_protocol::CallFrom>,
        deadline: std::time::Instant,
    ) -> futures_util::future::BoxFuture<'static, Result<Value, WireError>> {
        self.inner.call(key, what, from, deadline)
    }
    fn notify(&self, key: &HostKey, what: CallPayload, from: Option<agentloft_protocol::CallFrom>) {
        self.inner.notify(key, what, from)
    }
    fn signal(&self, key: &HostKey, sub: SubId, data: Value) {
        self.inner.signal(key, sub, data)
    }
    fn pending(&self, key: &HostKey, call: agentloft_protocol::CallId) -> Option<agentloft_protocol::CallFrom> {
        self.inner.pending(key, call)
    }
    fn hold(&self, key: &HostKey, kind: HoldKind) -> Result<HoldGuard, WireError> {
        self.inner.hold(key, kind)
    }
    fn status(&self, p: &PluginId) -> Vec<agentloft_protocol::HostStatus> {
        self.inner.status(p)
    }
    fn changes(&self) -> tokio::sync::broadcast::Receiver<agentloft_protocol::HostChangedData> {
        self.inner.changes()
    }
    fn stop(
        &self,
        p: &PluginId,
        at: Option<&ProjectId>,
        r: StopReason,
    ) -> futures_util::future::BoxFuture<'static, ()> {
        let row = self.registry.get().and_then(|reg| reg.row(p)).map(|row| format!("{:?} {}", row.state, row.version));
        self.stops.lock().unwrap().push((p.clone(), r, row));
        self.off_held.lock().unwrap().push(self.offs.lock().unwrap().iter().any(|(_, plugin)| plugin == p));
        let on =
            self.registry.get().and_then(|reg| reg.row(p)).map(|row| row.on.into_iter().collect()).unwrap_or_default();
        self.on_at_stop.lock().unwrap().push((p.clone(), on));
        let stop = self.inner.stop(p, at, r);
        match self.stop_gate.lock().unwrap().clone() {
            Some(gate) => Box::pin(async move {
                gate.acquire().await.expect("gate").forget();
                stop.await
            }),
            None => stop,
        }
    }
    fn turning_off(&self, p: &PluginId, _: Option<&ProjectId>) -> crate::plugins::ports::HoldGuard {
        let id = self.next_off.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.offs.lock().unwrap().push((id, p.clone()));
        let offs = self.offs.clone();
        crate::plugins::ports::HoldGuard::new(move || offs.lock().unwrap().retain(|(i, _)| *i != id))
    }
    fn restart(&self, p: &PluginId, r: StopReason) -> futures_util::future::BoxFuture<'static, ()> {
        self.restarts.lock().unwrap().push((p.clone(), None));
        self.inner.restart(p, r)
    }
    fn restart_where(
        &self,
        p: &PluginId,
        project: Option<&ProjectId>,
        r: StopReason,
    ) -> futures_util::future::BoxFuture<'static, ()> {
        self.restarts.lock().unwrap().push((p.clone(), project.cloned()));
        self.inner.restart_where(p, project, r)
    }
    fn stop_all(&self, by: std::time::Instant) -> futures_util::future::BoxFuture<'static, ()> {
        self.inner.stop_all(by)
    }
    fn subs(&self, _: &HostKey) -> Option<Arc<Subs>> {
        Some(self.subs.clone())
    }
}

pub(crate) struct Rig {
    pub state: Arc<State>,
    pub router: Router<State>,
    pub plugins: Arc<Plugins>,
    pub hosts: Arc<Running>,
    pub p1: ProjectId,
    pub p2: ProjectId,
    pub links: Arc<crate::auth::Links>,
    pub fanout: Arc<crate::ports::fake::RecordingFanout>,
    /// What each started program was given (its argv, its folder).
    pub log: Arc<crate::terminal::fake::FakeLog>,
    /// The domain behind every store port.
    pub d: Arc<SqlDomains>,
    _dirs: Vec<tempfile::TempDir>,
}

/// A project plugin `dev.t.<name>` with three settings (a name, a secret token, a per-project model) and a folder
/// setting that grants, on in both projects.
fn manifest(id: &str) -> Value {
    json!({
        "api": 2, "id": id, "name": "T", "version": "1.0.0", "sdk": "^1.0", "scope": "project", "main": "main.ts",
        "capabilities": {
            "files": [{ "root": "$setting:notes", "access": "read" }],
            "net": ["$setting:server"],
            "protocol": ["notify"]
        },
        "contributes": { "settings": { "fields": [
            { "key": "name", "type": "string", "label": "Name" },
            { "key": "token", "type": "secret", "label": "Token" },
            { "key": "model", "type": "string", "label": "Model", "perProject": true, "default": "small" },
            { "key": "notes", "type": "folder", "label": "Notes", "access": "read" },
            { "key": "server", "type": "host", "label": "Server" }
        ] } }
    })
}

pub(crate) fn rig(names: &[&str]) -> Rig {
    rig_with(names, false, None)
}

/// [`rig`], with the secret store locked from the start (its key gone while secrets remain) when `locked`.
pub(crate) fn rig_with(names: &[&str], locked: bool, index_url: Option<String>) -> Rig {
    rig_full(names, locked, index_url, None)
}

/// [`rig_with`], with these views in place of the stand-in.
pub(crate) fn rig_full(
    names: &[&str],
    locked: bool,
    index_url: Option<String>,
    views: Option<Arc<dyn crate::plugins::ports::Views>>,
) -> Rig {
    let data = tempfile::tempdir().unwrap();
    if locked {
        use crate::plugins::secret_store::{KEY_FILE, Namespace, SecretKey, shared};
        let dir = data.path().join("plugins");
        std::fs::create_dir_all(&dir).unwrap();
        let key =
            SecretKey { plugin: "dev.t.x".into(), scope: "app".into(), namespace: Namespace::Secret, name: "k".into() };
        shared(data.path(), &Default::default()).set(&key, "v").unwrap();
        std::fs::remove_file(dir.join(KEY_FILE)).unwrap();
    }
    let folders = tempfile::tempdir().unwrap();
    let d = Arc::new(SqlDomains::memory(Arc::new(crate::ports::SystemClock)).unwrap());
    let deps = Deps {
        data: data.path().to_path_buf(),
        clock: Arc::new(crate::ports::SystemClock),
        knobs: Arc::default(),
        records: d.clone(),
        store: d.plugin_store(),
        model: d.clone(),
        daemon: Default::default(),
        port: 0,
        tokens: Default::default(),
        placements: d.clone(),
        fanout: Arc::new(crate::ports::fake::RecordingFanout::default()),
    };
    let plugins = Plugins::open(&deps).unwrap();
    let hosts = Arc::new(Running::default());
    let _ = hosts.registry.set(plugins.clone());
    // The actions runtime over this domain, following the registry.
    let actions = Arc::new(crate::plugins::actions::Live::new(
        d.clone(),
        d.clone(),
        d.clone(),
        hosts.clone(),
        deps.fanout.clone(),
        Arc::new(crate::plugins::fake::NotBuilt),
        deps.clock.clone(),
    ));
    use crate::plugins::ports::Registry as _;
    actions.follow(plugins.changes());
    let (ports, p2, h2) = (d.clone(), plugins.clone(), hosts.clone());
    let fence = crate::plugins::fence::port(data.path().to_path_buf());
    let blobs = crate::plugins::blobs::build(&deps);
    let f = crate::state::fake_with(&[], crate::terminal::fake::FakeScript::default(), move |p, _| {
        p.model = ports.clone();
        p.records = ports.clone();
        p.project_store = ports.clone();
        p.layouts = ports.clone();
        p.settings_store = ports;
        p.plugins.secrets = p2.secrets.clone();
        p.plugins.registry = p2;
        p.plugins.hosts = h2;
        p.plugins.fence = fence;
        p.plugins.blobs = blobs;
        p.plugins.actions = actions;
        p.plugins.knobs = Arc::new(crate::plugins::knobs::Knobs { index_url, ..Default::default() });
        if let Some(views) = views {
            p.plugins.views = views;
        }
    });
    d.wire(f.fanout.clone(), f.state.live_status());
    let mut projects = Vec::new();
    for name in ["one", "two"] {
        let dir = folders.path().join(name);
        std::fs::create_dir(&dir).unwrap();
        projects.push(crate::ports::Projects::add(d.as_ref(), dir).unwrap().id);
    }
    let mut dirs = vec![data, folders];
    for name in names {
        let pkg = tempfile::tempdir().unwrap();
        let id = format!("dev.t.{name}");
        write_manifest(pkg.path(), &manifest(&id));
        let (m, hash) = read_manifest(pkg.path(), false).unwrap();
        let source = PluginSource::Linked { path: pkg.path().to_str().unwrap().into() };
        let install = Install {
            manifest: m,
            hash,
            source,
            package: None,
            enable_in: None,
            delete_old_data: false,
            open_types: true,
        };
        plugins.install(install).unwrap();
        plugins.enable(&PluginId(id), None, true).unwrap();
        dirs.push(pkg);
    }
    let mut router = Router::default();
    let links = Arc::new(crate::auth::Links::on(crate::DEFAULT_PORT));
    super::super::register_with(&mut router, links.clone());
    let (p1, p2) = (projects[0].clone(), projects[1].clone());
    Rig { state: f.state, router, plugins, hosts, p1, p2, links, fanout: f.fanout, log: f.log, d, _dirs: dirs }
}

pub(crate) fn write_manifest(dir: &Path, m: &Value) {
    std::fs::write(dir.join("plugin.json"), serde_json::to_vec(m).unwrap()).unwrap();
    std::fs::write(dir.join("main.ts"), "export default {}").unwrap();
}

impl Rig {
    /// The backend of `dev.t.<name>` in a project.
    pub fn host(&self, name: &str, project: &ProjectId) -> Identity {
        crate::state::plugin(&format!("dev.t.{name}"), Some(&project.0))
    }

    pub async fn call(&self, who: &Identity, method: &str, params: Value) -> Result<Value, WireError> {
        self.call_by(&self.caller(who), method, params).await
    }

    pub fn caller(&self, who: &Identity) -> Caller {
        Caller::new(who.clone(), ConnectionId(7), Outbox::new(who.clone(), self.state.clone(), Limits::default()))
    }

    pub async fn call_by(&self, caller: &Caller, method: &str, params: Value) -> Result<Value, WireError> {
        let d = self.router.handle(&self.state, caller, method, params, Ask { cause: None, timeout_ms: None });
        let (answer, after) = match d.answer {
            Answer::Now(r) => (r, d.after),
            Answer::Later { future, .. } => future.await,
        };
        if answer.is_ok() {
            for f in after {
                f();
            }
        }
        answer
    }
}

fn store_of(p: &ProjectId) -> Value {
    json!({ "scope": "project", "project": p.0 })
}

fn code(r: Result<Value, WireError>) -> (ErrorCode, Option<String>) {
    let e = r.expect_err("refused");
    (e.code, e.reason)
}

#[tokio::test]
async fn a_stale_write_is_refused() {
    let r = rig(&["stale"]);
    let host = r.host("stale", &r.p1);
    let app = json!({ "scope": "app" });
    let first = r.call(&host, "host.storage.set", json!({ "store": app, "key": "k", "value": 1 })).await.unwrap();
    let rev = first["revision"].as_str().unwrap().to_string();
    let absent = json!({ "store": app, "key": "k", "value": 2, "ifRevision": null });
    assert_eq!(code(r.call(&host, "host.storage.set", absent).await), (ErrorCode::Failed, Some("stale".into())));
    let ok = json!({ "store": app, "key": "k", "value": 2, "ifRevision": rev });
    let second = r.call(&host, "host.storage.set", ok).await.unwrap();
    let old = json!({ "store": app, "key": "k", "ifRevision": rev });
    assert_eq!(code(r.call(&host, "host.storage.delete", old).await).1.as_deref(), Some("stale"));
    let got = r.call(&host, "host.storage.get", json!({ "store": app, "key": "k" })).await.unwrap();
    assert_eq!((got["value"].clone(), got["revision"].clone()), (json!(2), second["revision"].clone()));
}

#[tokio::test]
async fn a_plugin_reads_only_its_own_storage() {
    let r = rig(&["mine", "theirs"]);
    let (mine, theirs) = (r.host("mine", &r.p1), r.host("theirs", &r.p1));
    let set = json!({ "store": store_of(&r.p1), "key": "k", "value": "secret plan" });
    r.call(&mine, "host.storage.set", set).await.unwrap();
    let get = json!({ "store": store_of(&r.p1), "key": "k" });
    assert_eq!(r.call(&theirs, "host.storage.get", get.clone()).await.unwrap(), json!({}));
    let list = r.call(&theirs, "host.storage.list", json!({ "store": store_of(&r.p1) })).await.unwrap();
    assert_eq!(list["keys"], json!([]));
    // A project's backend never names another project.
    let other = json!({ "store": store_of(&r.p2), "key": "k" });
    assert_eq!(code(r.call(&mine, "host.storage.get", other).await).0, ErrorCode::Refused);
    assert_eq!(r.call(&mine, "host.storage.get", get).await.unwrap()["value"], "secret plan");
}

#[tokio::test]
async fn app_storage_reaches_every_project_host() {
    let r = rig(&["shared"]);
    let app = json!({ "scope": "app" });
    r.call(&r.host("shared", &r.p1), "host.storage.set", json!({ "store": app, "key": "k", "value": [1] }))
        .await
        .unwrap();
    let got = r.call(&r.host("shared", &r.p2), "host.storage.get", json!({ "store": app, "key": "k" })).await.unwrap();
    assert_eq!(got["value"], json!([1]));
    // A project's own store is not shared.
    let own = json!({ "store": { "scope": "project" }, "key": "k", "value": "p1 only" });
    r.call(&r.host("shared", &r.p1), "host.storage.set", own).await.unwrap();
    let there = json!({ "store": { "scope": "project" }, "key": "k" });
    assert_eq!(r.call(&r.host("shared", &r.p2), "host.storage.get", there).await.unwrap(), json!({}));
}

#[tokio::test]
async fn storage_caps_refuse_through_the_call() {
    let r = rig(&["caps"]);
    let big = "x".repeat(1024 * 1024);
    let set = json!({ "store": { "scope": "app" }, "key": "k", "value": big });
    assert_eq!(code(r.call(&r.host("caps", &r.p1), "host.storage.set", set).await).0, ErrorCode::Limited);
    let bad = json!({ "store": { "scope": "app" }, "key": "", "value": 1 });
    assert_eq!(code(r.call(&r.host("caps", &r.p1), "host.storage.set", bad).await).0, ErrorCode::BadParams);
}

#[tokio::test]
async fn a_storage_watch_starts_with_the_keys_and_never_sends_values() {
    let r = rig(&["watch"]);
    let host = r.host("watch", &r.p1);
    let app = json!({ "scope": "app" });
    r.call(&host, "host.storage.set", json!({ "store": app, "key": "a/1", "value": "v1" })).await.unwrap();
    r.call(&host, "host.storage.set", json!({ "store": app, "key": "b", "value": "v2" })).await.unwrap();
    let sub = r.call(&host, "host.storage.watch", json!({ "store": app, "prefix": "a/" })).await.unwrap();
    let sub = SubId(u32::try_from(sub["sub"].as_u64().unwrap()).unwrap());
    r.call(&host, "host.storage.set", json!({ "store": app, "key": "a/2", "value": "v3" })).await.unwrap();
    r.call(&host, "host.storage.set", json!({ "store": app, "key": "b", "value": "v4" })).await.unwrap();
    r.call(&host, "host.storage.delete", json!({ "store": app, "key": "a/1" })).await.unwrap();
    let mut seen = Vec::new();
    for _ in 0..200 {
        seen = r.hosts.signals(sub);
        if seen.len() >= 3 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(seen.len(), 3, "{seen:?}");
    assert_eq!(seen[0]["snapshot"].as_array().unwrap().len(), 1);
    assert_eq!(seen[0]["snapshot"][0]["key"], "a/1");
    assert_eq!(seen[1]["change"]["key"], "a/2");
    assert_eq!(seen[2]["change"], json!({ "key": "a/1" }), "a delete has no revision");
    assert!(!seen.iter().any(|s| s.to_string().contains("v3")), "never a value");
    assert!(r.hosts.subs.remove(sub), "the watch ends with its subscription");
}

#[tokio::test]
async fn no_call_reads_the_oauth_namespace() {
    use crate::plugins::ports::SecretKey;
    let r = rig(&["ns"]);
    let host = r.host("ns", &r.p1);
    let plugin = PluginId("dev.t.ns".into());
    for (name, scope) in [("oauth:grant", None), ("oauth:grant", Some(r.p1.clone())), ("setting:token", None)] {
        r.state
            .plugins
            .secrets
            .set(&SecretKey { plugin: plugin.clone(), project: scope, name: name.into() }, "kept")
            .unwrap();
    }
    for key in ["grant", "oauth:grant", "token", "setting:token", "../oauth:grant"] {
        let got = r.call(&host, "host.secrets.get", json!({ "key": key })).await.unwrap();
        assert_eq!(got, json!({}), "{key}");
    }
    r.call(&host, "host.secrets.set", json!({ "key": "oauth:grant", "value": "mine" })).await.unwrap();
    let key = SecretKey { plugin, project: Some(r.p1.clone()), name: "oauth:grant".into() };
    assert_eq!(r.state.plugins.secrets.get(&key).unwrap().as_deref(), Some("kept"), "the sign-in is untouched");
    let back = r.call(&host, "host.secrets.get", json!({ "key": "oauth:grant" })).await.unwrap();
    assert_eq!(back["value"], "mine", "its own secret of that name");
}

#[tokio::test]
async fn a_locked_store_answers_unavailable() {
    let r = rig_with(&["locked"], true, None);
    let host = r.host("locked", &r.p1);
    for (method, params) in [
        ("host.secrets.get", json!({ "key": "k" })),
        ("host.secrets.set", json!({ "key": "k", "value": "v" })),
        ("host.secrets.delete", json!({ "key": "k" })),
    ] {
        let e = r.call(&host, method, params).await.unwrap_err();
        assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Unavailable, Some("locked")), "{method}");
    }
    let list = r.call(&crate::state::owner(), "plugin.list", json!({})).await.unwrap();
    assert_eq!(list["secrets"], json!({ "backend": "keyfile", "state": "locked", "why": "missing" }));
}

#[tokio::test]
async fn a_secret_field_is_never_in_get() {
    let r = rig(&["sec"]);
    let owner = crate::state::owner();
    let set = json!({ "plugin": "dev.t.sec", "key": "token", "value": "tok-123" });
    r.call(&owner, "plugin.settings.set", set).await.unwrap();
    let host = r.host("sec", &r.p1);
    let values = r.call(&host, "host.settings.get", json!({})).await.unwrap();
    assert!(!values.to_string().contains("tok-123") && values["values"].get("token").is_none(), "{values}");
    let fields = r.call(&owner, "plugin.settings.get", json!({ "plugin": "dev.t.sec" })).await.unwrap();
    assert!(!fields.to_string().contains("tok-123"), "{fields}");
    let token = fields["fields"].as_array().unwrap().iter().find(|f| f["key"] == "token").unwrap().clone();
    assert_eq!(token["set"], true);
    let secret = r.call(&host, "host.settings.secret", json!({ "key": "token" })).await.unwrap();
    assert_eq!(secret["value"], "tok-123");
    let not = r.call(&host, "host.settings.secret", json!({ "key": "name" })).await;
    assert_eq!(code(not).0, ErrorCode::BadParams, "only a secret field");
}

#[tokio::test]
async fn a_project_value_overrides_the_app_value() {
    let r = rig(&["over"]);
    let owner = crate::state::owner();
    let host = r.host("over", &r.p1);
    assert_eq!(r.call(&host, "host.settings.get", json!({})).await.unwrap()["values"]["model"], "small", "the default");
    let all = json!({ "plugin": "dev.t.over", "key": "model", "value": "large" });
    r.call(&owner, "plugin.settings.set", all).await.unwrap();
    let mine = json!({ "plugin": "dev.t.over", "project": r.p1.0, "key": "model", "value": "tiny" });
    r.call(&owner, "plugin.settings.set", mine).await.unwrap();
    assert_eq!(r.call(&host, "host.settings.get", json!({})).await.unwrap()["values"]["model"], "tiny");
    let other = r.host("over", &r.p2);
    assert_eq!(r.call(&other, "host.settings.get", json!({})).await.unwrap()["values"]["model"], "large");
    let not = json!({ "plugin": "dev.t.over", "project": r.p1.0, "key": "name", "value": "n" });
    assert_eq!(code(r.call(&owner, "plugin.settings.set", not).await).0, ErrorCode::BadParams, "not per project");
}

#[tokio::test]
async fn a_granting_setting_is_saved_only_through_grant() {
    let r = rig(&["grant"]);
    let owner = crate::state::owner();
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().canonicalize().unwrap().to_str().unwrap().to_string();
    let set = json!({ "plugin": "dev.t.grant", "key": "notes", "value": path });
    assert_eq!(code(r.call(&owner, "plugin.settings.set", set).await).0, ErrorCode::BadParams);
    let preview = json!({ "plugin": "dev.t.grant", "key": "notes", "value": path, "preview": true });
    let words = r.call(&owner, "plugin.settings.grant", preview).await.unwrap();
    assert!(words["permission"]["text"].to_string().contains(&path), "{words}");
    let plugin = PluginId("dev.t.grant".into());
    use crate::plugins::ports::Registry as _;
    assert!(r.plugins.setting_root(&plugin, Some(&r.p1), "notes").is_none(), "a preview saves nothing");
    let save = json!({ "plugin": "dev.t.grant", "key": "notes", "value": path });
    r.call(&owner, "plugin.settings.grant", save).await.unwrap();
    assert_eq!(r.plugins.setting_root(&plugin, Some(&r.p1), "notes").unwrap().path.to_str(), Some(path.as_str()));
}

#[tokio::test]
async fn saving_a_host_restarts_the_host() {
    let r = rig(&["host"]);
    let owner = crate::state::owner();
    let save = json!({ "plugin": "dev.t.host", "key": "server", "value": "build.example.com" });
    r.call(&owner, "plugin.settings.grant", save).await.unwrap();
    tokio::task::yield_now().await;
    assert_eq!(*r.hosts.restarts.lock().unwrap(), [(PluginId("dev.t.host".into()), None)]);
    let clear = json!({ "plugin": "dev.t.host", "key": "server", "value": null });
    r.call(&owner, "plugin.settings.grant", clear).await.unwrap();
    assert_eq!(r.hosts.restarts.lock().unwrap().len(), 2, "taking a host away restarts it too");
}

/// Every grant reaches Deno's flags only at a start: a saved folder restarts the backends it serves at once.
#[tokio::test]
async fn a_granted_folder_restarts_the_backends() {
    let r = rig(&["fold"]);
    let folder = tempfile::tempdir().unwrap();
    let save = json!({ "plugin": "dev.t.fold", "key": "notes", "value": folder.path().to_str().unwrap() });
    r.call(&crate::state::owner(), "plugin.settings.grant", save).await.unwrap();
    assert_eq!(*r.hosts.restarts.lock().unwrap(), [(PluginId("dev.t.fold".into()), None)]);
    let preview = json!({ "plugin": "dev.t.fold", "key": "notes", "value": "/tmp", "preview": true });
    r.call(&crate::state::owner(), "plugin.settings.grant", preview).await.unwrap();
    assert_eq!(r.hosts.restarts.lock().unwrap().len(), 1, "a preview restarts nothing");
}

#[tokio::test]
async fn an_agent_setting_a_folder_grants_nothing() {
    let r = rig(&["agent"]);
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().to_str().unwrap().to_string();
    let save = json!({ "plugin": "dev.t.agent", "key": "notes", "value": path });
    for who in [Identity::Agent { terminal: agentloft_protocol::TerminalId(1) }, r.host("agent", &r.p1)] {
        assert_eq!(code(r.call(&who, "plugin.settings.grant", save.clone()).await).0, ErrorCode::Refused, "{who:?}");
    }
    use crate::plugins::ports::Registry as _;
    assert!(r.plugins.setting_root(&PluginId("dev.t.agent".into()), Some(&r.p1), "notes").is_none());
}

#[tokio::test]
async fn a_settings_watch_sends_the_values_again_on_a_change() {
    let r = rig(&["sw"]);
    let host = r.host("sw", &r.p1);
    let sub = r.call(&host, "host.settings.watch", json!({})).await.unwrap();
    let sub = SubId(u32::try_from(sub["sub"].as_u64().unwrap()).unwrap());
    let set = json!({ "plugin": "dev.t.sw", "key": "name", "value": "Ada" });
    r.call(&crate::state::owner(), "plugin.settings.set", set).await.unwrap();
    let mut seen = Vec::new();
    for _ in 0..200 {
        seen = r.hosts.signals(sub);
        if seen.len() >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(seen.len(), 2, "{seen:?}");
    assert_eq!(seen[0]["snapshot"]["model"], "small");
    assert_eq!(seen[1]["snapshot"]["name"], "Ada");
}

/// A key typed after the address: the backend hears of it at once, and the news holds nothing of it.
#[tokio::test]
async fn a_settings_watch_hears_of_a_saved_secret_and_not_what_it_is() {
    let r = rig(&["sws"]);
    let host = r.host("sws", &r.p1);
    let sub = r.call(&host, "host.settings.watch", json!({})).await.unwrap();
    let sub = SubId(u32::try_from(sub["sub"].as_u64().unwrap()).unwrap());
    for (value, signals) in [(json!("hunter2"), 2), (json!(null), 3)] {
        let set = json!({ "plugin": "dev.t.sws", "key": "token", "value": value });
        r.call(&crate::state::owner(), "plugin.settings.set", set).await.unwrap();
        for _ in 0..200 {
            if r.hosts.signals(sub).len() >= signals {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let seen = r.hosts.signals(sub);
        assert_eq!(seen.len(), signals, "{seen:?}");
        assert!(!format!("{seen:?}").contains("hunter2"));
    }
}

#[tokio::test]
async fn notify_is_capped_and_its_text_cleaned() {
    let r = rig(&["notify"]);
    let host = r.host("notify", &r.p1);
    for _ in 0..super::super::notify::PER_MINUTE {
        r.call(&host, "host.notify", json!({ "text": "done\u{202E}" })).await.unwrap();
    }
    let e = r.call(&host, "host.notify", json!({ "text": "one more" })).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Limited);
    let empty = r.call(&r.host("notify", &r.p2), "host.notify", json!({ "text": "\u{200B}" })).await;
    assert_eq!(code(empty).0, ErrorCode::BadParams);
}

/// A plugin's secret writes are paced: past the minute's writes it is told to wait, and another plugin is not.
#[tokio::test]
async fn secret_writes_are_paced_per_plugin() {
    // Its own plugins: the pace is one for the whole process.
    let r = rig(&["pace", "calm"]);
    let host = r.host("pace", &r.p1);
    let mut limited = None;
    for i in 0..=super::super::secrets::WRITES_PER_MINUTE {
        if let Err(e) = r.call(&host, "host.secrets.set", json!({ "key": format!("k{}", i % 3), "value": "v" })).await {
            limited = Some((i, e));
            break;
        }
    }
    let (at, e) = limited.expect("paced");
    assert_eq!((at, e.code), (super::super::secrets::WRITES_PER_MINUTE, ErrorCode::Limited));
    assert!(e.retry_ms.is_some());
    r.call(&r.host("calm", &r.p1), "host.secrets.set", json!({ "key": "k", "value": "v" })).await.unwrap();
}

/// A notice for one window (`client`) goes to that window only; one for a window that is gone goes nowhere.
#[tokio::test]
async fn a_notice_for_one_window_goes_to_it_only() {
    use crate::router::ConnectionId;
    // Its own plugin: the six-a-minute gate is one for the whole process.
    let r = rig(&["notice"]);
    let host = r.host("notice", &r.p1);
    let window = |id: u32| {
        let o = crate::outbox::Outbox::new(owner_id(), r.state.clone(), Default::default());
        r.fanout.add_connection(ConnectionId(id), owner_id(), o.clone());
        o
    };
    let (one, two) = (window(1), window(2));
    let notices = |o: &crate::outbox::Outbox| o.queued_text().iter().filter(|t| t.contains("notice.show")).count();
    r.call(&host, "host.notify", json!({ "text": "here", "client": 1 })).await.unwrap();
    assert_eq!((notices(&one), notices(&two)), (1, 0), "only in that window");
    r.call(&host, "host.notify", json!({ "text": "gone", "client": 9 })).await.unwrap();
    assert_eq!((notices(&one), notices(&two)), (1, 0), "a window that is gone gets nothing, and no other does");
    r.call(&host, "host.notify", json!({ "text": "all" })).await.unwrap();
    assert_eq!((notices(&one), notices(&two)), (2, 1), "no client: every window");
}

/// A notice for one project names it, so a client shows it only in that project's windows.
#[tokio::test]
async fn a_notice_for_a_project_names_it() {
    use crate::router::ConnectionId;
    let r = rig(&["noticep"]);
    let host = r.host("noticep", &r.p1);
    let o = crate::outbox::Outbox::new(owner_id(), r.state.clone(), Default::default());
    r.fanout.add_connection(ConnectionId(1), owner_id(), o.clone());
    r.call(&host, "host.notify", json!({ "text": "here", "project": r.p1.0 })).await.unwrap();
    r.call(&host, "host.notify", json!({ "text": "app" })).await.unwrap();
    let shown: Vec<serde_json::Value> = o
        .queued_text()
        .iter()
        .filter(|t| t.contains("notice.show"))
        .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap()["data"].clone())
        .collect();
    assert_eq!(shown.len(), 2, "{shown:?}");
    assert_eq!(shown[0]["project"], json!(r.p1.0), "{shown:?}");
    assert!(shown[1].get("project").is_none(), "no project: none named: {shown:?}");
}

fn owner_id() -> Identity {
    crate::state::owner()
}

#[tokio::test]
async fn a_window_grants_only_with_its_approval() {
    let r = rig(&["win"]);
    let window = r.caller(&crate::state::owner()).by_ticket();
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().canonicalize().unwrap().to_str().unwrap().to_string();
    let save =
        |approval: Option<&str>| json!({ "plugin": "dev.t.win", "key": "notes", "value": path, "approval": approval });
    let mint = |value: &str| {
        let what = agentloft_protocol::Approve::SettingsGrant {
            plugin: PluginId("dev.t.win".into()),
            project: None,
            key: "notes".into(),
            value: json!(value),
        };
        let now = crate::ports::Clock::now(r.state.clock.as_ref()).0;
        r.links.approvals.mint(what, now).unwrap().0.text().to_string()
    };
    assert_eq!(code(r.call_by(&window, "plugin.settings.grant", save(None)).await).0, ErrorCode::Refused);
    let other = mint("/somewhere/else");
    assert_eq!(code(r.call_by(&window, "plugin.settings.grant", save(Some(&other))).await).0, ErrorCode::Refused);
    let preview = json!({ "plugin": "dev.t.win", "key": "notes", "value": path, "preview": true });
    assert!(r.call_by(&window, "plugin.settings.grant", preview).await.is_ok(), "words need no approval");
    let right = mint(&path);
    r.call_by(&window, "plugin.settings.grant", save(Some(&right))).await.unwrap();
    assert_eq!(
        code(r.call_by(&window, "plugin.settings.grant", save(Some(&right))).await).0,
        ErrorCode::Refused,
        "spent"
    );
    let guests = json!({ "plugin": "dev.t.win", "project": r.p1.0, "guests": true });
    assert_eq!(code(r.call_by(&window, "plugin.visibility", guests).await).0, ErrorCode::Refused);
}
