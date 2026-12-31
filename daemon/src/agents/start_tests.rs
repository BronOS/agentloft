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

pub(crate) const ADAPTER: &str = "test.agent";
pub(crate) const AGENT: &str = "stand";
/// More calls than any one start makes: a start that loops fails at once.
const CALL_CAP: u32 = 20;

/// Scripted backends that leave the kinds named in `silent` unanswered for ever, and count every call.
#[derive(Default)]
pub(crate) struct Backends {
    inner: RecordingHosts,
    silent: Vec<&'static str>,
    /// Calls of these kinds answer only after this long.
    slow: Vec<(&'static str, Duration)>,
    count: AtomicU32,
    /// The backends' changes a test sends; none: the recording's own (never any).
    changes: Option<tokio::sync::broadcast::Sender<HostChangedData>>,
}

impl Backends {
    fn kinds(&self) -> Vec<String> {
        self.inner.calls.lock().unwrap().iter().map(|c| kind_of(&c.what)).collect()
    }

    /// The same without the check that goes with every start.
    fn starts(&self) -> Vec<String> {
        self.kinds().into_iter().filter(|k| k != "agent.detect").collect()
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
        if let Some((_, wait)) = self.slow.iter().find(|(k, _)| *k == kind) {
            let wait = *wait;
            return async move {
                tokio::time::sleep(wait).await;
                answer.await
            }
            .boxed();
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
        self.changes.as_ref().map_or_else(|| self.inner.changes(), |c| c.subscribe())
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

pub(crate) struct Rig {
    pub d: Arc<SqlDomains>,
    pub state: Arc<State>,
    hosts: Arc<Backends>,
    pub p: ProjectId,
    folder: tempfile::TempDir,
    _data: tempfile::TempDir,
    /// The data folder as the daemon is given it.
    data: PathBuf,
    log: Arc<crate::terminal::fake::FakeLog>,
    fanout: Arc<RecordingFanout>,
}

fn decl(isolated: bool, home: Option<serde_json::Value>) -> AgentDecl {
    let mut d = serde_json::json!({ "id": AGENT, "label": "Stand-in", "mark": "S", "isolated": isolated });
    if let Some(home) = home {
        d["home"] = home;
    }
    serde_json::from_value(d).unwrap()
}

/// A store with one project, the adapter on in it (with an isolated mode or not), and backends as `hosts`.
pub(crate) fn rig(isolated: bool, hosts: Backends, knobs: crate::plugins::knobs::Knobs) -> Rig {
    rig_with(isolated, hosts, knobs, Default::default(), None)
}

/// [`rig`] whose programs run as `script` says.
fn rig_with(
    isolated: bool,
    hosts: Backends,
    knobs: crate::plugins::knobs::Knobs,
    script: crate::terminal::fake::FakeScript,
    home: Option<serde_json::Value>,
) -> Rig {
    rig_in(isolated, hosts, knobs, script, home, false)
}

/// [`rig_with`] whose data folder is reached through a symlink when `linked` (as `/tmp` is on macOS).
fn rig_in(
    isolated: bool,
    hosts: Backends,
    knobs: crate::plugins::knobs::Knobs,
    script: crate::terminal::fake::FakeScript,
    home: Option<serde_json::Value>,
    linked: bool,
) -> Rig {
    rig_as(ADAPTER, isolated, hosts, knobs, script, home, linked)
}

/// [`rig_in`] with the adapter plugin `adapter`.
fn rig_as(
    adapter: &str,
    isolated: bool,
    hosts: Backends,
    knobs: crate::plugins::knobs::Knobs,
    script: crate::terminal::fake::FakeScript,
    home: Option<serde_json::Value>,
    linked: bool,
) -> Rig {
    let d = Arc::new(SqlDomains::memory(Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))))).unwrap());
    let folder = tempfile::tempdir().unwrap();
    let p = d.add(folder.path().canonicalize().unwrap()).unwrap().id;
    let data = tempfile::tempdir().unwrap();
    let data_dir = if linked {
        let real = data.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let link = data.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        link
    } else {
        data.path().to_path_buf()
    };
    let registry = Arc::new(ManyRecords::new(data_dir.clone()));
    let mut record = test_record(adapter, PluginScope::App, &[&p.0], Default::default());
    let mut manifest = (*record.manifest).clone();
    manifest.contributes.agent = Some(decl(isolated, home));
    manifest.capabilities.run = vec!["/bin/sh".into()];
    record.manifest = Arc::new(manifest);
    // The domain keeps the same records the registry reads (as the daemon's do).
    crate::plugins::ports::PluginRecords::set_plugin(d.as_ref(), Arc::new(record.clone()));
    registry.add(record);
    let hosts = Arc::new(hosts);
    let mut plugins = crate::plugins::Hub::fake();
    plugins.registry = registry;
    plugins.hosts = hosts.clone();
    plugins.knobs = Arc::new(knobs);
    let shim = crate::plugins::procs::children::Shim { exe: "/bin/false".into(), args: vec![], env: vec![] };
    plugins.work = Arc::new(crate::plugins::work::Work::with_children(
        data_dir.clone(),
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
        pages: d.clone(),
        folders: d.clone(),
        rooms: d.clone(),
        file_panes: d.clone(),
        save_temps: d.clone(),
        plugins,
    };
    let backend = crate::terminal::fake::FakeBackend::new(script);
    let log = backend.log.clone();
    let spawner = Spawner {
        backend: Some(Arc::new(backend)),
        grid: Arc::new(|c, r| Box::new(crate::terminal::fake::ReplayGrid::new(c, r))),
        env: Arc::new(|| vec![("AGENTLOFT_TOKEN".into(), "forged".into()), ("KEEP".into(), "1".into())]),
    };
    let state = Arc::new(State::new(spawner, ports));
    d.wire(fanout.clone(), state.live_status());
    state.wire_agents();
    Rig { d, state, hosts, p, folder, _data: data, data: data_dir, log, fanout }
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
        file: None,
        name: None,
        mode: None,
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
        modes: vec![],
        note: None,
        unusable: None,
    };
    r.d.set_detected(&PluginId(ADAPTER.into()), &detected, 1).unwrap();
    let refused = start(&r, AgentOrigin::Owner, open(&r.p, Some("gpt-4"), None)).await;
    assert_eq!(refused, Err(Refused::NotListed(detect::NotListed::Model("gpt-4".into()))));
    let refused = start(&r, AgentOrigin::Owner, open(&r.p, Some("opus"), Some("low"))).await;
    assert_eq!(refused, Err(Refused::NotListed(detect::NotListed::Effort("low".into()))));
    assert!(r.hosts.kinds().is_empty(), "the adapter was never asked");
    no_tab_left(&r);
}

/// A guest's work runs in no named mode: isolation was checked against the agent's plain one.
#[tokio::test]
async fn an_isolated_agent_takes_no_mode() {
    let r = rig(true, Backends::default(), Default::default());
    let code = Choice { id: "code".into(), label: "Code Mode".into() };
    let detected = Detected {
        installed: true,
        version: None,
        signed_in: Some(true),
        models: vec![],
        efforts: vec![],
        modes: vec![code],
        note: None,
        unusable: None,
    };
    r.d.set_detected(&PluginId(ADAPTER.into()), &detected, 1).unwrap();
    let asked = Open { mode: Some("code".into()), ..open(&r.p, None, None) };
    assert_eq!(start(&r, guest(), asked).await, Err(Refused::IsolatedInMode));
    let unlisted = Open { mode: Some("other".into()), ..open(&r.p, None, None) };
    let refused = start(&r, AgentOrigin::Owner, unlisted).await;
    assert_eq!(refused, Err(Refused::NotListed(detect::NotListed::Mode("other".into()))));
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
    assert_eq!(r.hosts.starts(), ["agent.launch"], "an owner's work asks no trust");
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
        label: None,
        mark: None,
        name: None,
        typed: false,
        mode: None,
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
    let cause = |principal| CallFrom {
        principal,
        client: None,
        project: None,
        chain: vec![],
        guest: None,
        handed: None,
        agent: None,
    };
    let of = |who: &Identity, from: Option<CallFrom>| origin_of(&r.state, who, from.as_ref());

    assert_eq!(of(&Identity::Agent { terminal: theirs }, None), Ok(guest()));
    assert_eq!(of(&plugin, Some(cause(FromPrincipal::Agent { terminal: theirs }))), Ok(guest()));
    assert_eq!(of(&Identity::Agent { terminal: lost }, None), Ok(AgentOrigin::Unknown));
    // A plugin acting for an isolated agent opens isolated work: never the agent's own, unbound origin.
    assert_eq!(of(&plugin, Some(cause(FromPrincipal::Agent { terminal: lost }))), Ok(AgentOrigin::Unknown));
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

/// A resume tells the adapter the session and the mode, and never a model or an effort.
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
        label: None,
        mark: None,
        name: None,
        typed: false,
        mode: Some("code".into()),
    };
    let (p, dir) = (ProjectId("p".into()), std::path::Path::new("/w"));
    let session = SessionId::parse("s-1").unwrap();
    let CallPayload::AgentResume(r) = launch_input(&row, TerminalId(3), &p, dir, None, None, Some(&session)) else {
        panic!()
    };
    assert_eq!((r.launch.model, r.launch.effort, r.session_id), (None, None, session));
    assert_eq!(r.launch.mode.as_deref(), Some("code"));
    let CallPayload::AgentLaunch(l) = launch_input(&row, TerminalId(3), &p, dir, None, None, None) else { panic!() };
    assert_eq!((l.model.as_deref(), l.effort.as_deref(), l.mode.as_deref()), (Some("opus"), Some("max"), Some("code")));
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
    assert!(end_earlier_run_with(Some(kept), Duration::ZERO, |_| Started::At(77), kill));
    assert!(end_earlier_run_with(Some(kept), Duration::ZERO, |_| Started::At(78), kill), "someone else's");
    assert!(end_earlier_run_with(Some(kept), Duration::ZERO, |_| Started::Gone, kill), "gone: what is left of it");
    assert!(end_earlier_run_with(Some(kept), Duration::ZERO, |_| Started::Unknown, kill), "not told: left");
    assert!(end_earlier_run_with(None, Duration::ZERO, |_| Started::At(77), kill));
    assert_eq!(*killed.borrow(), [4242, 4242], "a process whose start cannot be told is never killed");
    assert!(!end_earlier_run_with(Some(kept), Duration::ZERO, |_| Started::At(77), |_, _| false), "it will not stop");
}

/// The start time is read from the real process table: this process's own, and none for a pid that is not one.
#[test]
fn a_process_start_time_is_read() {
    let me = std::process::id();
    let at = process_start(me).expect("this process");
    // Only macOS gives a time; on Linux it is ticks since boot under the boot's id (`linux_start`).
    #[cfg(target_os = "macos")]
    {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_micros() as i64;
        assert!(at <= now && now - at < 3_600_000_000, "{at} vs {now}");
    }
    let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
    let later = process_start(child.id());
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(later.is_some_and(|later| later >= at), "a child starts no earlier: {later:?} vs {at}");
    assert_eq!(process_start(me), Some(at), "stable");
    assert_eq!(process_start(u32::MAX - 1), None);
}

/// On macOS a pid held by another user's process gives no start time: that process is unknown, never taken for gone, so
/// an earlier run's leader kept at that pid is left. A pid no process has is gone.
#[cfg(target_os = "macos")]
#[test]
fn another_user_s_process_is_unknown_and_left() {
    // Process 1 (launchd) is the system's: this user cannot read it.
    assert!(matches!(probe(1), Started::Unknown), "another user's process is unknown");
    assert!(matches!(probe(std::process::id()), Started::At(_)), "this process");
    let mut ended = std::process::Command::new("/usr/bin/true").spawn().unwrap();
    let pid = ended.id();
    ended.wait().unwrap();
    assert!(matches!(probe(pid), Started::Gone), "a pid with no process");
    let killed = std::cell::Cell::new(false);
    let kill = |_: i32, _: Duration| {
        killed.set(true);
        false
    };
    let kept = Leader { pid: 1, started_at: 1 };
    assert!(end_earlier_run_with(Some(kept), Duration::ZERO, probe, kill), "the start goes on");
    assert!(!killed.get(), "another user's process is never signalled");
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
    assert_eq!(r.hosts.starts(), ["agent.launch"]);
    no_tab_left(&r);
    let shell =
        router.handle(&r.state, &caller, "terminal.open", open(serde_json::json!({"kind": "shell"})), Ask::default());
    assert!(matches!(shell.answer, Answer::Now(_)), "a shell answers at once");
}

/// A name its opener gives is the agent's (kept in its row, shown with the agent, across a restart), never the tab's
/// title, which stays the adapter's default and so is never carried as the person's.
#[tokio::test]
async fn an_opener_s_name_names_the_agent_not_the_tab() {
    let r = rig(false, Backends::default(), Default::default());
    let launch = serde_json::json!({"argv": ["/bin/sh", "-c", "sleep 5"], "sessionId": "s-1"});
    r.hosts.inner.reply("agent.launch", Ok(launch));
    let mut o = open(&r.p, None, None);
    o.name = Some("reviewer".into());
    let (id, _) = start(&r, AgentOrigin::Agent(TerminalId(7)), o).await.expect("started");
    assert_eq!(r.d.agent_row(id).and_then(|row| row.name).as_deref(), Some("reviewer"));
    let agent = r.state.tab(id).and_then(|t| t.agent).expect("its agent");
    assert_eq!(agent.name.as_deref(), Some("reviewer"), "shown with the agent");
    assert_eq!(agent.label, "Stand-in", "the adapter's label stays its own");
    assert_eq!(agent.opened_by, Some(TerminalId(7)), "the agent whose act opened it");
    // It names the tab, which the person gave no title; a guest still sees the tab's own title.
    let tab = r.state.tab(id).expect("its tab");
    assert_eq!(tab.title, "reviewer", "the tab is named by its opener's name");
    assert_eq!(tab.guest_title, "Stand-in", "never the name, for a guest");
    // Its program's own title never replaces the name: not over the label start keeps, nor once the person cleared a
    // title of theirs (the record then holds none).
    r.d.set_program_title(id, "claude: thinking".into());
    assert_eq!(r.state.tab(id).expect("its tab").title, "reviewer", "over the program's title");
    r.state.records.update_terminal(id, crate::ports::TerminalChange { title: Some(String::new()) }).unwrap();
    let tab = r.state.tab(id).expect("its tab");
    assert_eq!(tab.title, "reviewer", "a cleared title: the name, over the program's");
    r.state.records.update_terminal(id, crate::ports::TerminalChange { title: Some("webhooks".into()) }).unwrap();
    let tab = r.state.tab(id).expect("its tab");
    assert_eq!((tab.title.as_str(), tab.guest_title.as_str()), ("webhooks", "webhooks"), "the person's title wins");
    let record = r.d.terminal_records().into_iter().find(|t| t.id == id).expect("its record");
    assert_ne!(record.title.as_deref(), Some("reviewer"), "never the person's title");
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
    // The program by its real path: `/bin/sh` is a link on many Linux systems.
    let sh = std::fs::canonicalize("/bin/sh").unwrap().to_string_lossy().into_owned();
    assert_eq!(spec.argv.as_deref(), Some(&[sh, "-c".into(), "sleep 5".into()][..]));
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
    let earlier = Detected {
        installed: true,
        version: None,
        signed_in: None,
        models: vec![],
        efforts: vec![],
        modes: vec![],
        note: None,
        unusable: None,
    };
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

/// A check that failed (its backend was restarting) is made again once a backend of that adapter is ready; another
/// state, another plugin or an adapter whose check answered asks nothing.
#[tokio::test]
async fn a_failed_check_is_made_again_once_its_backend_is_ready() {
    let (tx, _) = tokio::sync::broadcast::channel(8);
    let r = rig(false, Backends { changes: Some(tx.clone()), ..Default::default() }, Default::default());
    let down = WireError::new(agentloft_protocol::ErrorCode::Unavailable, "the backend is not running");
    r.hosts.inner.reply("agent.detect", Err(down));
    detect::refresh(&r.state, &adapter_id()).await;
    assert!(r.state.detect.failed(&adapter_id()).is_some());
    r.hosts.inner.reply("agent.detect", Ok(serde_json::json!({"installed": true})));
    let watching = detect::recheck_when_ready(&r.state);
    let change = |plugin: &str, state| HostChangedData {
        plugin: PluginId(plugin.into()),
        host: agentloft_protocol::HostStatus {
            project: None,
            state,
            pid: None,
            since: String::new(),
            restarts: 0,
            holds: vec![],
            last_exit: None,
        },
    };
    tx.send(change(ADAPTER, agentloft_protocol::HostState::Starting)).unwrap();
    tx.send(change("someone.else", agentloft_protocol::HostState::Ready)).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(r.hosts.kinds(), ["agent.detect"], "only a ready backend of a failed adapter");
    tx.send(change(ADAPTER, agentloft_protocol::HostState::Ready)).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while r.state.detect.failed(&adapter_id()).is_some() {
        assert!(Instant::now() < deadline, "checked again");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(r.d.detected(&adapter_id()).map(|(d, _)| d.installed), Some(true));
    tx.send(change(ADAPTER, agentloft_protocol::HostState::Ready)).unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(r.hosts.kinds(), ["agent.detect", "agent.detect"], "an answered adapter is not asked again");
    watching.abort();
}

/// A change to an agent the status makes (a text queued for it, a report) reaches the tab's viewers.
#[tokio::test]
async fn an_agent_s_change_reaches_its_viewers() {
    let r = rig(false, Backends::default(), Default::default());
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, None, 1, None));
    let topics = owner_topics(&r);
    r.state.agents.touch(id);
    assert_eq!(topics(), ["terminal.changed"]);
}

/// The daemon's own lines about an adapter's agents go in that adapter's log.
#[test]
fn an_adapter_note_goes_in_its_log() {
    let data = tempfile::tempdir().unwrap();
    let note = crate::state::adapter_note(data.path(), Arc::new(crate::ports::SystemClock));
    note(&adapter_id(), "a status it does not know: dancing");
    let dir = agentloft_protocol::paths::plugin_dirs(data.path()).logs;
    let log = std::fs::read_to_string(dir.join(format!("{ADAPTER}.log"))).unwrap();
    assert!(log.contains("a status it does not know: dancing"), "{log}");
}

/// An adapter that is on nowhere is never started to be asked.
#[tokio::test]
async fn an_adapter_that_is_off_is_never_asked() {
    let r = rig(false, Backends::default(), Default::default());
    let registry = Arc::new(ManyRecords::new(r._data.path().to_path_buf()));
    let mut record = test_record(ADAPTER, PluginScope::App, &[], Default::default());
    let mut manifest = (*record.manifest).clone();
    manifest.contributes.agent = Some(decl(false, None));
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
        decl: decl(true, None),
    };
    let found = |installed, signed_in| Detected {
        installed,
        version: Some("2".into()),
        signed_in,
        models: vec![AgentModel { id: "opus".into(), label: "Opus".into(), efforts: vec![] }],
        efforts: vec![Choice { id: "high".into(), label: "High".into() }],
        modes: vec![],
        note: Some("words".into()),
        unusable: None,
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
    let gated = Detected { unusable: Some("needs 2.1 or later".into()), ..found(true, Some(true)) };
    let info = detect::info(&adapter, Some(&(gated, 0)), false, None);
    assert_eq!((info.state, info.note.as_deref()), (S::Failed, Some("needs 2.1 or later")));
    let missing = Detected { unusable: Some("x".into()), ..found(false, None) };
    assert_eq!(state(Some(missing), false, None), S::NotInstalled, "not installed says so first");
    let info = detect::info(&adapter, Some(&(found(true, Some(true)), 0)), false, None);
    assert_eq!(info.models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["default", "opus"]);
    assert_eq!(info.efforts.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["default", "high"]);
    assert_eq!(info.checked_at.as_deref(), Some("1970-01-01T00:00:00.000Z"));
    assert_eq!((info.label.as_str(), info.isolated, info.version.as_deref()), ("Stand-in", true, Some("2")));
    let failed = detect::info(&adapter, None, false, Some("no answer in time"));
    assert_eq!((failed.state, failed.note.as_deref()), (S::Failed, Some("no answer in time")));
}

pub(crate) fn kept_row(origin: AgentOrigin, session: Option<&str>, run: u32, leader: Option<Leader>) -> AgentRow {
    AgentRow {
        adapter: Some(adapter_id()),
        agent: AgentId(AGENT.into()),
        model: Some("opus".into()),
        effort: None,
        isolated: !unbound(&origin),
        origin,
        session: session.and_then(SessionId::parse),
        run,
        leader,
        label: None,
        mark: None,
        name: None,
        typed: false,
        mode: None,
    }
}

/// A tab an earlier daemon left: its record as it kept it, after a run that was signed in.
pub(crate) fn kept_tab(r: &Rig, row: AgentRow) -> TerminalId {
    let launch = Launch::Agent { agent: row.agent.clone(), model: row.model.clone(), effort: None };
    match r.d.create_agent_terminal(NewTerminal::tab(&r.p, launch, None, &Identity::LocalShell), row) {
        Ok(crate::ports::Created::New(t)) => {
            assert!(t.sign_in, "until its run is known to be signed in");
            let run = r.d.agent_row(t.id).unwrap().run;
            r.d.show_run(t.id, run + 1, false);
            assert!(r.state.tab(t.id).unwrap().sign_in, "another run's word is not this one's");
            r.d.show_run(t.id, run, false);
            t.id
        }
        other => panic!("{other:?}"),
    }
}

/// That no guest may see a run is kept with the run, before its program starts: a store that refuses starts nothing.
#[tokio::test]
async fn a_run_that_cannot_be_kept_private_does_not_start() {
    let r = rig(false, Backends::default(), Default::default());
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 4, None));
    let refuse = "CREATE TEMP TRIGGER t BEFORE UPDATE OF sign_in ON terminals BEGIN SELECT RAISE(ABORT, 'full'); END";
    r.d.store().write(|tx| tx.execute_batch(refuse)).unwrap();
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh", "-c", "sleep 5"]})));
    let adapter = adapter_for(&r.state, &AgentId(AGENT.into()), &r.p).unwrap();
    let (row, size) = (r.d.agent_row(id).unwrap(), ((80, 24), Default::default()));
    let started = start_run(&r.state, &adapter, id, &r.p, r.folder.path(), row, None, size, 5, None).await;
    assert!(matches!(started, Err(Refused::Unavailable(_))), "{started:?}");
    assert!(r.log.spawns().is_empty());
    assert_eq!(r.d.agent_row(id).unwrap().run, 4, "the tab is as its last run left it");
}

fn why(r: &Rig, id: TerminalId) -> (agentloft_protocol::TabState, Option<agentloft_protocol::AgentNote>) {
    let tab = r.state.tab(id).expect("its tab");
    (tab.state, tab.agent.and_then(|a| a.why))
}

/// Where a kept agent tab stands at a daemon start: only the owner's work with a session and its adapter on resumes.
#[test]
fn a_restored_agent_resumes_only_the_owner_s_work_with_a_session() {
    use agentloft_protocol::{AgentNote as N, TabState as S};
    let row = |origin, session| kept_row(origin, session, 1, None);
    assert_eq!(restored(Some(&row(AgentOrigin::Owner, Some("s"))), true), (S::Resuming, N::Resuming));
    assert_eq!(restored(Some(&row(AgentOrigin::Agent(TerminalId(2)), Some("s"))), true), (S::Resuming, N::Resuming));
    assert_eq!(restored(Some(&row(AgentOrigin::Owner, None)), true), (S::Stopped, N::NoSession));
    assert_eq!(restored(Some(&row(guest(), Some("s"))), true), (S::Stopped, N::GuestStarted));
    assert_eq!(restored(Some(&row(AgentOrigin::Unknown, Some("s"))), true), (S::Stopped, N::GuestStarted));
    assert_eq!(restored(Some(&row(AgentOrigin::Owner, Some("s"))), false), (S::Stopped, N::NoAdapter));
    assert_eq!(restored(None, true), (S::Stopped, N::NoAdapter));
}

/// After a restart the owner's agent resumes its session (never told a model), and its run number goes on.
#[tokio::test]
async fn run_numbers_continue_after_a_restart() {
    let r = rig(false, Backends::default(), Default::default());
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 4, None));
    r.hosts.inner.reply("agent.resume", Ok(serde_json::json!({"argv": ["/bin/sh", "-c", "sleep 5"]})));
    let report = r.state.restore().await;
    assert_eq!(report.resuming, 1);
    assert_eq!(why(&r, id), (agentloft_protocol::TabState::Resuming, Some(agentloft_protocol::AgentNote::Resuming)));
    tokio::time::timeout(Duration::from_secs(10), after_listen(r.state.clone())).await.unwrap();
    assert_eq!(r.hosts.starts(), ["agent.resume"]);
    let CallPayload::AgentResume(input) = r.hosts.inner.calls.lock().unwrap()[0].what.clone() else { panic!() };
    assert_eq!((input.session_id.as_str(), input.launch.model, input.launch.terminal), ("s-1", None, id));
    let tab = r.state.tab(id).unwrap();
    assert_eq!((tab.run, tab.state), (5, agentloft_protocol::TabState::Running));
    assert_eq!(r.d.agent_row(id).unwrap().run, 5, "kept for the next restart");
    assert_eq!(r.d.agent_row(id).unwrap().session, SessionId::parse("s-1"), "the session stays");
}

/// A tab with no session to resume, or a guest's work, waits stopped and says why; nothing is asked of the adapter.
#[tokio::test]
async fn no_session_is_stopped_and_a_guest_started_tab_waits() {
    use agentloft_protocol::{AgentNote as N, TabState as S};
    let r = rig(true, Backends::default(), Default::default());
    let none = kept_tab(&r, kept_row(AgentOrigin::Owner, None, 1, None));
    let theirs = kept_tab(&r, kept_row(guest(), Some("s-2"), 1, None));
    r.state.restore().await;
    tokio::time::timeout(Duration::from_secs(10), after_listen(r.state.clone())).await.unwrap();
    assert!(r.hosts.kinds().is_empty(), "{:?}", r.hosts.kinds());
    assert_eq!(why(&r, none), (S::Stopped, Some(N::NoSession)));
    assert_eq!(why(&r, theirs), (S::Stopped, Some(N::GuestStarted)));
    assert!(r.log.spawns().is_empty());
}

/// A resume the adapter refuses leaves the tab stopped with `resumeFailed`, its agent no longer resuming; "Start a new
/// session" (`fresh`) then launches anew.
#[tokio::test]
async fn a_failed_resume_is_stopped_and_fresh_starts_anew() {
    use agentloft_protocol::{AgentNote as N, TabState as S};
    let r = rig(false, Backends::default(), Default::default());
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, None));
    r.hosts.inner.reply("agent.resume", Err(WireError::new(agentloft_protocol::ErrorCode::Refused, "gone")));
    r.state.restore().await;
    assert_eq!(r.state.agents.view(id).unwrap().status, agentloft_protocol::AgentStatus::Starting, "resuming");
    after_listen(r.state.clone()).await;
    assert_eq!(why(&r, id), (S::Stopped, Some(N::ResumeFailed)));
    assert_eq!(r.state.agents.view(id).unwrap().status, agentloft_protocol::AgentStatus::Exited, "no longer resuming");
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-2"})));
    let run = run_again(&r.state, id, true, None).await.expect("a new session");
    assert_eq!(run, 2);
    assert_eq!(r.hosts.starts(), ["agent.resume", "agent.launch"]);
    assert_eq!(r.d.agent_row(id).unwrap().session, SessionId::parse("s-2"));
    assert_eq!(r.state.tab(id).unwrap().state, S::Running);
}

/// A process of its own session, as an agent an earlier daemon started (that daemon was killed, not stopped).
fn earlier_run(script: &str) -> std::process::Child {
    use std::os::unix::process::CommandExt;
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.args(["-c", script]);
    // SAFETY: setsid only makes the child the leader of a new session, as a pty's program is.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    cmd.spawn().unwrap()
}

fn alive(child: &mut std::process::Child) -> bool {
    child.try_wait().unwrap().is_none()
}

/// An earlier run still alive at a resume is ended first, by its kept pid and start time (a real process); a process
/// that has that pid but started at another time is someone else's and is left alone.
#[tokio::test]
async fn a_live_earlier_run_is_killed() {
    let r = rig(false, Backends::default(), quick_kill());
    let mut child = earlier_run("trap '' HUP; sleep 60");
    let pid = child.id();
    let started_at = process_start(pid).expect("its start");
    let mut stranger = earlier_run("sleep 60");
    let wrong = Leader { pid: stranger.id(), started_at: process_start(stranger.id()).unwrap() - 1 };
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, Some(Leader { pid, started_at })));
    let other = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-9"), 1, Some(wrong)));
    r.hosts.inner.reply("agent.resume", Ok(serde_json::json!({"argv": ["/bin/sh"]})));
    r.state.restore().await;
    tokio::time::timeout(Duration::from_secs(20), after_listen(r.state.clone())).await.unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while alive(&mut child) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!alive(&mut child), "the earlier run was ended, its HUP trap past");
    assert!(alive(&mut stranger), "another process with that pid is never touched");
    assert_eq!(r.state.tab(id).unwrap().state, agentloft_protocol::TabState::Running);
    assert_eq!(r.state.tab(other).unwrap().state, agentloft_protocol::TabState::Running);
    let _ = stranger.kill();
    let _ = stranger.wait();
}

fn quick_kill() -> crate::plugins::knobs::Knobs {
    crate::plugins::knobs::Knobs { kill_wait_ms: Some(300), ..Default::default() }
}

/// An earlier run that will not go is never run beside: the tab stays stopped, says the start failed, and the adapter
/// is not asked. (That a real process that ignores its hangup is ended is `a_live_earlier_run_is_killed`.)
#[tokio::test]
async fn the_earlier_run_that_will_not_stop_stays_stopped() {
    let r = rig(false, Backends::default(), quick_kill());
    let leader = Leader { pid: 4242, started_at: 1 };
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, Some(leader)));
    r.hosts.inner.reply("agent.resume", Ok(serde_json::json!({"argv": ["/bin/sh"]})));
    r.state.restore().await;
    let refused = run_again_with(&r.state, id, false, None, |_, _| false).await;
    assert!(matches!(refused, Err(Refused::Unavailable(_))), "{refused:?}");
    assert_eq!(why(&r, id), (agentloft_protocol::TabState::Stopped, Some(agentloft_protocol::AgentNote::StartFailed)));
    assert!(r.hosts.kinds().is_empty(), "the adapter is not asked while the earlier run lives");
    assert!(r.log.spawns().is_empty());
}

async fn until_exited(r: &Rig, id: TerminalId) -> agentloft_protocol::TabInfo {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let tab = r.state.tab(id).unwrap();
        if matches!(tab.state, agentloft_protocol::TabState::Exited { .. }) || Instant::now() > deadline {
            return tab;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// A resumed agent that ends within moments offers "Start a new session"; a new session that ends offers it too.
#[tokio::test]
async fn a_resume_that_ends_at_once_offers_a_new_session() {
    let script = crate::terminal::fake::FakeScript { exit: Some(Some(1)), ..Default::default() };
    let r = rig_with(false, Backends::default(), Default::default(), script, None);
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, None));
    r.hosts.inner.reply("agent.resume", Ok(serde_json::json!({"argv": ["/bin/sh"]})));
    r.state.restore().await;
    after_listen(r.state.clone()).await;
    let tab = until_exited(&r, id).await;
    assert!(matches!(tab.state, agentloft_protocol::TabState::Exited { .. }), "{:?}", tab.state);
    assert!(tab.agent.unwrap().fresh_offer, "a new session is offered first");
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-2"})));
    run_again(&r.state, id, true, None).await.expect("a new session");
    let tab = until_exited(&r, id).await;
    assert!(tab.agent.unwrap().fresh_offer, "any ended run with a session offers it");
}

/// An agent whose run had a session offers a new session beside Run again after any exit, a clean one too; a run
/// with no session has nothing to resume, so offers none.
#[tokio::test]
async fn any_exit_with_a_session_offers_a_new_session() {
    for (session, offered) in [(Some("s-1"), true), (None, false)] {
        let script = crate::terminal::fake::FakeScript { exit: Some(Some(0)), ..Default::default() };
        let r = rig_with(false, Backends::default(), Default::default(), script, None);
        let never = agentloft_protocol::SettingChange::CloseOnExit(agentloft_protocol::CloseOnExit::Never);
        crate::ports::SettingsStore::set(&*r.d, never).expect("kept open");
        let mut reply = serde_json::json!({"argv": ["/bin/sh"]});
        if let Some(s) = session {
            reply["sessionId"] = s.into();
        }
        r.hosts.inner.reply("agent.launch", Ok(reply));
        let (id, _) = start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await.expect("started");
        let tab = until_exited(&r, id).await;
        assert!(matches!(tab.state, agentloft_protocol::TabState::Exited { code: Some(0), .. }), "{:?}", tab.state);
        assert_eq!(tab.agent.unwrap().fresh_offer, offered, "session {session:?}");
    }
}

/// Every terminal core starts, a shell or an agent, finds the daemon's own `aloft` first: `<data>/bin` leads its
/// PATH, before the login PATH an adapter gives an agent.
#[tokio::test]
async fn every_terminal_has_the_daemon_s_bin_first_on_its_path() {
    let r = rig_with(false, Backends::default(), Default::default(), Default::default(), None);
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-1"})));
    start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await.expect("started");
    let shell = r.state.spawn_program(
        TerminalId(99),
        &r.p,
        None,
        Vec::new(),
        r.folder.path().to_path_buf(),
        ((80, 24), Default::default()),
        1,
    );
    shell.expect("a shell");
    let bin = crate::agents::bin::dir(&r.data).to_string_lossy().into_owned();
    for spec in r.log.spawns() {
        let path: Vec<&str> = spec.env.iter().filter(|(n, _)| n == "PATH").map(|(_, v)| v.as_str()).collect();
        assert_eq!(path.len(), 1, "{path:?}");
        let mut dirs = path[0].split(':');
        assert_eq!(dirs.next(), Some(bin.as_str()), "{path:?}");
        assert!(dirs.all(|d| d != bin), "once: {path:?}");
    }
    assert_eq!(r.log.spawns().len(), 2);
}

/// The home's folder the adapter is told (it keys what it writes there by that path) is byte for byte the one the
/// agent's environment names.
#[tokio::test]
async fn the_home_the_adapter_is_told_is_the_one_the_agent_gets() {
    let home = serde_json::json!({"env": "QA_HOME"});
    let r = rig_with(false, Backends::default(), Default::default(), Default::default(), Some(home));
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-1"})));
    let (id, _) = start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await.expect("started");
    let CallPayload::AgentLaunch(input) = r.hosts.inner.calls.lock().unwrap()[0].what.clone() else { panic!() };
    let told = input.home.expect("a home is declared");
    let spawned = r.log.spawns();
    let given: Vec<&str> = spawned[0].env.iter().filter(|(n, _)| n == "QA_HOME").map(|(_, v)| v.as_str()).collect();
    assert_eq!(given, [told.as_str()]);
    let path = crate::agents::home::path(&r.data.canonicalize().unwrap(), &adapter_id(), id);
    assert_eq!(told, path.to_string_lossy(), "the home's own path, as core makes it");
}

/// A data folder reached through a symlink: the adapter is told the home's real path (Codex keys its trusted hooks by
/// it), and the agent's environment names the same one.
#[tokio::test]
async fn the_home_is_told_by_its_real_path() {
    let home = serde_json::json!({"env": "QA_HOME"});
    let r = rig_in(false, Backends::default(), Default::default(), Default::default(), Some(home), true);
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-1"})));
    let (id, _) = start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await.expect("started");
    let CallPayload::AgentLaunch(input) = r.hosts.inner.calls.lock().unwrap()[0].what.clone() else { panic!() };
    let told = PathBuf::from(input.home.expect("a home is declared"));
    let real = crate::agents::home::path(&r.data.canonicalize().unwrap(), &adapter_id(), id);
    assert_eq!(told, real, "no link on the way");
    assert_eq!(told.canonicalize().unwrap(), told);
    let spawned = r.log.spawns();
    let given: Vec<&str> = spawned[0].env.iter().filter(|(n, _)| n == "QA_HOME").map(|(_, v)| v.as_str()).collect();
    assert_eq!(given, [real.to_string_lossy()]);
}

/// A tab keeps its agent's name and mark as its adapter declared them: with that adapter gone it still shows them,
/// not the agent's id.
#[tokio::test]
async fn a_tab_whose_adapter_is_gone_keeps_its_agent_s_name() {
    let r = rig(false, Backends::default(), Default::default());
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-1"})));
    let (id, _) = start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await.expect("started");
    let row = r.d.agent_row(id).unwrap();
    assert_eq!((row.label.as_deref(), row.mark.as_deref()), (Some("Stand-in"), Some("S")));

    let mut gone = kept_row(AgentOrigin::Owner, Some("s-2"), 1, None);
    gone.adapter = Some(PluginId("uninstalled.adapter".into()));
    (gone.label, gone.mark) = (Some("Claude Code".into()), Some("C".into()));
    let id = kept_tab(&r, gone);
    r.state.restore().await;
    let agent = r.state.tab(id).unwrap().agent.unwrap();
    assert_eq!((agent.label.as_str(), agent.mark.as_str()), ("Claude Code", "C"));
    assert_eq!(agent.why, Some(agentloft_protocol::AgentNote::NoAdapter));
}

/// A running agent's model shows as its adapter's check listed it (its label); the record keeps its id, and a model
/// the list no longer has shows by its id.
#[tokio::test]
async fn an_agent_s_model_shows_by_its_label() {
    let r = rig(false, Backends::default(), Default::default());
    let answer = serde_json::json!({"installed": true, "models": [{"id": "qa-model-b", "label": "QA model B"}]});
    r.hosts.inner.reply("agent.detect", Ok(answer));
    detect::refresh(&r.state, &adapter_id()).await;
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-1"})));
    let (id, _) = start(&r, AgentOrigin::Owner, open(&r.p, Some("qa-model-b"), None)).await.expect("started");
    let tab = r.state.tab(id).unwrap();
    assert_eq!(tab.state, agentloft_protocol::TabState::Running);
    assert_eq!(tab.agent.unwrap().model.as_deref(), Some("QA model B"));
    assert_eq!(r.d.agent_row(id).unwrap().model.as_deref(), Some("qa-model-b"), "the record keeps the id");

    let mut gone = kept_row(AgentOrigin::Owner, None, 1, None);
    gone.model = Some("retired-model".into());
    let id = kept_tab(&r, gone);
    r.state.restore().await;
    assert_eq!(r.state.tab(id).unwrap().agent.unwrap().model.as_deref(), Some("retired-model"));
}

/// Run again on an agent whose run ended, and the adapter refuses the resume: the tab keeps its ended run and says the
/// session did not resume, so "Start a new session" is offered; that fresh start then runs.
#[tokio::test]
async fn a_failed_run_again_says_the_session_did_not_resume() {
    let script = crate::terminal::fake::FakeScript { exit: Some(Some(5)), ..Default::default() };
    let r = rig_with(false, Backends::default(), Default::default(), script, None);
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-1"})));
    let (id, _) = start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await.expect("started");
    let tab = until_exited(&r, id).await;
    assert!(matches!(tab.state, agentloft_protocol::TabState::Exited { .. }), "{:?}", tab.state);
    r.hosts.inner.reply("agent.resume", Err(WireError::new(agentloft_protocol::ErrorCode::Refused, "gone")));
    run_again(&r.state, id, false, None).await.expect_err("the resume fails");
    let agent = r.state.tab(id).unwrap().agent.unwrap();
    assert_eq!(agent.why, Some(agentloft_protocol::AgentNote::ResumeFailed), "{agent:?}");
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-2"})));
    run_again(&r.state, id, true, None).await.expect("a new session");
    let agent = r.state.tab(id).unwrap().agent.unwrap();
    assert_eq!(agent.why, None, "a run that started says nothing of the failed one");
}

/// An `end` that takes a while, as a stuck earlier run's would: the window a second Run again lands in.
fn slow_end(_: Option<Leader>, _: Duration) -> bool {
    std::thread::sleep(Duration::from_millis(300));
    true
}

/// Two Run agains of one stopped agent tab at once (a double click, two windows): one run starts, the other is
/// refused at once and leaves the tab as the first makes it, so two programs never write one session.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_run_agains_at_once_start_one_run() {
    for slow in [true, false] {
        let r = rig(false, Backends::default(), Default::default());
        let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, None));
        r.hosts.inner.reply("agent.resume", Ok(serde_json::json!({"argv": ["/bin/sh", "-c", "sleep 30"]})));
        r.state.restore().await;
        let end: fn(Option<Leader>, Duration) -> bool = if slow { slow_end } else { end_earlier_run };
        let (a, b) = tokio::join!(
            run_again_with(&r.state, id, false, None, end),
            run_again_with(&r.state, id, false, None, end)
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(usize::from(a.is_ok()) + usize::from(b.is_ok()), 1, "slow {slow}: {a:?} {b:?}");
        assert_eq!(r.log.spawns().len(), 1, "slow {slow}");
        let tab = r.state.tab(id).unwrap();
        assert_eq!(tab.state, agentloft_protocol::TabState::Running, "slow {slow}");
        assert_eq!(tab.agent.unwrap().why, None, "the refused one leaves no note: slow {slow}");
    }
}

/// A run registered while another run of its tab still runs is refused and ended; the running one stays.
#[tokio::test]
async fn a_second_live_run_of_a_tab_is_refused() {
    let r = rig(false, Backends::default(), Default::default());
    let spawn = |run| {
        r.state.spawn_program(
            TerminalId(7),
            &r.p,
            None,
            Vec::new(),
            r.folder.path().to_path_buf(),
            ((80, 24), Default::default()),
            run,
        )
    };
    r.state.register(spawn(1).expect("run 1")).expect("registered");
    let second = r.state.register(spawn(2).expect("run 2"));
    assert!(second.is_err(), "{second:?}");
    assert_eq!(r.state.terminal(TerminalId(7)).map(|l| l.run), Some(1));
}

/// An open whose caller stops waiting (its connection closed, it cancelled, its time ran out) while the adapter is
/// still asked leaves nothing: no tab, no program, no home.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dropped_open_leaves_nothing() {
    let hosts = Backends { slow: vec![("agent.launch", Duration::from_millis(400))], ..Default::default() };
    let r = rig_with(false, hosts, Default::default(), Default::default(), Some(serde_json::json!({"env": "X_HOME"})));
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-1"})));
    let opening = open_as(r.state.clone(), AgentOrigin::Owner, Identity::LocalShell, open(&r.p, None, None));
    assert!(tokio::time::timeout(Duration::from_millis(150), opening).await.is_err(), "the open was cut");
    let id = r.d.terminal_records().first().map(|t| t.id).expect("the tab was made");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !r.d.terminal_records().is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(r.d.terminal_records().is_empty(), "the tab is left");
    assert!(r.log.spawns().is_empty(), "a program started");
    assert!(!crate::agents::home::path(&r.data, &adapter_id(), id).exists(), "its home is left");
}

/// A Run again whose caller stops waiting while the adapter is asked runs to its end: the run starts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dropped_run_again_runs_to_its_end() {
    let hosts = Backends { slow: vec![("agent.resume", Duration::from_millis(300))], ..Default::default() };
    let r = rig(false, hosts, Default::default());
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, None));
    r.hosts.inner.reply("agent.resume", Ok(serde_json::json!({"argv": ["/bin/sh", "-c", "sleep 30"]})));
    r.state.restore().await;
    let again = run_again(&r.state, id, false, None);
    assert!(tokio::time::timeout(Duration::from_millis(100), again).await.is_err(), "the Run again was cut");
    let deadline = Instant::now() + Duration::from_secs(5);
    while r.log.spawns().is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(r.log.spawns().len(), 1);
    assert_eq!(r.state.tab(id).unwrap().state, agentloft_protocol::TabState::Running);
}

/// A tab closed while its Run again is under way leaves no home behind: what the start made after the close goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_tab_closed_while_it_starts_again_leaves_no_home() {
    let home = serde_json::json!({"env": "X_HOME"});
    let r = rig_with(false, Backends::default(), Default::default(), Default::default(), Some(home));
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, None));
    r.hosts.inner.reply("agent.resume", Ok(serde_json::json!({"argv": ["/bin/sh", "-c", "sleep 30"]})));
    r.state.restore().await;
    let s = r.state.clone();
    let again = tokio::spawn(async move { run_again_with(&s, id, false, None, slow_end).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    r.state.close(id).expect("closed");
    assert!(again.await.unwrap().is_err(), "a closed tab starts nothing");
    let path = crate::agents::home::path(&r.data, &adapter_id(), id);
    assert!(!path.exists(), "the closed tab's home is left: {}", path.display());
}

/// A run that ends at once, before its start is told to the status, still shows exited (never starting for good).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_that_ends_at_once_shows_exited() {
    for i in 0..400 {
        let script = crate::terminal::fake::FakeScript { exit: Some(Some(1)), ..Default::default() };
        let r = rig_with(false, Backends::default(), Default::default(), script, None);
        r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"]})));
        let (id, _) = start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await.expect("started");
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut status = None;
        while Instant::now() < deadline {
            status = r.state.agents.view(id).map(|v| v.status);
            if status == Some(agentloft_protocol::AgentStatus::Exited) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(status, Some(agentloft_protocol::AgentStatus::Exited), "iteration {i}");
    }
}

/// A tab migrated from before agents were plugins (no adapter claims it yet): Run again starts a fresh session
/// through the bundled adapter that offers its agent now, which claims it; never through another plugin declaring the
/// same agent. A tab whose named adapter is gone does not start either.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_migrated_tab_runs_again_only_through_the_bundled_adapter() {
    for (adapter, starts) in [("agentloft.stand", true), (ADAPTER, false)] {
        let r = rig_as(adapter, false, Backends::default(), Default::default(), Default::default(), None, false);
        let mut row = kept_row(AgentOrigin::Owner, None, 1, None);
        row.adapter = None;
        let id = kept_tab(&r, row);
        let mut gone = kept_row(AgentOrigin::Owner, None, 1, None);
        gone.adapter = Some(PluginId("dev.gone.adapter".into()));
        let other = kept_tab(&r, gone);
        r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh", "-c", "sleep 30"]})));
        r.state.restore().await;
        let got = run_again(&r.state, id, true, None).await;
        let no_adapter = Err(Refused::NoAdapter(AgentId(AGENT.into())));
        if starts {
            got.expect("started");
            assert_eq!(r.d.agent_row(id).and_then(|row| row.adapter), Some(PluginId(adapter.into())));
        } else {
            assert_eq!(got, no_adapter, "{adapter}");
            assert_eq!(r.d.agent_row(id).and_then(|row| row.adapter), None);
        }
        assert_eq!(run_again(&r.state, other, true, None).await, no_adapter);
    }
}

/// A Linux process's start is its ticks since boot and the boot's id: the same process reads the same whatever the
/// wall clock did, and the same ticks in another boot do not match.
#[test]
fn a_linux_start_is_ticks_and_the_boot() {
    let stat = |ticks: u64| format!("4242 (a (b) c) S 1 4242 4242 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 {ticks} 1 2 3");
    let boot = "6fa2c4a1-9d0e-4e55-8f3c-1b2a3c4d5e6f\n";
    let at = linux_start(&stat(123_456), boot).expect("read");
    assert!(at >= 0);
    assert_eq!(linux_start(&stat(123_456), boot), Some(at), "the same process, read again");
    assert_ne!(linux_start(&stat(123_457), boot), Some(at), "a later process");
    assert_ne!(linux_start(&stat(123_456), "0d9f8e7c-1111-2222-3333-444455556666"), Some(at), "another boot");
    assert_eq!(linux_start("4242 (sh) S 1", boot), None, "too short");
}

/// On Linux, no process at the pid is gone; a process whose start cannot be read (the boot's id unreadable, its stat
/// not as expected) cannot be told apart from another, so it is unknown, never gone.
#[test]
fn a_linux_start_that_cannot_be_read_is_unknown() {
    let stat = "4242 (sh) S 1 4242 4242 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 99 1 2 3";
    let boot = "6fa2c4a1-9d0e-4e55-8f3c-1b2a3c4d5e6f";
    assert_eq!(linux_probe(None, Some(boot)), Started::Gone);
    assert_eq!(linux_probe(Some(stat), None), Started::Unknown, "no boot id");
    assert_eq!(linux_probe(Some("4242 (sh) S"), Some(boot)), Started::Unknown, "a stat cut short");
    assert_eq!(linux_probe(Some(stat), Some(boot)), Started::At(linux_start(stat, boot).unwrap()));
}

/// A start of a second run while the tab's run still runs is refused before it touches anything: the running run's
/// status, record and skill folder stay its own.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_second_run_of_a_running_tab_leaves_the_first_alone() {
    let r = rig(false, Backends::default(), Default::default());
    r.hosts.inner.reply("agent.launch", Ok(serde_json::json!({"argv": ["/bin/sh"], "sessionId": "s-1"})));
    let (id, _) = start(&r, AgentOrigin::Owner, open(&r.p, None, None)).await.expect("started");
    let adapter = adapter_of(&r.state, &adapter_id()).expect("the adapter");
    let row = r.d.agent_row(id).expect("its record");
    let dir = r.folder.path().canonicalize().unwrap();
    let size = ((80, 24), Default::default());
    let second = start_run(&r.state, &adapter, id, &r.p, &dir, row, None, size, 2, None).await;
    assert!(second.is_err(), "{second:?}");
    assert_eq!(r.state.terminal(id).map(|l| l.run), Some(1));
    assert_eq!(r.d.agent_row(id).map(|row| row.run), Some(1), "the record is the running run's");
    let status = r.state.agents.view(id).map(|v| v.status);
    assert_ne!(status, Some(agentloft_protocol::AgentStatus::Exited), "the running run shows as ended");
    assert_eq!(r.log.spawns().len(), 1);
}
