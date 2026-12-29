//! Rooms on a real daemon, over the stand-in: a plugin makes a room, one agent joins by an invite and another is opened
//! into it, and they talk with `aloft room` run in their own tabs.

mod agents;
mod common;
mod plugins;

use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use agents::{WAIT, tab_when, with_adapter};

/// Submits a line in an agent's tab, as the person at it: `run <command>` is a tool call of the stand-in.
async fn type_line(d: &common::Daemon, terminal: u64, line: &str) {
    let mut owner = plugins::owner(d).await;
    owner.call("terminal.attach", json!({"terminal": terminal, "cols": 100, "rows": 30})).await;
    let typed = owner.call("terminal.input", json!({"terminal": terminal, "data": format!("{line}\r")})).await;
    assert!(typed.get("result").is_some(), "{typed}");
}

/// `aloft room …` run by the agent in `terminal`: what it printed, `EXIT <code>` last.
async fn room(d: &common::Daemon, folder: &Path, terminal: u64, args: &str) -> String {
    in_tab(d, folder, terminal, &format!("aloft room {args}")).await
}

/// A command run by the agent in `terminal`.
async fn in_tab(d: &common::Daemon, folder: &Path, terminal: u64, command: &str) -> String {
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let file = folder.join(format!("out-{n}.txt"));
    let tab = tab_when(d, terminal, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(tab["agent"]["status"], "waiting", "{tab}");
    let f = file.display();
    type_line(d, terminal, &format!("run {command} > '{f}' 2>&1; echo \"EXIT $?\" >> '{f}'")).await;
    let deadline = Instant::now() + WAIT;
    loop {
        let text = std::fs::read_to_string(&file).unwrap_or_default();
        if text.contains("EXIT ") {
            return text;
        }
        assert!(Instant::now() < deadline, "{command}: never written: {text:?}\n{}", d.stderr.lock().unwrap());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// One `ctx.rooms` call of QA's plugin.
async fn rooms(d: &common::Daemon, project: &str, method: &str, args: Value) -> Value {
    agents::printed(&plugins::run_command(d, project, "qa-rooms", &[method, &args.to_string()]).await)
}

/// The owner's view of the room, once `done` holds for it.
async fn room_when(d: &common::Daemon, id: &Value, done: impl Fn(&Value) -> bool) -> Value {
    let mut ws = plugins::owner(d).await;
    let deadline = Instant::now() + WAIT;
    loop {
        let state = ws.call("state.sync", json!({})).await;
        let rooms = state["result"]["rooms"].as_array().cloned().unwrap_or_default();
        let room = rooms.into_iter().find(|r| &r["id"] == id).unwrap_or(Value::Null);
        if done(&room) {
            return room;
        }
        assert!(Instant::now() < deadline, "never so: {room}\n{}", d.stderr.lock().unwrap());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The texts typed into every agent's tab that say a room has ended, once there are `n`.
async fn told_of_an_end(d: &common::Daemon, folder: &Path, n: usize) {
    let deadline = Instant::now() + WAIT;
    loop {
        let told: usize = paste_logs(folder).iter().map(|l| l.matches("\"paste\":\"Your room has ended").count()).sum();
        if told == n {
            return;
        }
        assert!(told < n && Instant::now() < deadline, "told {told}, not {n}\n{}", d.stderr.lock().unwrap());
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Every stand-in's `paste.log` under `folder`.
fn paste_logs(folder: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(folder).into_iter().flatten().filter_map(Result::ok) {
        let p = e.path();
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            out.extend(paste_logs(&p));
        } else if p.ends_with("paste.log") {
            out.push(std::fs::read_to_string(p).unwrap());
        }
    }
    out
}

fn member<'a>(room: &'a Value, name: &str) -> &'a Value {
    room["members"].as_array().and_then(|m| m.iter().find(|m| m["name"] == name)).unwrap_or(&Value::Null)
}

#[tokio::test]
async fn agents_talk_in_a_room_and_the_person_holds_the_brakes() {
    let (folder, d, mut owner, project) = with_adapter("rooms").await;
    let at = folder.0.as_path();
    let plugin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.rooms");
    let approved = plugins::link_and_approve(&d, &plugin, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 100, "rows": 30});
    let lead = owner.call("terminal.open", open.clone()).await["result"]["terminal"].as_u64().unwrap();
    let outsider = owner.call("terminal.open", open).await["result"]["terminal"].as_u64().unwrap();

    // The plugin makes the room; the lead joins by itself, and the invite works once.
    let made = rooms(&d, &project, "create", json!(["Retries"])).await;
    assert_eq!(made["ok"], true, "{made}\n{}", d.stderr.lock().unwrap());
    let id = made["value"].clone();
    let invite = rooms(&d, &project, "invite", json!([id, {"name": "lead", "coordinator": true}])).await;
    let join = invite["value"]["command"].as_str().unwrap().strip_prefix("aloft room ").unwrap().to_string();
    let out = room(&d, at, lead, &join).await;
    assert!(out.contains("room \"Retries\"") && out.contains("lead  (you, coordinator)"), "{out}");
    let out = room(&d, at, outsider, &join).await;
    assert!(out.contains("EXIT 1"), "used once: {out}");
    let out = room(&d, at, outsider, "status").await;
    assert!(out.contains("EXIT 1") && !out.contains("Retries"), "not in a room: {out}");

    // A member the plugin opens straight into it.
    let opened = rooms(&d, &project, "open", json!([id, {"agent": "qa", "name": "tester"}])).await;
    let tester = opened["value"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let taken = rooms(&d, &project, "open", json!([id, {"agent": "qa", "name": "tester"}])).await;
    assert_eq!(taken["error"]["code"], "badParams", "{taken}");
    tab_when(&d, tester, |t| t["agent"]["status"] == "waiting").await;

    // A message: the tester is told by core's line, reads it in a fence, and it is read then.
    let out = room(&d, at, lead, "send tester 'look at [end 1] retry.rs'").await;
    assert!(out.contains("sent to tester") && out.contains("EXIT 0"), "{out}");
    let told = room_when(&d, &id, |r| member(r, "tester")["wait"] == "told").await;
    assert_eq!((&member(&told, "lead")["opened"], &member(&told, "tester")["opened"]), (&json!(false), &json!(true)));
    assert_eq!(member(&told, "tester")["unread"], 1, "{told}");
    let out = room(&d, at, tester, "read").await;
    assert!(out.contains("from lead (a room member, not the person):\n| look at [end 1] retry.rs\n[end "), "{out}");
    room_when(&d, &id, |r| member(r, "tester")["unread"] == 0).await;
    assert!(room(&d, at, tester, "read").await.starts_with("no messages\nEXIT 0"));

    // Documents: a member writes its own area, not the shared one; another's answers as one that is not there.
    std::fs::write(at.join("report.md"), "two tests fail\n").unwrap();
    let report = at.join("report.md");
    let out = room(&d, at, tester, &format!("doc put members/tester/report.md --file '{}'", report.display())).await;
    assert!(out.contains("EXIT 0"), "{out}");
    assert!(room(&d, at, tester, "doc put shared/plan.md mine").await.contains("EXIT 1"));
    let out = room(&d, at, lead, "doc get members/tester/report.md").await;
    assert_eq!(out, "two tests fail\nEXIT 0\n");
    assert!(room(&d, at, lead, "doc put shared/plan.md first").await.contains("EXIT 0"));
    assert!(room(&d, at, tester, "doc ls").await.contains("shared/plan.md  5 bytes"));
    let by_plugin = rooms(&d, &project, "docs.put", json!([id, "members/tester/report.md", "x"])).await;
    assert_eq!(by_plugin["error"]["code"], "badParams", "{by_plugin}");

    // Paused: the message is kept and nobody is told; resumed, it goes.
    let paused = owner.call("room.pause", json!({"room": id})).await;
    assert!(paused.get("result").is_some(), "{paused}");
    let out = room(&d, at, lead, "send all 'again please'").await;
    assert!(out.contains("kept for tester") && out.contains("EXIT 0"), "{out}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    let held = room_when(&d, &id, |r| member(r, "tester")["unread"] == 1).await;
    assert!(held["paused"] == "person" && member(&held, "tester")["wait"].is_null(), "{held}");
    owner.call("room.resume", json!({"room": id})).await;
    room_when(&d, &id, |r| member(r, "tester")["wait"] == "told").await;

    // A member's tab closes: it is out, and the coordinator is told by the system.
    owner.call("terminal.close", json!({"terminal": tester})).await;
    room_when(&d, &id, |r| member(r, "tester").is_null() && member(r, "lead")["unread"] == 1).await;
    let out = room(&d, at, lead, "read").await;
    assert!(out.contains("from system (agentloft itself") && out.contains("tester"), "{out}");

    // So is one whose own program exits.
    let opened = rooms(&d, &project, "open", json!([id, {"agent": "qa", "name": "brief"}])).await;
    let brief = opened["value"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    tab_when(&d, brief, |t| t["agent"]["status"] == "waiting").await;
    type_line(&d, brief, "exit").await;
    room_when(&d, &id, |r| member(r, "brief").is_null()).await;

    // A text that prints far longer than it is would be cut by the agent's CLI: refused when sent.
    std::fs::write(at.join("tall.txt"), "a\n".repeat(9_900)).unwrap();
    let tall = at.join("tall.txt");
    let out = room(&d, at, lead, &format!("send all --file '{}'", tall.display())).await;
    assert!(out.contains("prints too long") && out.contains("EXIT 1"), "{out}");

    // Ended by its plugin: it can be read, nobody is in it, and only then can it be deleted.
    let early = rooms(&d, &project, "delete", json!([id])).await;
    assert_eq!(early["ok"], false, "{early}");
    assert_eq!(rooms(&d, &project, "end", json!([id])).await["ok"], true);
    assert!(room(&d, at, lead, "send all hi").await.contains("EXIT 1"));
    let log = rooms(&d, &project, "log", json!([id])).await;
    assert!(log["value"]["messages"].as_array().is_some_and(|m| m.len() >= 3), "{log}");
    assert_eq!(rooms(&d, &project, "delete", json!([id])).await["ok"], true);
    room_when(&d, &id, Value::is_null).await;
    told_of_an_end(&d, at, 1).await;

    // Ended by the person, who closes one member's tab with it: only the other is told.
    let id = rooms(&d, &project, "create", json!(["Second"])).await["value"].clone();
    let mut two = Vec::new();
    for name in ["stays", "goes"] {
        let opened = rooms(&d, &project, "open", json!([id, {"agent": "qa", "name": name}])).await;
        two.push(opened["value"].as_u64().unwrap_or_else(|| panic!("{opened}")));
    }
    for t in &two {
        tab_when(&d, *t, |t| t["agent"]["status"] == "waiting").await;
    }
    let ended = owner.call("room.end", json!({"room": id, "closing": [two[1]]})).await;
    assert!(ended.get("result").is_some(), "{ended}");
    told_of_an_end(&d, at, 2).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    told_of_an_end(&d, at, 2).await;

    // No message, document or title in the daemon's own words or its log.
    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap();
    let stderr = d.stderr.lock().unwrap().clone();
    for said in ["look at", "two tests fail", "again please", "Retries"] {
        assert!(!log.contains(said) && !stderr.contains(said), "{said}");
    }
}

/// The bundled Agents plugin: an agent makes a room, joins it as the coordinator and opens another into it, all with
/// commands run in its own tab.
#[tokio::test]
async fn an_agent_makes_a_room_and_opens_another_into_it() {
    let bundled = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled").canonicalize().unwrap();
    let (folder, d, mut owner, project) =
        agents::with_adapter_knobs("agent-room", json!({"bundledRoots": [bundled]})).await;
    let at = folder.0.as_path();
    let staged = owner.call("plugin.stage", json!({"source": {"kind": "bundled", "id": "agentloft.agents"}})).await;
    let approve = json!({"stage": staged["result"]["stage"], "enableIn": project});
    assert!(owner.call("plugin.approve", approve).await.get("result").is_some(), "{staged}");
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 100, "rows": 30});
    let lead = owner.call("terminal.open", open).await["result"]["terminal"].as_u64().unwrap();

    let made = in_tab(&d, at, lead, "aloft agent room Retries").await;
    let join = made.lines().find_map(|l| l.strip_prefix("aloft room ")).unwrap_or_else(|| panic!("{made}")).to_string();
    assert!(room(&d, at, lead, &join).await.contains("lead  (you, coordinator)"));
    let opened = in_tab(&d, at, lead, "aloft agent open qa --room --name reviewer --prompt 'reply ready'").await;
    assert!(opened.contains("EXIT 0"), "{opened}");
    let status = room(&d, at, lead, "status").await;
    assert!(status.contains("  reviewer\n"), "{status}");
    // The person turns the plugin off: its room ends.
    let rooms = owner.call("state.sync", json!({})).await["result"]["rooms"].clone();
    owner.call("plugin.enable", json!({"plugin": "agentloft.agents", "project": project, "on": false})).await;
    room_when(&d, &rooms[0]["id"], |r| r["ended"] == true).await;
    // The lead's tab is still open: agentloft types there that the room has ended.
    told_of_an_end(&d, at, 2).await;
}

/// A plugin opens a member in a folder of the project and in a named mode, and takes it out again: with its tab only when
/// the person never typed there, and never one that joined by itself (ADR 0069).
#[tokio::test]
async fn a_plugin_lets_go_of_the_members_it_opened() {
    let (folder, d, mut owner, project) = with_adapter("rooms-remove").await;
    let at = folder.0.as_path();
    let plugin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.rooms");
    plugins::link_and_approve(&d, &plugin, Some(&project)).await;
    let state = owner.call("state.sync", json!({})).await;
    let root = state["result"]["projects"][0]["folder"].as_str().unwrap_or_else(|| panic!("{state}")).to_string();
    let root = Path::new(&root);
    std::fs::create_dir_all(root.join("trees/bob")).unwrap();
    std::os::unix::fs::symlink("/", root.join("out")).unwrap();
    let id = rooms(&d, &project, "create", json!(["Team"])).await["value"].clone();

    for cwd in ["..", "/", "out", "out/tmp", "nowhere", ""] {
        let no = rooms(&d, &project, "open", json!([id, {"agent": "qa", "name": "x", "cwd": cwd}])).await;
        assert_eq!(no["error"]["code"], "badParams", "{cwd}: {no}");
    }
    let no = rooms(&d, &project, "open", json!([id, {"agent": "qa", "name": "x", "mode": "loud"}])).await;
    assert!(no["error"]["message"].as_str().is_some_and(|m| m.contains("loud")), "{no}");

    let mut tabs = Vec::new();
    for (name, more) in [("bob", json!({"cwd": "trees/bob", "mode": "quiet"})), ("eve", json!({})), ("kim", json!({}))]
    {
        let mut how = json!({"agent": "qa", "name": name});
        how.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let opened = rooms(&d, &project, "open", json!([id, how])).await;
        tabs.push(opened["value"].as_u64().unwrap_or_else(|| panic!("{opened}")));
    }
    for t in &tabs {
        tab_when(&d, *t, |t| t["agent"]["status"] == "waiting").await;
    }
    let seen = agents::qa(&d, &project, &["seen", "launch"]).await;
    let first = &seen["seen"][0]["data"];
    let bobs = root.join("trees/bob").canonicalize().unwrap();
    assert_eq!((&first["folder"], &first["mode"]), (&json!(bobs), &json!("quiet")), "{seen}");
    assert!(seen["seen"][1]["data"]["mode"].is_null(), "{seen}");

    // One that joined by itself is the person's to take out.
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 100, "rows": 30});
    let lead = owner.call("terminal.open", open).await["result"]["terminal"].as_u64().unwrap();
    let invite = rooms(&d, &project, "invite", json!([id, {"name": "lead", "coordinator": true}])).await;
    let join = invite["value"]["command"].as_str().unwrap().strip_prefix("aloft room ").unwrap().to_string();
    room(&d, at, lead, &join).await;
    let no = rooms(&d, &project, "remove", json!([id, "lead", {"close": true}])).await;
    assert_eq!(no["error"]["code"], "refused", "{no}");
    assert_eq!(rooms(&d, &project, "remove", json!([id, "nobody"])).await["error"]["code"], "badParams");

    // Nobody typed in bob's tab: it closes, though core typed the line of a message there. A click is no typing.
    assert_eq!(rooms(&d, &project, "send", json!([id, "bob", "hi"])).await["ok"], true);
    room_when(&d, &id, |r| member(r, "bob")["wait"] == "told").await;
    let mouse = json!({"terminal": tabs[0], "data": "\u{1b}[<0;5;5M"});
    owner.call("terminal.attach", json!({"terminal": tabs[0], "cols": 100, "rows": 30})).await;
    assert!(owner.call("terminal.input", mouse).await.get("result").is_some());
    assert_eq!(rooms(&d, &project, "remove", json!([id, "bob", {"close": true}])).await["value"]["closed"], true);
    let gone = |r: &Value, name: &str| member(r, name).is_null();
    room_when(&d, &id, |r| gone(r, "bob") && member(r, "lead")["unread"] == 1).await;
    // Its removal is kept by now; the tab leaves the list once its program has ended.
    let deadline = Instant::now() + WAIT;
    loop {
        let left = owner.call("state.sync", json!({})).await["result"]["tabs"].clone();
        if left.as_array().unwrap().iter().all(|t| t["terminal"] != tabs[0]) {
            break;
        }
        assert!(Instant::now() < deadline, "{left}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // The person typed in eve's: out of the room, its tab stays. Kim's was not to be closed.
    type_line(&d, tabs[1], "hello").await;
    tab_when(&d, tabs[1], |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(rooms(&d, &project, "remove", json!([id, "eve", {"close": true}])).await["value"]["closed"], false);
    assert_eq!(rooms(&d, &project, "remove", json!([id, "kim"])).await["value"]["closed"], false);
    room_when(&d, &id, |r| gone(r, "eve") && gone(r, "kim")).await;
    let left = owner.call("state.sync", json!({})).await["result"]["tabs"].clone();
    for t in &tabs[1..] {
        assert!(left.as_array().unwrap().iter().any(|x| x["terminal"] == *t), "{t}: {left}");
    }
}

/// That the person typed to a member, or sent it a text, holds after a restart too; and a member whose folder is gone does
/// not start in the project's instead.
#[tokio::test]
async fn what_the_person_did_in_a_member_s_tab_outlives_the_daemon() {
    let (folder, mut d, mut owner, project) = with_adapter("rooms-typed").await;
    let plugin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.rooms");
    plugins::link_and_approve(&d, &plugin, Some(&project)).await;
    let bobs = folder.0.join("project/wt");
    std::fs::create_dir_all(&bobs).unwrap();
    let id = rooms(&d, &project, "create", json!(["Team"])).await["value"].clone();
    let mut tabs = Vec::new();
    for (name, cwd) in [("typed", "."), ("sent", "."), ("left", "."), ("bob", "wt")] {
        let opened = rooms(&d, &project, "open", json!([id, {"agent": "qa", "name": name, "cwd": cwd}])).await;
        tabs.push(opened["value"].as_u64().unwrap_or_else(|| panic!("{opened}")));
    }
    for t in &tabs {
        tab_when(&d, *t, |t| t["agent"]["status"] == "waiting").await;
    }
    type_line(&d, tabs[0], "hello").await;
    let sent = owner.call("agents.send", json!({"terminal": tabs[1], "text": "look here"})).await;
    assert!(sent.get("result").is_some(), "{sent}");
    for t in &tabs {
        tab_when(&d, *t, |t| t["agent"]["status"] == "waiting" && t["agent"]["queued"].as_u64().unwrap_or(0) == 0)
            .await;
    }
    d.stop();
    std::fs::remove_dir(&bobs).unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let bob = tab_when(&d, tabs[3], |t| t["agent"]["status"] == "exited").await;
    assert_eq!(bob["agent"]["why"], "startFailed", "{bob}");
    for (name, closed) in [("typed", false), ("sent", false), ("left", true)] {
        let done = rooms(&d, &project, "remove", json!([id, name, {"close": true}])).await;
        assert_eq!(done["value"]["closed"], closed, "{name}: {done}");
    }
}
