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
    assert_eq!(failed, Some(json!({"kind": "exited", "code": 1})), "a command that failed stays");
    let killed = ends(&mut ws, &p, shell(), Some("kill -9 $$\n")).await;
    assert_eq!(killed, Some(json!({"kind": "exited", "code": null})), "a shell killed by a signal stays");

    choose(&mut ws, "never").await;
    let stayed = ends(&mut ws, &p, shell(), Some("exit 0\n")).await;
    assert_eq!(stayed, Some(json!({"kind": "exited", "code": 0})), "never: a shell that exited stays");

    choose(&mut ws, "always").await;
    assert_eq!(ends(&mut ws, &p, command(1), None).await, None, "always: a command that failed closes");
    drop(ws);
    d.stop();
}
