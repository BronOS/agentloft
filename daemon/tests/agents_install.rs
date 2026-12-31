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
/// What the stand-in shows once it runs.
const READY: &str = "stand-in claude session";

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

    async fn until_ended(&mut self, terminal: &Value) {
        let deadline = Instant::now() + WAIT;
        while self.tabs().await.iter().any(|t| &t["terminal"] == terminal && t["state"]["kind"] == "running") {
            assert!(Instant::now() < deadline, "{:?}", self.tabs().await);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Until `guest` sees that tab, and no other.
    async fn until_shown(&mut self, guest: &mut Watched, terminal: &Value) {
        let deadline = Instant::now() + WAIT;
        while guest.sees().await != [terminal.clone()] {
            assert!(Instant::now() < deadline, "{:?}\n{}", self.tabs().await, self.d.stderr.lock().unwrap());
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

    async fn close(&mut self, terminal: &Value) {
        let closed = self.owner.call("terminal.close", json!({"terminal": terminal})).await;
        assert!(closed.get("result").is_some(), "{closed}");
    }

    async fn enable(&mut self, id: &str, on: bool) {
        let done = self.owner.call("plugin.enable", json!({"plugin": id, "project": self.project, "on": on})).await;
        assert!(done.get("result").is_some(), "{done}");
    }

    /// Opens the agent as the + menu does.
    async fn open(&mut self, agent: &str) -> Value {
        let ask = json!({"project": self.project, "launch": {"kind": "agent", "agent": agent}, "cols": 80, "rows": 24});
        let answer = self.owner.call("terminal.open", ask).await;
        assert!(answer["result"]["terminal"].is_u64(), "{answer}");
        answer["result"]["terminal"].clone()
    }

    async fn restart(&mut self) {
        self.d.stop();
        self.d = start(&self.folder.0);
        self.owner = plugins::owner(&self.d).await;
    }

    async fn until_no_job(&mut self, agent: &str) {
        self.until_agent(agent, "its install is over", |a| a.get("installing").is_none()).await;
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
    let ms = |name: &str| std::fs::read_to_string(dir.join(name)).ok().and_then(|n| n.parse::<u32>().ok());
    let knobs = json!({
        "bundledRoots": [to.join("plugins")],
        "loginPath": SYSTEM_PATH,
        "installer": {
            "program": dir.join("installer"),
            "url": format!("file://{}/there", dir.display()),
            "pauseMs": ms("pause").unwrap_or(300),
            "slowMs": ms("slow"),
        },
    });
    // As a person's PATH may be: two folders on it are whatever lies in the folder a program starts in.
    let path = format!("{SYSTEM_PATH}:bin:./node_modules/.bin");
    Daemon::start_args(dir, &[("PATH", path.as_ref())], &["--plugin-test", &knobs.to_string()])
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
    // Its tab closed, the one that it held is given up with it.
    w.close(&tab).await;
    for agent in ["claude", "codex"] {
        w.until_no_job(agent).await;
    }
    let tab = w.install(&["claude", "codex"]).await;
    w.trouble("claude").await;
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

/// Closing the tab stops the installer and gives up the one that waited; nothing of an install outlives the daemon.
#[tokio::test]
async fn an_install_ends_with_its_tab_and_with_the_daemon() {
    let mut w = World::new("inst-close", "wait", true).await;
    let tab = w.install(&["claude", "codex"]).await;
    assert!(w.owner.call("terminal.close", json!({"terminal": tab})).await.get("result").is_some());
    for agent in ["claude", "codex"] {
        w.until_no_job(agent).await;
    }
    assert!(w.tabs().await.is_empty(), "nothing started in its place");
    w.install(&["codex"]).await;
    w.restart().await;
    assert!(w.tabs().await.is_empty(), "its tab is gone");
    assert!(w.agent("codex").await.get("installing").is_none());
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
    w.restart().await;
    assert_eq!(w.owner.call("agents.list", json!({})).await["result"]["notNow"], true);
    w.install(&["claude"]).await;
    assert!(w.owner.call("agents.list", json!({})).await["result"].get("notNow").is_none());
}

/// An agent that was signed in when it was last asked, and is not any more: what its new tab shows is the person's.
#[tokio::test]
async fn a_sign_in_long_ago_does_not_show_the_next_one_to_a_guest() {
    let mut w = World::new("inst-out", "ok", true).await;
    let tab = w.install(&["claude"]).await;
    w.opened(&tab, "claude").await;
    let mut owner = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
    owner.shows(&tab, LINK).await;
    w.types(&tab, "\r").await;
    w.until_agent("claude", "signed in", |a| a["state"] == "ready").await;
    w.close(&tab).await;
    std::fs::remove_file(w.folder.0.join(".claude-signed-in")).unwrap();
    let mut guest = w.guest("all", json!([])).await;
    let next = w.open("claude").await;
    let mut owner = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
    owner.shows(&next, LINK).await;
    guest.listen().await;
    assert!(guest.sees().await.is_empty(), "{:?}", guest.ws.seen);
    // Nor once the daemon has started again with that tab.
    w.restart().await;
    assert_eq!(w.tabs().await[0]["signIn"], true);
}

/// Nothing was asked about this agent yet: its first tab is not a guest's either.
#[tokio::test]
async fn an_agent_nobody_asked_about_starts_private() {
    let mut w = World::new("inst-first", "ok", false).await;
    let made = std::process::Command::new(w.folder.0.join("installer")).arg("claude").env("HOME", &w.folder.0).output();
    assert!(made.unwrap().status.success());
    let mut guest = w.guest("all", json!([])).await;
    w.approve("agentloft.claude").await;
    let tab = w.open("claude").await;
    let mut owner = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
    owner.shows(&tab, LINK).await;
    guest.listen().await;
    assert!(guest.sees().await.is_empty(), "{:?}", guest.ws.seen);
    assert!(!guest.holds("claude"), "{:?}", guest.ws.seen);
}

/// An agent that is signed in shows to a guest by itself, once this very run was asked about.
#[tokio::test]
async fn a_signed_in_agent_shows_to_a_guest_by_itself() {
    let mut w = World::new("inst-in", "ok", true).await;
    std::fs::write(w.folder.0.join(".claude-signed-in"), "").unwrap();
    let made = std::process::Command::new(w.folder.0.join("installer")).arg("claude").env("HOME", &w.folder.0).output();
    assert!(made.unwrap().status.success());
    let mut guest = w.guest("all", json!([])).await;
    let tab = w.open("claude").await;
    w.until_shown(&mut guest, &tab).await;
    assert!(guest.ws.seen.iter().any(|t| t.contains("\"tab.changed\"") || t.contains("\"layout.changed\"")), "told");
}

/// Claude Code there and signed in, its `auth status` as `.status` in the home says: `wait` (until `.status-go` is there),
/// `fails`, or a number of seconds. Every one asked is a line of `.status-asked`.
fn claude_with_a_status(home: &Path, status: &str) {
    std::fs::write(home.join(".status"), status).unwrap();
    std::fs::write(home.join(".claude-signed-in"), "").unwrap();
    let made = std::process::Command::new(home.join("installer")).arg("claude").env("HOME", home).output();
    assert!(made.unwrap().status.success());
    let (program, inner) = (home.join(".local/bin/claude"), home.join("claude-inner"));
    std::fs::rename(&program, &inner).unwrap();
    let wrapper = r#"#!/bin/sh
if [ "$*" = 'auth status' ]; then
  echo asked >> "$HOME/.status-asked"
  how=$(cat "$HOME/.status")
  case $how in
    wait) while [ ! -e "$HOME/.status-go" ]; do sleep 0.1; done ;;
    fails) echo 'it broke' >&2; exit 3 ;;
    *) sleep "$how" ;;
  esac
fi
exec "$HOME/claude-inner" "$@"
"#;
    std::fs::write(&program, wrapper).unwrap();
    executable(&program);
}

/// The person's agent starts while its check still runs: only a guest waits for the answer.
#[tokio::test]
async fn a_start_does_not_wait_for_the_check_a_guest_waits_for() {
    let mut w = World::new("inst-check-slow", "ok", false).await;
    claude_with_a_status(&w.folder.0, "wait");
    w.approve("agentloft.claude").await;
    let mut guest = w.guest("all", json!([])).await;
    let tab = w.open("claude").await;
    let mut owner = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
    owner.shows(&tab, READY).await;
    assert!(!w.folder.0.join(".status-go").exists(), "nothing answered yet");
    guest.listen().await;
    assert!(guest.sees().await.is_empty(), "{:?}", guest.ws.seen);
    std::fs::write(w.folder.0.join(".status-go"), "").unwrap();
    w.until_shown(&mut guest, &tab).await;
}

/// A check that fails or never answers is no yes, whatever the agent said long ago and whatever it says later: somebody may
/// have signed in on that very screen. A guest is not even told of the tab, until Run again, whose own check is a yes.
#[tokio::test]
async fn a_run_whose_check_did_not_answer_stays_the_person_s() {
    for how in ["fails", "wait"] {
        let mut w = World::new("inst-check-none", "ok", false).await;
        let home = w.folder.0.clone();
        claude_with_a_status(&home, "0");
        w.approve("agentloft.claude").await;
        w.until_agent("claude", "signed in", |a| a["state"] == "ready").await;
        // Signed out behind agentloft's back, so its new tab opens with a sign-in.
        std::fs::remove_file(home.join(".claude-signed-in")).unwrap();
        std::fs::write(home.join(".status"), how).unwrap();
        let mut guest = w.guest("all", json!([])).await;
        let tab = w.open("claude").await;
        let mut owner = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
        owner.shows(&tab, LINK).await;
        // Longer than an adapter has to answer.
        tokio::time::sleep(Duration::from_secs(11)).await;
        std::fs::write(home.join(".status"), "0").unwrap();
        w.types(&tab, "\r").await;
        owner.shows(&tab, READY).await;
        w.until_agent("claude", "signed in again", |a| a["state"] == "ready").await;
        tokio::time::sleep(Duration::from_secs(6)).await;
        assert_eq!(guest.listen().await, 0, "{how}: {:?}", guest.ws.seen);
        assert!(guest.sees().await.is_empty(), "{how}: {:?}", guest.ws.seen);
        assert_eq!(w.tabs().await[0]["signIn"], true, "{how}");

        w.types(&tab, "exit 1\r").await;
        w.until_ended(&tab).await;
        let again = w.owner.call("terminal.restart", json!({"terminal": tab})).await;
        assert!(again.get("result").is_some(), "{again}");
        w.until_shown(&mut guest, &tab).await;
        assert!(!guest.holds(LINK), "{how}: {:?}", guest.ws.seen);
    }
}

/// A yes that comes long after the start may be the person's own sign-in on that screen, also when the check was made before
/// it, and also when the agent was signed in when it was last asked.
#[tokio::test]
async fn a_yes_that_comes_late_shows_a_guest_nothing() {
    for signed_in_before in [true, false] {
        let mut w = World::new("inst-check-late", "ok", false).await;
        let home = w.folder.0.clone();
        claude_with_a_status(&home, "0");
        if !signed_in_before {
            std::fs::remove_file(home.join(".claude-signed-in")).unwrap();
        }
        w.approve("agentloft.claude").await;
        let was = if signed_in_before { "ready" } else { "notSignedIn" };
        w.until_agent("claude", "asked", |a| a["state"] == was).await;
        let _ = std::fs::remove_file(home.join(".claude-signed-in"));
        std::fs::write(home.join(".status"), "6").unwrap();
        let mut guest = w.guest("all", json!([])).await;
        let tab = w.open("claude").await;
        let mut owner = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
        owner.shows(&tab, LINK).await;
        w.types(&tab, "\r").await;
        owner.shows(&tab, READY).await;
        w.until_agent("claude", "signed in", |a| a["state"] == "ready").await;
        tokio::time::sleep(Duration::from_secs(8)).await;
        assert_eq!(guest.listen().await, 0, "{signed_in_before}: {:?}", guest.ws.seen);
        assert!(guest.sees().await.is_empty(), "{signed_in_before}: {:?}", guest.ws.seen);
    }
}

/// Several agents that wait for a sign-in are asked about together: a plugin may start so many programs a minute, and a
/// start needs one.
#[tokio::test]
async fn agents_that_wait_for_a_sign_in_are_asked_about_together() {
    let mut w = World::new("inst-check-many", "ok", false).await;
    let home = w.folder.0.clone();
    claude_with_a_status(&home, "0");
    std::fs::remove_file(home.join(".claude-signed-in")).unwrap();
    w.approve("agentloft.claude").await;
    for _ in 0..4 {
        w.open("claude").await;
        tokio::time::sleep(Duration::from_millis(1100)).await;
    }
    let asked = || std::fs::read_to_string(home.join(".status-asked")).unwrap().lines().count();
    let before = asked();
    tokio::time::sleep(Duration::from_secs(10)).await;
    assert!(asked() - before <= 3, "{} in ten seconds", asked() - before);
}

/// The next installer starts only once the closed one is gone, also one that does not go at the first word.
#[tokio::test]
async fn an_installer_starts_once_the_closed_one_has_stopped() {
    let mut w = World::new("inst-stop", "stubborn", true).await;
    for agent in ["claude", "claude", "codex"] {
        let tab = w.install(&[agent]).await;
        let mut owner = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
        owner.shows(&tab, "it does not stop").await;
        w.close(&tab).await;
    }
    w.mode("wait");
    let tab = w.install(&["claude"]).await;
    let mut owner = Watched { ws: plugins::owner(&w.d).await, screens: Vec::new() };
    owner.shows(&tab, "stand-in installer").await;
    let overlap = std::fs::read_to_string(w.folder.0.join(".installer-overlap")).unwrap_or_default();
    assert_eq!(overlap, "", "one ran still");
}

/// The answer names the tab's project: another window may have asked first, in another project.
#[tokio::test]
async fn an_install_answers_with_its_tab_s_project() {
    let mut w = World::new("inst-where", "wait", true).await;
    let tab = w.install(&["claude"]).await;
    std::fs::create_dir(w.folder.0.join("other")).unwrap();
    let other = w.owner.call("project.add", json!({"folder": w.folder.0.join("other")})).await["result"]["id"].clone();
    let mut ask = w.ask(&["claude"]);
    ask["project"] = other;
    let answer = w.owner.call("agents.install", ask).await;
    assert_eq!(answer["result"], json!({"terminal": tab, "project": w.project}));
}

/// A program that is replaced while it fails its check is another file: it is not held against the new one.
#[tokio::test]
async fn a_program_replaced_during_its_check_is_not_known_as_broken() {
    let mut w = World::new("inst-replaced", "replaced", true).await;
    w.install(&["claude"]).await;
    assert_eq!(w.trouble("claude").await["trouble"], "broken");
    assert_eq!(w.agent("claude").await["found"], true);
}

/// Its tab closed while it says "installed", about to open or waiting for its plugin: the install is over, and the agent
/// starts as any other.
#[tokio::test]
async fn a_tab_closed_once_it_is_installed_ends_the_install() {
    for approved in [true, false] {
        let mut w = World::new("inst-shut", "ok", approved).await;
        std::fs::write(w.folder.0.join("pause"), "2000").unwrap();
        w.restart().await;
        let tab = w.install(&["claude"]).await;
        w.until_agent("claude", "it is there", |a| a["installing"]["state"] == "installed").await;
        w.close(&tab).await;
        w.until_no_job("claude").await;
        assert_eq!(w.agent("claude").await["found"], true, "approved: {approved}");
    }
}

/// An installer that never ends is not ended: the windows hear that it takes long, and closing its tab ends it.
#[tokio::test]
async fn an_installer_that_takes_long_is_said_and_left_alone() {
    let mut w = World::new("inst-long", "wait", true).await;
    std::fs::write(w.folder.0.join("slow"), "1000").unwrap();
    w.restart().await;
    let tab = w.install(&["claude", "codex"]).await;
    assert!(w.agent("claude").await["installing"].get("slow").is_none());
    let slow = w.until_agent("claude", "it takes long", |a| a["installing"]["slow"] == true).await;
    assert_eq!((&slow["installing"]["state"], &slow["installing"]["terminal"]), (&json!("running"), &tab));
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(w.tabs().await[0]["state"]["kind"], "running");
    assert_eq!(w.agent("codex").await["installing"]["state"], "next");
    w.close(&tab).await;
    for agent in ["claude", "codex"] {
        w.until_no_job(agent).await;
    }
}

/// Closed before anything of the installer was looked at: the same.
#[tokio::test]
async fn a_tab_closed_at_once_ends_the_install() {
    let mut w = World::new("inst-quick", "wait", true).await;
    for _ in 0..5 {
        let tab = w.install(&["claude"]).await;
        assert!(tab.is_u64());
        w.close(&tab).await;
        w.until_no_job("claude").await;
    }
}

/// Closed while the new program is asked for its version: it is not installed in a tab that is gone, and the one that
/// waited is given up with it, so another install starts at once.
#[tokio::test]
async fn a_tab_closed_during_the_check_ends_the_install() {
    let mut w = World::new("inst-check", "slow", true).await;
    let tab = w.install(&["claude", "codex"]).await;
    let deadline = Instant::now() + WAIT;
    while !w.folder.0.join(".local/bin/claude").exists() {
        assert!(Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    w.mode("wait");
    w.close(&tab).await;
    for agent in ["claude", "codex"] {
        w.until_no_job(agent).await;
    }
    let codex = w.install(&["codex"]).await;
    assert!(codex.is_u64() && codex != tab, "{codex}");
}

/// Its plugin comes on some other way than by the tab's own button: the agent opens all the same.
#[tokio::test]
async fn an_installed_agent_opens_when_its_plugin_comes_on() {
    let mut w = World::new("inst-on", "ok", false).await;
    let tab = w.install(&["claude"]).await;
    w.until_agent("claude", "it waits", |a| a["installing"]["state"] == "installed").await;
    w.approve("agentloft.claude").await;
    w.opened(&tab, "claude").await;
    w.until_no_job("claude").await;
}

/// The project's folder is gone when the agent would open: the tab is the agent's and says that it did not start.
#[tokio::test]
async fn a_folder_that_is_gone_ends_the_install() {
    let mut w = World::new("inst-folder", "ok", false).await;
    let tab = w.install(&["claude"]).await;
    w.until_agent("claude", "it waits", |a| a["installing"]["state"] == "installed").await;
    std::fs::rename(w.folder.0.join("project"), w.folder.0.join("elsewhere")).unwrap();
    w.approve("agentloft.claude").await;
    w.until_no_job("claude").await;
    let tabs = w.tabs().await;
    assert_eq!((&tabs[0]["terminal"], &tabs[0]["agent"]["agent"]), (&tab, &json!("claude")), "{tabs:?}");
}

/// Its plugin turned off everywhere meanwhile: the install stays in the list, and goes on once the plugin is on again.
#[tokio::test]
async fn an_install_stays_in_the_list_while_its_plugin_is_off() {
    let mut w = World::new("inst-off", "wait", true).await;
    let tab = w.install(&["claude"]).await;
    w.enable("agentloft.claude", false).await;
    std::fs::write(w.folder.0.join(".installer-go"), "").unwrap();
    let waits = w.until_agent("claude", "it waits", |a| a["installing"]["state"] == "installed").await;
    assert_eq!(waits["installing"]["terminal"], tab);
    w.enable("agentloft.claude", true).await;
    w.opened(&tab, "claude").await;
}

/// A failed install that left a program which does not run: it is not there, also for the next daemon, and Install is.
#[tokio::test]
async fn a_broken_program_can_be_installed_again() {
    let mut w = World::new("inst-broken", "broken", true).await;
    let tab = w.install(&["claude"]).await;
    assert_eq!(w.trouble("claude").await["trouble"], "broken");
    assert_eq!(w.agent("claude").await["found"], false);
    w.close(&tab).await;
    w.until_no_job("claude").await;
    w.restart().await;
    w.owner.call("agents.check", json!({})).await;
    assert_eq!(w.agent("claude").await["found"], false);
    w.mode("ok");
    let tab = w.install(&["claude"]).await;
    w.opened(&tab, "claude").await;
    assert_eq!(w.agent("claude").await["found"], true);
}

/// The installer starts in the person's home folder, and nothing on its PATH is a folder of the project's.
#[tokio::test]
async fn a_project_gives_an_installer_no_program() {
    let mut w = World::new("inst-where", "wait", true).await;
    let wrapper = std::fs::read_to_string(w.folder.0.join("installer")).unwrap();
    let says = format!("#!/bin/sh\npwd > '{0}/where'\necho \"$PATH\" > '{0}/path'\n", w.folder.0.display());
    std::fs::write(w.folder.0.join("installer"), wrapper.replacen("#!/bin/sh\n", &says, 1)).unwrap();
    w.install(&["claude"]).await;
    let deadline = Instant::now() + WAIT;
    let read = |name: &str| std::fs::read_to_string(w.folder.0.join(name)).unwrap_or_default();
    while !read("path").ends_with('\n') {
        assert!(Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(Path::new(read("where").trim()).canonicalize().unwrap(), w.folder.0.canonicalize().unwrap());
    assert!(read("path").trim().split(':').all(|d| d.starts_with('/')), "{}", read("path"));
}
