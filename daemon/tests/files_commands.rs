//! The person's own command and the system's app for a file (ADR 0055), against a real daemon: a command is an ordinary
//! terminal, started with the file's absolute path as one word; who may start it, and who only gets the next opener.

use std::time::{Duration, Instant};

use serde_json::{Value, json};

mod common;
use common::*;

type Window = Ws<tokio::net::TcpStream>;

struct World {
    folder: Folder,
    d: Daemon,
    owner: Window,
    project: String,
}

/// A program that writes the words it was started with to `said`, one a line, and stays; and one that ends with 3.
async fn started(tag: &str) -> World {
    use std::os::unix::fs::PermissionsExt as _;
    let folder = Folder::new(tag);
    let project = folder.0.join("project");
    std::fs::create_dir(&project).unwrap();
    let said = folder.0.join("said");
    let show = format!(
        "#!/bin/sh\nfor w in \"$PWD\" \"$@\"; do printf '%s\\n' \"$w\"; done >> '{}'\nexec sleep 300\n",
        said.display()
    );
    for (name, text) in [("show", show.as_str()), ("fails", "#!/bin/sh\nexit 3\n")] {
        let at = folder.0.join(name);
        std::fs::write(&at, text).unwrap();
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    for name in ["a.sh", "b.sh", "notes.txt"] {
        std::fs::write(project.join(name), "x").unwrap();
    }
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let added = owner.call("project.add", json!({"folder": project})).await;
    let project = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    World { folder, d, owner, project }
}

impl World {
    fn program(&self, name: &str) -> String {
        self.folder.0.join(name).display().to_string()
    }

    fn show(&self) -> Value {
        json!({"kind": "command", "argv": [self.program("show"), "-c", "{file}"]})
    }

    async fn choose(&mut self, kind: &str, opener: Value, place: &str) {
        let choice = json!({"kind": kind, "choice": {"opener": opener, "place": place}});
        let set = self.owner.call("files.setType", choice).await;
        assert!(set.get("result").is_some(), "{set}");
    }

    async fn open(&mut self, path: &str) -> Value {
        let params = json!({"project": self.project, "path": path});
        let opened = self.owner.call("files.open", params).await;
        assert!(opened.get("result").is_some(), "{opened}");
        opened["result"].clone()
    }

    async fn state(&mut self) -> Value {
        self.owner.call("state.sync", json!({})).await["result"].clone()
    }

    async fn tab(&mut self, terminal: &Value) -> Option<Value> {
        let state = self.state().await;
        state["tabs"].as_array().unwrap().iter().find(|t| t["terminal"] == *terminal).cloned()
    }

    async fn main_tabs(&mut self) -> usize {
        self.state().await["layouts"][0]["layout"]["main"].as_array().unwrap().len()
    }

    /// What the commands were started with so far, once there are `n` lines.
    async fn said(&self, n: usize) -> Vec<String> {
        let deadline = Instant::now() + WAIT;
        loop {
            let text = std::fs::read_to_string(self.folder.0.join("said")).unwrap_or_default();
            let lines: Vec<String> = text.lines().map(str::to_string).collect();
            if lines.len() >= n {
                return lines;
            }
            assert!(Instant::now() < deadline, "{lines:?}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn agent(&mut self) -> Ws<tokio::net::UnixStream> {
        let token = self.folder.0.join("token");
        let script = format!("printf %s \"$AGENTLOFT_TOKEN\" > '{}'; exec sleep 300", token.display());
        let launch = json!({"kind": "command", "argv": ["sh", "-c", script]});
        let params = json!({"project": self.project, "launch": launch, "cols": 80, "rows": 24});
        self.owner.call("terminal.open", params).await;
        let deadline = Instant::now() + WAIT;
        while std::fs::read_to_string(&token).unwrap_or_default().is_empty() {
            assert!(Instant::now() < deadline, "the tab's program wrote its token");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let mut agent = unix(&self.d).await;
        let welcome = agent.hello(&std::fs::read_to_string(&token).unwrap()).await;
        assert_eq!(welcome["principal"]["kind"], "agent", "{welcome}");
        agent
    }

    /// A window of the desktop app here.
    async fn app(&self) -> Window {
        let mut shell = unix(&self.d).await;
        shell.hello("").await;
        let ticket = shell.call("access.windowTicket", json!({})).await["result"]["ticket"].clone();
        let mut window = tcp(&self.d).await;
        window.hello(ticket.as_str().unwrap()).await;
        window
    }
}

/// Whatever a file is called, the program gets its whole path as one word, in the project's folder; no word is read by
/// a shell, and none becomes an option.
#[tokio::test]
async fn a_command_gets_the_path_as_one_word() {
    let mut w = started("cmd-names").await;
    let show = w.show();
    w.choose(".sh", show, "tab").await;
    let real = w.folder.0.canonicalize().unwrap().join("project").display().to_string();
    for (n, name) in ["a b.sh", "it's \"q\".sh", "-rf.sh", "$(touch pwned).sh", "`touch pwned`;&|.sh", "{file}.sh"]
        .into_iter()
        .enumerate()
    {
        std::fs::write(w.folder.0.join("project").join(name), "x").unwrap();
        let opened = w.open(name).await;
        assert_eq!(opened["kind"], "terminal", "{opened}");
        let said = w.said((n + 1) * 3).await;
        assert_eq!(said[n * 3..], [real.clone(), "-c".into(), format!("{real}/{name}")], "{name}");
        let tab = w.tab(&opened["terminal"]).await.unwrap();
        assert_eq!((&tab["title"], &tab["file"]["path"]), (&json!(name), &json!(name)));
    }
    assert!(!w.folder.0.join("project/pwned").exists());
    // Text the window still has for one of them comes back to a pane.
    let params = json!({"project": w.project, "path": "a b.sh", "pane": true});
    assert_eq!(w.owner.call("files.open", params).await["result"]["kind"], "file");
}

/// The file opens once: again brings its terminal up, wherever that was put, and its command is not started twice.
#[tokio::test]
async fn a_second_open_brings_the_terminal_up() {
    let mut w = started("cmd-again").await;
    let show = w.show();
    w.choose(".sh", show, "overlay").await;
    let (a, b) = (w.open("a.sh").await, w.open("b.sh").await);
    let stack = async |w: &mut World| -> Vec<Value> {
        let state = w.state().await;
        let all = state["layouts"][0]["layout"]["overlays"].as_array().unwrap().clone();
        all.iter().map(|o| o["shows"]["terminal"].clone()).collect()
    };
    let order = stack(&mut w).await;
    assert_eq!(order.len(), 2, "{order:?}");
    assert_eq!(w.open("a.sh").await, a);
    let turned = stack(&mut w).await;
    assert_eq!(turned, [order[1].clone(), order[0].clone()], "{:?} on top, {b}", a["terminal"]);
    assert_eq!(w.said(6).await.len(), 6);
}

/// One that ended badly stays to be read, and opening its file runs it again in the same tab.
#[tokio::test]
async fn a_command_that_failed_runs_again() {
    let mut w = started("cmd-fails").await;
    let fails = json!({"kind": "command", "argv": [w.program("fails"), "{file}"]});
    w.choose(".sh", fails, "tab").await;
    let first = w.open("a.sh").await;
    for run in 1..3 {
        let deadline = Instant::now() + WAIT;
        loop {
            let tab = w.tab(&first["terminal"]).await.expect("it stays");
            if tab["run"] == run && tab["state"]["kind"] == "exited" {
                break;
            }
            assert!(Instant::now() < deadline, "{tab}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        if run == 1 {
            assert_eq!(w.open("a.sh").await, first);
        }
    }
    // A program that is not there opens nothing, and says so.
    w.choose(".txt", json!({"kind": "command", "argv": ["no-such-program", "{file}"]}), "tab").await;
    let tabs = w.main_tabs().await;
    let params = json!({"project": w.project, "path": "notes.txt"});
    let failed = w.owner.call("files.open", params).await;
    assert_eq!(failed["error"]["code"], "failed", "{failed}");
    assert_eq!(w.main_tabs().await, tabs);
}

/// "Open with..." a command: it takes the pane's place, this once or from now on. The system's app is another matter.
#[tokio::test]
async fn open_with_a_command_takes_the_panes_place() {
    let mut w = started("cmd-with").await;
    let file = w.open("a.sh").await["file"].clone();
    let at = json!({"file": file["id"], "generation": file["generation"]});
    let with = |opener: Value, always: bool| {
        let mut p = at.clone();
        (p["opener"], p["place"], p["always"]) = (opener, json!("tab"), json!(always));
        p
    };
    for bad in [json!(["nvim"]), json!(["sh", "-c", "nvim {file}"]), json!(["./x", "{file}"]), json!([])] {
        let no = w.owner.call("files.openWith", with(json!({"kind": "command", "argv": bad}), true)).await;
        assert_eq!(no["error"]["code"], "badParams", "{no}");
    }
    let gone = json!({"kind": "command", "argv": ["no-such-program", "{file}"]});
    assert_eq!(w.owner.call("files.openWith", with(gone, true)).await["error"]["code"], "failed");
    let types = w.owner.call("files.types", json!({})).await["result"].clone();
    assert_eq!(types["types"], json!([]), "a command that does not start is nobody's choice");
    assert_eq!(w.state().await["files"][0], file, "and the pane is as it was");

    let show = w.show();
    let opened = w.owner.call("files.openWith", with(show.clone(), true)).await["result"].clone();
    assert_eq!(opened["kind"], "terminal", "{opened}");
    assert_eq!(w.state().await["files"], json!([]));
    let types = w.owner.call("files.types", json!({})).await["result"]["types"].clone();
    assert_eq!(
        (&types[0]["kind"], &types[0]["now"]["opener"], &types[0]["by"]),
        (&json!(".sh"), &show, &json!("person"))
    );
    // The terminal's own menu has no pane to name: the path does.
    let by_path = json!({"project": w.project, "path": "a.sh"});
    let offered = w.owner.call("files.openers", by_path.clone()).await["result"].clone();
    assert_eq!(offered["openers"], json!([{"opener": show, "title": "show", "kind": ".sh"}]), "{offered}");
    assert_eq!((&offered["now"], &offered["kind"]), (&show, &json!(".sh")));
}

/// An agent's open starts the person's command, in the background and marked as new; it chooses nothing, and never gets
/// the system's app. Nor does `aloft`, or a browser.
#[tokio::test]
async fn an_agent_names_a_file_and_no_more() {
    let mut w = started("cmd-agent").await;
    let mut agent = w.agent().await;
    let show = w.show();
    w.choose(".sh", show.clone(), "overlay").await;
    let open = |path: &str| json!({"project": w.project, "path": path});
    let (sh, txt) = (open("a.sh"), open("notes.txt"));
    let opened = agent.call("files.open", sh.clone()).await["result"].clone();
    let tab = w.tab(&opened["terminal"]).await.unwrap();
    assert_eq!((&tab["file"]["agentOpens"], tab["file"].get("typedIn")), (&json!(1), None), "{tab}");
    let state = w.state().await;
    assert_eq!(state["layouts"][0]["layout"]["overlays"], json!([]), "never over what the person has in front");
    agent.call("files.open", sh.clone()).await;
    assert_eq!(w.tab(&opened["terminal"]).await.unwrap()["file"]["agentOpens"], 2);

    let mut mine = sh.clone();
    (mine["opener"], mine["place"], mine["always"]) = (show.clone(), json!("tab"), json!(true));
    for (method, params) in [
        ("files.openers", sh.clone()),
        ("files.openWith", mine),
        ("files.types", json!({})),
        ("files.setType", json!({"kind": ".txt", "choice": {"opener": show, "place": "tab"}})),
        ("files.setType", json!({"kind": ".sh"})),
        ("files.locate", sh.clone()),
    ] {
        let no = agent.call(method, params).await;
        assert_eq!(no["error"]["code"], "refused", "{method}: {no}");
    }

    // Only a window of the app here can choose the system's app, and gets it.
    let mut app = w.app().await;
    let system = json!({"kind": ".txt", "choice": {"opener": {"kind": "system"}, "place": "tab"}});
    assert_eq!(w.owner.call("files.setType", system.clone()).await["error"]["code"], "badParams");
    assert!(app.call("files.setType", system).await.get("result").is_some());
    let mut shell = unix(&w.d).await;
    shell.hello("").await;
    assert_eq!(app.call("files.open", txt.clone()).await["result"], json!({"kind": "system", "path": "notes.txt"}));
    assert_eq!(w.state().await["files"], json!([]), "nothing opened here");
    for got in [
        agent.call("files.open", txt.clone()).await,
        shell.call("files.open", txt.clone()).await,
        w.owner.call("files.open", txt.clone()).await,
    ] {
        assert_eq!(
            (&got["result"]["kind"], &got["result"]["file"]["opener"]["kind"]),
            (&json!("file"), &json!("card"))
        );
    }
    let offers = |o: Value| o["result"]["openers"].to_string().contains("system");
    assert!(offers(app.call("files.openers", txt.clone()).await));
    assert!(!offers(w.owner.call("files.openers", txt.clone()).await));

    // Where a file is on this computer only the local socket's own connection hears, the app's main process.
    let real = w.folder.0.canonicalize().unwrap().join("project/notes.txt").display().to_string();
    let at = shell.call("files.locate", txt.clone()).await["result"].clone();
    assert_eq!(at, json!({"path": real, "ownApp": false}));
    for refused in [app.call("files.locate", txt.clone()).await, w.owner.call("files.locate", txt).await] {
        assert_eq!(refused["error"]["code"], "refused", "{refused}");
    }
    let out = json!({"project": w.project, "path": "/etc/hosts"});
    assert_eq!(shell.call("files.locate", out).await["error"]["reason"], "outside");
}

/// Its tab comes back stopped after a restart, still the file's: opening the file runs it there.
#[tokio::test]
async fn a_commands_tab_stays_the_files_over_a_restart() {
    let mut w = started("cmd-restart").await;
    let show = w.show();
    w.choose(".sh", show, "tab").await;
    let opened = w.open("a.sh").await;
    w.said(3).await;
    w.d.stop();
    w.d = Daemon::start(&w.folder.0);
    w.owner = tcp(&w.d).await;
    w.owner.hello(&w.d.token).await;
    let tab = w.tab(&opened["terminal"]).await.unwrap();
    assert_eq!(
        (&tab["state"]["kind"], &tab["file"], &tab["title"]),
        (&json!("stopped"), &json!({"path": "a.sh"}), &json!("a.sh"))
    );
    assert_eq!(w.open("a.sh").await, opened);
    assert_eq!(w.said(6).await.len(), 6);
}

/// "Run again" holds the same rule as a first start: a file that has become a link by now does not reach the program,
/// nor does one that is gone.
#[tokio::test]
async fn run_again_never_follows_a_link_that_took_the_files_place() {
    let mut w = started("cmd-again").await;
    let fails = json!({"kind": "command", "argv": [w.program("fails"), "{file}"]});
    w.choose(".sh", fails, "tab").await;
    let opened = w.open("a.sh").await;
    let deadline = Instant::now() + WAIT;
    while w.tab(&opened["terminal"]).await.expect("it stays")["state"]["kind"] != "exited" {
        assert!(Instant::now() < deadline, "it ends at once");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let again = json!({"terminal": opened["terminal"]});
    let (path, kept) = (w.folder.0.join("project/a.sh"), w.folder.0.join("project/kept.sh"));
    std::fs::rename(&path, &kept).unwrap();
    std::fs::write(w.folder.0.join("outside.sh"), "x").unwrap();
    for to in [None, Some(w.folder.0.join("outside.sh")), Some(kept.clone())] {
        if let Some(to) = &to {
            std::os::unix::fs::symlink(to, &path).unwrap();
        }
        let refused = w.owner.call("terminal.restart", again.clone()).await;
        assert!(refused["error"]["message"].as_str().is_some_and(|m| m.contains("open it again")), "{to:?} {refused}");
        assert_eq!(w.tab(&opened["terminal"]).await.unwrap()["run"], 1, "{to:?}");
        let _ = std::fs::remove_file(&path);
    }
    std::fs::rename(&kept, &path).unwrap();
    let ran = w.owner.call("terminal.restart", again).await;
    assert_eq!(ran["result"]["run"], 2, "{ran}");
}

/// A project has 32 of them at most; a file that has its tab opens there all the same, also once a restart stopped them.
#[tokio::test]
async fn a_full_project_still_opens_the_files_it_has() {
    let mut w = started("cmd-full").await;
    for n in 0..33 {
        std::fs::write(w.folder.0.join(format!("project/f{n}.sh")), "x").unwrap();
    }
    let show = w.show();
    w.choose(".sh", show.clone(), "tab").await;
    let mut tabs = Vec::new();
    for n in 0..32 {
        tabs.push(w.open(&format!("f{n}.sh")).await);
    }
    w.said(32 * 3).await;
    let refused = async |w: &mut World| {
        let one_more = json!({"project": w.project, "path": "f32.sh"});
        let full = w.owner.call("files.open", one_more).await;
        assert_eq!(full["error"]["refusal"]["kind"], "full", "{full}");
    };
    refused(&mut w).await;
    let with = json!({"project": w.project, "path": "f1.sh", "opener": show, "place": "tab", "always": false});
    let again = w.owner.call("files.openWith", with).await;
    assert_eq!(again["result"], tabs[1], "{again}");

    w.d.stop();
    w.d = Daemon::start(&w.folder.0);
    w.owner = tcp(&w.d).await;
    w.owner.hello(&w.d.token).await;
    assert_eq!(w.open("f7.sh").await, tabs[7]);
    assert_eq!(w.said(33 * 3).await.len(), 33 * 3);
    refused(&mut w).await;
}

/// Two windows open the same stopped file at once: one starts its command, and both are told where it is.
#[tokio::test]
async fn two_windows_open_a_stopped_file_at_once() {
    let mut w = started("cmd-twice").await;
    let show = w.show();
    w.choose(".sh", show, "tab").await;
    let names: Vec<String> = (0..12).map(|n| format!("f{n}.sh")).collect();
    let mut tabs = Vec::new();
    for name in &names {
        std::fs::write(w.folder.0.join("project").join(name), "x").unwrap();
        tabs.push(w.open(name).await);
    }
    w.said(12 * 3).await;
    w.d.stop();
    w.d = Daemon::start(&w.folder.0);
    w.owner = tcp(&w.d).await;
    w.owner.hello(&w.d.token).await;
    let mut other = tcp(&w.d).await;
    other.hello(&w.d.token).await;
    for (name, tab) in names.iter().zip(&tabs) {
        let params = json!({"project": w.project, "path": name});
        let (a, b) = tokio::join!(w.owner.call("files.open", params.clone()), other.call("files.open", params.clone()));
        assert_eq!((&a["result"], &b["result"]), (tab, tab), "{a} {b}");
    }
    assert_eq!(w.said(24 * 3).await.len(), 24 * 3, "each started once");
}

/// Opened again right as its command ends and its tab goes: it opens, in a tab of its own.
#[tokio::test]
async fn a_file_opens_again_while_its_tab_goes() {
    let mut w = started("cmd-goes").await;
    let ends = json!({"kind": "command", "argv": ["/usr/bin/true", "{file}"]});
    w.choose(".sh", ends, "overlay").await;
    let mut seen = std::collections::BTreeSet::new();
    for n in 0..60 {
        let opened = w.open("a.sh").await;
        assert_eq!(opened["kind"], "terminal", "{opened}");
        seen.insert(opened["terminal"].as_u64().unwrap());
        // From at once to well after its end.
        tokio::time::sleep(Duration::from_millis(n % 12)).await;
    }
    assert!(seen.len() > 1, "{seen:?}");
}

/// What a project ships is never the program, though the person's PATH names a folder that is in every project.
#[tokio::test]
async fn a_relative_folder_in_the_path_supplies_no_program() {
    use std::os::unix::fs::PermissionsExt as _;
    let folder = Folder::new("cmd-path");
    let program = |at: &str, says: &str| {
        let at = folder.0.join(at);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(&at, format!("#!/bin/sh\necho {says} >> '{}'\n", folder.0.join("said").display())).unwrap();
        std::fs::set_permissions(&at, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    for trap in ["project/node_modules/.bin/qa-view", "project/bin/qa-view", "project/qa-view"] {
        program(trap, "project");
    }
    program("mine/qa-view", "mine");
    std::fs::write(folder.0.join("project/a.sh"), "x").unwrap();
    let path = format!("./node_modules/.bin:bin::.:{}:/usr/bin:/bin", folder.0.join("mine").display());
    let d = Daemon::start_with(&folder.0, &[("PATH", path.as_ref())]);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let added = owner.call("project.add", json!({"folder": folder.0.join("project")})).await;
    let project = added["result"]["id"].as_str().unwrap().to_string();
    let mut w = World { folder, d, owner, project };
    // By `env` too, which looks the program up itself.
    for (n, argv) in
        [json!(["qa-view", "{file}"]), json!(["/usr/bin/env", "qa-view", "{file}"])].into_iter().enumerate()
    {
        w.choose(".sh", json!({"kind": "command", "argv": argv}), "tab").await;
        let opened = w.open("a.sh").await;
        assert_eq!(w.said(n + 1).await, vec!["mine"; n + 1], "{argv}");
        // It has ended and its tab is gone: while it runs, opening its file again only brings it up.
        let deadline = Instant::now() + WAIT;
        while let Some(tab) = w.tab(&opened["terminal"]).await {
            assert!(Instant::now() < deadline, "{tab}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// The choices of Settings: made, shown with what is below, taken back.
#[tokio::test]
async fn a_choice_is_made_and_taken_back() {
    let mut w = started("cmd-types").await;
    let show = w.show();
    for bad in [
        json!({"kind": "a/b", "choice": null}),
        json!({"kind": "*.sh"}),
        json!({"kind": ""}),
        json!({"kind": ".sh", "choice": {"opener": {"kind": "card"}, "place": "tab"}}),
        json!({"kind": ".sh", "choice": {"opener": {"kind": "command", "argv": ["sh", "-c", "{file}; x"]}, "place": "tab"}}),
        json!({"kind": ".sh", "choice": {"opener": {"kind": "plugin", "plugin": "a.b", "opener": "c"}, "place": "tab"}}),
    ] {
        assert_eq!(w.owner.call("files.setType", bad.clone()).await["error"]["code"], "badParams", "{bad}");
    }
    w.choose(".SH", show.clone(), "overlay").await;
    w.choose("*", show.clone(), "tab").await;
    let types = w.owner.call("files.types", json!({})).await["result"].clone();
    let own = json!({"opener": show, "title": "show"});
    assert_eq!(
        types,
        json!({
            "others": {"kind": "*", "now": own, "place": "tab", "by": "person", "choice": own, "openers": []},
            "types": [{
                "kind": ".sh", "now": own, "place": "overlay", "by": "person", "choice": own, "below": own, "openers": [],
            }],
            "system": false,
        })
    );
    assert_eq!(w.open("notes.txt").await["kind"], "terminal", "text by the rule for every file");
    std::fs::write(w.folder.0.join("project/a.bin"), "\0").unwrap();
    assert_eq!(w.open("a.bin").await["kind"], "file", "what is not text is for no terminal");
    let back = w.owner.call("files.setType", json!({"kind": ".sh"})).await["result"].clone();
    assert_eq!(back["types"], json!([]));
}

/// A window, a guest's or the owner's: every text frame it got (`ws.seen`), and what any binary frame held.
struct Watched {
    ws: Window,
    screens: Vec<u8>,
}

impl Watched {
    async fn join(w: &World, credential: &str) -> Watched {
        let mut ws = tcp(&w.d).await;
        assert_eq!(ws.hello(credential).await["type"], "welcome");
        let mut guest = Watched { ws, screens: Vec::new() };
        guest.listen().await;
        guest
    }

    /// How many frames came in the next moment, of either kind.
    async fn listen(&mut self) -> usize {
        use futures_util::StreamExt as _;
        use tokio_tungstenite::tungstenite::Message;
        let mut n = 0;
        while let Ok(Some(Ok(frame))) = tokio::time::timeout(Duration::from_millis(400), self.ws.ws.next()).await {
            match frame {
                Message::Text(t) => self.ws.seen.push(t.as_str().to_string()),
                Message::Binary(b) => self.screens.extend_from_slice(&b),
                _ => continue,
            }
            n += 1;
        }
        n
    }

    /// The terminals of its snapshot: its tabs, and its layout's main area as text.
    async fn sees(&mut self) -> (Vec<Value>, String) {
        let state = self.ws.call("state.sync", json!({})).await["result"].clone();
        let tabs = state["tabs"].as_array().unwrap().iter().map(|t| t["terminal"].clone()).collect();
        (tabs, state["layouts"][0]["layout"].to_string())
    }

    async fn may_not_watch(&mut self, terminal: &Value) {
        let watch = json!({"terminal": terminal, "cols": 80, "rows": 24});
        let answer = self.ws.call("terminal.attach", watch).await;
        assert_eq!(answer["error"]["code"], "refused", "{answer}");
    }

    fn holds(&self, word: &str) -> bool {
        self.ws.seen.iter().any(|t| t.contains(word)) || String::from_utf8_lossy(&self.screens).contains(word)
    }
}

/// A file opened in a terminal program is the owner's alone: neither a guest of every tab, there before it was opened,
/// nor one invited to that very tab is sent its content, path, name or number, whatever happens to its terminal. A
/// shell in which the owner shows the same file by hand stays visible.
#[tokio::test]
async fn a_file_in_a_terminal_program_never_reaches_a_guest() {
    use std::os::unix::fs::PermissionsExt as _;
    let mut w = started("cmd-guest").await;
    let page = w.folder.0.join("page");
    std::fs::write(&page, "#!/bin/sh\ncat \"$1\"\nprintf '\\033]0;SECRET-title\\007'\nexec sleep 300\n").unwrap();
    std::fs::set_permissions(&page, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(w.folder.0.join("project/SECRET-name.md"), "SECRET-content\n").unwrap();
    let pager = json!({"kind": "command", "argv": [w.program("page"), "{file}"]});
    w.choose(".md", pager, "tab").await;
    let shell = json!({"project": w.project, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    let shell = w.owner.call("terminal.open", shell).await["result"]["terminal"].clone();

    let project = w.project.clone();
    let every = json!({"project": project, "name": "All", "scope": "all", "tabs": [], "expires": "hour"});
    let link = w.owner.call("access.invite", every).await["result"]["link"].as_str().unwrap().to_string();
    let all = credential(&redeem(&w.d, "invite", &secret(&link)).await);
    let mut everything = Watched::join(&w, &all).await;
    let before = everything.sees().await;
    assert_eq!(before.0, std::slice::from_ref(&shell));
    everything.listen().await;

    let opened = w.open("SECRET-name.md").await;
    let file = opened["terminal"].clone();
    // The owner sees the content, so there was something to send.
    let watch = json!({"terminal": file, "cols": 80, "rows": 24});
    assert!(w.owner.call("terminal.attach", watch).await.get("result").is_some());
    let mut owner = Watched { ws: w.owner, screens: Vec::new() };
    let deadline = Instant::now() + WAIT;
    while !String::from_utf8_lossy(&owner.screens).contains("SECRET-content") {
        assert!(Instant::now() < deadline, "the program ran");
        owner.listen().await;
    }
    w.owner = owner.ws;
    assert_eq!(everything.listen().await, 0, "not even that something opened: {:?}", everything.ws.seen);

    // An invitation that names it is taken, as one that names a panel's terminal is, and shows nothing.
    let one = json!({"project": project, "name": "One", "scope": "only", "tabs": [file], "expires": "hour"});
    let link = w.owner.call("access.invite", one).await["result"]["link"].as_str().unwrap().to_string();
    let only = credential(&redeem(&w.d, "invite", &secret(&link)).await);
    let mut that_one = Watched::join(&w, &only).await;

    let item = json!({"kind": "terminal", "terminal": file});
    let to = |to: Value| ("layout.move", json!({"project": project, "item": item, "to": to}));
    let steps = [
        ("terminal.rename", json!({"terminal": file, "title": "SECRET-title-of-mine"})),
        to(json!({"kind": "beside", "pane": shell, "side": "right"})),
        to(json!({"kind": "dock", "where": "bottom"})),
        to(json!({"kind": "tab"})),
        ("files.open", json!({"project": project, "path": "SECRET-name.md"})),
    ];
    for (method, params) in steps {
        let done = w.owner.call(method, params).await;
        assert!(done.get("result").is_some(), "{method}: {done}");
    }
    for guest in [&mut everything, &mut that_one] {
        assert_eq!(guest.listen().await, 0, "{:?}", guest.ws.seen);
        guest.may_not_watch(&file).await;
    }
    assert_eq!(everything.sees().await, before);
    assert_eq!(that_one.sees().await.0, Vec::<Value>::new());
    assert!(!that_one.sees().await.1.contains("\"terminal\""));

    // After a restart it is stopped, and still the file's; run again too. Its end and its close say nothing either.
    let mut seen = vec![everything, that_one];
    w.d.stop();
    w.d = Daemon::start(&w.folder.0);
    w.owner = tcp(&w.d).await;
    w.owner.hello(&w.d.token).await;
    let (mut everything, mut that_one) = (Watched::join(&w, &all).await, Watched::join(&w, &only).await);
    assert_eq!(everything.sees().await, before);
    for method in ["terminal.restart", "terminal.close"] {
        for guest in [&mut everything, &mut that_one] {
            guest.may_not_watch(&file).await;
            guest.listen().await;
        }
        let done = w.owner.call(method, json!({"terminal": file})).await;
        assert!(done.get("result").is_some(), "{method}: {done}");
        for guest in [&mut everything, &mut that_one] {
            assert_eq!(guest.listen().await, 0, "{method}: {:?}", guest.ws.seen);
        }
    }

    // The control: the same file shown by hand in the shell is there for whoever may watch the shell.
    let shown = json!({"kind": "command", "argv": ["cat", "SECRET-name.md"]});
    let shown = json!({"project": project, "launch": shown, "cols": 80, "rows": 24});
    let shown = w.owner.call("terminal.open", shown).await["result"]["terminal"].clone();
    seen.push(that_one);
    for guest in seen.iter().chain([&everything]) {
        assert!(!guest.holds("SECRET"), "{:?}", guest.ws.seen);
        assert!(!guest.holds(&format!("\"terminal\":{file}")), "{:?}", guest.ws.seen);
    }
    let watched = json!({"terminal": shown, "cols": 80, "rows": 24});
    assert!(everything.ws.call("terminal.attach", watched).await.get("result").is_some());
    everything.listen().await;
    assert!(everything.holds("SECRET-content"));
}
