use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use agentloft_protocol::{
    AgentDecl, AgentId, AgentModel, CallFrom, CallId, CallPayload, Choice, Detected, FromPrincipal, GuestAccess,
    GuestId, HostChangedData, HostStatus, PluginId, PluginScope, ProjectId, SessionId, StopReason, SubId, TerminalId,
    WireError,
};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use tokio::sync::broadcast;

use super::*;
use crate::access::{AgentOrigin, Identity};
use crate::domain::SqlDomains;
use crate::plugins::fake::{RecordingHosts, kind_of};
use crate::plugins::host_fake::ManyRecords;
use crate::plugins::ports::{HoldGuard, HoldKind, Hosts, Subs};
use crate::plugins::record::test_record;
use crate::ports::fake::{FixedClock, NotBuilt, RecordingFanout};
use crate::ports::{Launch, Model as _, NewTerminal, Projects, Records, Time};
use crate::state::{Open, Ports, Spawner, State};

const ADAPTER: &str = "test.agent";
const AGENT: &str = "stand";
/// More calls than any one start makes: a start that loops fails at once.
const CALL_CAP: u32 = 20;

/// Scripted backends that leave the kinds named in `silent` unanswered for ever, and count every call.
#[derive(Default)]
struct Backends {
    inner: RecordingHosts,
    silent: Vec<&'static str>,
    count: AtomicU32,
}

impl Backends {
    fn kinds(&self) -> Vec<String> {
        self.inner.calls.lock().unwrap().iter().map(|c| kind_of(&c.what)).collect()
    }
}

impl Hosts for Backends {
    fn call(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<CallFrom>,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>> {
        assert!(self.count.fetch_add(1, Ordering::SeqCst) < CALL_CAP, "a start called its adapter too often");
        let kind = kind_of(&what);
        let answer = self.inner.call(key, what, from, deadline);
        if self.silent.contains(&kind.as_str()) {
            return futures_util::future::pending().boxed();
        }
        answer
    }
    fn notify(&self, key: &HostKey, what: CallPayload, from: Option<CallFrom>) {
        self.inner.notify(key, what, from)
    }
    fn signal(&self, key: &HostKey, sub: SubId, data: serde_json::Value) {
        self.inner.signal(key, sub, data)
    }
    fn pending(&self, key: &HostKey, call: CallId) -> Option<CallFrom> {
        self.inner.pending(key, call)
    }
    fn hold(&self, key: &HostKey, kind: HoldKind) -> Result<HoldGuard, WireError> {
        self.inner.hold(key, kind)
    }
    fn status(&self, plugin: &PluginId) -> Vec<HostStatus> {
        self.inner.status(plugin)
    }
    fn changes(&self) -> broadcast::Receiver<HostChangedData> {
        self.inner.changes()
    }
    fn stop(&self, plugin: &PluginId, project: Option<&ProjectId>, reason: StopReason) -> BoxFuture<'static, ()> {
        self.inner.stop(plugin, project, reason)
    }
    fn restart(&self, plugin: &PluginId, reason: StopReason) -> BoxFuture<'static, ()> {
        self.inner.restart(plugin, reason)
    }
    fn stop_all(&self, by: Instant) -> BoxFuture<'static, ()> {
        self.inner.stop_all(by)
    }
    fn subs(&self, key: &HostKey) -> Option<Arc<Subs>> {
        self.inner.subs(key)
    }
}

struct Rig {
    d: Arc<SqlDomains>,
    state: Arc<State>,
    hosts: Arc<Backends>,
    p: ProjectId,
    folder: tempfile::TempDir,
    _data: tempfile::TempDir,
    log: Arc<crate::terminal::fake::FakeLog>,
    fanout: Arc<RecordingFanout>,
}

fn decl(isolated: bool) -> AgentDecl {
    serde_json::from_value(serde_json::json!({ "id": AGENT, "label": "Stand-in", "mark": "S", "isolated": isolated }))
        .unwrap()
}

/// A store with one project, the adapter on in it (with an isolated mode or not), and backends as `hosts`.
fn rig(isolated: bool, hosts: Backends, knobs: crate::plugins::knobs::Knobs) -> Rig {
    let d = Arc::new(SqlDomains::memory(Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))))).unwrap());
    let folder = tempfile::tempdir().unwrap();
    let p = d.add(folder.path().canonicalize().unwrap()).unwrap().id;
    let data = tempfile::tempdir().unwrap();
    let registry = Arc::new(ManyRecords::new(data.path().to_path_buf()));
    let mut record = test_record(ADAPTER, PluginScope::App, &[&p.0], Default::default());
    let mut manifest = (*record.manifest).clone();
    manifest.contributes.agent = Some(decl(isolated));
    manifest.capabilities.run = vec!["/bin/sh".into()];
    record.manifest = Arc::new(manifest);
    registry.add(record);
    let hosts = Arc::new(hosts);
    let mut plugins = crate::plugins::Hub::fake();
    plugins.registry = registry;
    plugins.hosts = hosts.clone();
    plugins.knobs = Arc::new(knobs);
    let shim = crate::plugins::procs::children::Shim { exe: "/bin/false".into(), args: vec![], env: vec![] };
    plugins.work = Arc::new(crate::plugins::work::Work::with_children(
        data.path().to_path_buf(),
        Arc::new(crate::plugins::procs::children::Children::new(shim).unwrap()),
        Arc::default(),
        crate::plugins::procs::env::BaseEnv::new(Vec::new(), "/usr/bin:/bin".into()),
    ));
    let not_built = Arc::new(NotBuilt);
    let fanout = Arc::new(RecordingFanout::default());
    let ports = Ports {
        model: d.clone(),
        records: d.clone(),
        access: d.clone(),
        revoke: not_built.clone(),
        terminals_port: not_built.clone(),
        project_store: d.clone(),
        settings_store: d.clone(),
        fanout: fanout.clone(),
        agent_tokens: not_built,
        clock: Arc::new(crate::ports::SystemClock),
        layouts: d.clone(),
        plugins,
    };
    let backend = crate::terminal::fake::FakeBackend::new(Default::default());
    let log = backend.log.clone();
    let spawner = Spawner {
        backend: Some(Arc::new(backend)),
        grid: Arc::new(|c, r| Box::new(crate::terminal::fake::ReplayGrid::new(c, r))),
        env: Arc::new(|| vec![("AGENTLOFT_TOKEN".into(), "forged".into()), ("KEEP".into(), "1".into())]),
    };
    let state = Arc::new(State::new(spawner, ports));
    Rig { d, state, hosts, p, folder, _data: data, log, fanout }
}

fn open(p: &ProjectId, model: Option<&str>, effort: Option<&str>) -> Open {
    let launch =
        Launch::Agent { agent: AgentId(AGENT.into()), model: model.map(Into::into), effort: effort.map(Into::into) };
    open_launch(p, launch)
}

fn open_launch(p: &ProjectId, launch: Launch) -> Open {
    Open {
        project: p.clone(),
        launch,
        title: None,
        frame_title: None,
        at: crate::ports::At::Main(agentloft_protocol::MoveTo::Tab { before: None }),
        entry: None,
        size: Some((80, 24)),
        colours: Default::default(),
        cwd: None,
    }
}

fn guest() -> AgentOrigin {
    AgentOrigin::Guest { guest: GuestId("g1".into()), access: GuestAccess::Write }
}

async fn start(r: &Rig, origin: AgentOrigin, o: Open) -> Result<(TerminalId, bool), Refused> {
    tokio::time::timeout(Duration::from_secs(10), open_as(r.state.clone(), origin, Identity::LocalShell, o))
        .await
        .expect("a start answers in time")
}

fn no_tab_left(r: &Rig) {
    assert!(r.d.terminal_records().is_empty(), "a refused start leaves no tab");
}

/// A guest's work in a folder the agent does not trust starts nothing: a false answer or an error is no.
#[tokio::test]
async fn guest_open_untrusted_refused() {
    for answer in [
        Ok(serde_json::json!(false)),
        Ok(serde_json::json!("yes")),
        Err(WireError::new(agentloft_protocol::ErrorCode::Refused, "broken")),
    ] {
        let r = rig(true, Backends::default(), Default::default());
        r.hosts.inner.reply("agent.trusted", answer.clone());
        assert_eq!(start(&r, guest(), open(&r.p, None, None)).await, Err(Refused::Untrusted), "{answer:?}");
        assert_eq!(r.hosts.kinds(), ["agent.trusted"], "never asked to launch");
        let asked = r.hosts.inner.calls.lock().unwrap()[0].what.clone();
        let folder = r.folder.path().canonicalize().unwrap();
        assert_eq!(asked, CallPayload::AgentTrusted { folder: folder.to_string_lossy().into_owned() });
        no_tab_left(&r);
    }
}

/// An adapter that does not answer `trusted` in time has said no.
#[tokio::test]
async fn trusted_timeout_is_untrusted() {
    let knobs = crate::plugins::knobs::Knobs { trusted_ms: Some(50), ..Default::default() };
    let r = rig(true, Backends { silent: vec!["agent.trusted"], ..Default::default() }, knobs);
    let began = Instant::now();
    assert_eq!(start(&r, guest(), open(&r.p, None, None)).await, Err(Refused::Untrusted));
    assert!(began.elapsed() < Duration::from_secs(2), "waited {:?}", began.elapsed());
    assert_eq!(r.hosts.kinds(), ["agent.trusted"]);
    no_tab_left(&r);
}

/// Isolation an adapter cannot give refuses the start before the adapter is asked anything.
#[tokio::test]
async fn no_isolated_mode_refused() {
    for origin in [guest(), AgentOrigin::Unknown] {
        let r = rig(false, Backends::default(), Default::default());
        r.hosts.inner.reply("agent.trusted", Ok(serde_json::json!(true)));
        assert_eq!(start(&r, origin, open(&r.p, None, None)).await, Err(Refused::NoIsolatedMode));
        assert!(r.hosts.kinds().is_empty());
        no_tab_left(&r);
    }
}

/// A model or effort the adapter's last `detect` did not list refuses the start before anything is made.
#[tokio::test]
async fn an_unlisted_model_starts_nothing() {
    let r = rig(false, Backends::default(), Default::default());
    let choice = |id: &str| Choice { id: id.into(), label: id.into() };
    let detected = Detected {
        installed: true,
        version: None,
        signed_in: Some(true),
        models: vec![AgentModel { id: "opus".into(), label: "Opus".into(), efforts: vec![choice("max")] }],
        efforts: vec![],
        note: None,
    };
    r.d.set_detected(&PluginId(ADAPTER.into()), &detected, 1).unwrap();
    let refused = start(&r, AgentOrigin::Owner, open(&r.p, Some("gpt-4"), None)).await;
    assert_eq!(refused, Err(Refused::NotListed(detect::NotListed::Model("gpt-4".into()))));
    let refused = start(&r, AgentOrigin::Owner, open(&r.p, Some("opus"), Some("low"))).await;
    assert_eq!(refused, Err(Refused::NotListed(detect::NotListed::Effort("low".into()))));
    assert!(r.hosts.kinds().is_empty(), "the adapter was never asked");
    no_tab_left(&r);
}

/// An agent no adapter that is on offers is refused.
#[tokio::test]
async fn an_agent_without_an_adapter_is_refused() {
    let r = rig(false, Backends::default(), Default::default());
    let launch = Launch::Agent { agent: AgentId("nobody".into()), model: None, effort: None };
    let refused = start(&r, AgentOrigin::Owner, open_launch(&r.p, launch)).await;
    assert_eq!(refused, Err(Refused::NoAdapter(AgentId("nobody".into()))));
    no_tab_left(&r);
}

/// An adapter that fails its `launch` leaves no tab and no record; what it was told is the choice and no session.
#[tokio::test]
async fn a_failed_launch_leaves_no_tab() {
    let r = rig(false, Backends::default(), Default::default());
    r.hosts.inner.reply("agent.launch", Err(WireError::new(agentloft_protocol::ErrorCode::Refused, "no such CLI")));
    let refused = start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await;
    assert!(matches!(refused, Err(Refused::Adapter(_))), "{refused:?}");
    assert_eq!(r.hosts.kinds(), ["agent.launch"], "an owner's work asks no trust");
    let CallPayload::AgentLaunch(input) = r.hosts.inner.calls.lock().unwrap()[0].what.clone() else { panic!() };
    assert!(!input.isolated);
    assert_eq!((input.model, input.effort), (None, None));
    no_tab_left(&r);
}

/// Whose work a start is never widens: an agent of a guest's work, or a plugin acting for it, opens more of the
/// guest's work; a guest's act opens nothing.
#[test]
fn a_guest_origin_never_launders_into_owner() {
    let r = rig(true, Backends::default(), Default::default());
    let row = |origin: AgentOrigin| AgentRow {
        adapter: Some(PluginId(ADAPTER.into())),
        agent: AgentId(AGENT.into()),
        model: None,
        effort: None,
        isolated: false,
        origin,
        session: None,
        run: 1,
        leader: None,
    };
    let tab = |origin| {
        let launch = Launch::Agent { agent: AgentId(AGENT.into()), model: None, effort: None };
        match r.d.create_agent_terminal(NewTerminal::tab(&r.p, launch, None, &Identity::LocalShell), row(origin)) {
            Ok(crate::ports::Created::New(t)) => t.id,
            other => panic!("{other:?}"),
        }
    };
    let theirs = tab(guest());
    let mine = tab(AgentOrigin::Owner);
    let lost = tab(AgentOrigin::Unknown);
    let plugin = Identity::Plugin { id: PluginId("a.b".into()), project: None };
    let cause = |principal| CallFrom { principal, client: None, project: None, chain: vec![], guest: None };
    let of = |who: &Identity, from: Option<CallFrom>| origin_of(&r.state, who, from.as_ref());

    assert_eq!(of(&Identity::Agent { terminal: theirs }, None), Ok(guest()));
    assert_eq!(of(&plugin, Some(cause(FromPrincipal::Agent { terminal: theirs }))), Ok(guest()));
    assert_eq!(of(&Identity::Agent { terminal: lost }, None), Ok(AgentOrigin::Unknown));
    assert_eq!(of(&Identity::Agent { terminal: TerminalId(999) }, None), Ok(AgentOrigin::Unknown), "no such tab");
    assert_eq!(of(&Identity::Agent { terminal: mine }, None), Ok(AgentOrigin::Agent(mine)));
    assert_eq!(of(&plugin, Some(cause(FromPrincipal::Agent { terminal: mine }))), Ok(AgentOrigin::Agent(mine)));
    assert_eq!(of(&plugin, None), Ok(AgentOrigin::Plugin(PluginId("a.b".into()))));
    assert_eq!(of(&Identity::LocalShell, None), Ok(AgentOrigin::Owner));
    let guest_act = cause(FromPrincipal::Guest { access: GuestAccess::Write });
    assert_eq!(of(&plugin, Some(guest_act)), Err(Refused::GuestCause));
    let further_up =
        CallFrom { guest: Some(GuestAccess::Read), ..cause(FromPrincipal::Plugin { plugin: PluginId("c.d".into()) }) };
    assert_eq!(of(&plugin, Some(further_up)), Err(Refused::GuestCause));
    assert_eq!(of(&Identity::Guest { id: GuestId("g1".into()) }, None), Err(Refused::GuestCause));
    for o in [guest(), AgentOrigin::Unknown] {
        assert!(!unbound(&o), "{o:?} is isolated");
    }
}

/// A resume tells the adapter the session and never a model or an effort.
#[test]
fn resume_input_has_no_model() {
    let row = AgentRow {
        adapter: Some(PluginId(ADAPTER.into())),
        agent: AgentId(AGENT.into()),
        model: Some("opus".into()),
        effort: Some("max".into()),
        origin: AgentOrigin::Owner,
        isolated: false,
        session: SessionId::parse("s-1"),
        run: 2,
        leader: None,
    };
    let (p, dir) = (ProjectId("p".into()), std::path::Path::new("/w"));
    let session = SessionId::parse("s-1").unwrap();
    let CallPayload::AgentResume(r) = launch_input(&row, TerminalId(3), &p, dir, None, None, Some(&session)) else {
        panic!()
    };
    assert_eq!((r.launch.model, r.launch.effort, r.session_id), (None, None, session));
    let CallPayload::AgentLaunch(l) = launch_input(&row, TerminalId(3), &p, dir, None, None, None) else { panic!() };
    assert_eq!((l.model.as_deref(), l.effort.as_deref()), (Some("opus"), Some("max")));
}

/// An earlier run is ended only when its leader is the process kept: a pid now another program's is never touched.
#[test]
fn only_the_kept_leader_is_ended() {
    let kept = Leader { pid: 4242, started_at: 77 };
    let killed = std::cell::RefCell::new(Vec::new());
    let kill = |sid: i32, _: Duration| {
        killed.borrow_mut().push(sid);
        true
    };
    assert!(end_earlier_run_with(Some(kept), Duration::ZERO, |_| Some(77), kill));
    assert!(end_earlier_run_with(Some(kept), Duration::ZERO, |_| Some(78), kill), "someone else's");
    assert!(end_earlier_run_with(Some(kept), Duration::ZERO, |_| None, kill), "gone: what is left of it");
    assert!(end_earlier_run_with(None, Duration::ZERO, |_| Some(77), kill));
    assert_eq!(*killed.borrow(), [4242, 4242]);
    assert!(!end_earlier_run_with(Some(kept), Duration::ZERO, |_| Some(77), |_, _| false), "it will not stop");
}

/// The start time is read from the real process table: this process's own, and none for a pid that is not one.
#[test]
fn a_process_start_time_is_read() {
    let me = std::process::id();
    let at = process_start(me).expect("this process");
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_micros() as i64;
    assert!(at <= now && now - at < 3_600_000_000, "{at} vs {now}");
    assert_eq!(process_start(me), Some(at), "stable");
    assert_eq!(process_start(u32::MAX - 1), None);
}

/// `terminal.open` of an agent answers through its adapter: later, with the adapter's refusal as the call's answer;
/// a shell still answers at once.
#[tokio::test]
async fn an_agent_open_answers_through_its_adapter() {
    use crate::outbox::{Limits, Outbox};
    use crate::router::{Answer, Ask, Caller, ConnectionId};
    let r = rig(false, Backends::default(), Default::default());
    r.hosts.inner.reply("agent.launch", Err(WireError::new(agentloft_protocol::ErrorCode::Refused, "not installed")));
    let who = crate::state::owner();
    let caller = Caller::new(who.clone(), ConnectionId(7), Outbox::new(who, r.state.clone(), Limits::default()));
    let router = crate::router();
    let open = |launch| serde_json::json!({"project": r.p.0, "launch": launch, "cols": 80, "rows": 24});
    let agent = open(serde_json::json!({"kind": "agent", "agent": AGENT}));
    let now = router.dispatch(&r.state, &caller, "terminal.open", agent.clone()).unwrap_err();
    assert!(now.message.contains("answers later"), "{now:?}");
    let Answer::Later { future, .. } = router.handle(&r.state, &caller, "terminal.open", agent, Ask::default()).answer
    else {
        panic!("an agent's open waits for its adapter")
    };
    let refused = tokio::time::timeout(Duration::from_secs(10), future).await.unwrap().0.unwrap_err();
    assert!(refused.message.contains("not installed"), "{refused:?}");
    assert_eq!(r.hosts.kinds(), ["agent.launch"]);
    no_tab_left(&r);
    let shell =
        router.handle(&r.state, &caller, "terminal.open", open(serde_json::json!({"kind": "shell"})), Ask::default());
    assert!(matches!(shell.answer, Answer::Now(_)), "a shell answers at once");
}

/// An owner's start: the claim is kept with the adapter's session, the run starts with the adapter's argv in the
/// project's folder, its env reaches the pty only (never the record), and nothing it says replaces the run's token.
#[tokio::test]
async fn an_owner_start_keeps_the_claim_and_starts_the_adapter_s_program() {
    let r = rig(false, Backends::default(), Default::default());
    let launch = serde_json::json!({
        "argv": ["/bin/sh", "-c", "sleep 5"],
        "env": {"AGENT_SECRET": "s3cret"},
        "sessionId": "s-1",
    });
    r.hosts.inner.reply("agent.launch", Ok(launch));
    let (id, existing) = start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await.expect("started");
    assert!(!existing);
    let row = r.d.agent_row(id).expect("the record");
    assert_eq!(row.adapter, Some(PluginId(ADAPTER.into())));
    assert_eq!(
        (row.session, row.run, row.isolated, row.origin),
        (SessionId::parse("s-1"), 1, false, AgentOrigin::Owner)
    );
    let spawned = r.log.spawns();
    assert_eq!(spawned.len(), 1);
    let spec = &spawned[0];
    assert_eq!(spec.argv.as_deref(), Some(&["/bin/sh".to_string(), "-c".into(), "sleep 5".into()][..]));
    assert_eq!(spec.cwd, r.folder.path().canonicalize().unwrap());
    let env = |name: &str| spec.env.iter().filter(|(n, _)| n == name).map(|(_, v)| v.as_str()).collect::<Vec<_>>();
    assert_eq!(env("AGENT_SECRET"), ["s3cret"]);
    assert_eq!(env("KEEP"), ["1"]);
    assert!(env("AGENTLOFT_TOKEN").iter().all(|t| *t != "forged"), "{:?}", env("AGENTLOFT_TOKEN"));
    let stored: String =
        r.d.store()
            .read(|c| c.query_row("SELECT group_concat(coalesce(argv_json, ''), '') FROM terminals", [], |x| x.get(0)))
            .unwrap();
    assert!(!stored.contains("sleep") && !stored.contains("s3cret"), "the command line is never kept: {stored}");
    let tab = r.state.tab(id).expect("its tab");
    assert_eq!(tab.kind, agentloft_protocol::TabKind::Agent);
    assert_eq!(tab.title, "Stand-in");
    let CallPayload::AgentLaunch(input) = r.hosts.inner.calls.lock().unwrap()[0].what.clone() else { panic!() };
    assert_eq!(
        (input.terminal, input.folder.clone()),
        (id, r.folder.path().canonicalize().unwrap().to_string_lossy().into_owned())
    );
    assert_eq!(input.home, None, "no home declared");
}

fn adapter_id() -> PluginId {
    PluginId(ADAPTER.into())
}

/// The topics the owner's window was sent.
fn owner_topics(r: &Rig) -> impl Fn() -> Vec<String> {
    let outbox = crate::outbox::Outbox::new(crate::state::owner(), r.state.clone(), Default::default());
    r.fanout.add(crate::state::owner(), outbox.clone());
    move || {
        outbox
            .queued_text()
            .iter()
            .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap()["topic"].as_str().unwrap_or("").to_string())
            .collect()
    }
}

/// A check keeps the adapter's answer (across a restart: in the store) and tells the owner's windows twice: checking,
/// then what it found.
#[tokio::test]
async fn a_check_keeps_the_answer_and_tells_the_owner() {
    let r = rig(false, Backends::default(), Default::default());
    let topics = owner_topics(&r);
    let answer = serde_json::json!({"installed": true, "version": "1.2", "signedIn": true,
        "models": [{"id": "opus", "label": "Opus"}]});
    r.hosts.inner.reply("agent.detect", Ok(answer));
    detect::refresh(&r.state, &adapter_id()).await;
    let (kept, _) = r.d.detected(&adapter_id()).expect("kept");
    assert_eq!((kept.version.as_deref(), kept.models.len()), (Some("1.2"), 1));
    assert_eq!(r.state.detect.failed(&adapter_id()), None);
    assert_eq!(topics(), ["agents.changed", "agents.changed"]);
    assert_eq!(r.hosts.kinds(), ["agent.detect"]);
}

/// A check that fails, or does not answer in time, is `failed` with its words until one answers; what an earlier
/// check found is kept.
#[tokio::test(start_paused = true)]
async fn a_failed_check_is_failed_until_one_answers() {
    let r = rig(false, Backends { silent: vec!["agent.detect"], ..Default::default() }, Default::default());
    let earlier =
        Detected { installed: true, version: None, signed_in: None, models: vec![], efforts: vec![], note: None };
    r.d.set_detected(&adapter_id(), &earlier, 5).unwrap();
    detect::refresh(&r.state, &adapter_id()).await;
    assert_eq!(r.state.detect.failed(&adapter_id()).as_deref(), Some("no answer in time"));
    assert!(r.d.detected(&adapter_id()).is_some(), "the earlier answer stays");

    let r = rig(false, Backends::default(), Default::default());
    r.hosts.inner.reply("agent.detect", Err(WireError::new(agentloft_protocol::ErrorCode::Refused, "broken")));
    detect::refresh(&r.state, &adapter_id()).await;
    assert_eq!(r.state.detect.failed(&adapter_id()).as_deref(), Some("broken"));
    r.hosts.inner.reply("agent.detect", Ok(serde_json::json!({"installed": false})));
    detect::refresh(&r.state, &adapter_id()).await;
    assert_eq!(r.state.detect.failed(&adapter_id()), None, "answered");
}

/// An adapter that is on nowhere is never started to be asked.
#[tokio::test]
async fn an_adapter_that_is_off_is_never_asked() {
    let r = rig(false, Backends::default(), Default::default());
    let registry = Arc::new(ManyRecords::new(r._data.path().to_path_buf()));
    let mut record = test_record(ADAPTER, PluginScope::App, &[], Default::default());
    let mut manifest = (*record.manifest).clone();
    manifest.contributes.agent = Some(decl(false));
    record.manifest = Arc::new(manifest);
    registry.add(record);
    let mut state = Arc::try_unwrap(r.state).ok().expect("one state");
    state.plugins.registry = registry;
    detect::refresh(&state, &adapter_id()).await;
    assert!(r.hosts.kinds().is_empty());
}

/// What the menu shows: `Default` first in each list, the state from the answer, a failure or a check running.
#[test]
fn an_agent_shows_what_its_last_check_found() {
    let adapter = Adapter {
        record: Arc::new(test_record(ADAPTER, PluginScope::App, &["p"], Default::default())),
        decl: decl(true),
    };
    let found = |installed, signed_in| Detected {
        installed,
        version: Some("2".into()),
        signed_in,
        models: vec![AgentModel { id: "opus".into(), label: "Opus".into(), efforts: vec![] }],
        efforts: vec![Choice { id: "high".into(), label: "High".into() }],
        note: Some("words".into()),
    };
    let state = |kept: Option<Detected>, running, failed: Option<&str>| {
        detect::info(&adapter, kept.map(|d| (d, 0)).as_ref(), running, failed).state
    };
    use agentloft_protocol::AgentState as S;
    assert_eq!(state(Some(found(true, Some(true))), false, None), S::Ready);
    assert_eq!(state(Some(found(true, None)), false, None), S::Ready, "not known: no gate");
    assert_eq!(state(Some(found(true, Some(false))), false, None), S::NotSignedIn);
    assert_eq!(state(Some(found(false, None)), false, None), S::NotInstalled);
    assert_eq!(state(Some(found(true, Some(true))), false, Some("x")), S::Failed);
    assert_eq!(state(Some(found(true, Some(true))), true, Some("x")), S::Checking);
    assert_eq!(state(None, false, None), S::Checking);
    let info = detect::info(&adapter, Some(&(found(true, Some(true)), 0)), false, None);
    assert_eq!(info.models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["default", "opus"]);
    assert_eq!(info.efforts.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["default", "high"]);
    assert_eq!(info.checked_at.as_deref(), Some("1970-01-01T00:00:00.000Z"));
    assert_eq!((info.label.as_str(), info.isolated, info.version.as_deref()), ("Stand-in", true, Some("2")));
    let failed = detect::info(&adapter, None, false, Some("no answer in time"));
    assert_eq!((failed.state, failed.note.as_deref()), (S::Failed, Some("no answer in time")));
}
