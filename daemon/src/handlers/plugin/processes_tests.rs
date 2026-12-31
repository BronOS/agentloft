use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol::{
    ActionTarget, CallFrom, CallPayload, ErrorCode, FromPrincipal, GuestAccess, PluginId, PluginScope, ProjectId,
    StreamId, WireError,
};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;

use crate::access::Rights;
use crate::auth::AgentTokens;
use crate::outbox::{Limits, Outbox};
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, ManyRecords, Script};
use crate::plugins::ports::{
    ByteSink, ByteSource, Granted, HostKey, Hosts, PluginRecords as _, Registry as _, Streams,
};
use crate::plugins::procs::children::{Children, Shim};
use crate::plugins::procs::env::BaseEnv;
use crate::plugins::record::test_record;
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::router::{Answer, Ask, Caller, ConnectionId, Router};
use crate::state::{Fake, State};

const APP: &str = "dev.example.app";
const LIMIT: Duration = Duration::from_secs(30);

/// The shim as the test binary's reap entry (as `procs/children/tests.rs` starts it).
fn test_shim() -> Shim {
    let script = r#"exec "$0" plugins::procs::tests::reap_entry --exact --nocapture --test-threads=1 -q -- "$@" 4>&1 >/dev/null"#;
    Shim {
        exe: "/bin/sh".into(),
        args: vec![
            "-c".into(),
            script.into(),
            std::env::current_exe().unwrap().into_os_string().into_string().unwrap(),
        ],
        env: vec![("AGENTLOFT_TEST_REAP_ARGS".into(), "argv".into())],
    }
}

/// Streams in memory: what the daemon sends is read back by the test; what the backend sends, the test puts.
#[derive(Default)]
struct MemStreams {
    sent: Mutex<HashMap<u32, tokio::io::DuplexStream>>,
    incoming: Mutex<HashMap<u32, Vec<u8>>>,
    last: Mutex<u32>,
}

impl MemStreams {
    async fn read(&self, id: StreamId) -> Vec<u8> {
        let mut far = self.sent.lock().unwrap().remove(&id.0).expect("a stream the daemon sent");
        let mut out = Vec::new();
        far.read_to_end(&mut out).await.unwrap();
        out
    }
}

impl Streams for MemStreams {
    fn send(&self, _: &HostKey) -> Result<(StreamId, ByteSink), WireError> {
        let mut last = self.last.lock().unwrap();
        *last += 2;
        let (near, far) = tokio::io::duplex(1 << 20);
        self.sent.lock().unwrap().insert(*last, far);
        Ok((StreamId(*last), Box::pin(near)))
    }
    fn receive(&self, _: &HostKey, id: StreamId) -> Result<ByteSource, WireError> {
        let bytes = self
            .incoming
            .lock()
            .unwrap()
            .remove(&id.0)
            .ok_or_else(|| WireError::new(ErrorCode::Refused, "no such stream"))?;
        Ok(Box::pin(std::io::Cursor::new(bytes)))
    }
}

struct Rig {
    fake: Fake,
    router: Router<State>,
    sup: Arc<Supervisor>,
    streams: Arc<MemStreams>,
    tokens: Arc<AgentTokens>,
    signals: Arc<Mutex<Vec<Value>>>,
    registry: Arc<ManyRecords>,
    /// The project's folder (p1), and the plugin's data.
    dir: tempfile::TempDir,
}

/// An app plugin on in p1 (whose folder is `<dir>/project`), allowed to run `sh` by name and `/bin/sh`, and
/// `<dir>/project/tool` (planted in the project).
fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let tool = project.join("tool");
    crate::plugins::procs::env::write_executable(&tool, "#!/bin/sh\necho planted\n");
    let rights = Rights { run: true, ..Rights::default() };
    let mut record = test_record(APP, PluginScope::App, &["p1"], rights);
    Arc::make_mut(&mut record.manifest).capabilities.run =
        vec!["sh".into(), "/bin/sh".into(), tool.to_string_lossy().into_owned(), "tool".into(), "agent".into()];
    let registry = Arc::new(ManyRecords::new(dir.path().join("data")));
    registry.add(record.clone());
    let signals = Arc::new(Mutex::new(Vec::new()));
    let s2 = signals.clone();
    let launch = Arc::new(FakeLaunch::default());
    *launch.script.lock().unwrap() = Script::on(move |_, c| match &c.what {
        CallPayload::Signal { data, .. } => {
            s2.lock().unwrap().push(data.clone());
            Act::Ignore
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
    let children = Arc::new(Children::new(test_shim()).unwrap());
    sup.kill_children_with(children.clone());
    let tokens = Arc::new(AgentTokens::default());
    // The base PATH holds the project too: a name found only there never runs.
    let path = format!("{}:/usr/bin:/bin", project.display());
    let own_bin = dir.path().join(".local/bin");
    std::fs::create_dir_all(&own_bin).unwrap();
    crate::plugins::procs::env::write_executable(&own_bin.join("agent"), "#!/bin/sh\n");
    let base = BaseEnv::new(vec![("HOME".into(), dir.path().into())], path.into()).and_last(Some(own_bin));
    let work = Arc::new(crate::plugins::work::Work::with_children(
        dir.path().join("daemon-data"),
        children,
        tokens.clone(),
        base,
    ));
    let streams = Arc::new(MemStreams::default());
    let (r2, s3, st2) = (registry.clone(), sup.clone(), streams.clone());
    let fence_data = dir.path().join("daemon-data");
    // The fence holds the data folder from its start: it must be there.
    std::fs::create_dir_all(&fence_data).unwrap();
    let fake = crate::state::fake_with(&[], crate::terminal::fake::FakeScript::default(), move |ports, _| {
        ports.plugins.registry = r2;
        ports.plugins.hosts = s3;
        ports.plugins.streams = st2;
        ports.plugins.work = work;
        ports.plugins.fence = crate::plugins::fence::port(fence_data);
    });
    fake.mem.seed_project("p1", "p1", project);
    fake.mem.set_plugin(Arc::new(record));
    let mut router = Router::default();
    super::super::register(&mut router);
    Rig { fake, router, sup, streams, tokens, signals, registry, dir }
}

impl Rig {
    fn key(&self) -> HostKey {
        HostKey { plugin: PluginId(APP.into()), project: None }
    }

    /// Starts the backend.
    async fn run(&self) {
        let what = CallPayload::Action { action: "go".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
        self.sup.call(self.key(), what, None, Instant::now() + Duration::from_secs(10)).await.unwrap();
    }

    async fn call_for(&self, method: &str, params: Value, cause: Option<u32>) -> Result<Value, WireError> {
        let who = crate::state::plugin(APP, None);
        let c = Caller::new(who.clone(), ConnectionId(9), Outbox::new(who, self.fake.state.clone(), Limits::default()));
        let answer = self.router.handle(&self.fake.state, &c, method, params, Ask { cause, timeout_ms: None }).answer;
        match answer {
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

    async fn call(&self, method: &str, params: Value) -> Result<Value, WireError> {
        self.call_for(method, params, None).await
    }

    async fn exec(&self, argv: &[&str]) -> Result<Value, WireError> {
        self.call("host.processes.exec", json!({ "argv": argv })).await
    }
}

fn text(v: &Value, field: &str) -> String {
    String::from_utf8(STANDARD.decode(v[field].as_str().unwrap()).unwrap()).unwrap()
}

#[tokio::test]
async fn exec_runs_a_listed_program_with_its_token_and_an_allowlisted_env() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        let out = r
            .exec(&[
                "sh",
                "-c",
                "echo \"$AGENTLOFT_TOKEN\"; echo \"$PATH\"; pwd; echo \"$FOO\"; env | grep -c ^LD_ || true",
            ])
            .await
            .unwrap();
        let lines: Vec<String> = text(&out, "stdout").lines().map(String::from).collect();
        assert_eq!(out["code"], 0, "{out}");
        assert!(lines[0].len() > 20, "a token: {lines:?}");
        assert!(lines[1].ends_with("/usr/bin:/bin"), "the base PATH: {lines:?}");
        assert!(lines[2].ends_with("/data/dev.example.app/app"), "the data folder by default: {lines:?}");
        assert_eq!(lines[3], "", "no variable of the daemon's own");
        // Its token named this plugin's program while it ran; it is forgotten at its end.
        assert!(r.tokens.who(&crate::auth::hash(&lines[0])).is_none());
        let with_env = r
            .call("host.processes.exec", json!({"argv": ["sh", "-c", "echo $FOO"], "env": {"FOO": "bar"}}))
            .await
            .unwrap();
        assert_eq!(text(&with_env, "stdout"), "bar\n");
        for bad in ["LD_PRELOAD", "PATH", "DYLD_INSERT_LIBRARIES", "AGENTLOFT_TOKEN"] {
            let err = r
                .call("host.processes.exec", json!({"argv": ["sh", "-c", "true"], "env": {bad: "x"}}))
                .await
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::BadParams, "{bad}");
            // A long-lived program's env map is the same allowlist.
            let err = r
                .call("host.processes.spawn", json!({"argv": ["sh", "-c", "true"], "env": {bad: "x"}}))
                .await
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::BadParams, "spawn {bad}");
        }
        // The absolute entry, and input on stdin.
        let input = r
            .call("host.processes.exec", json!({"argv": ["/bin/sh", "-c", "cat"], "input": STANDARD.encode("hello")}))
            .await
            .unwrap();
        assert_eq!(text(&input, "stdout"), "hello");
        let big =
            r.call("host.processes.exec", json!({"argv": ["sh"], "maxOutputBytes": (1 << 20) + 1})).await.unwrap_err();
        assert_eq!(big.code, ErrorCode::BadParams);
    })
    .await
    .expect("in time");
}

#[tokio::test]
async fn a_program_off_the_list_is_refused() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        let err = r.exec(&["ls"]).await.unwrap_err();
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("notListed")));
        assert_eq!(r.call("host.processes.which", json!({"name": "ls"})).await.unwrap_err().code, ErrorCode::Refused);
        let which = r.call("host.processes.which", json!({"name": "sh"})).await.unwrap();
        assert!(which["path"].as_str().unwrap().ends_with("sh"), "{which}");
    })
    .await
    .expect("in time");
}

#[tokio::test]
async fn a_program_planted_in_the_project_never_runs() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        // Listed both by path and by name, and the project is on the base PATH: neither runs.
        let tool = r.dir.path().join("project/tool");
        for argv0 in [tool.to_str().unwrap(), "tool"] {
            let err = r.exec(&[argv0]).await.unwrap_err();
            assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("notFound")), "{argv0}");
        }
        let none = r.call("host.processes.which", json!({"name": "tool"})).await.unwrap();
        assert_eq!(none, json!({}));
    })
    .await
    .expect("in time");
}

/// `~/.local/bin` is where agentloft looks for the agents: another plugin finds there no more than the person's shell does.
#[tokio::test]
async fn a_plugin_finds_no_program_by_the_agents_path() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        let which = r.call("host.processes.which", json!({"name": "agent"})).await.unwrap();
        assert_eq!(which, json!({}), "{which}");
        let path = text(&r.exec(&["sh", "-c", "echo \"$PATH\""]).await.unwrap(), "stdout");
        assert!(path.contains("/usr/bin") && !path.contains(".local/bin"), "{path}");
        let state = &r.fake.state;
        let bundled = test_record("agentloft.claude", PluginScope::App, &["p1"], Rights::default());
        assert!(super::base_of(state, &bundled).await.path.to_string_lossy().contains(".local/bin"));
    })
    .await
    .expect("in time");
}

#[tokio::test]
async fn a_cwd_outside_every_grant_is_refused() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        // No folder of the project is granted to it here.
        let err = r
            .call(
                "host.processes.exec",
                json!({"argv": ["sh"], "cwd": {"root": {"kind": "project"}, "path": ""}, "project": "p1"}),
            )
            .await
            .unwrap_err();
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("noRoot")));
    })
    .await
    .expect("in time");
}

#[tokio::test]
async fn a_guest_cause_cannot_spawn() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        // A call a guest's act caused is pending to the backend.
        let guest = CallFrom {
            principal: FromPrincipal::Guest { access: GuestAccess::Read },
            client: None,
            project: Some(ProjectId("p1".into())),
            chain: Vec::new(),
            guest: None,
            handed: None,
            agent: None,
        };
        let what = CallPayload::Action { action: "wait".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
        let sup = r.sup.clone();
        let key = r.key();
        tokio::spawn(async move { sup.call(key, what, Some(guest), Instant::now() + Duration::from_secs(20)).await });
        let mut cause = None;
        for id in 1..100 {
            for _ in 0..100 {
                if r.sup.pending(&r.key(), agentloft_protocol::CallId(id)).is_some() {
                    cause = Some(id);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            if cause.is_some() {
                break;
            }
        }
        let cause = cause.expect("the guest's call is pending");
        let err =
            r.call_for("host.processes.exec", json!({"argv": ["sh", "-c", "true"]}), Some(cause)).await.unwrap_err();
        assert!(err.code == ErrorCode::Refused && err.message.contains("process.spawn"), "{err:?}");
        r.call_for("host.processes.exec", json!({"argv": ["sh", "-c", "true"]}), None).await.unwrap();
    })
    .await
    .expect("in time");
}

#[tokio::test]
async fn spawn_streams_its_output_and_kill_ends_its_tree() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        r.streams.incoming.lock().unwrap().insert(7, b"from the backend".to_vec());
        let started = r
            .call("host.processes.spawn", json!({"argv": ["sh", "-c", "cat; echo err >&2"], "stdin": 7}))
            .await
            .unwrap();
        let out = r.streams.read(StreamId(started["stdout"].as_u64().unwrap() as u32)).await;
        let err = r.streams.read(StreamId(started["stderr"].as_u64().unwrap() as u32)).await;
        assert_eq!((out.as_slice(), err.as_slice()), (b"from the backend".as_slice(), b"err\n".as_slice()));
        for _ in 0..2000 {
            if !r.signals.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(r.signals.lock().unwrap()[0], json!({"exit": {"code": 0}}));
        // A long one: it holds the backend; a kill ends it, and its exit says the signal.
        let long = r.call("host.processes.spawn", json!({"argv": ["sh", "-c", "sleep 30"]})).await.unwrap();
        let holds = r.sup.status(&PluginId(APP.into()))[0].holds.clone();
        assert!(holds.iter().any(|h| h.kind == "process"), "{holds:?}");
        r.call("host.processes.kill", json!({"child": long["child"], "signal": "KILL"})).await.unwrap();
        for _ in 0..2000 {
            if r.signals.lock().unwrap().len() == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let ended = r.signals.lock().unwrap()[1].clone();
        assert!(ended["exit"].is_object() && ended["exit"]["code"] != json!(0), "{ended}");
        assert_eq!(
            r.call("host.processes.kill", json!({"child": long["child"]})).await.unwrap_err().code,
            ErrorCode::Refused
        );
    })
    .await
    .expect("in time");
}

#[tokio::test]
async fn a_backend_that_ends_takes_its_programs_with_it() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        // A spawned program goes with its exit's subscription; one `exec` runs has none.
        r.call("host.processes.spawn", json!({"argv": ["sh", "-c", "sleep 30"]})).await.unwrap();
        let r = Arc::new(r);
        let r2 = r.clone();
        let exec = tokio::spawn(async move { r2.exec(&["sh", "-c", "sleep 30"]).await });
        let (children, _) = r.fake.state.plugins.work.programs().unwrap();
        for _ in 0..4000 {
            if children.live(&r.key()) == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(children.live(&r.key()), 2);
        r.sup.restart(&PluginId(APP.into()), agentloft_protocol::StopReason::Restart).await;
        for _ in 0..4000 {
            if children.live(&r.key()) == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(children.live(&r.key()), 0, "a program outlived its backend");
        let ended = exec.await.unwrap().unwrap();
        assert!(ended["code"] != json!(0), "{ended}");
    })
    .await
    .expect("in time");
}

#[test]
fn a_setting_entry_runs_only_the_program_its_value_grants() {
    let dir = tempfile::tempdir().unwrap();
    let planted = dir.path().join("tool");
    crate::plugins::procs::env::write_executable(&planted, "#!/bin/sh\n");
    let mut record = test_record(APP, PluginScope::App, &["p1"], Rights { run: true, ..Rights::default() });
    Arc::make_mut(&mut record.manifest).capabilities.run = vec!["$setting:lsp".into()];
    let base = BaseEnv::new(Vec::new(), "/usr/bin:/bin".into());
    let fenced = [dir.path().to_path_buf()];
    let resolve = |granted: &[(&str, &str)], name: &str| {
        let granted: Vec<(String, String)> = granted.iter().map(|(k, p)| (k.to_string(), p.to_string())).collect();
        super::resolve(&record, &granted, name, &base, &fenced).map_err(|e| e.reason.unwrap_or_default())
    };
    // Unset: refused as not listed.
    assert_eq!(resolve(&[], "sh"), Err("notListed".into()));
    // The saved value, by name or by absolute path; nothing else, and not another key's.
    assert!(resolve(&[("lsp", "sh")], "sh").is_ok());
    assert!(resolve(&[("lsp", "/bin/sh")], "/bin/sh").is_ok());
    assert_eq!(resolve(&[("lsp", "sh")], "ls"), Err("notListed".into()));
    assert_eq!(resolve(&[("other", "sh")], "sh"), Err("notListed".into()));
    // A granted program inside a fenced folder still never runs.
    let planted = planted.to_str().unwrap();
    assert_eq!(resolve(&[("lsp", planted)], planted), Err("notFound".into()));
}

/// A program runs only while its backend takes work: an `exec` arriving as the backend stops (or after) starts
/// nothing.
#[tokio::test]
async fn exec_runs_nothing_without_its_backend() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        let marker = r.dir.path().join("ran");
        let err = r.exec(&["sh", "-c", &format!("touch {}", marker.display())]).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Unavailable, "{err:?}");
        assert!(!marker.exists(), "the program ran with no backend to hold it");
    })
    .await
    .expect("in time");
}

/// A `cwd` root's project is checked as the call's `project` is: one the plugin is off in (or, for a project
/// backend, another project) grants no folder, even with a saved setting there.
#[tokio::test]
async fn a_cwd_in_a_project_out_of_reach_is_refused() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        let p2 = r.dir.path().join("p2");
        std::fs::create_dir_all(&p2).unwrap();
        r.fake.mem.seed_project("p2", "p2", p2.clone());
        *r.registry.roots.lock().unwrap() =
            Some(Granted { path: p2.canonicalize().unwrap(), write: false, also: Vec::new() });
        let run_in = |root: Value| {
            r.call("host.processes.exec", json!({"argv": ["sh", "-c", "pwd"], "cwd": {"root": root, "path": ""}}))
        };
        let ok = run_in(json!({"kind": "setting", "key": "k", "project": "p1"})).await.unwrap();
        assert!(text(&ok, "stdout").trim_end().ends_with("/p2"), "{ok}");
        for root in
            [json!({"kind": "setting", "key": "k", "project": "p2"}), json!({"kind": "project", "project": "p2"})]
        {
            let err = run_in(root.clone()).await.unwrap_err();
            assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("noRoot")), "{root}");
        }
    })
    .await
    .expect("in time");
}

/// A folder a setting lets the plugin write is fenced like its data folder (ADR 0026): a program it planted there,
/// even one on its run list, never runs. A folder it may only read is not.
#[tokio::test]
async fn a_program_in_a_writable_setting_folder_never_runs() {
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        r.run().await;
        let folder = r.dir.path().join("notes");
        std::fs::create_dir_all(&folder).unwrap();
        let folder = folder.canonicalize().unwrap();
        let tool = folder.join("tool");
        crate::plugins::procs::env::write_executable(&tool, "#!/bin/sh\necho planted\n");
        let mut record = r.registry.record(&PluginId(APP.into())).unwrap().as_ref().clone();
        let caps = &mut Arc::make_mut(&mut record.manifest).capabilities;
        caps.files = vec![agentloft_protocol::FilesGrant {
            root: "$setting:notes".into(),
            access: agentloft_protocol::Access::Write,
            also: Vec::new(),
        }];
        caps.run.push(tool.to_string_lossy().into_owned());
        r.registry.add(record);
        let grant =
            |write| *r.registry.roots.lock().unwrap() = Some(Granted { path: folder.clone(), write, also: Vec::new() });
        grant(false);
        let out = r.exec(&[tool.to_str().unwrap()]).await.unwrap();
        assert_eq!(text(&out, "stdout"), "planted\n", "a folder it only reads is not fenced");
        grant(true);
        let err = r.exec(&[tool.to_str().unwrap()]).await.unwrap_err();
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Refused, Some("notFound")));
    })
    .await
    .expect("in time");
}

/// An agent's launch is resolved as the adapter's own programs are: its run list, its PATH and the same fenced
/// folders, so a program planted in a project never starts as an agent either.
#[tokio::test]
async fn an_agent_launch_is_resolved_as_the_plugin_s_programs_are() {
    use crate::agents::checks::{RunGrant, check};
    tokio::time::timeout(LIMIT, async {
        let r = rig();
        let record = r.fake.state.plugins.registry.record(&PluginId(APP.into())).unwrap();
        let grant = RunGrant::of(&r.fake.state, &record).await;
        let ok = check(vec!["sh".into(), "-c".into(), "true".into()], Default::default(), &grant).unwrap();
        assert!(std::path::Path::new(&ok.argv[0]).is_absolute() && ok.argv[0].ends_with("sh"), "{:?}", ok.argv);
        let tool = r.dir.path().join("project/tool");
        for argv0 in [tool.to_str().unwrap(), "tool"] {
            let refused = check(vec![argv0.into()], Default::default(), &grant).unwrap_err();
            assert_eq!(refused, crate::agents::checks::Refusal::NotFound(argv0.into()), "{argv0}");
        }
    })
    .await
    .expect("in time");
}
