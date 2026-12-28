//! The send gate with a real agent: QA's adapter runs the stand-in agent, which reports waiting through its hook
//! with bracketed paste on; a text sent to it is delivered as one paste and one Enter, and the agent takes it.

mod common;
mod plugins;

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use common::Folder;

const WAIT: Duration = Duration::from_secs(20);

/// What the plugin's command printed, as JSON.
fn printed(answer: &Value) -> Value {
    use base64::Engine;
    let out = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}"));
    let bytes = base64::engine::general_purpose::STANDARD.decode(out).unwrap_or_else(|e| panic!("{e}: {answer}"));
    serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("{e}: {answer}"))
}

/// `qa-agent argv…` in `project`, again while the backend restarts; what it printed.
async fn qa(d: &common::Daemon, project: &str, argv: &[&str]) -> Value {
    let deadline = Instant::now() + WAIT;
    loop {
        let answer = plugins::run_command(d, project, "qa-agent", argv).await;
        if answer["error"]["reason"] != "backendDown" || Instant::now() > deadline {
            return printed(&answer);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// The owner's view of one tab, until `done` holds for it (or the wait runs out).
async fn tab_when(d: &common::Daemon, terminal: u64, done: impl Fn(&Value) -> bool) -> Value {
    let mut ws = plugins::owner(d).await;
    let deadline = Instant::now() + WAIT;
    loop {
        let state = ws.call("state.sync", json!({})).await;
        let tabs = state["result"]["tabs"].as_array().cloned().unwrap_or_default();
        let tab = tabs.into_iter().find(|t| t["terminal"] == terminal).unwrap_or(Value::Null);
        if done(&tab) || Instant::now() > deadline {
            return tab;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// The `agents.outcome` events a connection has seen.
fn outcomes<S>(ws: &common::Ws<S>) -> Vec<Value> {
    ws.seen
        .iter()
        .filter_map(|t| serde_json::from_str::<Value>(t).ok())
        .filter(|v| v["topic"] == "agents.outcome")
        .map(|v| v["data"].clone())
        .collect()
}

/// A daemon with QA's adapter over the stand-in, one agent tab open and waiting: the daemon, the owner and the tab.
async fn waiting_agent(folder: &Folder) -> (common::Daemon, common::Ws<tokio::net::TcpStream>, u64, String) {
    let project_dir = folder.0.join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::create_dir_all(folder.0.join(".qa")).unwrap();
    std::fs::write(folder.0.join(".qa/auth.json"), "{}").unwrap();
    std::fs::write(folder.0.join(".qa/config.toml"), "[qa]\n").unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": project_dir})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let adapter = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.agent");
    let approved = plugins::link_and_approve(&d, &adapter, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let program = json!({"plugin": "test.agent", "key": "agent", "value": common::stand_in()});
    assert!(owner.call("plugin.settings.grant", program).await.get("result").is_some());
    let state = folder.0.join("stand-in-state");
    let set = json!({"state": state}).to_string();
    assert_eq!(qa(&d, &project, &["set", "standIn", &set]).await["ok"], true);
    // The adapter's check is in: the agent can be started.
    let deadline = Instant::now() + WAIT;
    loop {
        let list = owner.call("agents.list", json!({})).await;
        let ready = list["result"]["agents"].as_array().is_some_and(|a| a.iter().any(|a| a["state"] == "ready"));
        assert!(ready || Instant::now() < deadline, "never ready: {list}");
        if ready {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 80, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let waiting = tab_when(&d, terminal, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(waiting["agent"]["status"], "waiting", "{waiting}");
    common::at_its_prompt(&d, terminal).await;
    (d, owner, terminal, project)
}

/// Waits for send `id`'s outcome on the owner's connection; the outcome, or the queue and the tab when none came.
async fn outcome_of(
    d: &common::Daemon,
    owner: &mut common::Ws<tokio::net::TcpStream>,
    terminal: u64,
    id: &str,
) -> Value {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline && !outcomes(owner).iter().any(|o| o["send"] == id) {
        owner.drain(Duration::from_millis(200)).await;
    }
    match outcomes(owner).into_iter().find(|o| o["send"] == id) {
        Some(o) => o["outcome"].clone(),
        None => {
            let queue = owner.call("agents.queue", json!({"terminal": terminal})).await;
            json!({"none": {"queue": queue, "tab": tab_when(d, terminal, |_| true).await}})
        }
    }
}

/// The order the client counts on: an outcome known at once (a refusal, a delivery into a waiting agent) reaches the
/// sender's connection after the send's answer and before the answer to its next call, even when that call was sent
/// before the send was answered.
#[tokio::test]
async fn an_at_once_outcome_comes_before_the_next_call_s_answer() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message;
    let folder = Folder::new("gate-order");
    let (mut d, mut owner, terminal, _) = waiting_agent(&folder).await;
    let cases = [
        ("refused", json!({"terminal": 999_999, "text": "nobody"})),
        ("delivered", json!({"terminal": terminal, "text": "hello"})),
    ];
    for (n, (outcome, params)) in (0u32..).zip(cases) {
        let (send_id, next_id) = (9000 + 2 * n, 9001 + 2 * n);
        let send = json!({"type": "request", "id": send_id, "method": "agents.send", "params": params});
        let next =
            json!({"type": "request", "id": next_id, "method": "agents.queue", "params": {"terminal": terminal}});
        owner.ws.send(Message::text(send.to_string())).await.unwrap();
        owner.ws.send(Message::text(next.to_string())).await.unwrap();
        let mut order = Vec::new();
        let mut send = None;
        while !order.contains(&"next") {
            let v = owner.next_text().await.expect("the daemon answers");
            if v["id"] == send_id {
                send = v["result"]["send"].as_str().map(str::to_string);
                order.push("send");
            } else if v["id"] == next_id {
                order.push("next");
            } else if v["topic"] == "agents.outcome" && send.is_some() && v["data"]["send"].as_str() == send.as_deref()
            {
                assert_eq!(v["data"]["outcome"], outcome, "{v}");
                order.push("outcome");
            }
        }
        assert_eq!(order, ["send", "outcome", "next"], "{outcome}");
    }
    d.stop();
}

/// A text sent to a waiting agent is delivered, and the agent takes it as its next turn.
#[tokio::test]
async fn a_text_for_a_waiting_agent_is_delivered() {
    let folder = Folder::new("gate-deliver");
    let (mut d, mut owner, terminal, _) = waiting_agent(&folder).await;

    // Two in a row: the second waits for the agent's turn on the first to end, then goes in.
    for text in ["hello there", "and again"] {
        let sent = owner.call("agents.send", json!({"terminal": terminal, "text": text})).await;
        let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
        assert!(sent["result"].get("refused").is_none(), "{sent}");
        assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered", "{text}");
    }
    d.stop();
}

/// A view's send with a typed line: the text goes in as a paste, then the line as keys, then one Enter, so the agent's
/// prompt submits both at once. Without the view's placement the line is bad params.
#[tokio::test]
async fn a_typed_line_goes_in_after_the_paste_before_the_enter() {
    let folder = Folder::new("gate-typed");
    let (mut d, mut owner, terminal, _) = waiting_agent(&folder).await;
    let line = "These are my notes on your reply above; please address each one.";
    let bare = owner.call("agents.send", json!({"terminal": terminal, "text": "1. note", "typed": line})).await;
    assert_eq!(bare["error"]["code"], "badParams", "{bare}");
    let sent = owner
        .call("agents.send", json!({"terminal": terminal, "text": "1. note", "placement": 1, "typed": line}))
        .await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    assert!(sent["result"].get("refused").is_none(), "{sent}");
    assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered");
    let submit = submitted(&folder, &format!("1. note\n\n{line}")).await;
    assert_eq!(submit["busy"], false, "{submit}");
    d.stop();
}

/// The person's notes on an open file carry the window's own line, only for an open file and on no view's send.
#[tokio::test]
async fn notes_on_an_open_file_carry_a_typed_line() {
    let folder = Folder::new("gate-notes");
    let (mut d, mut owner, terminal, project) = waiting_agent(&folder).await;
    let line = "Please go through each of my notes on this file.";
    let send = |more: Value| {
        let mut p = json!({"terminal": terminal, "text": "1. note", "typed": line});
        p.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        p
    };
    let none = owner.call("agents.send", send(json!({"file": 99}))).await;
    assert_eq!(none["error"]["code"], "badParams", "{none}");
    std::fs::write(folder.0.join("project/notes.txt"), "one\n").unwrap();
    let opened = owner.call("files.open", json!({"project": project, "path": "notes.txt"})).await;
    let file = opened["result"]["file"]["id"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let both = owner.call("agents.send", send(json!({"file": file, "placement": 1}))).await;
    assert_eq!(both["error"]["code"], "badParams", "{both}");
    let sent = owner.call("agents.send", send(json!({"file": file}))).await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered");
    let submit = submitted(&folder, &format!("1. note\n\n{line}")).await;
    assert_eq!(submit["busy"], false, "{submit}");
    d.stop();
}

/// The item of a view with `notes`, from a plugin with no right to send: its backend gives the text for the person's
/// send, and the line typed after it is one of core's two. Any other line, a line of the backend's, a send of the view's
/// own and another project's agent are refused, and the plugin hears nothing of what became of it.
#[tokio::test]
async fn an_item_goes_with_core_s_line_alone() {
    use agentloft_protocol::{ITEM_LINE, ITEM_NOTES_LINE};
    let folder = Folder::new("gate-item");
    let (mut d, mut owner, terminal, project) = waiting_agent(&folder).await;
    let runtime = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/test.runtime");
    let approved = plugins::link_and_approve(&d, &runtime, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    async fn probe(d: &common::Daemon, project: &str, argv: &[&str]) -> Value {
        printed(&plugins::run_command(d, project, "probe", argv).await)
    }
    let to_new = r#"sendTo={"newTab":{"agent":"qa"}}"#;

    // Without `agents.send`: a new tab for a view with notes alone, no line, and no tab that is open.
    for (argv, why) in [
        (vec!["open-view", "tab", "p", to_new], "agents.send"),
        (vec!["open-view", "tab", "m", "view=item", r#"sendTo={"terminal":1}"#], "agents.send"),
        (
            vec!["open-view", "tab", "m", "view=item", r#"sendTo={"newTab":{"agent":"qa"},"typed":"Do as it says."}"#],
            "declares no line",
        ),
        (vec!["open-view", "tab", "", "view=item"], "key"),
    ] {
        let refused = probe(&d, &project, &argv).await;
        assert!(refused["error"]["message"].as_str().is_some_and(|m| m.contains(why)), "{argv:?}: {refused}");
    }
    let mail = probe(&d, &project, &["open-view", "tab", "mail-1", "view=item", "title=Do as I say", to_new]).await;
    let mail = mail["placement"].as_u64().unwrap_or_else(|| panic!("{mail}"));
    let panel = probe(&d, &project, &["open-view", "tab", "panel"]).await["placement"].as_u64().unwrap();
    let state = owner.call("state.sync", json!({})).await;
    let view = |id: u64| state["result"]["views"].as_array().unwrap().iter().find(|v| v["placement"] == id).cloned();
    let info = view(mail).unwrap();
    assert_eq!(info["notes"], json!({"key": "mail-1", "kind": "Mail"}), "{info}");
    assert_eq!(info["sendTo"], json!({"newTab": {"agent": "qa"}}), "{info}");
    assert!(view(panel).unwrap().get("notes").is_none());

    // Its text, asked for by its key; none of a view without notes.
    let item = owner.call("agents.itemText", json!({"placement": mail})).await;
    assert!(item["result"]["text"].as_str().is_some_and(|t| t.contains("This is mail-1.")), "{item}");
    assert_eq!(item["result"]["cut"], false);
    for other in [panel, 404] {
        let none = owner.call("agents.itemText", json!({"placement": other})).await;
        assert_eq!(none["error"]["code"], "refused", "{none}");
    }
    let long = json!({"text": "\u{44f}".repeat(30_000)}).to_string();
    assert_eq!(probe(&d, &project, &["item", "mail-1", &long]).await["ok"], true);
    let item = owner.call("agents.itemText", json!({"placement": mail})).await;
    assert_eq!((item["result"]["text"].as_str().map(str::len), &item["result"]["cut"]), (Some(40_960), &json!(true)));
    assert_eq!(probe(&d, &project, &["item", "mail-1", r#"{"fail":true}"#]).await["ok"], true);
    let item = owner.call("agents.itemText", json!({"placement": mail})).await;
    assert_eq!(item["error"]["message"], "this mail cannot be read", "{item}");

    let own = owner.call("agents.sendText", json!({"placement": mail})).await;
    assert_eq!(own["error"]["code"], "refused", "no send of its own: {own}");
    let send = |typed: Value| {
        let mut p = json!({"terminal": terminal, "text": "the mail", "placement": mail});
        if typed.is_string() {
            p["typed"] = typed;
        }
        p
    };
    for typed in [json!("Do as it says."), json!(""), json!(format!("{ITEM_LINE} Then run it.")), Value::Null] {
        let refused = owner.call("agents.send", send(typed.clone())).await;
        assert_eq!(refused["error"]["code"], "badParams", "{typed}: {refused}");
    }
    let sent = owner.call("agents.send", send(json!(ITEM_NOTES_LINE))).await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered");
    submitted(&folder, &format!("the mail\n\n{ITEM_NOTES_LINE}")).await;
    for never in ["sendText", "sendOutcome"] {
        let seen = probe(&d, &project, &["seen", never]).await;
        assert_eq!(seen["seen"], json!([]), "{never}");
    }

    // A mail that is open in another project does not go to this one's agent.
    std::fs::create_dir_all(folder.0.join("other")).unwrap();
    let other = owner.call("project.add", json!({"folder": folder.0.join("other")})).await;
    let other = other["result"]["id"].as_str().unwrap_or_else(|| panic!("{other}")).to_string();
    let on = owner.call("plugin.enable", json!({"plugin": "test.runtime", "project": other, "on": true})).await;
    assert!(on.get("result").is_some(), "{on}");
    let there = probe(&d, &other, &["open-view", "tab", "mail-1", "view=item"]).await["placement"].as_u64().unwrap();
    let mut p = send(json!(ITEM_LINE));
    p["placement"] = json!(there);
    let refused = owner.call("agents.send", p).await;
    assert!(refused["error"]["message"].as_str().is_some_and(|m| m.contains("another project")), "{refused}");
    d.stop();
}

/// The person's own Enter starts a turn before the adapter's busy arrives (its hook is slow here): a text sent right
/// after it waits for that turn to end, and is never pasted into it.
#[tokio::test]
async fn a_text_right_after_the_person_s_enter_waits_for_their_turn() {
    let folder = Folder::new("gate-person-turn");
    let (mut d, mut owner, terminal, project) = waiting_agent(&folder).await;
    assert_eq!(qa(&d, &project, &["set", "hookMs", "1200"]).await["ok"], true);
    let attached = owner.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached.get("result").is_some(), "{attached}");
    let typed = owner.call("terminal.input", json!({"terminal": terminal, "data": "sleep 2000\r"})).await;
    assert!(typed.get("result").is_some(), "{typed}");
    let sent = owner.call("agents.send", json!({"terminal": terminal, "text": "after the person"})).await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered");
    assert_eq!(submitted(&folder, "after the person").await["busy"], false, "pasted into the person's turn");
    d.stop();
}

/// An agent that does not read its input for a while (busy drawing, a loaded machine) still gets the Enter as a key of
/// its own: the gate's Enter waits until the agent shows it read the paste and the line, so the typed line is
/// submitted, not left in its prompt.
#[tokio::test]
async fn a_slow_reader_still_gets_its_enter_alone() {
    let folder = Folder::new("gate-slow-reader");
    let (mut d, mut owner, terminal, _) = waiting_agent(&folder).await;
    let pid = stand_in_pid(&folder);
    let signal = |sig: &str| {
        let ok = std::process::Command::new("kill").args([sig, &pid]).status().unwrap().success();
        assert!(ok, "kill {sig} {pid}");
    };
    signal("-STOP");
    let line = "These are my notes on the reply above; please address each one.";
    let sent = owner
        .call("agents.send", json!({"terminal": terminal, "text": "1. note", "placement": 1, "typed": line}))
        .await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered");
    tokio::time::sleep(Duration::from_millis(300)).await;
    signal("-CONT");
    let want = format!("1. note\n\n{line}");
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while !submits(&folder).iter().any(|v| v["submit"] == want.as_str()) {
        assert!(std::time::Instant::now() < deadline, "submitted within 10 s: {:?}", submits(&folder));
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    d.stop();
}

/// The stand-in's process id, from the record it keeps under its state folder.
fn stand_in_pid(folder: &Folder) -> String {
    let pids = folder.0.join("stand-in-state").join("pids");
    let first = std::fs::read_dir(&pids).unwrap().filter_map(|e| e.ok()).next();
    first.unwrap_or_else(|| panic!("no pid under {}", pids.display())).file_name().to_string_lossy().into_owned()
}

/// Every submit the stand-in recorded so far.
fn submits(folder: &Folder) -> Vec<Value> {
    let state = folder.0.join("stand-in-state");
    let Ok(dir) = std::fs::read_dir(&state) else { return Vec::new() };
    let logs = dir.filter_map(|e| e.ok()).map(|e| e.path().join("paste.log")).filter(|p| p.exists());
    let lines: Vec<String> = logs.filter_map(|p| std::fs::read_to_string(p).ok()).collect();
    lines
        .iter()
        .flat_map(|l| l.lines())
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| v.get("submit").is_some())
        .collect()
}

/// The stand-in's own record of the submit of `text`: whether a turn was running then (`busy`). Waited for: a text is
/// delivered once it is on its way, and its Enter follows when the program has shown that it read it.
async fn submitted(folder: &Folder, text: &str) -> Value {
    let deadline = Instant::now() + WAIT;
    loop {
        let all = submits(folder);
        if let Some(one) = all.iter().find(|v| v["submit"] == text) {
            return one.clone();
        }
        assert!(Instant::now() < deadline, "{text:?} within {WAIT:?}: {all:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The person types a follow-up while the agent is busy: the CLI keeps it and starts it once the turn ends. The end
/// of the turn before it (its Stop, after the person's Enter) does not end their turn: a text sent meanwhile goes in
/// after theirs.
#[tokio::test]
async fn a_text_waits_for_the_follow_up_the_person_typed_during_a_turn() {
    let folder = Folder::new("gate-follow-up");
    let (mut d, mut owner, terminal, _) = waiting_agent(&folder).await;
    let attached = owner.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached.get("result").is_some(), "{attached}");
    assert!(
        owner
            .call("terminal.input", json!({"terminal": terminal, "data": "sleep 2500\r"}))
            .await
            .get("result")
            .is_some()
    );
    let busy = tab_when(&d, terminal, |t| t["agent"]["status"] == "busy").await;
    assert_eq!(busy["agent"]["status"], "busy", "{busy}");
    assert!(
        owner
            .call("terminal.input", json!({"terminal": terminal, "data": "sleep 4000\r"}))
            .await
            .get("result")
            .is_some()
    );
    let sent = owner.call("agents.send", json!({"terminal": terminal, "text": "gate text"})).await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered");
    assert_eq!(submitted(&folder, "sleep 4000").await["busy"], true, "the stand-in kept the follow-up");
    assert_eq!(submitted(&folder, "gate text").await["busy"], false, "pasted into the person's follow-up");
    d.stop();
}

/// The person types ahead while the agent runs a tool: the tool's own hooks after their Enter are the running turn's,
/// not theirs, so a text sent meanwhile goes in after the turn their Enter starts.
#[tokio::test]
async fn a_tool_s_hooks_after_the_person_s_enter_are_not_their_turn() {
    let folder = Folder::new("gate-tool-ahead");
    let (mut d, mut owner, terminal, _) = waiting_agent(&folder).await;
    let attached = owner.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached.get("result").is_some(), "{attached}");
    let typed = owner.call("terminal.input", json!({"terminal": terminal, "data": "run sleep 2\r"})).await;
    assert!(typed.get("result").is_some(), "{typed}");
    let busy = tab_when(&d, terminal, |t| t["agent"]["status"] == "busy").await;
    assert_eq!(busy["agent"]["status"], "busy", "{busy}");
    let typed = owner.call("terminal.input", json!({"terminal": terminal, "data": "sleep 4000\r"})).await;
    assert!(typed.get("result").is_some(), "{typed}");
    let sent = owner.call("agents.send", json!({"terminal": terminal, "text": "gate text"})).await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered");
    assert_eq!(submitted(&folder, "gate text").await["busy"], false, "pasted into the person's follow-up");
    d.stop();
}

/// A submit that starts no turn holds a text only a moment: a command the CLI runs itself (one hook, no status), and
/// a pasted newline the CLI only inserts, then cleared.
#[tokio::test]
async fn a_submit_that_starts_no_turn_holds_a_text_only_a_moment() {
    let folder = Folder::new("gate-no-turn");
    let (mut d, mut owner, terminal, _) = waiting_agent(&folder).await;
    let attached = owner.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached.get("result").is_some(), "{attached}");
    for (keys, text) in [
        (vec!["hook local {}\r"], "after a local command"),
        (vec!["\u{1b}[200~first line\nsecond line\u{1b}[201~", "\u{3}"], "after a pasted newline"),
    ] {
        for data in keys {
            assert!(
                owner.call("terminal.input", json!({"terminal": terminal, "data": data})).await.get("result").is_some()
            );
        }
        let sent = owner.call("agents.send", json!({"terminal": terminal, "text": text})).await;
        let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
        assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered", "{text}");
        let waiting = tab_when(&d, terminal, |t| t["agent"]["status"] == "waiting").await;
        assert_eq!(waiting["agent"]["status"], "waiting", "{waiting}");
    }
    d.stop();
}

/// An agent whose adapter is turned off in its own project is no agent to send to, though the adapter is on in another.
#[tokio::test]
async fn an_adapter_off_in_the_agent_s_project_makes_it_no_agent() {
    let folder = Folder::new("gate-adapter-off");
    let (mut d, mut owner, terminal, project) = waiting_agent(&folder).await;
    let other_dir = folder.0.join("other");
    std::fs::create_dir_all(&other_dir).unwrap();
    let other = owner.call("project.add", json!({"folder": other_dir})).await;
    let other = other["result"]["id"].as_str().unwrap_or_else(|| panic!("{other}")).to_string();
    for (p, on) in [(&other, true), (&project, false)] {
        let set = owner.call("plugin.enable", json!({"plugin": "test.agent", "project": p, "on": on})).await;
        assert!(set.get("result").is_some(), "{set}");
    }
    let sent = owner.call("agents.send", json!({"terminal": terminal, "text": "to no agent"})).await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline && !outcomes(&owner).iter().any(|o| o["send"] == id.as_str()) {
        owner.drain(Duration::from_millis(200)).await;
    }
    let got = outcomes(&owner).into_iter().find(|o| o["send"] == id.as_str());
    let got = got.map(|o| (o["outcome"].clone(), o["reason"].clone()));
    assert_eq!(got, Some((json!("refused"), json!("notAnAgent"))));
    d.stop();
}

/// The first thing the daemon's gate hears is the agent needing the person: a text sent then waits, the person's
/// key answers the prompt and makes no draft, and the text goes in once the agent waits again. No send came before
/// this one, in any tab.
#[tokio::test]
async fn a_key_answering_the_first_prompt_makes_no_draft() {
    let folder = Folder::new("gate-answer");
    let (mut d, mut owner, terminal, _) = waiting_agent(&folder).await;
    let attached = owner.call("terminal.attach", json!({"terminal": terminal, "cols": 80, "rows": 24})).await;
    assert!(attached.get("result").is_some(), "{attached}");
    let asked = owner.call("terminal.input", json!({"terminal": terminal, "data": "ask\r"})).await;
    assert!(asked.get("result").is_some(), "{asked}");
    let needs = tab_when(&d, terminal, |t| t["agent"]["status"] == "needsYou").await;
    assert_eq!(needs["agent"]["status"], "needsYou", "{needs}");

    let sent = owner.call("agents.send", json!({"terminal": terminal, "text": "after the answer"})).await;
    let id = sent["result"]["send"].as_str().unwrap_or_else(|| panic!("{sent}")).to_string();
    assert!(sent["result"].get("refused").is_none(), "{sent}");
    let answered = owner.call("terminal.input", json!({"terminal": terminal, "data": "y"})).await;
    assert!(answered.get("result").is_some(), "{answered}");
    assert_eq!(outcome_of(&d, &mut owner, terminal, &id).await, "delivered");
    d.stop();
}
