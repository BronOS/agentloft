use std::os::unix::fs::PermissionsExt;
use std::time::{Duration, Instant};

use agentloft_protocol::{ActionTarget, CallPayload, ErrorCode, HostState, PluginId, ProjectId, StopReason};
use serde_json::json;

use super::*;
use crate::plugins::deno::tests::pinned_deno;
use crate::plugins::host_fake::{DirectWire, OneRecord};
use crate::plugins::ports::Hosts;
use crate::plugins::supervisor::{Supervisor, Timings};

const PLUGIN: &str = "dev.example.real";

/// What the host library's `ctx` gives until the SDK's own is built: the rpc and the info.
const TEST_CTX: &str = "export function createContext(rpc: unknown, info: unknown) {
  return { ctx: { rpc, info }, release() {} };
}
";

const MAIN: &str = "export default {
  activate(ctx: { rpc: { handle(kind: string, cb: (p: { action: string }) => unknown): unknown } }) {
    console.error('a line for the log');
    ctx.rpc.handle('action', (p) => ({ did: p.action }));
  },
};
";

fn mode(p: &Path) -> u32 {
    fs::metadata(p).unwrap().permissions().mode() & 0o777
}

/// A data folder (short, 0700), a package with `main`, and the host library with the test `ctx`.
struct Setup {
    _root: tempfile::TempDir,
    data: PathBuf,
    package: PathBuf,
    runtime: PathBuf,
}

/// The host library and host folders are read only: made writable again so the temporary folder can go.
impl Drop for Setup {
    fn drop(&mut self) {
        let _ = make_writable(self._root.path());
    }
}

fn setup(main: &str) -> Setup {
    let s = setup_real(main);
    make_writable(&s.runtime).unwrap();
    fs::write(s.runtime.join("deno-host/src/ctx/index.ts"), TEST_CTX).unwrap();
    read_only(&s.runtime).unwrap();
    s
}

/// As [`setup`], with the host library's own `ctx` and the SDK, as the daemon writes them.
fn setup_real(main: &str) -> Setup {
    let root = tempfile::Builder::new().prefix("al").tempdir_in("/tmp").unwrap();
    let data = root.path().join("d");
    fs::DirBuilder::new().mode(0o700).create(&data).unwrap();
    let package = root.path().join("pkg");
    fs::create_dir_all(&package).unwrap();
    fs::write(package.join("main.ts"), main).unwrap();
    let runtime = root.path().join("rt");
    write_runtime(&runtime).unwrap();
    Setup { _root: root, data, package, runtime }
}

fn supervisor(s: &Setup, deno: Option<PathBuf>) -> (Arc<Supervisor>, HostKey) {
    supervisor_with(s, deno, None)
}

fn supervisor_with(s: &Setup, deno: Option<PathBuf>, heap_mb: Option<u32>) -> (Arc<Supervisor>, HostKey) {
    let registry = Arc::new(OneRecord::app(PLUGIN, s.package.clone(), s.data.join("plugins/data")));
    let clock: Arc<dyn crate::ports::Clock> = Arc::new(crate::ports::SystemClock);
    let mut launch =
        DenoLaunch::new(s.data.clone(), registry.clone(), clock.clone(), 1).with_runtime(s.runtime.clone());
    launch.deno_path = deno;
    launch.heap_mb = heap_mb;
    let wire = Arc::new(DirectWire::default());
    let sup =
        Supervisor::new(registry, Arc::new(launch), wire.clone(), clock, Timings::from_knobs(&Default::default()));
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    (sup, HostKey { plugin: PluginId(PLUGIN.into()), project: None })
}

fn action() -> CallPayload {
    CallPayload::Action { action: "go".into(), target: ActionTarget::Project(ProjectId("p1".into())) }
}

fn alive(pid: u32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

#[test]
fn the_pins_name_one_sha_per_platform() {
    let sha = pinned_sha(PINS, "x86_64-unknown-linux-gnu").unwrap();
    assert_eq!(sha, "db2a5857522380eb5181819a52be76d0d2dec03145873e0da95a322bf9ebd730");
    assert_eq!(pinned_sha(PINS, "aarch64-apple-darwin").unwrap().len(), 64);
    assert!(pinned_sha(PINS, "riscv64-unknown-linux-gnu").is_none());
    assert!(pinned_sha("[x]\ndeno = \"zz\"", "x").is_none(), "not a sha");
    assert!(pinned_sha(PINS, &platform()).is_some(), "this platform is pinned");
}

#[test]
fn deno_is_never_looked_up_on_path() {
    let found = candidates(Path::new("/opt/al/target/debug/agentloft-daemon"));
    assert_eq!(found, [PathBuf::from("/opt/al/target/debug/deno"), PathBuf::from("/opt/al/target/runtime/deno")]);
    // A daemon with no Deno beside it does not find one, wherever PATH points: the test binary's own folder has none.
    let err = Pinned::default().find(None, PINS).unwrap_err();
    assert_eq!(err.code, ErrorCode::Unavailable, "{err:?}");
}

#[test]
fn a_deno_with_another_hash_is_never_started() {
    let dir = tempfile::tempdir().unwrap();
    let fake = dir.path().join("deno");
    let marker = dir.path().join("ran");
    fs::write(&fake, format!("#!/bin/sh\ntouch {}\n", marker.display())).unwrap();
    fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
    let err = Pinned::default().find(Some(&fake), PINS).unwrap_err();
    assert_eq!(err.code, ErrorCode::Unavailable);
    assert!(err.message.contains("not the pinned build"), "{}", err.message);
    // The pinned one passes, and a supervisor given the other never runs it.
    Pinned::default().find(Some(&pinned_deno()), PINS).unwrap();
    let s = setup(MAIN);
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
        let (sup, key) = supervisor(&s, Some(fake.clone()));
        let err = sup.call(key, action(), None, Instant::now() + Duration::from_secs(5)).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Unavailable);
    });
    assert!(!marker.exists(), "the other binary never ran");
}

#[test]
fn the_host_library_is_written_read_only_and_rewritten_when_it_differs() {
    let dir = tempfile::tempdir().unwrap();
    let rt = dir.path().join("runtime/0.1.0");
    write_runtime(&rt).unwrap();
    let main = rt.join("deno-host/src/main.ts");
    assert_eq!(fs::read(&main).unwrap(), HostLibrary::get("main.ts").unwrap().data.as_ref());
    assert_eq!(mode(&main), 0o400);
    assert_eq!(mode(&rt.join("deno-host/src")), 0o500);
    assert_eq!(mode(&rt), 0o500);
    // Changed behind the daemon's back: written again at the next start.
    make_writable(&rt).unwrap();
    fs::write(&main, "tampered").unwrap();
    write_runtime(&rt).unwrap();
    assert_eq!(fs::read(&main).unwrap(), HostLibrary::get("main.ts").unwrap().data.as_ref());
    assert_eq!(mode(&main), 0o400);
    make_writable(dir.path()).unwrap();
}

/// A plugin's log deleted with its data (an uninstall that deletes it) is opened again at the next start: a new
/// install never logs into the deleted file.
#[test]
fn a_log_deleted_with_the_plugins_data_is_opened_again() {
    use crate::plugins::log::Source;
    let s = setup(MAIN);
    let registry = Arc::new(OneRecord::app(PLUGIN, s.package.clone(), s.data.join("plugins/data")));
    let launch = DenoLaunch::new(s.data.clone(), registry, Arc::new(crate::ports::SystemClock), 1);
    let id = PluginId(PLUGIN.into());
    let logs = agentloft_protocol::paths::plugin_dirs(&s.data).logs;
    launch.log(&id).unwrap().lock().unwrap().write(crate::ports::Time(0), None, Source::Stderr, "first");
    std::fs::remove_dir_all(&logs).unwrap();
    launch.log(&id).unwrap().lock().unwrap().write(crate::ports::Time(0), None, Source::Stderr, "second");
    let text = std::fs::read_to_string(logs.join(format!("{PLUGIN}.log"))).expect("a log at its path");
    assert!(text.contains("second") && !text.contains("first"), "{text}");
}

#[test]
fn deno_dir_is_outside_every_grant() {
    let s = setup(MAIN);
    let registry = Arc::new(OneRecord::app(PLUGIN, s.package.clone(), s.data.join("plugins/data")));
    let launch = DenoLaunch::new(s.data.clone(), registry, Arc::new(crate::ports::SystemClock), 1);
    let key = HostKey { plugin: PluginId(PLUGIN.into()), project: Some(ProjectId("p1".into())) };
    let dirs = launch.dirs(&key, s.runtime.clone()).unwrap();
    write_host_dir(&dirs).unwrap();
    assert_eq!(dirs.host_dir, s.data.join("plugins/runtime/hosts").join(format!("{PLUGIN}@p1")));
    assert_eq!(mode(&dirs.host_dir), 0o500);
    assert_eq!(mode(&dirs.import_map()), 0o400);
    let flags: Vec<String> = super::super::flags(&[], &dirs, Knobs { heap_mb: HEAP_MB, daemon_port: 1 })
        .unwrap()
        .into_iter()
        .map(|f| f.into_string().unwrap())
        .collect();
    for flag in flags.iter().filter(|f| f.starts_with("--allow-read=") || f.starts_with("--allow-write=")) {
        for granted in flag.split_once('=').unwrap().1.split(',') {
            assert!(!dirs.host_dir.starts_with(granted), "{granted} holds the host's folder");
            assert!(!Path::new(granted).starts_with(&dirs.host_dir), "{granted} is inside the host's folder");
        }
    }
    // Written again at the next start, though read only.
    write_host_dir(&dirs).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_real_host_answers_a_call_logs_its_stderr_and_stops_with_its_group() {
    let s = setup(MAIN);
    let (sup, key) = supervisor(&s, Some(pinned_deno()));
    let deadline = Instant::now() + Duration::from_secs(60);
    let answer = tokio::time::timeout(Duration::from_secs(90), sup.call(key.clone(), action(), None, deadline))
        .await
        .expect("an answer in time")
        .unwrap();
    assert_eq!(answer, json!({"did": "go"}));
    let status = sup.status(&key.plugin).remove(0);
    assert_eq!(status.state, HostState::Ready);
    let pid = status.pid.expect("a pid");
    assert!(alive(pid));
    tokio::time::timeout(Duration::from_secs(30), sup.stop(&key.plugin, None, StopReason::Disabled)).await.unwrap();
    assert_eq!(sup.status(&key.plugin)[0].state, HostState::Absent);
    assert!(!alive(pid), "the host is gone after its stop");
    let log = crate::plugins::log::tail(&s.data.join(format!("plugins/logs/{PLUGIN}.log")), 50);
    assert!(log.iter().any(|l| l.ends_with(" app stderr a line for the log")), "{log:?}");
}

const GREEDY: &str = "export default {
  activate(ctx: { rpc: { handle(kind: string, cb: () => unknown): unknown } }) {
    ctx.rpc.handle('action', () => {
      const all: number[][] = [];
      for (;;) all.push(new Array(1 << 16).fill(1));
    });
  },
};
";

#[tokio::test(flavor = "multi_thread")]
async fn the_heap_cap_is_a_crash() {
    let s = setup(GREEDY);
    let (sup, key) = supervisor_with(&s, Some(pinned_deno()), Some(32));
    let deadline = Instant::now() + Duration::from_secs(60);
    let err = tokio::time::timeout(Duration::from_secs(90), sup.call(key.clone(), action(), None, deadline))
        .await
        .expect("an end in time")
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Unavailable, "{err:?}");
    let mut changes = sup.changes();
    while sup.status(&key.plugin)[0].state != HostState::Absent {
        tokio::time::timeout(Duration::from_secs(30), changes.recv()).await.expect("a change").ok();
    }
    let exit = sup.status(&key.plugin)[0].last_exit.clone().unwrap();
    // V8 stops on its heap limit: the code 133 a shell shows is a TRAP signal here.
    assert!(exit.code == Some(133) || exit.signal.as_deref() == Some("TRAP"), "{exit:?}");
}

/// A plugin as its author writes it, against the runtime the daemon writes: `definePlugin` and `AgentloftError` from
/// `agentloft:plugin`, an action through `ctx.actions`. It gets to `host.ready` and answers; the `AgentloftError` it
/// throws reaches the caller with its code and reason.
const MAIN_SDK: &str = "import { definePlugin, AgentloftError } from 'agentloft:plugin'

export default definePlugin({
  activate(ctx) {
    ctx.actions.on('go', () => {})
    ctx.actions.on('deny', () => {
      throw new AgentloftError('refused', 'not this one', { reason: 'planned' })
    })
  },
})
";

#[tokio::test(flavor = "multi_thread")]
async fn a_plugin_on_the_sdk_starts_with_the_real_ctx() {
    let s = setup_real(MAIN_SDK);
    assert!(s.runtime.join("sdk/src/plugin/index.ts").exists() && s.runtime.join("sdk/src/plugin/errors.ts").exists());
    let (sup, key) = supervisor(&s, Some(pinned_deno()));
    let deadline = || Instant::now() + Duration::from_secs(60);
    let call =
        |name: &str| CallPayload::Action { action: name.into(), target: ActionTarget::Project(ProjectId("p1".into())) };
    let owner = || {
        Some(agentloft_protocol::CallFrom {
            principal: agentloft_protocol::FromPrincipal::Owner,
            client: None,
            project: None,
            chain: vec![],
            guest: None,
            handed: None,
            agent: None,
        })
    };
    let went =
        tokio::time::timeout(Duration::from_secs(90), sup.call(key.clone(), call("go"), owner(), deadline())).await;
    let log = || crate::plugins::log::tail(&s.data.join(format!("plugins/logs/{PLUGIN}.log")), 50);
    went.expect("an answer in time").unwrap_or_else(|e| panic!("{e:?}: {:?}", log()));
    assert_eq!(sup.status(&key.plugin)[0].state, HostState::Ready, "{:?}", log());
    let denied = sup.call(key.clone(), call("deny"), owner(), deadline()).await.unwrap_err();
    assert_eq!((denied.code, denied.reason.as_deref()), (ErrorCode::Refused, Some("planned")), "{denied:?}");
    tokio::time::timeout(Duration::from_secs(30), sup.stop(&key.plugin, None, StopReason::Disabled)).await.unwrap();
}

/// The runtime as the daemon writes it type-checks on its own: every import of the host library and the SDK, type
/// only or not, is in it (a plain run drops type imports, so a missing one shows only here).
#[test]
fn the_written_runtime_type_checks() {
    let root = tempfile::Builder::new().prefix("al").tempdir_in("/tmp").unwrap();
    let runtime = root.path().join("rt");
    write_runtime(&runtime).unwrap();
    let cache = root.path().join("cache");
    let entries = ["deno-host/src/main.ts", "deno-host/src/ctx/index.ts", "sdk/src/plugin/index.ts"];
    let out = std::process::Command::new(pinned_deno())
        .env_clear()
        .env("DENO_DIR", &cache)
        .env("HOME", root.path())
        .env("NO_COLOR", "1")
        .current_dir(root.path())
        .args(["check", "--no-config", "--no-remote", "--no-npm", "--quiet"])
        .args(entries.map(|e| runtime.join(e)))
        .output()
        .unwrap();
    let _ = make_writable(&runtime);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

/// A plugin whose main cannot load (a module that is not there): it dies before it is up.
const BROKEN: &str = "import './missing.ts'
export default { activate() {} }
";

/// Starts `s`'s plugin until it fails: each call starts it again, each start is a crash with the child's own exit, and
/// the fourth in five minutes leaves it failed until a restart.
async fn dies_while_loading(s: &Setup) {
    let (sup, key) = supervisor(s, Some(pinned_deno()));
    let log = || crate::plugins::log::tail(&s.data.join(format!("plugins/logs/{PLUGIN}.log")), 50);
    for n in 1..=4 {
        let deadline = Instant::now() + Duration::from_secs(60);
        let err = tokio::time::timeout(Duration::from_secs(90), sup.call(key.clone(), action(), None, deadline))
            .await
            .expect("an answer in time")
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Unavailable, "start {n}: {err:?}");
        let status = sup.status(&key.plugin).remove(0);
        let exit = status.last_exit.clone().expect("an exit");
        assert!(exit.code != Some(0), "start {n}: a failed load is not a clean exit: {exit:?} {:?}", log());
        let want = if n < 4 { HostState::Absent } else { HostState::Failed };
        assert_eq!(status.state, want, "start {n}: {exit:?}");
    }
    assert_eq!(sup.status(&key.plugin)[0].state, HostState::Failed);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_that_dies_while_loading_is_a_crash() {
    // After host.ready: the plugin's main does not load.
    dies_while_loading(&setup_real(BROKEN)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_that_dies_before_it_is_ready_is_a_crash() {
    // Before host.ready: the host library's own ctx does not load.
    let s = setup(MAIN);
    make_writable(&s.runtime).unwrap();
    fs::write(
        s.runtime.join("deno-host/src/ctx/index.ts"),
        "import './gone.ts';\nexport function createContext() {}\n",
    )
    .unwrap();
    read_only(&s.runtime).unwrap();
    dies_while_loading(&s).await;
}
