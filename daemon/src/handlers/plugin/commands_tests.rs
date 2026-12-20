use std::sync::{Arc, Mutex};

use agentloft_protocol::{
    CallFrom, CallId, CallPayload, ChildId, ErrorCode, FromPrincipal, PluginId, PluginScope, ProjectId,
};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};

use crate::access::Identity;
use crate::outbox::{Limits, Outbox};
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, OneRecord, Script};
use crate::plugins::ports::PluginRecords as _;
use crate::plugins::record::test_record;
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::router::{Answer, Ask, Caller, ConnectionId, Router};
use crate::state::{Fake, State};

const APP: &str = "dev.example.t";

/// What the backend saw: each command's `From`, and the calls it was told to abort.
#[derive(Default)]
struct Seen {
    from: Vec<Option<CallFrom>>,
    started: Vec<CallId>,
    aborted: Vec<CallId>,
}

struct Rig {
    fake: Fake,
    router: Router<State>,
    seen: Arc<Mutex<Seen>>,
}

/// An app plugin on in `p1` with commands `greet` (echoes argv), `slow` (never answers), `loud` (2 MiB out) and
/// `agents-only`; project `p2` at `/srv/p2` has it off.
fn rig() -> Rig {
    let mut record = test_record(APP, PluginScope::App, &["p1"], Default::default());
    let commands = json!([
        {"name": "greet", "summary": "s"},
        {"name": "slow", "summary": "s"},
        {"name": "loud", "summary": "s"},
        {"name": "agents-only", "summary": "s", "callers": ["agent"]},
    ]);
    Arc::make_mut(&mut record.manifest).contributes.commands = serde_json::from_value(commands).unwrap();
    let registry = Arc::new(OneRecord::of(record.clone(), "/pkg".into(), "/data".into()));
    let seen = Arc::new(Mutex::new(Seen::default()));
    let s2 = seen.clone();
    let launch = Arc::new(FakeLaunch::default());
    *launch.script.lock().unwrap() = Script::on(move |_, c| match &c.what {
        CallPayload::Command { name, argv, .. } => {
            let mut seen = s2.lock().unwrap();
            seen.from.push(c.from.clone());
            seen.started.push(c.call);
            match name.as_str() {
                "slow" => Act::Ignore,
                "loud" => {
                    Act::Reply(Ok(json!({"stdout": STANDARD.encode(vec![b'x'; 2 << 20]), "stderr": "", "code": 0})))
                }
                _ => Act::Reply(Ok(json!({"stdout": STANDARD.encode(argv.join(" ")), "stderr": "", "code": 0}))),
            }
        }
        CallPayload::Abort { call } => {
            s2.lock().unwrap().aborted.push(*call);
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
    let records = Arc::new(crate::ports::fake::MemModel::default());
    records.set_plugin(Arc::new(record.clone()));
    let fake = crate::state::fake_with(&["p1"], crate::terminal::fake::FakeScript::default(), move |ports, _| {
        ports.plugins.work = Arc::new(crate::plugins::work::Work::at("/nowhere".into(), records));
        ports.plugins.registry = registry;
        ports.plugins.hosts = sup;
    });
    fake.mem.seed_project("p2", "p2", "/srv/p2".into());
    fake.mem.set_plugin(Arc::new(record));
    let mut router = Router::default();
    super::super::register(&mut router);
    Rig { fake, router, seen }
}

impl Rig {
    fn caller(&self, who: Identity, connection: u32) -> Caller {
        Caller::new(who.clone(), ConnectionId(connection), Outbox::new(who, self.fake.state.clone(), Limits::default()))
    }

    fn start(
        &self,
        c: &Caller,
        method: &str,
        params: Value,
    ) -> tokio::task::JoinHandle<Result<Value, agentloft_protocol::WireError>> {
        let answer =
            self.router.handle(&self.fake.state, c, method, params, Ask { cause: None, timeout_ms: None }).answer;
        tokio::spawn(async move {
            match answer {
                Answer::Now(r) => r,
                Answer::Later { future, .. } => future.await.0,
            }
        })
    }

    async fn run(&self, who: Identity, params: Value) -> Result<Value, agentloft_protocol::WireError> {
        self.start(&self.caller(who, 3), "command.run", params).await.unwrap()
    }

    /// Waits until the backend has started `n` commands.
    async fn started(&self, n: usize) {
        for _ in 0..10_000 {
            if self.seen.lock().unwrap().started.len() >= n {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
        panic!("the backend started {} commands, not {n}", self.seen.lock().unwrap().started.len());
    }
}

fn params(name: &str, cwd: &str, project: Option<&str>) -> Value {
    let mut p = json!({"run": 1, "name": name, "argv": ["hi", "there"], "cwd": cwd});
    if let Some(project) = project {
        p["project"] = json!(project);
    }
    p
}

fn last_from(r: &Rig) -> CallFrom {
    r.seen.lock().unwrap().from.last().cloned().flatten().expect("a From")
}

#[tokio::test(start_paused = true)]
async fn a_command_finds_its_project() {
    let r = rig();
    // An owner connection names the project.
    let err = r.run(crate::state::owner(), params("greet", "/", None)).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::BadParams);
    let out = r.run(crate::state::owner(), params("greet", "/", Some("p1"))).await.unwrap();
    assert_eq!(STANDARD.decode(out["stdout"].as_str().unwrap()).unwrap(), b"hi there");
    assert_eq!(last_from(&r).project, Some(ProjectId("p1".into())));
    // The local shell: the project whose folder holds cwd, the deepest one (`p2` here, where the plugin is off).
    r.run(Identity::LocalShell, params("greet", "/home/x", None)).await.unwrap();
    assert_eq!(last_from(&r).project, Some(ProjectId("p1".into())));
    let off = r.run(Identity::LocalShell, params("greet", "/srv/p2/sub", None)).await.unwrap_err();
    assert_eq!((off.code, off.reason.as_deref()), (ErrorCode::Refused, Some("notOn")));
    // `--project` wins over cwd.
    r.run(Identity::LocalShell, params("greet", "/srv/p2/sub", Some("p1"))).await.unwrap();
    // A relative cwd, an unknown command, a caller the command does not take.
    assert_eq!(r.run(Identity::LocalShell, params("greet", "rel", None)).await.unwrap_err().code, ErrorCode::BadParams);
    let unknown = r.run(Identity::LocalShell, params("nope", "/", None)).await.unwrap_err();
    assert_eq!((unknown.code, unknown.reason.as_deref()), (ErrorCode::Refused, Some("notFound")));
    assert_eq!(
        r.run(Identity::LocalShell, params("agents-only", "/", None)).await.unwrap_err().code,
        ErrorCode::Refused
    );
    // The plugin's backend itself runs no command.
    let backend = crate::state::plugin(APP, None);
    assert_eq!(r.run(backend, params("greet", "/", Some("p1"))).await.unwrap_err().code, ErrorCode::Refused);
}

#[tokio::test(start_paused = true)]
async fn a_command_sees_who_called() {
    let r = rig();
    r.run(crate::state::owner(), params("greet", "/", Some("p1"))).await.unwrap();
    let from = last_from(&r);
    assert_eq!(
        (from.principal, from.client, from.project),
        (FromPrincipal::Owner, Some(3), Some(ProjectId("p1".into())))
    );
    r.run(Identity::LocalShell, params("greet", "/home/x", None)).await.unwrap();
    let from = last_from(&r);
    assert_eq!(
        (from.principal, from.client, from.project),
        (FromPrincipal::LocalShell, None, Some(ProjectId("p1".into())))
    );
    // A plugin's program (an app plugin's: no project of its own), attested as its plugin.
    let child = Identity::PluginChild { id: PluginId(APP.into()), project: None, child: ChildId(4) };
    r.run(child, params("greet", "/srv/p2", Some("p1"))).await.unwrap();
    let from = last_from(&r);
    assert_eq!(from.principal, FromPrincipal::Plugin { plugin: PluginId(APP.into()) });
    assert_eq!(from.project, Some(ProjectId("p1".into())));
}

#[tokio::test(start_paused = true)]
async fn command_caps_refuse() {
    let r = rig();
    let mut big = params("greet", "/", Some("p1"));
    big["stdin"] = json!(STANDARD.encode(vec![0u8; (1 << 20) + 1]));
    let err = r.run(crate::state::owner(), big).await.unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Limited, Some("tooBig")));
    let mut fits = params("greet", "/", Some("p1"));
    fits["stdin"] = json!(STANDARD.encode(vec![0u8; 1 << 20]));
    r.run(crate::state::owner(), fits).await.unwrap();
    let err = r.run(crate::state::owner(), params("loud", "/", Some("p1"))).await.unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Failed, Some("tooBig")));
    // Four at once; the fifth is limited.
    let before = r.seen.lock().unwrap().started.len();
    let slow: Vec<_> = (0..4)
        .map(|i| {
            let c = r.caller(crate::state::owner(), 10 + i);
            r.start(&c, "command.run", params("slow", "/", Some("p1")))
        })
        .collect();
    r.started(before + 4).await;
    let err = r.run(crate::state::owner(), params("greet", "/", Some("p1"))).await.unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Limited, Some("busy")));
    assert!(err.retry_ms.is_some());
    // At 30 s each of them times out, and a slot is free again.
    for s in slow {
        assert_eq!(s.await.unwrap().unwrap_err().code, ErrorCode::Timeout);
    }
    r.run(crate::state::owner(), params("greet", "/", Some("p1"))).await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn abort_reaches_the_handler() {
    let r = rig();
    let c = r.caller(Identity::LocalShell, 5);
    let run = r.start(&c, "command.run", params("slow", "/", None));
    r.started(1).await;
    let call = r.seen.lock().unwrap().started[0];
    // The same run id on the same connection is in use while it runs.
    let twice = r.start(&c, "command.run", params("slow", "/", None)).await.unwrap().unwrap_err();
    assert_eq!(twice.code, ErrorCode::BadParams);
    // Another connection's abort of run 1 is not this one's.
    let other = r.caller(Identity::LocalShell, 6);
    r.start(&other, "command.abort", json!({"run": 1})).await.unwrap().unwrap();
    r.start(&c, "command.abort", json!({"run": 1})).await.unwrap().unwrap();
    let err = run.await.unwrap().unwrap_err();
    assert_eq!(err.code, ErrorCode::Cancelled);
    for _ in 0..1000 {
        if !r.seen.lock().unwrap().aborted.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(1)).await;
    }
    assert_eq!(r.seen.lock().unwrap().aborted, vec![call]);
}

#[tokio::test(start_paused = true)]
async fn the_list_names_each_command_with_its_plugin() {
    let r = rig();
    let list = r.start(&r.caller(Identity::LocalShell, 3), "command.list", json!({})).await.unwrap().unwrap();
    let names: Vec<_> =
        list["commands"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap().to_owned()).collect();
    assert_eq!(names, ["agents-only", "greet", "loud", "slow"]);
    assert_eq!(list["commands"][1]["plugin"], APP);
    assert_eq!(list["commands"][1]["description"], "s");
    let guest = r.start(&r.caller(crate::state::guest(1), 3), "command.list", json!({})).await.unwrap();
    assert_eq!(guest.unwrap_err().code, ErrorCode::Refused);
}

/// An app plugin's program runs a command only in a project its own plugin is on in (the project it names, or its
/// cwd's): it never reaches another project's commands and data through another plugin.
#[tokio::test(start_paused = true)]
async fn a_plugins_program_runs_commands_only_where_its_plugin_is_on() {
    let r = rig();
    // Another app plugin, on only in p2.
    r.fake.mem.set_plugin(Arc::new(test_record("dev.example.other", PluginScope::App, &["p2"], Default::default())));
    let other = Identity::PluginChild { id: PluginId("dev.example.other".into()), project: None, child: ChildId(7) };
    for p in [params("greet", "/", Some("p1")), params("greet", "/home/x", None)] {
        let err = r.run(other.clone(), p).await.unwrap_err();
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("notOn")), "{err:?}");
    }
    assert!(r.seen.lock().unwrap().started.is_empty(), "nothing ran");
    let own = Identity::PluginChild { id: PluginId(APP.into()), project: None, child: ChildId(8) };
    r.run(own, params("greet", "/", Some("p1"))).await.unwrap();
}

/// A tab a guest's work opened, in `p1`: its agent acts for that guest.
fn guest_s_agent(r: &Rig) -> (agentloft_protocol::GuestId, Identity) {
    use crate::ports::{Launch, NewTerminal, Records as _};
    let guest = r.fake.mem.seed_guest(&ProjectId("p1".into()), "Guest", crate::access::Scope::All, [77; 32]);
    let by = Identity::Guest { id: guest.clone() };
    let created = r.fake.mem.create_terminal(NewTerminal::tab(&ProjectId("p1".into()), Launch::Shell, None, &by));
    let terminal = created.unwrap().record().expect("a new tab").id;
    (guest, Identity::Agent { terminal })
}

/// The plugin, written for guests and shown to `p1`'s guests: in their closure.
fn shown_to_guests(r: &Rig) {
    let mut record = r.fake.mem.plugin(&PluginId(APP.into())).unwrap().as_ref().clone();
    let manifest = Arc::make_mut(&mut record.manifest);
    manifest.guests = serde_json::from_value(json!({"aware": true})).unwrap();
    record.guests.insert(ProjectId("p1".into()));
    r.fake.mem.set_plugin(Arc::new(record));
}

/// An agent a guest's work started runs a plugin's command as that guest: only a plugin in the guest's closure, and
/// the backend is told the guest behind it.
#[tokio::test(start_paused = true)]
async fn a_guest_started_agent_s_command_carries_the_guest() {
    let r = rig();
    let (_, agent) = guest_s_agent(&r);
    let listed = |r: &Rig, who: Identity| {
        let c = r.caller(who, 4);
        let task = r.start(&c, "command.list", json!({}));
        async move { task.await.unwrap().unwrap()["commands"].as_array().unwrap().len() }
    };
    assert_eq!(listed(&r, agent.clone()).await, 0, "it lists no command of a plugin the guest may not see");
    assert_eq!(listed(&r, Identity::LocalShell).await, 4);
    let hidden = r.run(agent.clone(), params("greet", "/", None)).await.unwrap_err();
    assert_eq!((hidden.code, hidden.reason.as_deref()), (ErrorCode::Refused, Some("notVisible")));
    assert!(r.seen.lock().unwrap().from.is_empty(), "the backend never heard it");
    shown_to_guests(&r);
    assert_eq!(listed(&r, agent.clone()).await, 4);
    r.run(agent, params("greet", "/", None)).await.unwrap();
    let from = last_from(&r);
    assert!(matches!(from.principal, FromPrincipal::Agent { .. }), "{:?}", from.principal);
    assert_eq!(from.guest, Some(agentloft_protocol::GuestAccess::Read));
    // The owner's own agent acts for nobody else.
    r.run(Identity::LocalShell, params("greet", "/home/x", None)).await.unwrap();
    assert_eq!(last_from(&r).guest, None);
}

/// Once the guest is removed, the agent its work started runs no command: the guest is read at each run, never kept.
#[tokio::test(start_paused = true)]
async fn a_revoked_guest_s_agent_is_refused() {
    use crate::ports::{AccessStore as _, Ending};
    let r = rig();
    shown_to_guests(&r);
    let (guest, agent) = guest_s_agent(&r);
    r.run(agent.clone(), params("greet", "/", None)).await.unwrap();
    r.fake.mem.end(&Ending::Guest(guest), &mut |_| {}).unwrap();
    let gone = r.run(agent.clone(), params("greet", "/", None)).await.unwrap_err();
    assert_eq!((gone.code, gone.reason.as_deref()), (ErrorCode::Refused, Some("revoked")));
    let list = r.start(&r.caller(agent, 4), "command.list", json!({})).await.unwrap().unwrap_err();
    assert_eq!(list.reason.as_deref(), Some("revoked"));
    assert_eq!(r.seen.lock().unwrap().from.len(), 1, "the backend heard only the first");
}
