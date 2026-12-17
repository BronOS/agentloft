//! "Close a tab when its program exits" on the real daemon with real ptys: the exit status a program really ends with
//! decides, by the setting (default `success`: a shell closes on any exit it makes itself, a command only on 0, and a
//! program killed by a signal keeps its tab).

mod common;

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use common::{Daemon, Folder};

type Ws = common::Ws<tokio::net::TcpStream>;

async fn tab(ws: &mut Ws, id: u64) -> Option<Value> {
    let state = ws.call("state.sync", json!({})).await;
    let tabs = state["result"]["tabs"].as_array().unwrap_or_else(|| panic!("state.sync: {state}")).clone();
    tabs.into_iter().find(|t| t["terminal"] == id)
}

/// Opens `launch`, types `input` (if any), and waits (at most 10 s) for its run to end: `None` if the tab closed,
/// else its state, once it stayed exited a little while.
async fn ends(ws: &mut Ws, project: &str, launch: Value, input: Option<&str>) -> Option<Value> {
    let open = json!({"project": project, "launch": launch, "cols": 80, "rows": 24});
    let answer = ws.call("terminal.open", open).await;
    let id = answer["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("terminal.open: {answer}"));
    if let Some(data) = input {
        let attached = ws.call("terminal.attach", json!({"terminal": id, "cols": 80, "rows": 24})).await;
        assert!(attached["result"].is_object(), "{attached}");
        let typed = ws.call("terminal.input", json!({"terminal": id, "data": data})).await;
        assert!(typed["result"].is_object(), "{typed}");
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match tab(ws, id).await {
            None => return None,
            Some(t) if t["state"]["kind"] == "exited" => {
                tokio::time::sleep(Duration::from_millis(500)).await;
                return tab(ws, id).await.map(|t| t["state"].clone());
            }
            Some(t) => assert!(Instant::now() < deadline, "still running: {t}"),
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn choose(ws: &mut Ws, choice: &str) {
    let set = ws.call("settings.set", json!({"key": "closeOnExit", "value": choice})).await;
    assert_eq!(set["result"]["closeOnExit"], choice, "{set}");
}

#[tokio::test]
async fn a_tab_closes_when_its_program_exits_as_the_setting_says() {
    let dir = Folder::new("close-on-exit");
    let mut d = Daemon::start(&dir.0);
    let mut ws = common::tcp(&d).await;
    ws.hello(&d.token).await;
    let added = ws.call("project.add", json!({"folder": dir.0})).await;
    let p = added["result"]["id"].as_str().unwrap_or_else(|| panic!("project.add: {added}")).to_string();
    let shell = || json!({"kind": "shell"});
    let command = |code: u8| json!({"kind": "command", "argv": ["sh", "-c", format!("exit {code}")]});

    // The default, `success`.
    assert_eq!(ends(&mut ws, &p, shell(), Some("false; exit\n")).await, None, "a shell's exit after a failure closes");
    assert_eq!(ends(&mut ws, &p, command(0), None).await, None, "a command that succeeded closes");
    let failed = ends(&mut ws, &p, command(1), None).await;
    assert_eq!(failed, Some(json!({"kind": "exited", "code": 1, "closed": false})), "a command that failed stays");
    let killed = ends(&mut ws, &p, shell(), Some("kill -9 $$\n")).await;
    assert_eq!(
        killed,
        Some(json!({"kind": "exited", "code": null, "closed": false})),
        "a shell killed by a signal stays"
    );

    choose(&mut ws, "never").await;
    let stayed = ends(&mut ws, &p, shell(), Some("exit 0\n")).await;
    assert_eq!(stayed, Some(json!({"kind": "exited", "code": 0, "closed": false})), "never: a shell that exited stays");

    choose(&mut ws, "always").await;
    assert_eq!(ends(&mut ws, &p, command(1), None).await, None, "always: a command that failed closes");
    drop(ws);
    d.stop();
}

/// A program's end reaches every client that may see the terminal, attached or not: `terminal.changed` with the
/// exited state, then `layout.changed` without it when its tab closes on the exit.
#[tokio::test]
async fn an_exit_reaches_clients_that_are_not_attached() {
    let dir = Folder::new("exit-not-attached");
    let mut d = Daemon::start(&dir.0);
    let mut opener = common::tcp(&d).await;
    opener.hello(&d.token).await;
    let mut other = common::tcp(&d).await;
    other.hello(&d.token).await;
    let added = opener.call("project.add", json!({"folder": dir.0})).await;
    let p = added["result"]["id"].as_str().unwrap_or_else(|| panic!("project.add: {added}")).to_string();
    let launch = json!({"kind": "command", "argv": ["sh", "-c", "sleep 0.3; exit 0"]});
    let open = opener.call("terminal.open", json!({"project": p, "launch": launch, "cols": 80, "rows": 24})).await;
    let id = open["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("terminal.open: {open}"));
    let (mut end, mut gone) = (None, false);
    while !gone {
        let v = other.next_text().await.expect("the socket stays open");
        if v["topic"] == "terminal.changed" && v["data"]["terminal"] == id && v["data"]["state"]["kind"] == "exited" {
            end = Some(v["data"]["state"].clone());
        }
        if v["topic"] == "layout.changed" && end.is_some() {
            gone = v["data"]["tabs"].as_array().is_some_and(|t| t.iter().all(|t| t["terminal"] != id));
        }
    }
    assert_eq!(end, Some(json!({"kind": "exited", "code": 0, "closed": false})), "told before the list");
    drop((opener, other));
    d.stop();
}

/// A docked or overlay program that exits closes, whatever the setting says; a daemon stop is not its exit.
#[tokio::test]
async fn a_docked_program_always_closes() {
    let dir = Folder::new("docked-closes");
    let mut d = Daemon::start(&dir.0);
    let mut ws = common::tcp(&d).await;
    ws.hello(&d.token).await;
    let added = ws.call("project.add", json!({"folder": dir.0})).await;
    let p = added["result"]["id"].as_str().unwrap_or_else(|| panic!("project.add: {added}")).to_string();
    choose(&mut ws, "never").await;
    let failing = json!({"kind": "command", "argv": ["sh", "-c", "sleep 0.2; exit 1"]});
    let dock = json!({"kind": "dock", "where": "bottom"});
    let open = json!({"project": p, "launch": failing.clone(), "cols": 80, "rows": 24, "place": dock.clone()});
    let answer = ws.call("terminal.open", open).await;
    let docked = answer["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("terminal.open: {answer}"));
    gone(&mut ws, docked).await;
    let answer = ws.call("overlay.open", json!({"project": p, "launch": failing.clone()})).await;
    let overlay = answer["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("overlay.open: {answer}"));
    gone(&mut ws, overlay).await;
    // A tab under "never" stays: the rule is the place's.
    let stayed = ends(&mut ws, &p, failing.clone(), None).await;
    assert_eq!(stayed, Some(json!({"kind": "exited", "code": 1, "closed": false})), "a tab stays");

    let still =
        json!({"project": p, "launch": {"kind": "command", "argv": ["cat"]}, "cols": 80, "rows": 24, "place": dock});
    let answer = ws.call("terminal.open", still).await;
    let running = answer["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("terminal.open: {answer}"));
    drop(ws);
    d.stop();
    let mut d = Daemon::start(&dir.0);
    let mut ws = common::tcp(&d).await;
    ws.hello(&d.token).await;
    let back = tab(&mut ws, running).await.unwrap_or_else(|| panic!("a stop is not an exit: {running} is gone"));
    assert_eq!(back["state"]["kind"], "stopped");
    drop(ws);
    d.stop();
}

/// Waits (at most 10 s) until terminal `id` has left the tab list.
async fn gone(ws: &mut Ws, id: u64) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while tab(ws, id).await.is_some() {
        assert!(Instant::now() < deadline, "terminal {id} stays");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}
