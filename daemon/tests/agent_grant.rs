//! An agent (`aloft` inside a terminal, by that terminal's `AGENTLOFT_TOKEN`) reaches only its own: it opens overlays
//! in its own project and edits its own frame (and, with overlays, the frames of what it opened); every other method
//! is refused, `frame.press` and `layout.*` included. The real daemon; the token is read from a tab's program.

mod common;

use std::time::{Duration, Instant};

use common::*;
use serde_json::{Value, json};

/// The daemon's ids an agent's calls aim at.
struct World {
    d: Daemon,
    /// The agent's project and terminal; another terminal of that project, opened by the owner; another project and
    /// its terminal.
    a: String,
    mine: u64,
    other: u64,
    b: String,
    elsewhere: u64,
    /// A page the owner opened in the agent's project.
    page: u64,
    /// A file the owner opened there.
    file: u64,
    token: String,
    _folder: Folder,
}

async fn world() -> World {
    let folder = Folder::new("agent-grant");
    let (fa, fb) = (folder.0.join("a"), folder.0.join("b"));
    std::fs::create_dir_all(&fa).unwrap();
    std::fs::create_dir_all(&fb).unwrap();
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = async |owner: &mut Ws<tokio::net::TcpStream>, f: &std::path::Path| {
        let p = owner.call("project.add", json!({"folder": f})).await;
        p["result"]["id"].as_str().unwrap_or_else(|| panic!("{p}")).to_string()
    };
    let (a, b) = (project(&mut owner, &fa).await, project(&mut owner, &fb).await);
    let open = async |owner: &mut Ws<tokio::net::TcpStream>, project: &str, argv: Value| {
        let launch = json!({"kind": "command", "argv": argv});
        let t =
            owner.call("terminal.open", json!({"project": project, "launch": launch, "cols": 80, "rows": 24})).await;
        t["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{t}"))
    };
    let file = folder.0.join("token");
    let script = format!("printf %s \"$AGENTLOFT_TOKEN\" > {}; exec sleep 300", file.display());
    let mine = open(&mut owner, &a, json!(["sh", "-c", script])).await;
    let other = open(&mut owner, &a, json!(["sleep", "300"])).await;
    let elsewhere = open(&mut owner, &b, json!(["sleep", "300"])).await;
    let page = owner.call("browser.open", json!({"project": a, "address": ""})).await;
    let page = page["result"]["page"]["id"].as_u64().unwrap_or_else(|| panic!("{page}"));
    std::fs::write(fa.join("notes.md"), "notes").unwrap();
    let opened = owner.call("files.open", json!({"project": a, "path": "notes.md"})).await;
    let opened = opened["result"]["file"]["id"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let deadline = Instant::now() + WAIT;
    let token = loop {
        let t = std::fs::read_to_string(&file).unwrap_or_default();
        if !t.is_empty() {
            break t;
        }
        assert!(Instant::now() < deadline, "the tab's program wrote its token");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    World { d, a, mine, other, b, elsewhere, page, file: opened, token, _folder: folder }
}

async fn agent(w: &World) -> Ws<tokio::net::UnixStream> {
    let mut ws = unix(&w.d).await;
    let welcome = ws.hello(&w.token).await;
    assert_eq!(welcome["principal"]["kind"], "agent", "{welcome}");
    assert_eq!(welcome["principal"]["project"], json!(w.a), "{welcome}");
    ws
}

fn refused(answer: &Value) -> bool {
    answer["error"]["code"] == "refused"
}

#[tokio::test]
async fn an_agent_reaches_only_its_own() {
    let w = world().await;
    let mut ag = agent(&w).await;
    // Its own: past the grant (the handler answers, whatever it says).
    let own = [
        ("overlay.open", json!({"project": w.a, "launch": {"kind": "shell"}})),
        ("frame.set", json!({"terminal": w.mine, "title": "mine"})),
        ("overlay.close", json!({"terminal": w.mine})),
    ];
    for (method, params) in own {
        let answer = ag.call(method, params).await;
        assert!(!refused(&answer), "{method} on its own: {answer}");
    }
    // Not its own: refused.
    let others = [
        ("overlay.open", json!({"project": w.b, "launch": {"kind": "shell"}})),
        ("frame.set", json!({"terminal": w.other, "title": "x"})),
        ("frame.set", json!({"terminal": w.elsewhere, "title": "x"})),
        ("overlay.close", json!({"terminal": w.other})),
        ("frame.press", json!({"terminal": w.mine, "button": "b"})),
    ];
    for (method, params) in others {
        let answer = ag.call(method, params.clone()).await;
        assert!(refused(&answer), "{method} {params}: {answer}");
    }
}

/// An agent opens pages in its own project, and reloads, asks about and closes the ones it opened: never the person's,
/// and it never says yes to a folder, whoever asked.
#[tokio::test]
async fn an_agent_reaches_only_the_pages_it_opened() {
    let w = world().await;
    let mut ag = agent(&w).await;
    let opened = ag.call("browser.open", json!({"project": w.a, "address": "localhost:1"})).await;
    let mine = opened["result"]["page"]["id"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    assert_ne!(mine, w.page, "never in the person's page");
    let listed = ag.call("browser.list", json!({"project": w.a})).await;
    let pages: Vec<_> = listed["result"]["pages"].as_array().unwrap().iter().map(|p| p["id"].clone()).collect();
    assert_eq!(pages, [json!(mine)], "{listed}");
    for method in ["browser.load", "browser.place", "browser.go", "browser.report"] {
        let mut params = json!({"page": mine, "address": "", "place": "tab", "loads": 1});
        params.as_object_mut().unwrap().retain(|k, _| {
            k == "page"
                || matches!(
                    (method, k.as_str()),
                    ("browser.place", "place") | ("browser.go", "address") | ("browser.report", "loads")
                )
        });
        let answer = ag.call(method, params).await;
        assert!(refused(&answer), "{method}: {answer}");
    }
    let folder = ag.call("folders.allow", json!({"project": w.a, "folder": "/srv/x"})).await;
    assert!(refused(&folder), "{folder}");
    for method in ["browser.reload", "browser.close"] {
        assert!(refused(&ag.call(method, json!({"page": w.page})).await), "{method} on the person's");
        let answer = ag.call(method, json!({"page": mine})).await;
        assert!(answer.get("result").is_some(), "{method}: {answer}");
    }
}

/// Params for every method, aimed at what is not the agent's: the owner's terminal in its project, or the other
/// project for an overlay.
fn aimed_elsewhere(w: &World, method: &str) -> Value {
    let (a, t) = (&w.a, w.other);
    match method {
        "system.ping"
        | "system.fonts"
        | "state.sync"
        | "access.pairLink"
        | "agents.list"
        | "daemon.stop"
        | "secrets.unlock"
        | "access.windowTicket" => json!({}),
        "access.approve" => json!({"what": {"kind": "pair"}}),
        "terminal.openEntry" => json!({"project": a, "entry": "shell", "cols": 80, "rows": 24}),
        "layout.move" => json!({"project": a, "item": {"kind": "terminal", "terminal": t}, "to": {"kind": "tab"}}),
        "layout.rename" => json!({"project": a, "node": "n1", "name": "x"}),
        "layout.dissolve" => json!({"project": a, "node": "n1"}),
        "overlay.open" => json!({"project": w.b, "launch": {"kind": "shell"}}),
        "overlay.close" => json!({"terminal": t}),
        "frame.set" => json!({"terminal": t, "title": "x"}),
        "frame.press" => json!({"terminal": w.mine, "button": "b"}),
        "browser.open" | "browser.list" => json!({"project": w.b, "address": ""}),
        "browser.go" => json!({"page": w.page, "address": "a.html"}),
        "browser.place" => json!({"page": w.page, "place": "tab"}),
        "browser.load" | "browser.reload" | "browser.close" => json!({"page": w.page}),
        "browser.report" => json!({"page": w.page, "loads": 1}),
        "folders.allowed" => json!({"project": a}),
        "folders.allow" | "folders.forget" => json!({"project": a, "folder": "/srv/x"}),
        "files.open" => json!({"project": w.b, "path": "a"}),
        "files.read" | "files.view" | "files.openers" | "files.keep" | "files.close" => {
            json!({"file": w.file, "generation": 1})
        }
        "files.openWith" => json!({"file": w.file, "generation": 1, "opener": {"kind": "card"}, "place": "tab"}),
        "trash.answer" => json!({"ask": 1, "trash": true}),
        "files.types" => json!({}),
        "files.setType" => json!({"kind": ".sh"}),
        "files.locate" | "files.download" => json!({"project": w.b, "path": "a"}),
        "files.cancelDownload" => json!({"download": 1}),
        "files.upload" => json!({"project": a, "folder": "", "files": []}),
        "files.uploadFile" => json!({"upload": 1, "file": 0}),
        "files.endUpload" => json!({"upload": 1}),
        "files.copy" => json!({"project": a, "folder": "", "paths": ["/tmp/a"]}),
        "files.startCopy" => json!({"upload": 1, "skip": [], "replace": []}),
        "files.save" => json!({"file": w.file, "generation": 1, "revision": "x"}),
        "files.beside" => json!({"file": w.file, "generation": 1, "paths": ["a"]}),
        "files.picture" | "files.follow" => json!({"file": w.file, "generation": 1, "path": "a"}),
        "files.make" => json!({"file": w.file, "generation": 1, "path": "a", "makes": "a"}),
        "files.addPicture" => json!({"file": w.file, "generation": 1, "name": "a.png", "size": 8}),
        "files.place" => json!({"file": w.file, "generation": 1, "place": "tab"}),
        "project.add" => json!({"folder": "/"}),
        "folders.list" => json!({"path": "/"}),
        "project.update" => json!({"project": a, "name": "x"}),
        "project.remove" => json!({"project": a}),
        "terminal.open" => json!({"project": a, "launch": {"kind": "shell"}, "cols": 80, "rows": 24}),
        "terminal.paths" => json!({"terminal": t, "paths": ["a"]}),
        "terminal.close" | "terminal.foreground" | "terminal.restart" | "terminal.detach" | "terminal.fit" => {
            json!({"terminal": t})
        }
        "terminal.rename" => json!({"terminal": t, "title": "x"}),
        "terminal.attach" | "terminal.viewport" => json!({"terminal": t, "cols": 80, "rows": 24}),
        "terminal.input" => json!({"terminal": t, "data": "x"}),
        "terminal.drop" => json!({"terminal": t, "files": []}),
        "terminal.typeDrop" => json!({"terminal": t, "upload": 1}),
        "client.appearance" => json!({"termFg": "#000000", "termBg": "#ffffff", "cursor": "#000000"}),
        "settings.set" => json!({"key": "switchToOpened", "value": false}),
        "access.invite" => json!({"project": a, "name": "x", "scope": "all", "tabs": [], "expires": "hour"}),
        "access.revokeInvite" => json!({"invite": "i1"}),
        "access.removeGuest" => json!({"guest": "g1"}),
        "access.removeDevice" | "access.deviceSeen" => json!({"device": "d1"}),
        "secrets.migrate" => json!({"to": "keychain"}),
        "agents.check" | "agents.notNow" => json!({}),
        "agents.install" => json!({"project": a, "agents": ["claude"], "cols": 80, "rows": 24}),
        "agents.sendText" => json!({"placement": 1}),
        "agents.itemText" => json!({"placement": 1}),
        "agents.send" => json!({"terminal": t, "text": "x"}),
        "network.get" | "network.test" | "network.reset" => json!({}),
        "network.check" | "network.set" => {
            json!({"settings": {"listen": "0.0.0.0", "port": 7433, "allow": "", "publicUrl": ""}})
        }
        "agents.cancel" => json!({"send": "s1"}),
        "agents.clear" | "agents.queue" => json!({"terminal": t}),
        "room.messages" | "room.docs" | "room.pause" | "room.resume" | "room.end" | "room.delete" | "room.show"
        | "room.hide" => json!({"room": 1}),
        "room.doc" => json!({"room": 1, "path": "shared/a"}),
        "room.deliver" | "room.remove" => json!({"room": 1, "terminal": 1}),
        "room.auto" => json!({"room": 1, "terminal": 1, "on": true}),
        "room.status" | "room.leave" | "room.read" | "room.myDocs" => json!({}),
        "room.join" => json!({"invite": "x"}),
        "room.send" => json!({"to": "all", "text": "x"}),
        "room.confirm" => json!({"room": 1, "seqs": [1]}),
        "room.get" => json!({"path": "shared/a"}),
        "room.put" => json!({"path": "shared/a", "text": "x"}),
        // Its terminal is never named: it comes from the agent's own credential.
        "agent.hook" => json!({"event": "Stop"}),
        other => agentloft_protocol::plugin::examples::example_params(other)
            .unwrap_or_else(|| panic!("no params for {other}: add them here")),
    }
}

/// Over the whole method list: everything but liveness, the plugin commands, its own room and its own status hook is refused, its own
/// project's and terminal's included where the method is not one of its rights. The agent methods too: it sends to no
/// agent, reads no queue and changes no agent's settings.
#[tokio::test]
async fn every_other_method_refuses_an_agent() {
    let w = world().await;
    let mut ag = agent(&w).await;
    for m in agentloft_protocol::all_methods() {
        let answer = ag.call(m.name, aimed_elsewhere(&w, m.name)).await;
        if matches!(
            m.capability,
            agentloft_protocol::Capability::Connected
                | agentloft_protocol::Capability::CommandRun
                | agentloft_protocol::Capability::AgentHook
                | agentloft_protocol::Capability::RoomUse
        ) {
            // The grant lets it through; a command that does not exist is still refused as a missing target.
            let missing_target = answer["error"]["reason"] == "notFound";
            assert!(!refused(&answer) || missing_target, "{}: {answer}", m.name);
        } else {
            assert!(refused(&answer), "{}: {answer}", m.name);
        }
    }
    // Its own terminal for what is not a frame right: watching, typing, closing.
    for (method, params) in [
        ("terminal.attach", json!({"terminal": w.mine, "cols": 80, "rows": 24})),
        ("terminal.input", json!({"terminal": w.mine, "data": "x"})),
        ("terminal.close", json!({"terminal": w.mine})),
        (
            "layout.move",
            json!({"project": w.a, "item": {"kind": "terminal", "terminal": w.mine}, "to": {"kind": "tab"}}),
        ),
    ] {
        let answer = ag.call(method, params).await;
        assert!(refused(&answer), "{method} on its own terminal: {answer}");
    }
}

/// A connection lives as long as the run whose token signed it in: the program's end closes it (4403), the token then
/// signs nobody in, and after Run again only the new run's token works.
#[tokio::test]
async fn a_run_s_end_closes_its_agent_s_connections() {
    let folder = Folder::new("agent-run");
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let (tokens, go) = (folder.0.join("tokens"), folder.0.join("go"));
    // Each run writes its token, waits for its own go file, and fails, so the tab stays to be run again. The count goes
    // through `$((…))`: macOS's `wc` pads it with spaces, which would split `{go}$n` in two and end the wait at once.
    let script = format!(
        "printf '%s\\n' \"$AGENTLOFT_TOKEN\" >> {t}; n=$(($(wc -l < {t}))); while [ ! -e {go}$n ]; do sleep 0.05; done; exit 1",
        t = tokens.display(),
        go = go.display(),
    );
    let launch = json!({"kind": "command", "argv": ["sh", "-c", script]});
    let open = json!({"project": project, "launch": launch, "cols": 80, "rows": 24});
    let terminal = owner.call("terminal.open", open).await["result"]["terminal"].as_u64().unwrap();
    let token_of = async |run: usize| {
        let deadline = Instant::now() + WAIT;
        loop {
            let text = std::fs::read_to_string(&tokens).unwrap_or_default();
            if let Some(line) = text.lines().nth(run - 1) {
                return line.to_string();
            }
            assert!(Instant::now() < deadline, "run {run} wrote its token");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let ended = async |ws: &mut Ws<tokio::net::UnixStream>| {
        tokio::time::timeout(WAIT, async { while ws.next_text().await.is_some() {} })
            .await
            .expect("closed within 10 s");
        ws.closed
    };

    let first = token_of(1).await;
    let mut agent = unix(&d).await;
    assert_eq!(agent.hello(&first).await["principal"]["kind"], "agent");
    assert!(agent.call("system.ping", json!({})).await["result"].is_object());
    std::fs::write(format!("{}1", go.display()), "").unwrap();
    assert_eq!(ended(&mut agent).await, Some(4403), "the program's end closed its connection");
    assert_eq!(unix(&d).await.hello(&first).await["error"]["code"], "unauthenticated");

    let again = owner.call("terminal.restart", json!({"terminal": terminal})).await;
    assert!(again["result"].is_object(), "{again}");
    let second = token_of(2).await;
    assert_ne!(first, second);
    assert_eq!(unix(&d).await.hello(&first).await["error"]["code"], "unauthenticated", "the old run's token");
    let mut agent = unix(&d).await;
    assert_eq!(agent.hello(&second).await["principal"]["kind"], "agent");
    assert!(agent.call("system.ping", json!({})).await["result"].is_object());
    std::fs::write(format!("{}2", go.display()), "").unwrap();
    assert_eq!(ended(&mut agent).await, Some(4403));
}

/// An overlay's own program sets buttons on its frame: its opener still hears the program's end (`aloft overlay --wait`
/// waits for it), and the program, as the buttons' setter, hears it too.
#[tokio::test]
async fn an_opener_hears_its_overlays_end_whoever_sets_buttons() {
    let folder = Folder::new("agent-opener");
    let d = Daemon::start(&folder.0);
    let mut opener = tcp(&d).await;
    opener.hello(&d.token).await;
    let project = opener.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let (token, go) = (folder.0.join("token"), folder.0.join("go"));
    let script = format!(
        "printf %s \"$AGENTLOFT_TOKEN\" > {t}; while [ ! -e {go} ]; do sleep 0.05; done; exit 3",
        t = token.display(),
        go = go.display(),
    );
    let launch = json!({"kind": "command", "argv": ["sh", "-c", script]});
    let opened = opener.call("overlay.open", json!({"project": project, "launch": launch})).await;
    let overlay = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let deadline = Instant::now() + WAIT;
    let token = loop {
        let t = std::fs::read_to_string(&token).unwrap_or_default();
        if !t.is_empty() {
            break t;
        }
        assert!(Instant::now() < deadline, "the overlay's program wrote its token");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let mut program = unix(&d).await;
    assert_eq!(program.hello(&token).await["principal"]["kind"], "agent");
    let buttons = json!([{"id": "done", "label": "Done"}]);
    let set = program.call("frame.set", json!({"terminal": overlay, "buttons": buttons})).await;
    assert!(set["result"].is_object(), "its own frame: {set}");
    std::fs::write(&go, "").unwrap();
    let ended = json!({"kind": "ended", "code": 3});
    let heard = |ws_text: &Value| {
        ws_text["type"] == "event" && ws_text["topic"] == "frame.event" && ws_text["data"]["terminal"] == overlay
    };
    let got = tokio::time::timeout(WAIT, async {
        loop {
            let v = opener.next_text().await.expect("the opener's socket stays open");
            if heard(&v) {
                return v;
            }
        }
    })
    .await
    .expect("the opener heard the overlay's end within 10 s");
    assert_eq!(got["data"]["what"], ended, "{got}");
}
