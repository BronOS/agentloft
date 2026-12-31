//! Installing an agent from the app (ADR 0082) on the real daemon: the installer in a tab, what the daemon finds after it,
//! the agent in the tab's place, and who may do it and see it. The installer is `testkit/stand-in-installer`, which puts
//! the stand-in agent behind a sign-in screen into the test's own home: no real one runs, and nothing asks the internet.

mod common;
mod plugins;

use std::path::Path;
use std::time::{Duration, Instant};

use futures_util::StreamExt as _;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

use common::{Daemon, Folder, SYSTEM_PATH, Ws, credential, redeem, secret, tcp, unix};

const WAIT: Duration = Duration::from_secs(30);
/// What the stand-in's sign-in screen shows.
const LINK: &str = "SECRET-LINK";

struct World {
    folder: Folder,
    d: Daemon,
    owner: Ws<tokio::net::TcpStream>,
    project: Value,
}

impl World {
    /// A computer with no agent, whose installer does `mode`; the bundled adapters approved in the project if `approved`.
    async fn new(tag: &str, mode: &str, approved: bool) -> World {
        common::stand_in();
        let folder = Folder::new(tag);
        let dir = folder.0.clone();
        std::fs::create_dir(dir.join("project")).unwrap();
        std::fs::write(dir.join("there"), "").unwrap();
        std::fs::write(dir.join(".installer-mode"), mode).unwrap();
        let program = Path::new(env!("CARGO_BIN_EXE_agentloft-daemon")).with_file_name("stand-in-agent");
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../testkit/stand-in-installer/install.sh");
        let wrapper = format!(
            "#!/bin/sh\nexec '{}' \"$1\" '{}' '{}/stand-in' '{}/none'\n",
            script.canonicalize().unwrap().display(),
            program.display(),
            dir.display(),
            dir.display()
        );
        std::fs::write(dir.join("installer"), wrapper).unwrap();
        executable(&dir.join("installer"));
        let d = start(&dir);
        let mut owner = plugins::owner(&d).await;
        let project = owner.call("project.add", json!({"folder": dir.join("project")})).await["result"]["id"].clone();
        let mut w = World { folder, d, owner, project };
        if approved {
            for id in ["agentloft.claude", "agentloft.codex"] {
                w.approve(id).await;
            }
        }
        w
    }

    async fn approve(&mut self, id: &str) {
        let staged = self.owner.call("plugin.stage", json!({"source": {"kind": "bundled", "id": id}})).await;
        let stage = staged["result"]["stage"].clone();
        let approved = self.owner.call("plugin.approve", json!({"stage": stage, "enableIn": self.project})).await;
        assert!(approved.get("result").is_some(), "{staged} {approved}");
    }

    fn mode(&self, mode: &str) {
        std::fs::write(self.folder.0.join(".installer-mode"), mode).unwrap();
    }

    fn ask(&self, agents: &[&str]) -> Value {
        json!({"project": self.project, "agents": agents, "cols": 80, "rows": 24})
    }

    /// The tab the install runs in.
    async fn install(&mut self, agents: &[&str]) -> Value {
        let answer = self.owner.call("agents.install", self.ask(agents)).await;
        assert!(answer.get("result").is_some(), "{answer}");
        answer["result"]["terminal"].clone()
    }

    async fn agent(&mut self, id: &str) -> Value {
        let list = self.owner.call("agents.list", json!({})).await["result"]["agents"].clone();
        list.as_array().unwrap().iter().find(|a| a["id"] == id).cloned().unwrap_or_default()
    }

    async fn tabs(&mut self) -> Vec<Value> {
        self.owner.call("state.sync", json!({})).await["result"]["tabs"].as_array().unwrap().clone()
    }

    async fn until_agent(&mut self, id: &str, what: &str, done: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + WAIT;
        loop {
            let v = self.agent(id).await;
            if done(&v) {
                return v;
            }
            assert!(Instant::now() < deadline, "{what}: last {v}\n{}", self.d.stderr.lock().unwrap());
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    async fn trouble(&mut self, id: &str) -> Value {
        let failed = |a: &Value| a["installing"]["state"] == "failed";
        self.until_agent(id, "it failed", failed).await["installing"].clone()
    }

    /// The tab as it is once its agent runs in it.
    async fn opened(&mut self, terminal: &Value, agent: &str) -> Value {
        let deadline = Instant::now() + WAIT;
        loop {
            let tabs = self.tabs().await;
            let tab = tabs.iter().find(|t| &t["terminal"] == terminal).cloned().unwrap_or_default();
            if tab["agent"]["agent"] == agent && tab["state"]["kind"] == "running" && tab["run"] != 1 {
                return tab;
            }
            assert!(Instant::now() < deadline, "{agent} opens: last {tab}\n{}", self.d.stderr.lock().unwrap());
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// The person's keys in a tab, from a window that shows it.
    async fn types(&mut self, terminal: &Value, keys: &str) {
        let mut window = plugins::owner(&self.d).await;
        window.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
        let typed = window.call("terminal.input", json!({"terminal": terminal, "data": keys})).await;
        assert!(typed.get("result").is_some(), "{typed}");
    }

    async fn guest(&mut self, scope: &str, tabs: Value) -> Watched {
        let ask = json!({"project": self.project, "name": scope, "scope": scope, "tabs": tabs, "expires": "hour"});
        let link = self.owner.call("access.invite", ask).await["result"]["link"].as_str().unwrap().to_string();
        let mut ws = tcp(&self.d).await;
        let credential = credential(&redeem(&self.d, "invite", &secret(&link)).await);
        assert_eq!(ws.hello(&credential).await["type"], "welcome");
        let mut guest = Watched { ws, screens: Vec::new() };
        guest.listen().await;
        guest
    }
}

fn executable(file: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// A daemon whose PATH has no agent; `there` in its folder is what stands for the maker's site.
fn start(dir: &Path) -> Daemon {
    let to = dir.join("data/versions/1");
    if !to.exists() {
        let bundled = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled").canonicalize().unwrap();
        std::fs::create_dir_all(&to).unwrap();
        std::fs::set_permissions(dir.join("data"), std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
        let copy = std::process::Command::new("cp").arg("-R").args([&bundled, &to.join("plugins")]).status();
        assert!(copy.unwrap().success());
    }
    let knobs = json!({
        "bundledRoots": [to.join("plugins")],
        "loginPath": SYSTEM_PATH,
        "installer": {"program": dir.join("installer"), "url": format!("file://{}/there", dir.display()), "pauseMs": 300},
    });
    Daemon::start_args(dir, &[("PATH", SYSTEM_PATH.as_ref())], &["--plugin-test", &knobs.to_string()])
}

/// A window, and all that came to it.
struct Watched {
    ws: Ws<tokio::net::TcpStream>,
    screens: Vec<u8>,
}

impl Watched {
    async fn listen(&mut self) -> usize {
        let mut n = 0;
        while let Ok(Some(Ok(frame))) = tokio::time::timeout(Duration::from_millis(500), self.ws.ws.next()).await {
            match frame {
                Message::Text(t) => self.ws.seen.push(t.as_str().to_string()),
                Message::Binary(b) => self.screens.extend_from_slice(&b),
                _ => continue,
            }
            n += 1;
        }
        n
    }

    async fn sees(&mut self) -> Vec<Value> {
        let state = self.ws.call("state.sync", json!({})).await["result"].clone();
        state["tabs"].as_array().unwrap().iter().map(|t| t["terminal"].clone()).collect()
    }

    fn holds(&self, word: &str) -> bool {
        self.ws.seen.iter().any(|t| t.contains(word)) || String::from_utf8_lossy(&self.screens).contains(word)
    }

    /// Watches `terminal` until its screen says `word`.
    async fn shows(&mut self, terminal: &Value, word: &str) {
        let watch = json!({"terminal": terminal, "cols": 80, "rows": 24});
        assert!(self.ws.call("terminal.attach", watch).await.get("result").is_some());
        let deadline = Instant::now() + WAIT;
        while !self.holds(word) {
            assert!(Instant::now() < deadline, "{word}: {}", String::from_utf8_lossy(&self.screens));
            self.listen().await;
        }
    }
}

/// The whole way: nothing on the computer, the daemon's own command in a tab, the program found where the login PATH does
/// not lead, the agent in the tab's place at its sign-in, and signed in, ready.
#[tokio::test]
async fn an_agent_is_installed_and_takes_its_installer_s_tab() {
    let mut w = World::new("inst-ok", "ok", true).await;
    let before = w.until_agent("codex", "looked for", |a| a["state"] == "notInstalled" && a["found"] == false).await;
    let command = before["installer"]["command"].as_str().unwrap().to_string();
    assert!(command.ends_with("/installer codex"), "{command}");
    let tab = w.install(&["codex"]).await;
    let opened = w.opened(&tab, "codex").await;
    assert_eq!((&opened["title"], &opened["kind"]), (&json!("Codex"), &json!("agent")), "{opened}");
    assert_eq!(opened["signIn"], true, "it starts signed out: {opened}");
    assert!(opened.get("install").is_none(), "{opened}");
    let after = w.until_agent("codex", "known as there", |a| a["state"] == "notSignedIn").await;
    assert_eq!(after["found"], true);
    assert!(after.get("installing").is_none(), "{after}");
    // Outside agentloft the person's shell does not find it: the line that changes that is there to copy.
    assert!(after["pathLine"].as_str().unwrap().contains(".local/bin"), "{after}");
    assert!(w.agent("claude").await["pathLine"].is_null(), "not installed: nothing to add");

    // A first sign-in goes through the link in the terminal's own home into the person's folder, and stays there.
    let mut screen = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
    screen.shows(&tab, LINK).await;
    w.types(&tab, "\r").await;
    w.until_agent("codex", "signed in", |a| a["state"] == "ready").await;
    assert_eq!(std::fs::read_to_string(w.folder.0.join(".codex/auth.json")).unwrap(), "signed-in\n");

    // Once it is there it is not installed again, and agentloft changed none of the person's shell files.
    let again = w.owner.call("agents.install", w.ask(&["codex"])).await;
    assert!(again["error"]["message"].as_str().unwrap().contains("already"), "{again}");
    for file in [".profile", ".bashrc", ".zshrc", ".bash_profile"] {
        assert!(!w.folder.0.join(file).exists(), "{file}");
    }
    // A plain tab finds it as well.
    let shell = json!({"project": w.project, "launch": {"kind": "command", "argv": ["sh", "-c", "command -v codex; sleep 300"]}, "cols": 80, "rows": 24});
    let shell = w.owner.call("terminal.open", shell).await["result"]["terminal"].clone();
    let mut plain = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
    plain.shows(&shell, ".local/bin/codex").await;
}

/// Two go one after the other, each in a tab of its own; asked again by a second window, the same install answers.
#[tokio::test]
async fn one_installer_runs_at_a_time() {
    let mut w = World::new("inst-two", "wait", true).await;
    let first = w.install(&["claude", "codex"]).await;
    assert!(first.is_u64());
    assert_eq!(w.agent("claude").await["installing"]["state"], "running");
    assert_eq!(w.agent("codex").await["installing"], json!({"state": "next", "from": "chatgpt.com"}));
    let mut second = plugins::owner(&w.d).await;
    let same = second.call("agents.install", w.ask(&["claude"])).await;
    assert_eq!(same["result"]["terminal"], first, "the one that runs");
    let next = second.call("agents.install", w.ask(&["codex"])).await;
    assert_eq!(next["result"], json!({}), "it waits still");
    assert_eq!(w.tabs().await.len(), 1);
    std::fs::write(w.folder.0.join(".installer-go"), "").unwrap();
    w.opened(&first, "claude").await;
    let codex = w
        .until_agent("codex", "its own turn", |a| a["installing"]["terminal"].is_u64() || a["state"] == "notSignedIn")
        .await;
    assert_ne!(codex["installing"]["terminal"], first);
    w.until_agent("codex", "there as well", |a| a["found"] == true && a.get("installing").is_none()).await;
    assert_eq!(w.tabs().await.len(), 2);
}

/// Whatever the installer's exit says, the daemon looks itself: for the program, and for why it is not there.
#[tokio::test]
async fn a_failed_install_says_why_and_is_tried_again_in_its_tab() {
    let mut w = World::new("inst-fail", "silent", true).await;
    std::fs::remove_file(w.folder.0.join("there")).unwrap();
    let tab = w.install(&["claude", "codex"]).await;
    let failed = w.trouble("claude").await;
    assert_eq!(failed, json!({"state": "failed", "terminal": tab, "trouble": "unreachable", "from": "claude.ai"}));
    assert_eq!(w.agent("codex").await["installing"]["state"], "next", "held by the failed one");
    let restarted = w.owner.call("terminal.restart", json!({"terminal": tab})).await;
    assert!(restarted["error"]["message"].as_str().unwrap().contains("installing the agent"), "{restarted}");

    std::fs::write(w.folder.0.join("there"), "").unwrap();
    for (mode, trouble) in [("fails", "other"), ("killed", "noMemory"), ("broken", "broken")] {
        w.mode(mode);
        assert_eq!(w.install(&["claude"]).await, tab, "in the same tab");
        assert_eq!(w.trouble("claude").await["trouble"], trouble, "{mode}");
        assert_eq!(w.tabs().await.len(), 1);
    }
    // The other one instead: the failed one's tab goes.
    w.mode("ok");
    let other = w.install(&["codex"]).await;
    assert_ne!(other, tab);
    w.opened(&other, "codex").await;
    assert!(w.agent("claude").await.get("installing").is_none());
    assert!(w.tabs().await.iter().all(|t| t["terminal"] != tab));
}

/// The installer ended well and the program is where agentloft does not look: it goes on looking while the tab is open.
#[tokio::test]
async fn a_program_that_turns_up_later_is_found() {
    let mut w = World::new("inst-lost", "lost", true).await;
    let tab = w.install(&["claude"]).await;
    assert_eq!(w.trouble("claude").await["trouble"], "notFound");
    let own = w.folder.0.join(".local/bin");
    std::fs::create_dir_all(&own).unwrap();
    std::fs::rename(w.folder.0.join("opt/tools/claude"), own.join("claude")).unwrap();
    w.opened(&tab, "claude").await;
}

/// Closing the tab stops the installer and gives up what waited for it; nothing of an install outlives the daemon.
#[tokio::test]
async fn an_install_ends_with_its_tab_and_with_the_daemon() {
    let mut w = World::new("inst-close", "wait", true).await;
    let tab = w.install(&["claude", "codex"]).await;
    assert!(w.owner.call("terminal.close", json!({"terminal": tab})).await.get("result").is_some());
    for agent in ["claude", "codex"] {
        w.until_agent(agent, "given up", |a| a.get("installing").is_none()).await;
    }
    w.install(&["claude"]).await;
    w.d.stop();
    w.d = start(&w.folder.0);
    w.owner = plugins::owner(&w.d).await;
    assert!(w.tabs().await.is_empty(), "its tab is gone");
    assert!(w.agent("claude").await.get("installing").is_none());
}

/// Its plugin is not on: the program is there, and the tab waits for the person to say yes to the plugin.
#[tokio::test]
async fn an_agent_whose_plugin_is_not_approved_waits() {
    let mut w = World::new("inst-wait", "ok", false).await;
    let before = w.agent("claude").await;
    assert_eq!((&before["state"], &before["found"]), (&json!("notApproved"), &json!(false)), "looked for by core");
    let tab = w.install(&["claude"]).await;
    let waits = w.until_agent("claude", "it waits", |a| a["installing"]["state"] == "installed").await;
    assert_eq!((&waits["installing"]["terminal"], &waits["state"]), (&tab, &json!("notApproved")));
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(w.tabs().await[0].get("agent").is_none(), "nothing of a plugin nobody approved ran");
    w.approve("agentloft.claude").await;
    w.install(&["claude"]).await;
    w.opened(&tab, "claude").await;
}

/// Only the daemon's own command runs, and only for the person in a window: whatever else is in the request changes nothing.
#[tokio::test]
async fn only_the_person_s_window_installs() {
    let mut w = World::new("inst-who", "ok", true).await;
    for bad in [json!(["gemini"]), json!([]), json!(["claude; id"]), json!(["../claude"])] {
        let mut ask = w.ask(&[]);
        ask["agents"] = bad.clone();
        let answer = w.owner.call("agents.install", ask).await;
        assert_eq!(answer["error"]["code"], "badParams", "{bad}: {answer}");
    }
    let mut guest = w.guest("all", json!([])).await;
    let mut shell = unix(&w.d).await;
    shell.hello("").await;
    for method in ["agents.install", "agents.notNow"] {
        let params = if method == "agents.install" { w.ask(&["claude"]) } else { json!({}) };
        let answer = guest.ws.call(method, params.clone()).await;
        assert_eq!(answer["error"]["code"], "refused", "a guest: {answer}");
        let answer = shell.call(method, params).await;
        assert_eq!(answer["error"]["code"], "refused", "aloft: {answer}");
    }
    assert!(w.tabs().await.is_empty());
    let mut ask = w.ask(&["claude"]);
    ask["command"] = json!("touch /tmp/agentloft-never");
    ask["installer"] = json!({"command": "touch /tmp/agentloft-never"});
    let answer = w.owner.call("agents.install", ask).await;
    if let Some(tab) = answer["result"]["terminal"].as_u64() {
        let argv = w.tabs().await.iter().find(|t| t["terminal"] == tab).unwrap()["argv"].to_string();
        assert!(!argv.contains("never"), "{argv}");
    }
    assert!(!Path::new("/tmp/agentloft-never").exists());
}

/// A guest of every tab, and one invited to that very tab, are told nothing of an install: not its tab, not its words, not
/// the sign-in after it. The run after the sign-in is a tab as any other.
#[tokio::test]
async fn an_install_and_its_sign_in_never_reach_a_guest() {
    let mut w = World::new("inst-guest", "wait", true).await;
    let mut all = w.guest("all", json!([])).await;
    let tab = w.install(&["claude"]).await;
    let mut that = w.guest("only", json!([tab])).await;
    std::fs::write(w.folder.0.join(".installer-go"), "").unwrap();
    w.opened(&tab, "claude").await;
    let mut owner = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
    owner.shows(&tab, LINK).await;
    for guest in [&mut all, &mut that] {
        assert_eq!(guest.listen().await, 0, "not even that something opened: {:?}", guest.ws.seen);
        assert!(guest.sees().await.is_empty());
        let watch = json!({"terminal": tab, "cols": 80, "rows": 24});
        assert_eq!(guest.ws.call("terminal.attach", watch).await["error"]["code"], "refused");
        for word in [LINK, "installer", "Claude", "claude"] {
            assert!(!guest.holds(word), "{word}: {:?}", guest.ws.seen);
        }
    }
    w.types(&tab, "\r").await;
    w.until_agent("claude", "signed in", |a| a["state"] == "ready").await;
    // What the screen showed is in this run's history: it stays the person's for as long as the run lives.
    assert!(all.sees().await.is_empty());
    w.types(&tab, "exit 3\r").await;
    let ended = |t: &Value| t["state"]["kind"] == "exited";
    let deadline = Instant::now() + WAIT;
    while !w.tabs().await.iter().any(ended) {
        assert!(Instant::now() < deadline, "it ends: {:?}", w.tabs().await);
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let again = w.owner.call("terminal.restart", json!({"terminal": tab, "fresh": true})).await;
    assert!(again.get("result").is_some(), "{again}");
    all.listen().await;
    assert_eq!(all.sees().await, [tab]);
    assert!(!all.holds(LINK));
    let log = std::fs::read(w.folder.0.join("data/access.log")).unwrap_or_default();
    assert!(!String::from_utf8_lossy(&log).contains(LINK));
    assert!(!w.d.stderr.lock().unwrap().contains(LINK));
}

/// What Install approves (ADR 0082) goes the ordinary way: a stage is agentloft's own plugin for one agent, good once, and
/// a window of the app's needs the yes of the system's dialog for that very stage. Nothing else passes under the name.
#[tokio::test]
async fn an_install_approves_the_plugin_shown_and_no_other() {
    let mut w = World::new("inst-yes", "ok", false).await;
    // Neither a plugin that does not ship, nor a folder that says it is the one that does.
    for id in ["agentloft.nothing", "bronos.claude"] {
        let no = w.owner.call("plugin.stage", json!({"source": {"kind": "bundled", "id": id}})).await;
        assert_eq!(no["error"]["code"], "badParams", "{no}");
    }
    let bundled = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled/agentloft.claude/plugin.json");
    let fake = w.folder.0.join("fake");
    std::fs::create_dir(&fake).unwrap();
    std::fs::copy(bundled, fake.join("plugin.json")).unwrap();
    let no = w.owner.call("plugin.link", json!({"path": fake})).await;
    assert!(no.get("error").is_some(), "{no}");

    // The app's window: its two stages, and a yes for one of them.
    let mut shell = unix(&w.d).await;
    shell.hello("").await;
    let ticket = shell.call("access.windowTicket", json!({})).await["result"]["ticket"].as_str().unwrap().to_string();
    let mut window = tcp(&w.d).await;
    window.hello(&ticket).await;
    let mut staged = Vec::new();
    for id in ["agentloft.claude", "agentloft.codex"] {
        let s = window.call("plugin.stage", json!({"source": {"kind": "bundled", "id": id}})).await["result"].clone();
        assert_eq!((&s["plugin"]["id"], &s["source"]["kind"]), (&json!(id), &json!("bundled")), "{s}");
        assert!(!s["permissions"].as_array().unwrap().is_empty(), "it says what it may do");
        staged.push(s);
    }
    let what = json!({"kind": "install", "stage": staged[0]["stage"], "manifestHash": staged[0]["manifestHash"], "enableIn": w.project});
    let yes = shell.call("access.approve", json!({"what": what})).await["result"]["approval"].clone();
    let codex = json!({"stage": staged[1]["stage"], "enableIn": w.project, "approval": yes});
    let no = window.call("plugin.approve", codex).await;
    assert_eq!(no["error"]["code"], "refused", "a yes to Claude Code is none to Codex: {no}");
    let bare = window.call("plugin.approve", json!({"stage": staged[0]["stage"], "enableIn": w.project})).await;
    assert_eq!(bare["error"]["code"], "refused", "no yes: {bare}");
    for id in ["claude", "codex"] {
        assert_eq!(w.agent(id).await["state"], "notApproved", "{id}");
    }

    let yes = shell.call("access.approve", json!({"what": what})).await["result"]["approval"].clone();
    let claude = json!({"stage": staged[0]["stage"], "enableIn": w.project, "approval": yes});
    let done = window.call("plugin.approve", claude.clone()).await;
    assert_eq!(done["result"]["plugin"]["id"], "agentloft.claude", "{done}");
    let again = window.call("plugin.approve", claude).await;
    assert_eq!(again["error"]["code"], "refused", "good once: {again}");
    assert_eq!(w.agent("codex").await["state"], "notApproved");
    assert_ne!(w.agent("claude").await["state"], "notApproved");
}

/// "Not now" is the computer's, across restarts, and only an install takes it back.
#[tokio::test]
async fn not_now_is_kept_until_an_install() {
    let mut w = World::new("inst-later", "ok", true).await;
    assert!(w.owner.call("agents.list", json!({})).await["result"].get("notNow").is_none());
    w.owner.call("agents.notNow", json!({})).await;
    w.d.stop();
    w.d = start(&w.folder.0);
    w.owner = plugins::owner(&w.d).await;
    assert_eq!(w.owner.call("agents.list", json!({})).await["result"]["notNow"], true);
    w.install(&["claude"]).await;
    assert!(w.owner.call("agents.list", json!({})).await["result"].get("notNow").is_none());
}
