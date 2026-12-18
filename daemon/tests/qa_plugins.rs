//! The plugin runtime from outside: the real daemon (a debug build, `--plugin-test` knobs), the real Deno, and the
//! test plugins in `plugins/` linked and approved by the owner. Every check goes through the plugin's own command
//! (`probe <verb>`), the owner's methods and the files on disk; nothing here reads the daemon's insides.
//!
//! Lazy start and idle stop, crash counting to failed and Restart, the stop hook inside its grace, a command's stdin and
//! caller, a service call from a project plugin to an app plugin, a view that outlives its backend's crash, the run
//! list and the fences, a setting per project and a secret that is never written in the clear, `aloft plugin link`
//! off a terminal, and a plugin child's `aloft`, which may run commands and nothing else.

mod common;
mod plugins;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use common::{Daemon, Folder};

/// Short enough that a test waits seconds, not minutes; long enough that a slow machine starts Deno in time.
fn knobs() -> Value {
    json!({"idleMs": 1500, "backoffMs": [200, 400, 800], "stopGraceMs": 2000, "readyMs": 10000})
}

const RUNTIME: &str = "test.runtime";
const PROVIDER: &str = "test.provider";
/// The longest a state change here may take (a host start included).
const STATE: Duration = Duration::from_secs(20);

fn repo_plugins() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins")
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), &target).unwrap();
        }
    }
}

/// A daemon with one project (or two), and the test plugins copied next to it, not yet linked.
/// Fields drop in order: the daemon stops before its folder goes, or what it writes while stopping (a plugin's log
/// line) puts the folder back.
struct World {
    d: Daemon,
    dir: Folder,
    /// Where the daemon's folders are: `dir` itself, or a folder below it (a long data folder).
    base: PathBuf,
    projects: Vec<(String, PathBuf)>,
}

impl World {
    async fn new(projects: usize) -> World {
        World::new_below(projects, "").await
    }

    /// [`World::new`], with the data folder, the projects and the plugins in `below` under the test's folder.
    async fn new_below(projects: usize, below: &str) -> World {
        let dir = Folder::new("qa-plug");
        let base = dir.0.join(below);
        std::fs::create_dir_all(&base).unwrap();
        let d = plugins::start(&base, knobs());
        let mut ws = plugins::owner(&d).await;
        let mut list = Vec::new();
        for i in 0..projects {
            let folder = base.join(format!("p{i}"));
            std::fs::create_dir_all(&folder).unwrap();
            let added = ws.call("project.add", json!({"folder": folder})).await;
            let id = added["result"]["id"].as_str().unwrap_or_else(|| panic!("project.add: {added}")).to_string();
            list.push((id, folder));
        }
        World { dir, base, d, projects: list }
    }

    fn project(&self, i: usize) -> &str {
        &self.projects[i].0
    }

    /// Copies `plugins/<name>` beside the projects and links it, on in the first project.
    async fn link(&self, name: &str) -> PathBuf {
        let folder = self.base.join("plugins").join(name);
        copy_dir(&repo_plugins().join(name), &folder);
        let approved = plugins::link_and_approve(&self.d, &folder, Some(self.project(0))).await;
        assert!(approved["result"]["plugin"]["id"].is_string(), "approve {name}: {approved}");
        folder
    }

    async fn enable(&self, plugin: &str, project: usize) {
        let mut ws = plugins::owner(&self.d).await;
        let on =
            ws.call("plugin.enable", json!({"plugin": plugin, "project": self.project(project), "on": true})).await;
        assert!(on.get("result").is_some(), "enable: {on}");
    }

    /// `probe <argv…>` in project `i`, as the owner runs it; the JSON line it printed, or the daemon's error.
    async fn probe_in(&self, i: usize, argv: &[&str], stdin: Option<&[u8]>) -> Value {
        let mut ws = plugins::owner(&self.d).await;
        let (project, folder) = &self.projects[i];
        let mut params = json!({"run": 1, "name": "probe", "argv": argv, "cwd": folder, "project": project});
        if let Some(bytes) = stdin {
            params["stdin"] = json!(b64_encode(bytes));
        }
        let answer = ws.call("command.run", params).await;
        if let Some(error) = answer.get("error") {
            // What the host was doing when the daemon said no: its status, the plugin's log and the daemon's own.
            let status = ws.call("plugin.status", json!({"plugin": RUNTIME})).await;
            let log = plugins::plugin_log(&self.d, RUNTIME).await;
            let stderr = self.log();
            let stderr: String = stderr.chars().skip(stderr.chars().count().saturating_sub(3000)).collect();
            return json!({
                "ok": false,
                "daemon": error,
                "hosts": status["result"]["hosts"],
                "pluginLog": log.iter().rev().take(30).rev().collect::<Vec<_>>(),
                "stderr": stderr,
            });
        }
        let stdout = b64_decode(answer["result"]["stdout"].as_str().expect("stdout"));
        let line = String::from_utf8(stdout).expect("the probe prints UTF-8");
        serde_json::from_str(line.trim()).unwrap_or_else(|e| panic!("probe {argv:?} printed {line:?}: {e}"))
    }

    async fn probe(&self, argv: &[&str]) -> Value {
        self.probe_in(0, argv, None).await
    }

    async fn hosts(&self, plugin: &str) -> Vec<Value> {
        let mut ws = plugins::owner(&self.d).await;
        let status = ws.call("plugin.status", json!({"plugin": plugin})).await;
        status["result"]["hosts"].as_array().unwrap_or_else(|| panic!("plugin.status: {status}")).clone()
    }

    /// The host of `plugin` for project `i` (an app plugin's has no project), when there is one.
    async fn host(&self, plugin: &str, project: Option<usize>) -> Option<Value> {
        let want = project.map(|i| self.project(i).to_string());
        self.hosts(plugin).await.into_iter().find(|h| h["project"].as_str().map(str::to_string) == want)
    }

    /// Waits until the host's status satisfies `ok`; `None` stands for no host at all.
    async fn until_host(&self, plugin: &str, project: Option<usize>, what: &str, ok: impl Fn(Option<&Value>) -> bool) {
        let deadline = Instant::now() + STATE;
        loop {
            let host = self.host(plugin, project).await;
            if ok(host.as_ref()) {
                return;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {what}; last status: {host:?}\n{}", self.log());
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    async fn views(&self) -> Vec<Value> {
        let mut ws = plugins::owner(&self.d).await;
        let snap = ws.call("state.sync", json!({})).await;
        snap["result"]["views"].as_array().cloned().unwrap_or_default()
    }

    fn log(&self) -> String {
        self.d.stderr.lock().unwrap().clone()
    }
}

fn state(host: Option<&Value>) -> &str {
    host.and_then(|h| h["state"].as_str()).unwrap_or("absent")
}

fn ok(answer: &Value) -> &Value {
    assert_eq!(answer["ok"], true, "the probe failed: {answer}");
    answer
}

fn refused(answer: &Value, what: &str) {
    assert_eq!(answer["ok"], false, "{what} went through: {answer}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_backend_starts_when_first_needed_and_stops_when_idle() {
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    // Installed and on is not running: nothing has asked for it yet.
    assert_eq!(state(w.host(RUNTIME, Some(0)).await.as_ref()), "absent", "{:?}", w.hosts(RUNTIME).await);

    ok(&w.probe(&["who"]).await);
    let host = w.host(RUNTIME, Some(0)).await.expect("a host after the first command");
    assert_eq!(host["state"], "ready", "{host}");
    assert!(host["pid"].as_u64().is_some_and(|p| p > 1), "{host}");
    assert_eq!(host["restarts"], 0, "{host}");

    // Nothing holds it: it stops on its own, cleanly.
    w.until_host(RUNTIME, Some(0), "the idle stop", |h| state(h) == "absent").await;
    if let Some(h) = w.host(RUNTIME, Some(0)).await {
        assert_eq!(h["restarts"], 0, "an idle stop is not a crash: {h}");
    }
    // And starts again when asked.
    ok(&w.probe(&["who"]).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_gets_its_stdin_and_its_caller() {
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;

    let who = w.probe(&["who"]).await;
    ok(&who);
    assert_eq!(who["from"]["principal"], json!({"kind": "owner"}), "{who}");
    assert_eq!(who["from"]["project"], w.project(0), "{who}");
    assert_eq!(who["project"]["id"], w.project(0), "the backend is the project's: {who}");

    // Bytes, not text: every value, and more than one link frame's worth.
    let bytes: Vec<u8> = (0..600_000u32).map(|i| (i.wrapping_mul(31) ^ (i >> 8)) as u8).collect();
    let got = w.probe_in(0, &["stdin"], Some(&bytes)).await;
    ok(&got);
    assert_eq!(got["size"], bytes.len(), "{got}");
    assert_eq!(got["sha256"], hex(&Sha256::digest(&bytes)), "{got}");
    // No stdin is empty stdin.
    let none = w.probe_in(0, &["stdin"], None).await;
    assert_eq!(none["size"], 0, "{none}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fourth_crash_in_five_minutes_is_failed_until_restart() {
    // Nothing holds the host here (no window shows a view), so it is not restarted by itself: each crash leaves it
    // down, and the next command starts it at once. Every crash counts, whatever the holds; the fourth within five
    // minutes is `failed`. The backoff of a held host is the client e2e goals' (a view holds it there).
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;

    for n in 1..=4 {
        ok(&w.probe(&["who"]).await);
        let pid = w.host(RUNTIME, Some(0)).await.unwrap()["pid"].clone();
        assert!(pid.is_number(), "crash {n}: a running host has a pid: {pid}");
        ok(&w.probe(&["crash"]).await);
        w.until_host(RUNTIME, Some(0), &format!("crash {n}"), |h| state(h) != "ready" && state(h) != "starting").await;
        let host = w.host(RUNTIME, Some(0)).await.unwrap();
        assert_eq!(host["lastExit"]["code"], 70, "crash {n}: {host}");
        let want = if n < 4 { "absent" } else { "failed" };
        assert_eq!(state(Some(&host)), want, "crash {n}: {host}");
    }

    // Failed stays failed: a command does not start it again behind the person's back.
    refused(&w.probe(&["who"]).await, "a command to a failed backend");
    assert_eq!(state(w.host(RUNTIME, Some(0)).await.as_ref()), "failed");

    // Restart is the way out, and the count starts afresh: a crash after it leaves the host down, not failed.
    let mut ws = plugins::owner(&w.d).await;
    let restart = ws.call("plugin.restart", json!({"plugin": RUNTIME, "project": w.project(0)})).await;
    assert!(restart.get("result").is_some(), "{restart}");
    ok(&w.probe(&["who"]).await);
    assert_eq!(state(w.host(RUNTIME, Some(0)).await.as_ref()), "ready");
    ok(&w.probe(&["crash"]).await);
    w.until_host(RUNTIME, Some(0), "a crash after the restart", |h| state(h) != "ready" && state(h) != "starting")
        .await;
    assert_eq!(state(w.host(RUNTIME, Some(0)).await.as_ref()), "absent");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_stop_hook_runs_inside_its_grace() {
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    let marked = w.probe(&["mark-on-stop", "stopped-by-restart"]).await;
    ok(&marked);
    let data_dir = PathBuf::from(marked["dataDir"].as_str().expect("the plugin's data folder"));
    let pid = w.host(RUNTIME, Some(0)).await.unwrap()["pid"].clone();

    let mut ws = plugins::owner(&w.d).await;
    let restart = ws.call("plugin.restart", json!({"plugin": RUNTIME, "project": w.project(0)})).await;
    assert!(restart.get("result").is_some(), "{restart}");
    w.until_host(RUNTIME, Some(0), "the old process gone", |h| h.is_none_or(|h| h["pid"] != pid)).await;
    let mark = data_dir.join("stopped-by-restart");
    let deadline = Instant::now() + STATE;
    while !mark.exists() {
        assert!(Instant::now() < deadline, "the stop hook wrote nothing in {}\n{}", data_dir.display(), w.log());
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(std::fs::read_to_string(&mark).unwrap().trim(), "restart");

    // The idle stop runs it too, with its own reason.
    ok(&w.probe(&["mark-on-stop", "stopped-by-idle"]).await);
    w.until_host(RUNTIME, Some(0), "the idle stop", |h| state(h) == "absent").await;
    assert_eq!(std::fs::read_to_string(data_dir.join("stopped-by-idle")).unwrap().trim(), "idle");
}

/// The SDK's `StopReason` includes `uninstall`: an uninstall that keeps the data runs the stop hook with it, as a
/// restart and turning it off do (`the_stop_hook_runs_inside_its_grace`).
#[tokio::test(flavor = "multi_thread")]
async fn the_stop_hook_runs_on_uninstall() {
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    let marked = w.probe(&["mark-on-stop", "stopped-by-uninstall"]).await;
    ok(&marked);
    let data_dir = PathBuf::from(marked["dataDir"].as_str().expect("the plugin's data folder"));

    let mut ws = plugins::owner(&w.d).await;
    let gone = ws.call("plugin.uninstall", json!({"plugin": RUNTIME, "deleteData": false})).await;
    assert!(gone.get("result").is_some(), "{gone}");
    // The plugin is unknown now (its status is refused): the mark is the one sign of the hook.
    let mark = data_dir.join("stopped-by-uninstall");
    let deadline = Instant::now() + STATE;
    while !mark.exists() {
        assert!(Instant::now() < deadline, "the stop hook wrote nothing in {}\n{}", data_dir.display(), w.log());
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(std::fs::read_to_string(&mark).unwrap().trim(), "uninstall");
}

/// A grant the owner clears stays cleared, even while another of the plugin's settings is saved from another window at
/// the same moment: the other save must not publish the settings as they were before the clear.
#[tokio::test(flavor = "multi_thread")]
async fn a_cleared_grant_stays_cleared_beside_another_save() {
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    let mut a = plugins::owner(&w.d).await;
    let mut b = plugins::owner(&w.d).await;
    let grant = |value: Value| json!({"plugin": RUNTIME, "key": "tool", "value": value});
    let mut came_back = Vec::new();
    for i in 0..20 {
        let r = a.call("plugin.settings.grant", grant(json!("/bin/true"))).await;
        assert!(r.get("result").is_some(), "{r}");
        let other = json!({"plugin": RUNTIME, "key": "greeting", "value": format!("g{i}")});
        let (cleared, saved) =
            tokio::join!(a.call("plugin.settings.grant", grant(Value::Null)), b.call("plugin.settings.set", other));
        assert!(cleared.get("result").is_some() && saved.get("result").is_some(), "{cleared} {saved}");
        let got = a.call("plugin.settings.get", json!({"plugin": RUNTIME})).await;
        let tool = got["result"]["fields"].as_array().unwrap().iter().find(|f| f["key"] == "tool").unwrap().clone();
        if !tool["value"].is_null() {
            came_back.push(i);
        }
    }
    // What it means: the plugin may run the program the owner just removed.
    let ran = w.probe(&["exec", "/bin/true"]).await;
    assert!(came_back.is_empty(), "the cleared grant came back in rounds {came_back:?}; the last exec: {ran}");
    assert_eq!(ran["ok"], false, "{ran}");
}

/// "Also delete its data and sign-ins" takes everything the plugin kept: what its backend wrote to Deno's own
/// `localStorage` too, so a new install of the same plugin starts empty.
#[tokio::test(flavor = "multi_thread")]
async fn deleting_a_plugins_data_takes_its_local_storage() {
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    assert_eq!(
        ok(&w.probe(&["local-storage", "set", "kept-before-uninstall"]).await)["value"],
        "kept-before-uninstall"
    );

    let mut ws = plugins::owner(&w.d).await;
    let gone = ws.call("plugin.uninstall", json!({"plugin": RUNTIME, "deleteData": true})).await;
    assert!(gone.get("result").is_some(), "{gone}");
    w.link(RUNTIME).await;
    let after = w.probe(&["local-storage", "get"]).await;
    assert_eq!(ok(&after)["value"], Value::Null, "the new install read the old one's localStorage: {after}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_plugin_calls_an_app_plugin_service() {
    let w = World::new(2).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    w.enable(PROVIDER, 1).await;
    w.enable(RUNTIME, 1).await;

    for i in 0..2 {
        let echoed = w.probe_in(i, &["service", "echo", r#"{"n":7}"#], None).await;
        ok(&echoed);
        assert_eq!(echoed["result"]["args"], json!({"n": 7}), "{echoed}");
        let from = &echoed["result"]["from"];
        assert_eq!(from["principal"], json!({"kind": "plugin", "plugin": RUNTIME}), "{echoed}");
        assert_eq!(from["project"], w.project(i), "the caller's project: {echoed}");
    }
    // One provider for both projects (app scope), and one runtime backend per project.
    let providers = w.hosts(PROVIDER).await;
    let running: Vec<_> = providers.iter().filter(|h| h["state"] == "ready").collect();
    assert_eq!(running.len(), 1, "{providers:?}");
    assert!(running[0]["project"].is_null(), "an app backend has no project: {providers:?}");
    for i in 0..2 {
        assert_eq!(state(w.host(RUNTIME, Some(i)).await.as_ref()), "ready", "project {i}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_view_outlives_its_backend_crash() {
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    let opened = w.probe(&["open-view", "zone", "keep"]).await;
    ok(&opened);
    let placement = match opened["placement"].as_u64() {
        Some(p) => p,
        None => {
            w.views().await.iter().find(|v| v["plugin"] == RUNTIME).expect("the view")["placement"].as_u64().unwrap()
        }
    };
    let pid = w.host(RUNTIME, Some(0)).await.unwrap()["pid"].clone();

    // No window shows the view, so nothing holds the host: after the crash it stays down until something needs it.
    ok(&w.probe(&["crash"]).await);
    w.until_host(RUNTIME, Some(0), "the crash", |h| state(h) != "ready" || h.is_some_and(|h| h["pid"] != pid)).await;
    // The placement is the daemon's: it outlives the backend.
    let views = w.views().await;
    assert!(views.iter().any(|v| v["placement"] == placement), "the view went with its backend: {views:?}");

    // The next command starts a new backend, which finds the view among its placements, by its key.
    let listed = w.probe(&["list-views"]).await;
    let host = w.host(RUNTIME, Some(0)).await.unwrap();
    assert!(state(Some(&host)) == "ready" && host["pid"] != pid, "{host}");
    let views = w.views().await;
    let view = views.iter().find(|v| v["placement"] == placement).unwrap_or_else(|| panic!("the view went: {views:?}"));
    assert_eq!(view["backend"], "up", "{view}");
    let mine = ok(&listed)["views"].as_array().expect("views").iter().find(|v| v["placement"] == placement).cloned();
    assert_eq!(mine.unwrap_or_else(|| panic!("not listed: {listed}"))["key"], "keep", "{listed}");
}

#[tokio::test(flavor = "multi_thread")]
async fn run_and_fences() {
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    let folder = &w.projects[0].1;
    std::fs::write(folder.join("inside.txt"), "inside").unwrap();
    // Contents no message could hold by chance: a refusal says "outside", and must never say these.
    const OUTSIDE: &str = "bytes-of-x-7f3a";
    const BEHIND_LINK: &str = "bytes-behind-link-9c2e";
    std::fs::write(w.dir.0.join("x"), OUTSIDE).unwrap();
    std::fs::write(w.dir.0.join("secret.txt"), BEHIND_LINK).unwrap();
    std::os::unix::fs::symlink(w.dir.0.join("secret.txt"), folder.join("link-out")).unwrap();

    // On the run list: runs, as the person, in the project.
    let git = w.probe(&["exec", "git", "--version"]).await;
    ok(&git);
    assert_eq!(git["code"], 0, "{git}");
    assert!(git["stdout"].as_str().unwrap().starts_with("git version"), "{git}");
    // Not on it: refused by the daemon, nothing run.
    let ls = w.probe(&["exec", "ls"]).await;
    refused(&ls, "exec ls");
    assert_eq!(ls["error"]["code"], "refused", "{ls}");

    // Inside the project: read.
    assert_eq!(ok(&w.probe(&["read", "inside.txt"]).await)["text"], "inside");
    // Out of it, by `..` or by a link that points out: refused, never a byte.
    for path in ["../x", "link-out"] {
        let out = w.probe(&["read", path]).await;
        refused(&out, path);
        assert!(!out.to_string().contains(OUTSIDE) && !out.to_string().contains(BEHIND_LINK), "{out}");
    }
    // Deno's own sandbox: no file outside its package, no socket to this machine.
    let hosts = w.probe(&["deno-read", "/etc/hosts"]).await;
    refused(&hosts, "Deno reading /etc/hosts");
    assert!(hosts.get("text").is_none(), "{hosts}");
    let daemon = format!("127.0.0.1:{}", w.d.port);
    refused(&w.probe(&["connect", &daemon]).await, "a socket to the daemon");
    refused(&w.probe(&["env"]).await, "the environment");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_setting_per_project_and_a_secret() {
    let w = World::new(2).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    w.enable(PROVIDER, 1).await;
    w.enable(RUNTIME, 1).await;
    let mut ws = plugins::owner(&w.d).await;
    let set = |project: Option<&str>, key: &str, value: Value| {
        let mut p = json!({"plugin": RUNTIME, "key": key, "value": value});
        if let Some(project) = project {
            p["project"] = json!(project);
        }
        p
    };

    // The manifest's default, then this project's own value, then an all-projects value under it.
    assert_eq!(ok(&w.probe_in(0, &["setting", "greeting"], None).await)["value"], "hello");
    let r = ws.call("plugin.settings.set", set(Some(w.project(0)), "greeting", json!("ahoy"))).await;
    assert!(r.get("result").is_some(), "{r}");
    let r = ws.call("plugin.settings.set", set(None, "greeting", json!("hi"))).await;
    assert!(r.get("result").is_some(), "{r}");
    assert_eq!(ok(&w.probe_in(0, &["setting", "greeting"], None).await)["value"], "ahoy");
    assert_eq!(ok(&w.probe_in(1, &["setting", "greeting"], None).await)["value"], "hi");

    // A secret: the plugin reads it; the owner's screen learns only that it is set.
    const SECRET: &str = "qa-s3cret-0b1c2d3e4f";
    let r = ws.call("plugin.settings.set", set(None, "token", json!(SECRET))).await;
    assert!(r.get("result").is_some(), "{r}");
    assert_eq!(ok(&w.probe_in(0, &["setting", "token"], None).await)["set"], true);
    let got = ws.call("plugin.settings.get", json!({"plugin": RUNTIME, "project": w.project(0)})).await;
    assert!(!got.to_string().contains(SECRET), "{got}");
    let fields = got["result"]["fields"].as_array().expect("fields");
    let token = fields.iter().find(|f| f["key"] == "token").expect("the token field");
    assert_eq!(token["set"], true, "{token}");
    assert!(token.get("value").is_none(), "{token}");
    let greeting = fields.iter().find(|f| f["key"] == "greeting").expect("the greeting field");
    assert_eq!(greeting["value"], "ahoy", "{greeting}");

    // Never in the clear: not in stderr, the plugin's log, the access log or any file in the data folder.
    ok(&w.probe(&["log", "a line of the plugin's own"]).await);
    assert!(!w.log().contains(SECRET), "stderr");
    assert!(!plugins::plugin_log(&w.d, RUNTIME).await.iter().any(|l| l.contains(SECRET)), "the plugin's log");
    for file in files_under(&w.d.data) {
        let bytes = std::fs::read(&file).unwrap_or_default();
        assert!(!contains(&bytes, SECRET.as_bytes()), "{} holds the secret", file.display());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn aloft_plugin_link_asks_and_yes_answers() {
    let aloft = aloft_bin();
    let w = World::new(1).await;
    let folder = w.dir.0.join("plugins").join("test.hidden");
    copy_dir(&repo_plugins().join("test.hidden"), &folder);
    let run = |args: &[&str]| {
        std::process::Command::new(&aloft)
            .args(args)
            .current_dir(&w.projects[0].1)
            .env("AGENTLOFT_DATA_DIR", &w.d.data)
            .env("HOME", &w.dir.0)
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap()
    };
    let listed =
        |answer: Value| answer["result"]["plugins"].as_array().into_iter().flatten().any(|p| p["id"] == "test.hidden");
    let folder_arg = folder.to_str().unwrap();

    // No terminal to ask on, no `--yes`: nothing is linked.
    let asked = run(&["plugin", "link", folder_arg]);
    assert!(!asked.status.success(), "linked without a yes: {}", String::from_utf8_lossy(&asked.stdout));
    let mut ws = plugins::owner(&w.d).await;
    assert!(!listed(ws.call("plugin.list", json!({})).await), "it was linked");

    // `--yes`: the words are printed, then it is linked.
    let yes = run(&["plugin", "link", "--yes", folder_arg]);
    let out = String::from_utf8_lossy(&yes.stdout);
    assert!(yes.status.success(), "{out}\n{}", String::from_utf8_lossy(&yes.stderr));
    assert!(out.contains("git"), "the words name what it runs: {out}");
    assert!(listed(ws.call("plugin.list", json!({})).await), "not linked");
}

/// A local shell in a project's folder named through a link (macOS's `/var` → `/private/var`) runs in that project.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_named_through_a_link_finds_its_project() {
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    let alias = w.dir.0.join("alias");
    std::os::unix::fs::symlink(&w.projects[0].1, &alias).unwrap();
    let mut ws = common::unix(&w.d).await;
    // On the socket, no token is the local shell.
    let welcome = ws.hello("").await;
    assert_eq!(welcome["principal"]["kind"], "localShell", "{welcome}");
    let answer = ws.call("command.run", json!({"run": 1, "name": "probe", "argv": ["ping"], "cwd": alias})).await;
    assert!(answer.get("result").is_some(), "{answer}");
}

/// D76: `aloft <command>` never waits on a stdin it was not told to read. A pipe left open (a tool shell's) gets an
/// answer, with no input; `--stdin` reads its input to the end and passes it.
#[tokio::test(flavor = "multi_thread")]
async fn aloft_reads_stdin_only_when_asked() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let aloft = aloft_bin();
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    let start = |args: &[&str]| {
        Command::new(&aloft)
            .args(args)
            .current_dir(&w.projects[0].1)
            .env("AGENTLOFT_DATA_DIR", &w.d.data)
            .env("HOME", &w.dir.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    };
    let answer = |child: std::process::Child| {
        let out = child.wait_with_output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        assert!(out.status.success(), "{text}{}", String::from_utf8_lossy(&out.stderr));
        serde_json::from_str::<Value>(text.trim()).unwrap_or_else(|e| panic!("{text:?}: {e}"))
    };

    // Without `--stdin`: the pipe stays open and unwritten, and the command answers anyway, with nothing read.
    let mut open = start(&["probe", "stdin"]);
    let held = open.stdin.take().unwrap();
    let deadline = Instant::now() + STATE;
    while open.try_wait().unwrap().is_none() {
        if Instant::now() > deadline {
            let _ = open.kill();
            panic!("aloft waited on a stdin it was not asked to read");
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let got = answer(open);
    drop(held);
    assert_eq!(got["size"], 0, "{got}");

    // `--stdin`: read to the end, then passed.
    let mut asked = start(&["--stdin", "probe", "stdin"]);
    asked.stdin.take().unwrap().write_all(b"hello").unwrap();
    let got = answer(asked);
    assert_eq!(got["size"], 5, "{got}");
}

/// D81: a typed overlay keeps its type and data across a daemon restart.
#[tokio::test(flavor = "multi_thread")]
async fn a_typed_overlay_keeps_its_data_across_a_daemon_restart() {
    let mut w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    std::fs::write(w.projects[0].1.join("README.md"), "# p0\n").unwrap();
    let data = json!({"type": "file", "data": {"path": "README.md"}});
    let opened = w.probe(&["open-view", "overlay", "f1", "view=\"file\"", &format!("overlay={data}")]).await;
    ok(&opened);
    let placement = opened["placement"].clone();
    let find = |views: Vec<Value>| views.into_iter().find(|v| v["placement"] == placement);
    let before = find(w.views().await).unwrap_or_else(|| panic!("no view {placement}"));
    assert_eq!(before["overlayType"], data, "{before}");

    w.d.stop();
    w.d = plugins::start(&w.base, knobs());
    let after = find(w.views().await).unwrap_or_else(|| panic!("the overlay {placement} is gone after a restart"));
    assert_eq!(after["place"], "overlay", "{after}");
    assert_eq!(after["overlayType"], data, "the overlay lost its data: {after}");
}

/// D66: a manifest's net entries are host names; an address (a LAN device, this machine) is refused when the plugin
/// is linked. A host name in the same place is accepted, so the refusal is the address's.
#[tokio::test(flavor = "multi_thread")]
async fn a_manifest_net_entry_is_a_host_name_never_an_address() {
    let w = World::new(1).await;
    let mut ws = plugins::owner(&w.d).await;
    for (i, entry) in ["example.com", "192.168.1.5", "127.0.0.1", "::1"].into_iter().enumerate() {
        let folder = w.base.join("plugins").join(format!("net-{i}"));
        copy_dir(&repo_plugins().join("test.hidden"), &folder);
        let manifest = folder.join("plugin.json");
        let mut m: Value = serde_json::from_str(&std::fs::read_to_string(&manifest).unwrap()).unwrap();
        m["capabilities"]["net"].as_array_mut().unwrap().push(json!(entry));
        std::fs::write(&manifest, m.to_string()).unwrap();
        let r = ws.call("plugin.link", json!({"path": folder})).await;
        if entry == "example.com" {
            assert!(r.get("result").is_some(), "a host name was refused: {r}");
        } else {
            assert!(r.get("error").is_some(), "the address {entry} was accepted: {r}");
        }
    }
}

/// A program a plugin runs gets an `aloft` that speaks as the plugin, and the plugin may reach only commands: a
/// plugin's own command answers, and a core method (the plugin list, an overlay) is refused by the daemon. The host's
/// own link is held to the same rule by its unit test; from outside, the child is the way in.
#[tokio::test(flavor = "multi_thread")]
async fn a_plugin_child_aloft_runs_commands_and_nothing_else() {
    let aloft = aloft_bin();
    let aloft = aloft.to_str().unwrap();
    let w = World::new(1).await;
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    // The run list holds `$setting:tool`: the owner saves `aloft` there, a grant.
    let mut ws = plugins::owner(&w.d).await;
    let r = ws.call("plugin.settings.grant", json!({"plugin": RUNTIME, "key": "tool", "value": aloft})).await;
    assert!(r.get("result").is_some(), "{r}");

    // A plugin's command: runs, and its caller is the plugin that ran `aloft`.
    let ran = w.probe(&["exec", aloft, "provider-probe", "who"]).await;
    ok(&ran);
    assert_eq!(ran["code"], 0, "{ran}");
    let who: Value = serde_json::from_str(ran["stdout"].as_str().unwrap().trim()).unwrap_or_else(|_| panic!("{ran}"));
    assert_eq!(who["ok"], true, "{who}");
    assert_eq!(who["from"]["principal"], json!({"kind": "plugin", "plugin": RUNTIME}), "{who}");

    // Core methods: refused by the daemon, not lost on the way (the command above reached it the same way).
    for argv in [vec!["plugin", "list"], vec!["overlay", "--", "true"]] {
        let mut args = vec!["exec", aloft];
        args.extend(&argv);
        let out = w.probe(&args).await;
        ok(&out);
        assert_ne!(out["code"], 0, "aloft {argv:?} went through: {out}");
        let said = format!("{}{}", out["stdout"].as_str().unwrap_or(""), out["stderr"].as_str().unwrap_or(""));
        assert!(said.contains("refused"), "aloft {argv:?} failed, but not by a refusal: {out}");
        assert!(!said.contains(PROVIDER), "aloft {argv:?} answered: {out}");
    }
}

/// D78: a plugin child's `aloft` reaches the daemon whatever the data folder: here one about 80 bytes long, where the
/// daemon's own socket still fits but a socket kept under the plugin's data folder would be past every system's limit.
#[tokio::test(flavor = "multi_thread")]
async fn a_plugin_child_aloft_works_with_a_long_data_folder() {
    let aloft = aloft_bin();
    let aloft = aloft.to_str().unwrap();
    let w = World::new_below(1, "a-long-data-folder-name-x").await;
    let data = w.base.join("data");
    assert!(
        data.as_os_str().len() >= 75,
        "the data folder is only {} bytes: {}",
        data.as_os_str().len(),
        data.display()
    );
    assert!(
        data.join("run/aloft.sock").as_os_str().len() <= 103,
        "the daemon's own socket would not fit: {}",
        data.display()
    );
    w.link(PROVIDER).await;
    w.link(RUNTIME).await;
    let mut ws = plugins::owner(&w.d).await;
    let r = ws.call("plugin.settings.grant", json!({"plugin": RUNTIME, "key": "tool", "value": aloft})).await;
    assert!(r.get("result").is_some(), "{r}");

    let ran = w.probe(&["exec", aloft, "provider-probe", "who"]).await;
    ok(&ran);
    assert_eq!(
        ran["code"],
        0,
        "the child's aloft failed with a data folder of {} bytes: {ran}",
        data.as_os_str().len()
    );
    let who: Value = serde_json::from_str(ran["stdout"].as_str().unwrap().trim()).unwrap_or_else(|_| panic!("{ran}"));
    assert_eq!(who["from"]["principal"], json!({"kind": "plugin", "plugin": RUNTIME}), "{who}");
}

// ── small tools ──

/// `aloft`, built next to the daemon.
fn aloft_bin() -> PathBuf {
    let aloft = Path::new(env!("CARGO_BIN_EXE_agentloft-daemon")).with_file_name("aloft");
    assert!(aloft.exists(), "{} is missing: run `cargo build -p aloft` first", aloft.display());
    aloft
}

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else { return out };
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(t) if t.is_dir() => out.extend(files_under(&path)),
            Ok(t) if t.is_file() => out.push(path),
            _ => {}
        }
    }
    out
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(B64[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

fn b64_decode(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.bytes().filter(|&c| c != b'=') {
        let v = B64.iter().position(|&b| b == c).unwrap_or_else(|| panic!("not base64: {c}")) as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

#[test]
fn base64_round_trips() {
    for n in 0..10 {
        let bytes: Vec<u8> = (0..n).map(|i| (i * 77) as u8).collect();
        assert_eq!(b64_decode(&b64_encode(&bytes)), bytes);
    }
    assert_eq!(b64_encode(b"agentloft"), "YWdlbnRsb2Z0");
}
