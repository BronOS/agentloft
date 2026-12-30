//! The reach handlers through the router, as a backend's link calls them: the grant check, a guest's cause, the
//! fence, the caps, streams, the watch, blobs, a fetch and an outside read, over a fake state whose registry grants
//! folders in a temporary directory.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use agentloft_protocol::{
    CallFrom, CallId, FromPrincipal, PluginId, PluginScope, ProjectId, ProtocolRight, StreamId, SubId,
};
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;

use super::*;
use crate::access::Rights;
use crate::outbox::{Limits, Outbox};
use crate::plugins::fake::{NotBuilt, RecordingHosts};
use crate::plugins::ports::{ByteSink, ByteSource, Granted, HoldGuard, HoldKind, Hosts, Registry, Streams, Subs};
use crate::router::{Answer, Ask, Caller, ConnectionId};

#[test]
fn base64_round_trips() {
    for (raw, text) in [
        (&b""[..], ""),
        (b"f", "Zg=="),
        (b"fo", "Zm8="),
        (b"foo", "Zm9v"),
        (b"foob", "Zm9vYg=="),
        (&[0xfb, 0xff][..], "+/8="),
    ] {
        assert_eq!(b64::encode(raw), text);
        assert_eq!(b64::decode(text).unwrap(), raw);
    }
    for bad in ["Zg=", "Zg=a", "Z===", "Zm9v====", "Zm 9", "Zg==Zg=="] {
        assert!(b64::decode(bad).is_err(), "{bad}");
    }
}

/// The registry's part the reach handlers read: folders granted per project and per setting.
#[derive(Default)]
pub(crate) struct Folders {
    pub project: Mutex<HashMap<String, Granted>>,
    pub settings: Mutex<HashMap<String, Granted>>,
    pub records: Mutex<HashMap<String, Arc<crate::plugins::record::PluginRecord>>>,
    /// Hosts an owner saved in the plugin's `$setting:` host fields.
    pub saved_hosts: Mutex<Vec<String>>,
}

impl Registry for Folders {
    fn record(&self, id: &PluginId) -> Option<Arc<crate::plugins::record::PluginRecord>> {
        self.records.lock().unwrap().get(&id.0).cloned()
    }
    fn on_in(&self, p: &ProjectId) -> Vec<PluginId> {
        NotBuilt.on_in(p)
    }
    fn package_dir(&self, id: &PluginId) -> Option<PathBuf> {
        NotBuilt.package_dir(id)
    }
    fn data_dir(&self, id: &PluginId, p: Option<&ProjectId>) -> Option<PathBuf> {
        NotBuilt.data_dir(id, p)
    }
    fn setting_root(&self, _: &PluginId, _: Option<&ProjectId>, key: &str) -> Option<Granted> {
        self.settings.lock().unwrap().get(key).cloned()
    }
    fn project_root(&self, _: &PluginId, project: &ProjectId) -> Option<Granted> {
        self.project.lock().unwrap().get(&project.0).cloned()
    }
    fn provider(&self, p: &ProjectId, s: &str) -> Option<PluginId> {
        NotBuilt.provider(p, s)
    }
    fn command(&self, name: &str) -> Option<PluginId> {
        NotBuilt.command(name)
    }
    fn reload_linked(&self, id: &PluginId) -> Result<crate::plugins::ports::Reloaded, WireError> {
        NotBuilt.reload_linked(id)
    }
    fn changes(&self) -> tokio::sync::watch::Receiver<u64> {
        Registry::changes(&NotBuilt)
    }
    fn net_hosts(&self, id: &PluginId, _: Option<&ProjectId>) -> Vec<String> {
        let net = self.record(id).map(|r| r.manifest.capabilities.net.clone()).unwrap_or_default();
        let mut hosts = crate::plugins::ports::literal_hosts(&net);
        if net.iter().any(|h| h.starts_with("$setting:")) {
            hosts.extend(self.saved_hosts.lock().unwrap().iter().cloned());
        }
        hosts
    }
}

/// Streams in memory: what the backend "wrote" is given by id; what the daemon sends is read back by id.
#[derive(Default)]
pub(crate) struct MemStreams {
    pub incoming: Mutex<HashMap<u32, Vec<u8>>>,
    /// Streams the test writes (or never does) as the call runs.
    pub live: Mutex<HashMap<u32, tokio::io::DuplexStream>>,
    pub sent: Mutex<HashMap<u32, tokio::io::DuplexStream>>,
    last: Mutex<u32>,
}

impl MemStreams {
    pub async fn read_sent(&self, id: StreamId) -> Vec<u8> {
        let mut far = self.sent.lock().unwrap().remove(&id.0).expect("a stream the daemon sent");
        let mut out = Vec::new();
        far.read_to_end(&mut out).await.unwrap();
        out
    }
}

impl Streams for MemStreams {
    fn send(&self, _: &HostKey) -> Result<(StreamId, ByteSink), WireError> {
        let mut last = self.last.lock().unwrap();
        *last += 1;
        let (near, far) = tokio::io::duplex(64 * 1024);
        self.sent.lock().unwrap().insert(*last, far);
        Ok((StreamId(*last), Box::pin(near)))
    }
    fn receive(&self, _: &HostKey, id: StreamId) -> Result<ByteSource, WireError> {
        if let Some(live) = self.live.lock().unwrap().remove(&id.0) {
            return Ok(Box::pin(live));
        }
        let bytes = self
            .incoming
            .lock()
            .unwrap()
            .remove(&id.0)
            .ok_or_else(|| WireError::new(ErrorCode::BadParams, "no stream"))?;
        Ok(Box::pin(std::io::Cursor::new(bytes)))
    }
}

/// A running backend: calls recorded, and its subscriptions.
#[derive(Default)]
pub(crate) struct RunningHosts {
    pub inner: RecordingHosts,
    pub subs: Arc<Subs>,
    pub holds: Mutex<u32>,
}

impl Hosts for RunningHosts {
    fn call(
        &self,
        key: HostKey,
        what: agentloft_protocol::CallPayload,
        from: Option<CallFrom>,
        deadline: std::time::Instant,
    ) -> BoxFuture<'static, Result<Value, WireError>> {
        self.inner.call(key, what, from, deadline)
    }
    fn click_of(&self, key: &HostKey, call: CallId) -> Option<Arc<crate::plugins::click::Click>> {
        self.inner.click_of(key, call)
    }
    fn notify(&self, key: &HostKey, what: agentloft_protocol::CallPayload, from: Option<CallFrom>) {
        self.inner.notify(key, what, from)
    }
    fn signal(&self, key: &HostKey, sub: SubId, data: Value) {
        self.inner.signal(key, sub, data)
    }
    fn pending(&self, key: &HostKey, call: CallId) -> Option<CallFrom> {
        self.inner.pending(key, call)
    }
    fn hold(&self, key: &HostKey, kind: HoldKind) -> Result<HoldGuard, WireError> {
        *self.holds.lock().unwrap() += 1;
        self.inner.hold(key, kind)
    }
    fn status(&self, p: &PluginId) -> Vec<agentloft_protocol::HostStatus> {
        self.inner.status(p)
    }
    fn changes(&self) -> tokio::sync::broadcast::Receiver<agentloft_protocol::HostChangedData> {
        self.inner.changes()
    }
    fn stop(&self, p: &PluginId, at: Option<&ProjectId>, r: agentloft_protocol::StopReason) -> BoxFuture<'static, ()> {
        self.inner.stop(p, at, r)
    }
    fn restart(&self, p: &PluginId, r: agentloft_protocol::StopReason) -> BoxFuture<'static, ()> {
        self.inner.restart(p, r)
    }
    fn stop_all(&self, by: std::time::Instant) -> BoxFuture<'static, ()> {
        self.inner.stop_all(by)
    }
    fn subs(&self, _: &HostKey) -> Option<Arc<Subs>> {
        Some(self.subs.clone())
    }
}

pub(crate) struct Rig {
    pub state: Arc<State>,
    pub router: Router<State>,
    pub dir: tempfile::TempDir,
    pub folders: Arc<Folders>,
    pub plugin: &'static str,
    pub streams: Arc<MemStreams>,
    pub hosts: Arc<RunningHosts>,
    pub fanout: Arc<crate::ports::fake::RecordingFanout>,
}

pub(crate) fn rights() -> Rights {
    Rights {
        protocol: [ProtocolRight::FilesOutside].into(),
        files_read: true,
        files_write: true,
        net_public: true,
        net_server: true,
        oauth: true,
        ..Rights::default()
    }
}

/// Plugin `a`, a project plugin on in `p1`, granted `<dir>/project` for writing (with `.git/` let through only if
/// `also` says so) and the setting `notes` = `<dir>/notes` for reading.
pub(crate) fn rig_with(knobs: crate::plugins::knobs::Knobs, rights: Rights) -> Rig {
    rig_full(knobs, rights, |_| {})
}

pub(crate) fn rig_full(
    knobs: crate::plugins::knobs::Knobs,
    rights: Rights,
    more: impl FnOnce(&mut crate::plugins::Hub) + Send + 'static,
) -> Rig {
    rig_as("a", knobs, rights, more)
}

/// As [`rig_full`], the backend being `plugin` in `p1`: a test that fills the process's per-backend counters runs
/// as its own backend, so no other test meets them.
pub(crate) fn rig_as(
    plugin: &'static str,
    knobs: crate::plugins::knobs::Knobs,
    rights: Rights,
    more: impl FnOnce(&mut crate::plugins::Hub) + Send + 'static,
) -> Rig {
    rig_in(plugin, PluginScope::Project, knobs, rights, more)
}

/// As [`rig_as`], the plugin's scope chosen (an app plugin is on in `p1` only).
pub(crate) fn rig_in(
    plugin: &'static str,
    scope: PluginScope,
    knobs: crate::plugins::knobs::Knobs,
    rights: Rights,
    more: impl FnOnce(&mut crate::plugins::Hub) + Send + 'static,
) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("project")).unwrap();
    std::fs::create_dir_all(dir.path().join("notes")).unwrap();
    std::fs::create_dir_all(dir.path().join("data")).unwrap();
    let folders = Arc::new(Folders::default());
    let real = |p: &str| std::fs::canonicalize(dir.path().join(p)).unwrap();
    folders.project.lock().unwrap().insert("p1".into(), Granted { path: real("project"), write: true, also: vec![] });
    folders
        .settings
        .lock()
        .unwrap()
        .insert("notes".into(), Granted { path: real("notes"), write: false, also: vec![] });
    let record = crate::plugins::record::test_record(plugin, scope, &["p1"], rights);
    folders.records.lock().unwrap().insert(plugin.into(), Arc::new(record.clone()));
    let streams = Arc::new(MemStreams::default());
    let hosts = Arc::new(RunningHosts::default());
    let data = real("data");
    let (f2, s2, h2) = (folders.clone(), streams.clone(), hosts.clone());
    let fake = crate::state::fake_with(&["p1", "p2"], crate::terminal::fake::FakeScript::default(), move |ports, _| {
        ports.plugins.registry = f2;
        ports.plugins.streams = s2;
        ports.plugins.hosts = h2;
        ports.plugins.fence = crate::plugins::fence::port(data.clone());
        ports.plugins.blobs = Arc::new(
            crate::plugins::blobs::BlobStore::open(&data.join("blobs"), Arc::new(crate::ports::SystemClock)).unwrap(),
        );
        ports.plugins.knobs = Arc::new(knobs);
        more(&mut ports.plugins);
    });
    use crate::plugins::ports::PluginRecords as _;
    fake.mem.set_plugin(Arc::new(record));
    let mut router = Router::default();
    super::super::register(&mut router);
    Rig { state: fake.state, router, dir, folders, streams, hosts, plugin, fanout: fake.fanout }
}

pub(crate) fn rig() -> Rig {
    rig_with(Default::default(), rights())
}

impl Rig {
    pub fn caller(&self) -> Caller {
        let who = crate::state::plugin(self.plugin, Some("p1"));
        Caller::new(who.clone(), ConnectionId(7), Outbox::new(who, self.state.clone(), Limits::default()))
    }

    pub fn key(&self) -> HostKey {
        HostKey { plugin: PluginId(self.plugin.into()), project: Some(ProjectId("p1".into())) }
    }

    /// A call as the backend makes it, for its own work or for a pending call's cause.
    pub async fn call_for(&self, method: &str, params: Value, cause: Option<u32>) -> Result<Value, WireError> {
        let ask = Ask { cause, timeout_ms: None };
        match self.router.handle(&self.state, &self.caller(), method, params, ask).answer {
            Answer::Now(r) => r,
            Answer::Later { future, .. } => future.await.0,
        }
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, WireError> {
        self.call_for(method, params, None).await
    }

    /// A call as the plugin's app backend makes it (no project of its own).
    pub async fn call_app(&self, method: &str, params: Value) -> Result<Value, WireError> {
        let who = crate::state::plugin(self.plugin, None);
        let caller = Caller::new(who.clone(), ConnectionId(8), Outbox::new(who, self.state.clone(), Limits::default()));
        let ask = Ask { cause: None, timeout_ms: None };
        match self.router.handle(&self.state, &caller, method, params, ask).answer {
            Answer::Now(r) => r,
            Answer::Later { future, .. } => future.await.0,
        }
    }

    /// A call with its own deadline, `ms` from now.
    pub async fn call_timed(&self, method: &str, params: Value, ms: u32) -> Result<Value, WireError> {
        let ask = Ask { cause: None, timeout_ms: Some(ms) };
        match self.router.handle(&self.state, &self.caller(), method, params, ask).answer {
            Answer::Now(r) => r,
            Answer::Later { future, .. } => future.await.0,
        }
    }

    pub fn path(&self, p: &str) -> PathBuf {
        self.dir.path().join(p)
    }
}

/// What a test waits for in the signals so far.
type Pred = Box<dyn Fn(&[Value]) -> bool>;

fn project() -> Value {
    json!({"kind": "project"})
}

fn code(r: Result<Value, WireError>) -> (ErrorCode, Option<String>) {
    let e = r.expect_err("refused");
    (e.code, e.reason)
}

#[tokio::test]
async fn files_through_the_grant() {
    let r = rig();
    let written = r
        .call("host.files.write", json!({"root": project(), "path": "docs/a.md", "bytes": b64::encode(b"hello")}))
        .await
        .unwrap();
    assert_eq!(std::fs::read(r.path("project/docs/a.md")).unwrap(), b"hello", "its folders made");
    let read = r.call("host.files.read", json!({"root": project(), "path": "docs/a.md"})).await.unwrap();
    assert_eq!(read["bytes"], b64::encode(b"hello"));
    assert_eq!(read["revision"], written["revision"]);
    let stat = r.call("host.files.stat", json!({"root": project(), "path": "docs/a.md"})).await.unwrap();
    assert_eq!((stat["stat"]["kind"].as_str(), stat["stat"]["size"].as_f64()), (Some("file"), Some(5.0)));
    let none = r.call("host.files.stat", json!({"root": project(), "path": "docs/nothing"})).await.unwrap();
    assert_eq!(none["stat"], Value::Null);
    let stale = r
        .call(
            "host.files.write",
            json!({"root": project(), "path": "docs/a.md", "bytes": "", "ifRevision": "000000000000000000000000"}),
        )
        .await;
    assert_eq!(code(stale), (ErrorCode::Failed, Some("stale".into())));
    let exclusive = r
        .call("host.files.write", json!({"root": project(), "path": "docs/a.md", "bytes": "", "ifRevision": null}))
        .await;
    assert_eq!(code(exclusive), (ErrorCode::Failed, Some("exists".into())));
    r.call("host.files.rename", json!({"root": project(), "from": "docs/a.md", "to": "docs/b.md"})).await.unwrap();
    let list = r.call("host.files.list", json!({"root": project(), "path": "docs"})).await.unwrap();
    assert_eq!(list["entries"][0]["name"], "b.md");
    r.call("host.files.remove", json!({"root": project(), "path": "docs/b.md"})).await.unwrap();
    assert!(!r.path("project/docs/b.md").exists());
}

#[tokio::test]
async fn a_guest_cause_cannot_write_or_sign_in() {
    let r = rig();
    std::fs::write(r.path("project/a.md"), "x").unwrap();
    let guest = CallFrom {
        principal: FromPrincipal::Guest { access: agentloft_protocol::GuestAccess::Read },
        client: Some(3),
        project: None,
        chain: vec![],
        guest: None,
        handed: None,
        agent: None,
    };
    r.hosts.inner.pend(r.key(), CallId(41), guest);
    let read = r.call_for("host.files.read", json!({"root": project(), "path": "a.md"}), Some(41)).await;
    assert!(read.is_ok(), "a guest's cause may read what the plugin may read: {read:?}");
    for (method, params) in [
        ("host.files.write", json!({"root": project(), "path": "a.md", "bytes": ""})),
        ("host.files.remove", json!({"root": project(), "path": "a.md"})),
        ("host.files.rename", json!({"root": project(), "from": "a.md", "to": "b.md"})),
        (
            "host.oauth.authorize",
            json!({"provider": {"authUrl": "https://a.example/", "tokenUrl": "https://a.example/t", "clientId": "c", "scopes": []}}),
        ),
    ] {
        assert_eq!(code(r.call_for(method, params, Some(41)).await).0, ErrorCode::Refused, "{method}");
    }
    assert_eq!(std::fs::read(r.path("project/a.md")).unwrap(), b"x", "nothing changed");
}

#[tokio::test]
async fn a_setting_without_a_grant_is_no_root() {
    let r = rig();
    let notes = json!({"kind": "setting", "key": "notes"});
    std::fs::write(r.path("notes/n.md"), "n").unwrap();
    assert!(r.call("host.files.read", json!({"root": notes, "path": "n.md"})).await.is_ok());
    let missing = r.call("host.files.read", json!({"root": {"kind": "setting", "key": "other"}, "path": "n.md"})).await;
    assert_eq!(code(missing), (ErrorCode::Refused, Some("noRoot".into())));
    let read_only = r.call("host.files.write", json!({"root": notes, "path": "n.md", "bytes": ""})).await;
    assert_eq!(code(read_only), (ErrorCode::Refused, Some("readOnly".into())), "a folder granted for reading");
    let other_project =
        r.call("host.files.read", json!({"root": {"kind": "project", "project": "p2"}, "path": "x"})).await;
    assert_eq!(code(other_project).0, ErrorCode::Refused, "a project it is not on in");
}

/// A window of the owner's, reached by the effects and the question about the Trash, and a call it caused.
struct Window {
    r: Rig,
    /// Where its Trash is.
    bin: tempfile::TempDir,
    outbox: Outbox,
    clock: Arc<crate::ports::fake::FixedClock>,
}

const CAUSE: Option<u32> = Some(41);

fn window(also: &[ProtocolRight]) -> Window {
    use crate::plugins::{effects::Limiter, trash};
    let fanout = Arc::new(crate::ports::fake::RecordingFanout::default());
    let clock = Arc::new(crate::ports::fake::FixedClock(Mutex::new(crate::ports::Time(1_000_000))));
    let effects = Arc::new(Limiter::new(fanout.clone(), clock.clone()));
    let mut rights = rights();
    rights.protocol.insert(ProtocolRight::FilesOpen);
    rights.protocol.extend(also.iter().copied());
    let bin = tempfile::tempdir().unwrap();
    let home = bin.path().canonicalize().unwrap();
    let (f, e, c) = (fanout.clone(), effects.clone(), clock.clone());
    let r = rig_full(Default::default(), rights, move |hub| {
        hub.effects = e;
        hub.clock = c;
        hub.trash = trash::Trash::new(trash::Bin::Desktop(home), f);
    });
    let who = crate::state::owner();
    let outbox = Outbox::new(who.clone(), r.state.clone(), Limits::default());
    fanout.add_connection(ConnectionId(1), who, outbox.clone());
    let owner = CallFrom {
        principal: FromPrincipal::Owner,
        client: Some(1),
        project: Some(ProjectId("p1".into())),
        chain: vec![],
        guest: None,
        handed: None,
        agent: None,
    };
    r.hosts.inner.pend(r.key(), CallId(41), owner);
    Window { r, bin, outbox, clock }
}

impl Window {
    /// The person clicks, and the call that their click made is the pending one.
    fn click(&self) {
        let click = crate::plugins::click::Click::new(*self.clock.0.lock().unwrap());
        self.r.hosts.inner.clicks.lock().unwrap().insert(CallId(41), Arc::new(click));
    }

    /// What it was sent about `topic`, oldest first.
    fn heard(&self, topic: &str) -> Vec<Value> {
        let all = self.outbox.queued_text().into_iter().map(|t| serde_json::from_str::<Value>(&t).unwrap());
        all.filter(|m| m["topic"] == topic).map(|m| m["data"].clone()).collect()
    }

    fn trash<'a>(&'a self, path: &str) -> impl Future<Output = Result<Value, WireError>> + 'a {
        let params = json!({"root": project(), "path": path, "client": 1});
        async move { self.r.call_for("host.files.trash", params, CAUSE).await }
    }

    /// Waits for the `n`th question and answers it.
    async fn answer(&self, n: usize, yes: bool) -> Value {
        for _ in 0..500 {
            if let Some(asked) = self.heard("trash.ask").get(n - 1).cloned() {
                let ask = u32::try_from(asked["ask"].as_u64().unwrap()).unwrap();
                self.r.state.plugins.trash.asks.answer(ConnectionId(1), ask, yes).unwrap();
                return asked;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("no question {n}");
    }
}

/// The person's click, then their yes to core's question, and only then does it go.
#[tokio::test]
async fn a_file_goes_to_the_trash_after_the_persons_yes() {
    let w = window(&[]);
    let there = w.r.path("project/a.md");
    std::fs::write(&there, "x").unwrap();
    let refused = code(w.trash("a.md").await);
    assert_eq!(refused, (ErrorCode::Refused, Some("noGesture".into())), "nobody clicked");
    assert!(w.heard("trash.ask").is_empty());

    w.click();
    let (got, asked) = tokio::join!(w.trash("a.md"), async {
        let asked = w.answer(1, false).await;
        assert!(there.exists());
        asked
    });
    assert_eq!(got.unwrap(), json!({"trashed": false}));
    assert_eq!((&asked["plugin"], &asked["path"], &asked["kind"]), (&json!("a"), &json!("a.md"), &json!("file")));
    assert!(there.exists());
    assert_eq!(code(w.trash("a.md").await).1, Some("noGesture".into()), "one click, one question");

    w.click();
    let (got, _) = tokio::join!(w.trash("a.md"), w.answer(2, true));
    assert_eq!(got.unwrap(), json!({"trashed": true}));
    assert!(!there.exists());
    assert_eq!(std::fs::read(w.bin.path().join("Trash/files/a.md")).unwrap(), b"x");
    // The deny list, and nothing at all, without a question.
    std::fs::create_dir(w.r.path("project/.git")).unwrap();
    for (path, why) in [(".git", "denied"), ("none", "notFound"), ("../notes", "badPath")] {
        w.click();
        assert_eq!(code(w.trash(path).await).1.as_deref(), Some(why), "{path}");
    }
    assert_eq!(w.heard("trash.ask").len(), 2);
}

/// Two calls for one click: the first has the question, and its "no" leaves nothing for the other, which looked at its
/// file meanwhile. The other way round too: a question uses up the click that would have opened a file.
#[tokio::test]
async fn one_click_asks_one_question() {
    let w = window(&[]);
    for f in ["a.md", "b.md"] {
        std::fs::write(w.r.path(&format!("project/{f}")), "x").unwrap();
    }
    w.click();
    let (a, b, _) = tokio::join!(w.trash("a.md"), w.trash("b.md"), w.answer(1, false));
    let (a, b) = if a.is_ok() { (a, b) } else { (b, a) };
    assert_eq!(a.unwrap(), json!({"trashed": false}));
    let why = code(b).1;
    assert!(matches!(why.as_deref(), Some("busy" | "noGesture")), "{why:?}");
    for f in ["a.md", "b.md"] {
        assert_eq!(code(w.trash(f).await).1.as_deref(), Some("noGesture"), "{f}");
    }
    assert_eq!(w.heard("trash.ask").len(), 1);
    w.r.call_for("host.files.open", json!({"path": "a.md", "client": 1}), CAUSE).await.unwrap();
    assert_eq!(w.heard("client.effect")[0]["click"], false);
}

/// The path alone would not tell: a plugin may have more folders than the project.
#[tokio::test]
async fn the_question_says_in_which_folder() {
    let w = window(&[]);
    w.r.folders.settings.lock().unwrap().get_mut("notes").unwrap().write = true;
    for f in ["project/src", "notes/src"] {
        std::fs::create_dir(w.r.path(f)).unwrap();
    }
    let ask = |root: Value| w.r.call_for("host.files.trash", json!({"root": root, "path": "src", "client": 1}), CAUSE);
    w.click();
    let (_, asked) = tokio::join!(ask(json!({"kind": "project"})), w.answer(1, false));
    assert_eq!((&asked["project"], &asked["folder"]), (&json!("p1"), &Value::Null));
    w.click();
    let (_, asked) = tokio::join!(ask(json!({"kind": "setting", "key": "notes"})), w.answer(2, false));
    let notes = w.r.path("notes").canonicalize().unwrap();
    assert_eq!((&asked["project"], &asked["folder"]), (&Value::Null, &json!(notes)));
}

/// A click on the tree takes the keys from the editor, which saves then: that crosses the question, and the file goes with
/// the text just saved.
#[tokio::test]
async fn what_the_person_saved_while_they_were_asked_goes_too() {
    use crate::transfers::replaced::id_at;
    let w = window(&[]);
    let there = w.r.path("project/a.md");
    std::fs::write(&there, "x").unwrap();
    w.click();
    let (got, ()) = tokio::join!(w.trash("a.md"), async {
        while w.heard("trash.ask").is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let before = id_at(&there).unwrap();
        std::fs::write(w.r.path("project/new"), "typed").unwrap();
        std::fs::rename(w.r.path("project/new"), &there).unwrap();
        w.r.state.transfers.replaced.saved(before, id_at(&there).unwrap());
        w.answer(1, true).await;
    });
    assert_eq!(got.unwrap(), json!({"trashed": true}));
    assert_eq!(std::fs::read(w.bin.path().join("Trash/files/a.md")).unwrap(), b"typed");
}

/// While the question is open the grant may go, another thing may take the name, and the caller may give up.
#[tokio::test]
async fn what_changed_while_the_person_was_asked_stays() {
    let w = window(&[]);
    let there = w.r.path("project/a.md");
    std::fs::write(&there, "x").unwrap();
    w.click();
    let (got, ()) = tokio::join!(w.trash("a.md"), async {
        while w.heard("trash.ask").is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        std::fs::rename(&there, w.r.path("project/kept")).unwrap();
        std::fs::write(&there, "another").unwrap();
        w.answer(1, true).await;
    });
    assert_eq!(code(got).1.as_deref(), Some("stale"));
    w.click();
    let (got, ()) = tokio::join!(w.trash("a.md"), async {
        while w.heard("trash.ask").len() < 2 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        w.r.folders.project.lock().unwrap().clear();
        w.answer(2, true).await;
    });
    assert!(got.is_err());
    assert_eq!(std::fs::read(&there).unwrap(), b"another");

    let w = window(&[]);
    std::fs::write(w.r.path("project/a.md"), "x").unwrap();
    w.click();
    let asked = async {
        while w.heard("trash.ask").is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    };
    tokio::select! { _ = w.trash("a.md") => panic!("answered"), () = asked => {} }
    assert_eq!(w.heard("trash.askEnded").len(), 1, "the dialog goes with the call");
    assert!(w.r.state.plugins.trash.asks.answer(ConnectionId(1), 1, true).is_err());
}

/// The window is told what to open, one file for one click, and only a window of the owner's own act.
#[tokio::test]
async fn a_click_opens_one_file() {
    let w = window(&[]);
    let open = |params: Value, cause| w.r.call_for("host.files.open", params, cause);
    w.click();
    for path in ["src/a.md", "src/b.md"] {
        open(json!({"path": path, "client": 1, "line": 3, "keep": true}), CAUSE).await.unwrap();
    }
    let effects = w.heard("client.effect");
    assert_eq!(
        effects.iter().map(|e| (&e["effect"], &e["click"])).collect::<Vec<_>>(),
        [
            (&json!({"kind": "openFile", "project": "p1", "path": "src/a.md", "line": 3, "keep": true}), &json!(true)),
            (&json!({"kind": "openFile", "project": "p1", "path": "src/b.md", "line": 3, "keep": true}), &json!(false)),
        ],
        "the second one asks"
    );
    for path in ["../b.md", "/etc/passwd", "a\u{0}"] {
        assert_eq!(
            open(json!({"path": path, "client": 1}), CAUSE).await.unwrap_err().code,
            ErrorCode::BadParams,
            "{path}"
        );
    }
    assert!(open(json!({"path": "a", "client": 1}), None).await.is_err(), "nobody's act");
    assert!(open(json!({"path": "a", "client": 2}), CAUSE).await.is_err(), "another window");
    let elsewhere = open(json!({"path": "a", "client": 1, "project": "p2"}), CAUSE).await;
    assert_eq!(elsewhere.unwrap_err().code, ErrorCode::Refused, "a project it is not on in");
    // Revealed only in the desktop app's window here.
    let reveal = || w.r.call_for("host.files.reveal", json!({"path": "src", "client": 1}), CAUSE);
    w.click();
    assert_eq!(code(reveal().await).1.as_deref(), Some("noClient"));
    w.outbox.signed_in_by_ticket();
    w.click();
    reveal().await.unwrap();
    assert_eq!(w.heard("client.effect")[2]["effect"], json!({"kind": "revealFile", "project": "p1", "path": "src"}));
    // Three that ask in ten seconds.
    for n in 0..5 {
        let got = open(json!({"path": "a", "client": 1}), CAUSE).await;
        assert_eq!(got.is_ok(), n < 2, "{n}");
    }
    w.clock.0.lock().unwrap().0 += 60_000;
    let with = w.r.call_for("host.files.openWith", json!({"path": "a", "client": 1}), CAUSE).await;
    assert!(with.is_ok());
    // Where the person chooses what opens which file: no file, the same click.
    w.r.call_for("host.files.showTypes", json!({"client": 1}), CAUSE).await.unwrap();
    assert_eq!(w.heard("client.effect").last().unwrap()["click"], false);
    w.click();
    w.r.call_for("host.files.showTypes", json!({"client": 1}), CAUSE).await.unwrap();
    let last = w.heard("client.effect").last().cloned().unwrap();
    assert_eq!((&last["effect"], &last["click"]), (&json!({"kind": "showFileTypes"}), &json!(true)));
}

/// A call from another plugin that carries the person's click, which that plugin handed on.
fn handed_from(client: u32) -> CallFrom {
    CallFrom {
        principal: FromPrincipal::Plugin { plugin: PluginId("dev.example.inbox".into()) },
        client: None,
        project: Some(ProjectId("p1".into())),
        chain: vec![PluginId("dev.example.inbox".into())],
        guest: None,
        handed: Some(client),
        agent: None,
    }
}

/// A click handed on is for the plugin's own sign-in and its own view, never for what the person's click in its own page
/// does: no file, no download, no Trash, no link. Nothing is asked of the person either, and none of it uses the click up.
#[tokio::test]
async fn a_handed_click_opens_no_file_no_link_and_no_question() {
    let w = window(&[ProtocolRight::TransfersOffer, ProtocolRight::LinksOpen]);
    std::fs::write(w.r.path("project/a.md"), "x").unwrap();
    let click = Arc::new(crate::plugins::click::Click::new(*w.clock.0.lock().unwrap()));
    let there = click.hand_on(*w.clock.0.lock().unwrap()).expect("a fresh click");
    there.arrived();
    w.r.hosts.inner.pend(w.r.key(), CallId(41), handed_from(1));
    w.r.hosts.inner.clicks.lock().unwrap().insert(CallId(41), there.clone());
    let file = json!({"path": "a.md", "client": 1});
    for (method, params) in [
        ("host.files.open", file.clone()),
        ("host.files.openWith", file.clone()),
        ("host.files.reveal", file.clone()),
        ("host.files.showTypes", json!({"client": 1})),
        ("host.transfers.offer", file.clone()),
        ("host.files.trash", json!({"root": project(), "path": "a.md", "client": 1})),
        ("host.links.open", json!({"url": "https://example.com/", "client": 1})),
    ] {
        let refused = code(w.r.call_for(method, params, CAUSE).await);
        assert_eq!(refused, (ErrorCode::Refused, Some("noClient".into())), "{method}");
    }
    assert_eq!((w.heard("client.effect").len(), w.heard("trash.ask").len()), (0, 0), "nothing reached the window");
    assert!(w.r.path("project/a.md").exists());
    assert!(there.is_good(*w.clock.0.lock().unwrap(), &Use::Handed), "and the click is still there for what it is for");
}

/// The window downloads, not the plugin: one click, one file, in the project alone; without a click the person is asked.
#[tokio::test]
async fn a_click_downloads_one_file() {
    let offer = async |w: &Window, path: &str, cause| {
        w.r.call_for("host.transfers.offer", json!({"path": path, "client": 1}), cause).await
    };
    let w = window(&[]);
    w.click();
    assert_eq!(code(offer(&w, "src", CAUSE).await).0, ErrorCode::Refused, "without the right");
    let w = window(&[ProtocolRight::TransfersOffer]);
    w.click();
    for path in ["src", "src/a.md"] {
        offer(&w, path, CAUSE).await.unwrap();
    }
    let effects = w.heard("client.effect");
    let said: Vec<_> = effects.iter().map(|e| (&e["effect"], &e["click"])).collect();
    let of = |path: &str| json!({"kind": "downloadFile", "project": "p1", "path": path});
    assert_eq!(said, [(&of("src"), &json!(true)), (&of("src/a.md"), &json!(false))], "the second one asks");
    for path in ["../b.md", "/etc/hosts"] {
        assert_eq!(code(offer(&w, path, CAUSE).await).0, ErrorCode::BadParams, "{path}");
    }
    assert!(offer(&w, "a", None).await.is_err(), "nobody's act");
}

#[tokio::test]
async fn the_tree_s_verbs_go_through_the_grant() {
    let r = rig();
    let call = |method: &'static str, params: Value| {
        let mut params = params;
        params["root"] = project();
        let r = &r;
        async move { r.call(method, params).await }
    };
    call("host.files.makeFolder", json!({"path": "src/deep"})).await.unwrap();
    assert!(r.path("project/src/deep").is_dir());
    std::fs::write(r.path("project/src/deep/tree.ts"), "").unwrap();
    std::fs::write(r.path("project/src/x.log"), "").unwrap();
    std::fs::write(r.path("project/.gitignore"), "*.log\n").unwrap();
    let found = call("host.files.search", json!({"words": "src tree"})).await.unwrap();
    assert_eq!(found, json!({"files": [{"path": "src/deep/tree.ts", "kind": "file"}], "more": false}));
    let listed = call("host.files.list", json!({"path": "src", "ignored": true})).await.unwrap();
    let ignored: Vec<_> = listed["entries"].as_array().unwrap().iter().map(|e| (&e["name"], &e["ignored"])).collect();
    assert_eq!(ignored, [(&json!("deep"), &Value::Null), (&json!("x.log"), &json!(true))]);
    let notes = json!({"kind": "setting", "key": "notes"});
    let read_only = r.call("host.files.makeFolder", json!({"root": notes, "path": "x"})).await;
    assert_eq!(code(read_only).1.as_deref(), Some("readOnly"));
}

#[tokio::test]
async fn a_rename_stays_in_its_root() {
    let r = rig();
    std::fs::write(r.path("project/a.md"), "x").unwrap();
    for to in ["../notes/a.md", "/tmp/a.md", ".git/config", "a\u{0}b"] {
        let moved = r.call("host.files.rename", json!({"root": project(), "from": "a.md", "to": to})).await;
        assert!(moved.is_err(), "{to}");
    }
    assert!(r.path("project/a.md").exists());
    assert!(!r.path("notes/a.md").exists());
}

#[tokio::test]
async fn big_files_go_as_streams_and_a_65_mib_file_is_refused() {
    let r = rig();
    let big: Vec<u8> = (0..(2 << 20)).map(|i| (i % 251) as u8).collect();
    r.streams.incoming.lock().unwrap().insert(9, big.clone());
    r.call("host.files.write", json!({"root": project(), "path": "big.bin", "stream": 9})).await.unwrap();
    assert_eq!(std::fs::read(r.path("project/big.bin")).unwrap(), big);
    let read = r.call("host.files.read", json!({"root": project(), "path": "big.bin"})).await.unwrap();
    assert!(read.get("bytes").is_none());
    let id = StreamId(read["stream"].as_u64().unwrap() as u32);
    assert_eq!(r.streams.read_sent(id).await, big);
    let capped = r.call("host.files.read", json!({"root": project(), "path": "big.bin", "maxBytes": 1024})).await;
    assert_eq!(code(capped), (ErrorCode::Refused, Some("tooBig".into())), "caps refuse, never cut");
    std::fs::File::create(r.path("project/huge.bin")).unwrap().set_len(65 << 20).unwrap();
    let huge = r.call("host.files.read", json!({"root": project(), "path": "huge.bin"})).await;
    assert_eq!(code(huge), (ErrorCode::Refused, Some("tooBig".into())));
    r.streams.incoming.lock().unwrap().insert(10, vec![0; (64 << 20) + 1]);
    let too_much = r.call("host.files.write", json!({"root": project(), "path": "w.bin", "stream": 10})).await;
    assert_eq!(code(too_much), (ErrorCode::Refused, Some("tooBig".into())));
    assert!(!r.path("project/w.bin").exists(), "nothing written");
}

#[tokio::test]
async fn a_watch_signals_its_backend_and_ends_with_it() {
    let r = rig();
    std::fs::create_dir(r.path("project/src")).unwrap();
    let sub = r.call("host.files.watch", json!({"root": project(), "path": "src"})).await.unwrap();
    let sub = SubId(sub["sub"].as_u64().unwrap() as u32);
    let signals = |r: &Rig| -> Vec<Value> {
        r.hosts
            .inner
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter_map(|c| match &c.what {
                agentloft_protocol::CallPayload::Signal { sub: s, data } if *s == sub => Some(data.clone()),
                _ => None,
            })
            .collect()
    };
    let wait_for = |pred: Pred| {
        let r = &r;
        async move {
            for _ in 0..500 {
                if pred(&signals(r)) {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            panic!("signals: {:?}", signals(r));
        }
    };
    wait_for(Box::new(|s| s.first() == Some(&json!({"ready": true})))).await;
    std::fs::write(r.path("project/src/x.ts"), "1").unwrap();
    wait_for(Box::new(|s| s.iter().any(|d| d["change"]["name"] == "x.ts" && d["change"]["entry"]["kind"] == "file")))
        .await;
    assert_eq!(*r.hosts.holds.lock().unwrap(), 0, "a watch does not keep the backend running");
    // The backend stops: its subs end, and the watch with them.
    r.hosts.subs.clear();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let before = signals(&r).len();
    std::fs::write(r.path("project/src/y.ts"), "1").unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    assert_eq!(signals(&r).len(), before, "nothing after the backend stopped");
}

#[tokio::test]
async fn blobs_are_their_plugins() {
    let r = rig();
    r.streams.incoming.lock().unwrap().insert(5, b"png bytes".to_vec());
    let blob = r.call("host.blobs.put", json!({"type": "image/png", "size": 9, "stream": 5})).await.unwrap();
    assert_eq!((blob["size"].as_u64(), blob["type"].as_str()), (Some(9), Some("image/png")));
    let got = r.call("host.blobs.get", json!({"ref": blob})).await.unwrap();
    let id = StreamId(got["stream"].as_u64().unwrap() as u32);
    assert_eq!(r.streams.read_sent(id).await, b"png bytes");
    r.streams.incoming.lock().unwrap().insert(6, b"short".to_vec());
    let short = r.call("host.blobs.put", json!({"type": "text/plain", "size": 9, "stream": 6})).await;
    assert_eq!(code(short).0, ErrorCode::Refused, "not the declared size");
    let mut forged = blob.clone();
    forged["type"] = json!("text/html");
    forged["size"] = json!(1);
    let got = r.call("host.blobs.get", json!({"ref": forged})).await.unwrap();
    assert_eq!(
        (got["type"].as_str(), got["size"].as_u64()),
        (Some("image/png"), Some(9)),
        "the store's type and size, never the caller's"
    );
    let id = StreamId(got["stream"].as_u64().unwrap() as u32);
    assert_eq!(r.streams.read_sent(id).await, b"png bytes");
    let unknown = json!({"id": "0".repeat(32), "size": 1, "type": "text/plain"});
    assert_eq!(
        code(r.call("host.blobs.get", json!({"ref": unknown})).await),
        (ErrorCode::Refused, Some("notFound".into()))
    );
}

/// A put is refused before its stream is read, so nothing is buffered first: a stream that never sends a byte still
/// gets the type's answer, and a full plugin's, at once.
#[tokio::test]
async fn a_blob_put_is_refused_before_its_bytes_are_read() {
    use std::io::Read as _;
    let r = rig();
    let at_once = std::time::Duration::from_secs(3);
    let (_writer, stalled) = tokio::io::duplex(64);
    r.streams.live.lock().unwrap().insert(7, stalled);
    let put = r.call("host.blobs.put", json!({"type": "text/html; charset=x", "size": 9, "stream": 7}));
    let bad = tokio::time::timeout(at_once, put).await.expect("answered before any byte");
    assert_eq!(code(bad).0, ErrorCode::BadParams);
    // The plugin's 256 MiB, held (from a source that costs no memory).
    let blobs = r.state.plugins.blobs.clone();
    let max = crate::plugins::blobs::BLOB_MAX;
    for _ in 0..4 {
        let plugin = PluginId(r.plugin.into());
        blobs.put_from(&plugin, "application/octet-stream", max, &mut std::io::repeat(0).take(max)).unwrap();
    }
    let (_writer, stalled) = tokio::io::duplex(64);
    r.streams.live.lock().unwrap().insert(8, stalled);
    let put = r.call("host.blobs.put", json!({"type": "image/png", "size": 1, "stream": 8}));
    let full = tokio::time::timeout(at_once, put).await.expect("answered before any byte");
    assert_eq!(code(full), (ErrorCode::Limited, Some("full".into())));
}

/// A stream the daemon sends (a file read, a blob get) that the backend does not drain is aborted once its call's
/// deadline and the grace have passed: a backend handing credit back a byte at a time holds nothing for longer.
#[tokio::test(start_paused = true)]
async fn a_stream_the_backend_never_drains_is_aborted_after_the_grace() {
    let r = rig();
    let size = 2usize << 20;
    std::fs::write(r.path("project/big.bin"), vec![7u8; size]).unwrap();
    let plugin = PluginId(r.plugin.into());
    let blob = r.state.plugins.blobs.put(&plugin, "image/png", &vec![7u8; size]).unwrap();
    let read = json!({"root": project(), "path": "big.bin"});
    let calls = [("host.files.read", read), ("host.blobs.get", json!({"ref": blob}))];
    for (method, params) in calls {
        let got = r.call_timed(method, params, 1000).await.unwrap();
        let id = got["stream"].as_u64().expect("a stream") as u32;
        let mut far = r.streams.sent.lock().unwrap().remove(&id).unwrap();
        tokio::time::sleep(std::time::Duration::from_secs(1) + STREAM_GRACE + std::time::Duration::from_secs(1)).await;
        let mut out = Vec::new();
        far.read_to_end(&mut out).await.unwrap();
        assert!(out.len() < size, "{method}: aborted, never sent whole ({} bytes)", out.len());
    }
    // A fetch's body, kept in memory, the same.
    let until = tokio::time::Instant::now() + std::time::Duration::from_secs(1);
    let (_, id) = super::answer_vec(&r.state, &r.key(), vec![7u8; size], until).await.unwrap();
    let mut far = r.streams.sent.lock().unwrap().remove(&id.expect("a stream").0).unwrap();
    tokio::time::sleep(std::time::Duration::from_secs(1) + STREAM_GRACE + std::time::Duration::from_secs(1)).await;
    let mut out = Vec::new();
    far.read_to_end(&mut out).await.unwrap();
    assert!(out.len() < size, "a body: aborted, never sent whole ({} bytes)", out.len());
}

/// A blob put takes one of the backend's 16 file-call slots, as a file call does.
#[tokio::test]
async fn a_blob_put_takes_a_file_call_slot() {
    let r = rig_as("blobslot", Default::default(), rights(), |_| {});
    let held: Vec<_> = (0..FILES_IN_FLIGHT).filter_map(|_| IN_FLIGHT.try_take(&slot_key(&r.key()))).collect();
    assert_eq!(held.len(), FILES_IN_FLIGHT);
    r.streams.incoming.lock().unwrap().insert(21, b"png".to_vec());
    let put = r.call("host.blobs.put", json!({"type": "image/png", "size": 3, "stream": 21})).await;
    assert_eq!(code(put), (ErrorCode::Limited, Some("busy".into())));
    drop(held);
    let put = r.call("host.blobs.put", json!({"type": "image/png", "size": 3, "stream": 21})).await;
    assert!(put.is_ok(), "{put:?}");
}

/// One plugin has at most 32 of the daemon's places for stream-fed work, so one plugin cannot take them all.
#[tokio::test]
async fn stream_fed_work_is_capped_per_plugin() {
    let r = rig_as("fedcap", Default::default(), rights(), |_| {});
    let mine = crate::plugins::hub::STREAM_FED_PER_PLUGIN;
    let held: Vec<_> = (0..mine).filter_map(|_| STREAM_FED_PER_PLUGIN_SLOTS.try_take(r.plugin)).collect();
    assert_eq!(held.len(), mine);
    r.streams.incoming.lock().unwrap().insert(24, b"text".to_vec());
    let write = r.call("host.files.write", json!({"root": project(), "path": "w.txt", "stream": 24})).await;
    assert_eq!(code(write), (ErrorCode::Limited, Some("busy".into())));
    assert_eq!(r.state.plugins.stream_fed.available_permits(), crate::plugins::hub::STREAM_FED_MAX, "none taken");
    drop(held);
    let write = r.call("host.files.write", json!({"root": project(), "path": "w.txt", "stream": 24})).await;
    assert!(write.is_ok(), "{write:?}");
}

/// Work a backend's stream feeds on a blocking thread (a file write, a blob put) has a cap for the daemon, so the
/// backends together never hold the whole blocking pool.
#[tokio::test]
async fn stream_fed_work_is_capped_for_the_daemon() {
    let r = rig();
    let all = crate::plugins::hub::STREAM_FED_MAX as u32;
    let places = r.state.plugins.stream_fed.clone().try_acquire_many_owned(all).unwrap();
    r.streams.incoming.lock().unwrap().insert(22, b"text".to_vec());
    r.streams.incoming.lock().unwrap().insert(23, b"png".to_vec());
    let write = r.call("host.files.write", json!({"root": project(), "path": "w.txt", "stream": 22})).await;
    assert_eq!(code(write), (ErrorCode::Limited, Some("busy".into())));
    let put = r.call("host.blobs.put", json!({"type": "image/png", "size": 3, "stream": 23})).await;
    assert_eq!(code(put), (ErrorCode::Limited, Some("busy".into())));
    drop(places);
    let write = r.call("host.files.write", json!({"root": project(), "path": "w.txt", "stream": 22})).await;
    assert!(write.is_ok(), "{write:?}");
    let put = r.call("host.blobs.put", json!({"type": "image/png", "size": 3, "stream": 23})).await;
    assert!(put.is_ok(), "{put:?}");
    assert_eq!(r.state.plugins.stream_fed.available_permits(), crate::plugins::hub::STREAM_FED_MAX, "given back");
}

/// A stream that stalls fails the put at the call's deadline: the blocking thread is not held past it.
#[tokio::test]
async fn a_stalled_blob_stream_ends_at_the_deadline() {
    let r = rig();
    let (_writer, stalled) = tokio::io::duplex(64);
    r.streams.live.lock().unwrap().insert(9, stalled);
    let started = std::time::Instant::now();
    let put = r.call_timed("host.blobs.put", json!({"type": "image/png", "size": 9, "stream": 9}), 300).await;
    assert_eq!(code(put).0, ErrorCode::Failed);
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    let plugin = PluginId(r.plugin.into());
    assert_eq!(r.state.plugins.blobs.put(&plugin, "image/png", b"after").unwrap().size, 5, "nothing held");
}

/// A file call that is dropped (its call timed out) keeps its slot until its work has ended, so a backend cannot run
/// more than 16 at once by letting calls time out.
#[tokio::test]
async fn a_dropped_file_call_holds_its_slot_until_its_work_ends() {
    let r = rig_as("held", Default::default(), rights(), |_| {});
    let key = slot_key(&r.key());
    let (_writer, stalled) = tokio::io::duplex(64);
    r.streams.live.lock().unwrap().insert(12, stalled);
    let params = json!({"root": project(), "path": "x.txt", "stream": 12});
    let call = r.call_timed("host.files.write", params, 600);
    assert!(tokio::time::timeout(std::time::Duration::from_millis(100), call).await.is_err(), "dropped while running");
    let free: Vec<_> = (0..FILES_IN_FLIGHT).filter_map(|_| IN_FLIGHT.try_take(&key)).collect();
    assert_eq!(free.len(), FILES_IN_FLIGHT - 1, "the dropped call's slot is still held");
    drop(free);
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
    let free: Vec<_> = (0..FILES_IN_FLIGHT).filter_map(|_| IN_FLIGHT.try_take(&key)).collect();
    assert_eq!(free.len(), FILES_IN_FLIGHT, "released once the work ended at the deadline");
}

/// A file write whose stream stalls ends at the call's deadline, and leaves the file as it was.
#[tokio::test]
async fn a_stalled_file_write_ends_at_the_deadline() {
    let r = rig();
    std::fs::write(r.path("project/x.txt"), "before").unwrap();
    let (_writer, stalled) = tokio::io::duplex(64);
    r.streams.live.lock().unwrap().insert(11, stalled);
    let started = std::time::Instant::now();
    let params = json!({"root": project(), "path": "x.txt", "stream": 11});
    let put = r.call_timed("host.files.write", params, 300).await;
    assert_eq!(code(put).0, ErrorCode::Failed, "the read timed out");
    assert!(started.elapsed() < std::time::Duration::from_secs(5));
    assert_eq!(std::fs::read_to_string(r.path("project/x.txt")).unwrap(), "before");
}

/// A root's project must be one the backend reaches and the plugin is on in: P1's backend never reads P2's folder,
/// nor P2's saved setting folder.
#[tokio::test]
async fn a_root_in_a_project_out_of_reach_is_refused() {
    let r = rig();
    std::fs::create_dir_all(r.path("p2")).unwrap();
    std::fs::write(r.path("p2/secret.md"), "P2").unwrap();
    let p2 = std::fs::canonicalize(r.path("p2")).unwrap();
    r.folders.project.lock().unwrap().insert("p2".into(), Granted { path: p2, write: false, also: vec![] });
    std::fs::write(r.path("notes/n.md"), "n").unwrap();
    for root in
        [json!({"kind": "project", "project": "p2"}), json!({"kind": "setting", "key": "notes", "project": "p2"})]
    {
        let path = if root["kind"] == "project" { "secret.md" } else { "n.md" };
        let got = r.call("host.files.read", json!({"root": root, "path": path})).await;
        assert_eq!(code(got).0, ErrorCode::Refused, "{root}");
    }
    let own = json!({"kind": "setting", "key": "notes", "project": "p1"});
    assert!(r.call("host.files.read", json!({"root": own, "path": "n.md"})).await.is_ok(), "its own project's");

    // An app plugin on in p1 only: p2's folder and its setting folder in p2 are not its to use.
    let r = rig_in("appreach", PluginScope::App, Default::default(), rights(), |_| {});
    std::fs::create_dir_all(r.path("p2")).unwrap();
    std::fs::write(r.path("p2/secret.md"), "P2").unwrap();
    let p2 = std::fs::canonicalize(r.path("p2")).unwrap();
    r.folders.project.lock().unwrap().insert("p2".into(), Granted { path: p2, write: false, also: vec![] });
    std::fs::write(r.path("notes/n.md"), "n").unwrap();
    for root in
        [json!({"kind": "project", "project": "p2"}), json!({"kind": "setting", "key": "notes", "project": "p2"})]
    {
        let path = if root["kind"] == "project" { "secret.md" } else { "n.md" };
        let got = r.call_app("host.files.read", json!({"root": root, "path": path})).await;
        assert_eq!(code(got).0, ErrorCode::Refused, "app plugin: {root}");
    }
    let on = json!({"kind": "setting", "key": "notes", "project": "p1"});
    let ok = r.call_app("host.files.read", json!({"root": on, "path": "n.md"})).await;
    assert!(ok.is_ok(), "where it is on: {ok:?}");
}

/// A grant that covers agentloft's data folder (a project or a folder setting at `~`, say) never hands it out: no read,
/// list, watch or write beneath it, while the rest of the grant works.
#[tokio::test]
async fn a_grant_holding_the_data_folder_never_reaches_it() {
    let r = rig();
    let all = std::fs::canonicalize(r.dir.path()).unwrap();
    r.folders.settings.lock().unwrap().insert("all".into(), Granted { path: all, write: true, also: vec![] });
    std::fs::write(r.path("data/local-token"), "TOKEN").unwrap();
    std::fs::write(r.path("project/ok.md"), "fine").unwrap();
    let root = json!({"kind": "setting", "key": "all"});
    let ok = r.call("host.files.read", json!({"root": root, "path": "project/ok.md"})).await;
    assert!(ok.is_ok(), "the rest of the grant works: {ok:?}");
    for (method, params) in [
        ("host.files.read", json!({"root": root, "path": "data/local-token"})),
        ("host.files.list", json!({"root": root, "path": "data"})),
        ("host.files.watch", json!({"root": root, "path": "data"})),
        ("host.files.write", json!({"root": root, "path": "data/planted", "bytes": ""})),
        ("host.files.remove", json!({"root": root, "path": "data/local-token"})),
        ("host.files.rename", json!({"root": root, "from": "data", "to": "moved"})),
    ] {
        assert_eq!(code(r.call(method, params).await), (ErrorCode::Refused, Some("outside".into())), "{method}");
    }
    assert_eq!(std::fs::read_to_string(r.path("data/local-token")).unwrap(), "TOKEN");
    assert!(!r.path("data/planted").exists());
}

#[tokio::test]
async fn an_outside_read_follows_cores_rule() {
    let r = rig();
    let picked = r.path("picked.txt");
    std::fs::write(&picked, "mine").unwrap();
    let read = r.call("host.files.readOutside", json!({"path": picked})).await.unwrap();
    assert_eq!(read["bytes"], b64::encode(b"mine"));
    let data_file = r.path("data/secret");
    std::fs::write(&data_file, "no").unwrap();
    assert_eq!(code(r.call("host.files.readOutside", json!({"path": data_file})).await).0, ErrorCode::Refused);
    assert_eq!(code(r.call("host.files.readOutside", json!({"path": "relative.txt"})).await).0, ErrorCode::BadParams);
}

#[tokio::test]
async fn without_the_right_nothing_is_reached() {
    let r = rig_with(Default::default(), Rights::default());
    for (method, params) in [
        ("host.files.read", json!({"root": project(), "path": "a"})),
        ("host.files.write", json!({"root": project(), "path": "a", "bytes": ""})),
        ("host.files.readOutside", json!({"path": "/etc/hostname"})),
        ("host.net.fetchPublic", json!({"url": "https://example.com/"})),
    ] {
        assert_eq!(code(r.call(method, params).await).0, ErrorCode::Refused, "{method}");
    }
}

#[tokio::test]
async fn a_fetch_reaches_a_public_address_and_big_bodies_stream() {
    use axum::routing::get;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let app = axum::Router::new()
        .route("/small", get(|| async { ([(axum::http::header::CONTENT_TYPE, "text/plain")], "hi") }))
        .route("/big", get(|| async { vec![7u8; 2 << 20] }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let r = rig_with(crate::plugins::knobs::Knobs { net_allow: Some(vec![at]), ..Default::default() }, rights());
    let small = r.call("host.net.fetchPublic", json!({"url": format!("http://{at}/small")})).await.unwrap();
    assert_eq!((small["status"].as_u64(), small["type"].as_str()), (Some(200), Some("text/plain")));
    assert_eq!(small["bytes"], b64::encode(b"hi"));
    let big = r.call("host.net.fetchPublic", json!({"url": format!("http://{at}/big")})).await.unwrap();
    let id = StreamId(big["stream"].as_u64().unwrap() as u32);
    assert_eq!(r.streams.read_sent(id).await.len(), 2 << 20);
    let private = r.call("host.net.fetchPublic", json!({"url": "http://127.0.0.1:9/"})).await;
    assert_eq!(
        code(private),
        (ErrorCode::Refused, Some("notPublic".into())),
        "the knob names one address, not loopback"
    );
}

/// The secret store in memory.
#[derive(Default)]
struct MemSecrets(Mutex<HashMap<crate::plugins::ports::SecretKey, String>>);

impl crate::plugins::ports::SecretStore for MemSecrets {
    fn get(&self, key: &crate::plugins::ports::SecretKey) -> Result<Option<String>, WireError> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }
    fn set(&self, key: &crate::plugins::ports::SecretKey, value: &str) -> Result<(), WireError> {
        self.0.lock().unwrap().insert(key.clone(), value.into());
        Ok(())
    }
    fn delete(&self, key: &crate::plugins::ports::SecretKey) -> Result<(), WireError> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
    fn state(&self) -> agentloft_protocol::SecretState {
        agentloft_protocol::SecretState::Ready
    }
}

/// The person's browser: a page opened in a client goes straight to the redirect, signed in.
#[derive(Default)]
struct Browser(Mutex<Vec<(ConnectionId, String)>>);

impl crate::plugins::ports::Effects for Browser {
    fn send(
        &self,
        connection: ConnectionId,
        effect: agentloft_protocol::Effect,
        _: &PluginId,
    ) -> Result<bool, WireError> {
        let agentloft_protocol::Effect::Open { url } = effect else { panic!("only pages here") };
        self.0.lock().unwrap().push((connection, url.clone()));
        let page = reqwest::Url::parse(&url).unwrap();
        let q: HashMap<String, String> = page.query_pairs().into_owned().collect();
        let back = format!("{}?code=good&state={}", q["redirect_uri"], q["state"]);
        tokio::spawn(async move {
            let at = reqwest::Url::parse(&back).unwrap();
            let mut s = tokio::net::TcpStream::connect((at.host_str().unwrap(), at.port().unwrap())).await.unwrap();
            let line = format!("GET {}?{} HTTP/1.1\r\nHost: x\r\n\r\n", at.path(), at.query().unwrap());
            tokio::io::AsyncWriteExt::write_all(&mut s, line.as_bytes()).await.unwrap();
            let mut out = Vec::new();
            let _ = s.read_to_end(&mut out).await;
        });
        Ok(true)
    }
    fn send_handed(
        &self,
        connection: ConnectionId,
        effect: agentloft_protocol::Effect,
        by: &PluginId,
        act: &crate::plugins::click::Click,
    ) -> Result<(), WireError> {
        use crate::ports::Clock as _;
        if !act.take(crate::ports::SystemClock.now(), Use::Handed) {
            return Err(crate::plugins::click::no_click());
        }
        self.send(connection, effect, by).map(|_| ())
    }
}

/// A rig whose plugin may sign in at a local provider (a token server on loopback the knob allows), with this secret
/// store and a browser that signs in at once; the provider to pass.
async fn signing_rig(
    secrets: Arc<dyn crate::plugins::ports::SecretStore>,
) -> (Rig, Value, Arc<Browser>, tokio::sync::MutexGuard<'static, ()>) {
    // One sign-in per plugin at a time is the daemon's (a process's) rule, and both tests' plugin is `a`.
    static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let turn = ONE_AT_A_TIME.lock().await;
    use axum::routing::post;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let app = axum::Router::new().route(
        "/token",
        post(|body: String| async move {
            let refresh = body.contains("grant_type=refresh_token");
            let tokens = if refresh {
                r#"{"access_token":"ACCESS-TOKEN-2","token_type":"bearer","expires_in":60}"#
            } else {
                r#"{"access_token":"ACCESS-TOKEN-1","token_type":"Bearer","expires_in":60,"refresh_token":"RT-SECRET"}"#
            };
            ([(axum::http::header::CONTENT_TYPE, "application/json")], tokens)
        }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let browser = Arc::new(Browser::default());
    let (s2, b2) = (secrets, browser.clone());
    let knobs = crate::plugins::knobs::Knobs { net_allow: Some(vec![at]), ..Default::default() };
    let r = rig_full(knobs, rights(), move |hub| {
        hub.secrets = s2;
        hub.effects = b2;
    });
    // The approved manifest names the provider's host in `oauth` and `net`.
    let mut record = (*r.folders.records.lock().unwrap()["a"]).clone();
    let mut manifest = (*record.manifest).clone();
    manifest.capabilities.oauth = vec![at.to_string()];
    manifest.capabilities.net = vec![at.to_string()];
    record.manifest = Arc::new(manifest);
    r.folders.records.lock().unwrap().insert("a".into(), Arc::new(record));
    let provider = json!({"authUrl": format!("http://{at}/auth"), "tokenUrl": format!("http://{at}/token"),
        "clientId": "c1", "clientSecret": "CLIENT-SECRET-9f3", "scopes": ["mail"]});
    (r, provider, browser, turn)
}

#[tokio::test]
async fn a_sign_in_through_the_router_keeps_the_refresh_token_in_the_secret_store() {
    let secrets = Arc::new(MemSecrets::default());
    let (r, provider, browser, _turn) = signing_rig(secrets.clone()).await;

    let alone = r.call("host.oauth.authorize", json!({"provider": provider})).await;
    assert_eq!(code(alone), (ErrorCode::Unavailable, Some("noClient".into())), "no owner's act behind it");

    let owner = CallFrom {
        principal: FromPrincipal::Owner,
        client: Some(12),
        project: None,
        chain: vec![],
        guest: None,
        handed: None,
        agent: None,
    };
    r.hosts.inner.pend(r.key(), CallId(5), owner);
    let token = r.call_for("host.oauth.authorize", json!({"provider": provider}), Some(5)).await.unwrap();
    assert_eq!(token["accessToken"], "ACCESS-TOKEN-1");
    assert!(!token.to_string().contains("RT-SECRET"), "no refresh token reaches the backend: {token}");
    assert_eq!(browser.0.lock().unwrap()[0].0, ConnectionId(12), "the page opened in the owner's client");
    let (name, value) = {
        let kept = secrets.0.lock().unwrap();
        kept.iter().map(|(k, v)| (k.name.clone(), v.clone())).next().unwrap()
    };
    assert_eq!(name, format!("oauth:{}", token["grant"].as_str().unwrap()));
    assert!(value.contains("RT-SECRET") && value.contains("CLIENT-SECRET-9f3"));

    let fresh = r.call("host.oauth.refresh", json!({"grant": token["grant"]})).await.unwrap();
    assert_eq!(fresh["accessToken"], "ACCESS-TOKEN-2");
    r.call("host.oauth.forget", json!({"grant": token["grant"]})).await.unwrap();
    assert!(secrets.0.lock().unwrap().is_empty());
    let gone = r.call("host.oauth.refresh", json!({"grant": token["grant"]})).await;
    assert_eq!(code(gone), (ErrorCode::Refused, Some("notFound".into())));
}

/// The call waits longer than the sign-in in it, so what the plugin hears is why the sign-in ended, never a bare `timeout`.
#[tokio::test]
async fn a_sign_in_call_outlives_the_sign_in() {
    let r = rig();
    let provider =
        json!({"authUrl": "https://a.example/a", "tokenUrl": "https://a.example/t", "clientId": "c", "scopes": []});
    let ask = Ask { cause: None, timeout_ms: None };
    let started = tokio::time::Instant::now();
    let asked = r.router.handle(&r.state, &r.caller(), "host.oauth.authorize", json!({"provider": provider}), ask);
    let Answer::Later { deadline, .. } = asked.answer else { panic!("it waits for the person") };
    let exchange = std::time::Duration::from_secs(30);
    assert!(deadline > started + crate::plugins::oauth::SIGN_IN_DEADLINE + exchange);
}

/// The person's click in another plugin's page, handed on, starts this plugin's sign-in in the window of that click: once,
/// within its 2 s, and only there.
#[tokio::test]
async fn a_handed_click_signs_in_once() {
    let (r, provider, browser, _turn) = signing_rig(Arc::new(MemSecrets::default())).await;
    let now = r.state.plugins.clock.now();
    let hand = |id: u32, at: crate::ports::Time| {
        let there = Arc::new(crate::plugins::click::Click::new(at)).hand_on(at).unwrap();
        there.arrived();
        r.hosts.inner.pend(r.key(), CallId(id), handed_from(12));
        r.hosts.inner.clicks.lock().unwrap().insert(CallId(id), there);
    };
    let ask = |id: u32, client: Option<u32>| {
        let mut params = json!({"provider": provider});
        if let Some(c) = client {
            params["client"] = json!(c);
        }
        r.call_for("host.oauth.authorize", params, Some(id))
    };
    // No click behind it, though the call says whose it was; another window than the click's; a click that ran out.
    r.hosts.inner.pend(r.key(), CallId(5), handed_from(12));
    assert_eq!(code(ask(5, None).await), (ErrorCode::Unavailable, Some("noClient".into())));
    hand(6, now);
    assert_eq!(code(ask(6, Some(13)).await), (ErrorCode::Unavailable, Some("noClient".into())));
    hand(7, crate::ports::Time(now.0 - crate::plugins::effects::GESTURE_MS - 1_000));
    assert_eq!(code(ask(7, None).await), (ErrorCode::Refused, Some("noClick".into())));
    // From a window on another computer: said so, and the click is still there.
    let who = crate::state::owner();
    let away = Outbox::new(who.clone(), r.state.clone(), Limits::default()).from_elsewhere();
    r.fanout.add_connection(ConnectionId(14), who, away);
    let far = CallFrom { handed: Some(14), ..handed_from(12) };
    hand(9, r.state.plugins.clock.now());
    r.hosts.inner.pend(r.key(), CallId(9), far);
    assert_eq!(code(ask(9, None).await), (ErrorCode::Failed, Some("elsewhere".into())));
    let click = r.hosts.inner.clicks.lock().unwrap()[&CallId(9)].clone();
    assert!(click.is_good(r.state.plugins.clock.now(), &Use::Handed));
    assert!(browser.0.lock().unwrap().is_empty(), "no page opened");

    hand(8, r.state.plugins.clock.now());
    let token = ask(8, None).await.unwrap();
    assert_eq!(token["accessToken"], "ACCESS-TOKEN-1");
    assert_eq!(browser.0.lock().unwrap()[0].0, ConnectionId(12), "in the window of the click");
    assert_eq!(code(ask(8, None).await), (ErrorCode::Refused, Some("noClick".into())), "one click, one sign-in");
    assert_eq!(browser.0.lock().unwrap().len(), 1);
}

/// A provider host the plugin's `net` grant holds only through a saved `$setting:` host is in reach once an owner
/// saved it, and not before.
#[tokio::test]
async fn a_saved_host_is_in_the_sign_in_reach() {
    let (r, provider, _browser, _turn) = signing_rig(Arc::new(MemSecrets::default())).await;
    let at =
        provider["tokenUrl"].as_str().unwrap().trim_start_matches("http://").trim_end_matches("/token").to_string();
    let mut record = (*r.folders.records.lock().unwrap()["a"]).clone();
    let mut manifest = (*record.manifest).clone();
    manifest.capabilities.net = vec!["$setting:server".into()];
    record.manifest = Arc::new(manifest);
    r.folders.records.lock().unwrap().insert("a".into(), Arc::new(record));
    let owner = CallFrom {
        principal: FromPrincipal::Owner,
        client: Some(12),
        project: None,
        chain: vec![],
        guest: None,
        handed: None,
        agent: None,
    };

    r.hosts.inner.pend(r.key(), CallId(5), owner.clone());
    let before = r.call_for("host.oauth.authorize", json!({"provider": provider}), Some(5)).await;
    assert_eq!(code(before), (ErrorCode::Refused, Some("notAllowed".into())), "nothing saved yet");

    r.folders.saved_hosts.lock().unwrap().push(at);
    r.hosts.inner.pend(r.key(), CallId(6), owner);
    let token = r.call_for("host.oauth.authorize", json!({"provider": provider}), Some(6)).await.unwrap();
    assert_eq!(token["accessToken"], "ACCESS-TOKEN-1");
}

/// The daemon's own secret store: after a sign-in and a refresh, no file in the data folder holds the refresh token,
/// the client secret or an access token in the clear (they are sealed), and the store's port still reads them back.
#[tokio::test]
async fn a_sign_in_leaves_no_token_in_the_clear_on_disk() {
    let data = tempfile::tempdir().unwrap();
    let store = crate::plugins::secret_store::shared(data.path(), &Default::default());
    let (r, provider, _browser, _turn) = signing_rig(store.clone()).await;
    let owner = CallFrom {
        principal: FromPrincipal::Owner,
        client: Some(12),
        project: None,
        chain: vec![],
        guest: None,
        handed: None,
        agent: None,
    };
    r.hosts.inner.pend(r.key(), CallId(5), owner);
    let token = r.call_for("host.oauth.authorize", json!({"provider": provider}), Some(5)).await.unwrap();
    let fresh = r.call("host.oauth.refresh", json!({"grant": token["grant"]})).await.unwrap();
    assert_eq!(fresh["accessToken"], "ACCESS-TOKEN-2");

    let mut files = Vec::new();
    let mut dirs = vec![data.path().to_path_buf()];
    while let Some(dir) = dirs.pop() {
        for e in std::fs::read_dir(&dir).unwrap().map_while(Result::ok) {
            if e.file_type().unwrap().is_dir() { dirs.push(e.path()) } else { files.push(e.path()) }
        }
    }
    assert!(files.iter().any(|f| f.ends_with("plugins/secrets.sealed")), "the grant was kept: {files:?}");
    for f in &files {
        let bytes = std::fs::read(f).unwrap();
        let text = String::from_utf8_lossy(&bytes);
        for secret in ["RT-SECRET", "CLIENT-SECRET-9f3", "ACCESS-TOKEN-1", "ACCESS-TOKEN-2"] {
            assert!(!text.contains(secret), "{secret} in the clear in {}", f.display());
        }
    }
    let key = crate::plugins::ports::SecretKey {
        plugin: r.key().plugin,
        project: r.key().project,
        name: format!("oauth:{}", token["grant"].as_str().unwrap()),
    };
    let kept = crate::plugins::ports::SecretStore::get(&*store, &key).unwrap().expect("the grant is in the store");
    assert!(kept.contains("RT-SECRET"));
}

/// A backend's file caps: the 17th call in flight is `limited/busy` and the 129th watched folder `limited`, each
/// passing again once one ends; a listing pages at 1,000, and a page above that is refused.
#[tokio::test]
async fn files_caps() {
    let r = rig_as("caps", Default::default(), rights(), |_| {});
    let key = slot_key(&r.key());
    let root = json!({"kind": "project", "project": "p1"});
    std::fs::write(r.path("project/f"), "x").unwrap();
    let read = || r.call("host.files.read", json!({"root": root, "path": "f"}));

    let running: Vec<_> = (0..FILES_IN_FLIGHT).map(|_| IN_FLIGHT.try_take(&key).expect("a slot")).collect();
    let err = read().await.unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Limited, Some("busy")), "{err:?}");
    drop(running);
    read().await.unwrap();

    let watch = || r.call("host.files.watch", json!({"root": root, "path": ""}));
    let watching: Vec<_> =
        (0..crate::plugins::watch::WATCH_MAX).map(|_| WATCHES.try_take(&key).expect("a slot")).collect();
    let err = watch().await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Limited, "{err:?}");
    drop(watching);
    watch().await.unwrap();

    for i in 0..1_001 {
        std::fs::write(r.path(&format!("project/n{i:04}")), "").unwrap();
    }
    let page = r.call("host.files.list", json!({"root": root, "path": ""})).await.unwrap();
    assert_eq!(page["entries"].as_array().unwrap().len(), 1_000);
    assert!(page["next"].is_string(), "a next page");
    let above = r.call("host.files.list", json!({"root": root, "path": "", "limit": 1_001})).await;
    let err = above.expect_err("a page above 1,000 is refused");
    assert_ne!(err.code, ErrorCode::Failed, "a cap's own refusal: {err:?}");
}
