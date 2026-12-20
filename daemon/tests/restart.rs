//! The real daemon killed and started again on the same data folder: every tab comes back under its id, in its order;
//! shells run again fresh, commands wait stopped for "Run again", and a tab whose project folder is gone says so.

mod common;

use serde_json::{Value, json};

use common::{Daemon, Folder};

async fn connect(d: &Daemon) -> common::Ws<tokio::net::TcpStream> {
    let mut ws = common::tcp(d).await;
    ws.hello(&d.token).await;
    ws
}

async fn tabs(d: &Daemon) -> Vec<Value> {
    let mut ws = connect(d).await;
    let state = ws.call("state.sync", json!({})).await;
    state["result"]["tabs"].as_array().unwrap_or_else(|| panic!("state.sync: {state}")).clone()
}

fn project(answer: &Value) -> String {
    answer["result"]["id"].as_str().unwrap_or_else(|| panic!("project.add: {answer}")).to_string()
}

fn opened(answer: &Value) -> u64 {
    answer["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("terminal.open: {answer}"))
}

#[tokio::test]
async fn a_killed_daemon_brings_every_tab_back_in_its_order() {
    let dir = Folder::new("restart");
    let (kept, gone) = (dir.0.join("kept"), dir.0.join("gone"));
    std::fs::create_dir_all(&kept).unwrap();
    std::fs::create_dir_all(&gone).unwrap();

    let first = Daemon::start(&dir.0);
    let mut ws = connect(&first).await;
    let p = project(&ws.call("project.add", json!({"folder": kept})).await);
    let q = project(&ws.call("project.add", json!({"folder": gone})).await);
    let shell = json!({"kind": "shell"});
    let command = json!({"kind": "command", "argv": ["sh", "-c", "echo ran; exec sleep 300"]});
    let mut ids = Vec::new();
    for (project, launch) in [(&p, &shell), (&p, &command), (&p, &shell), (&q, &shell)] {
        let open = json!({"project": project, "launch": launch, "cols": 100, "rows": 30});
        ids.push(opened(&ws.call("terminal.open", open).await));
    }
    let renamed = ws.call("terminal.rename", json!({"terminal": ids[2], "title": "logs"})).await;
    assert!(renamed["result"].is_object(), "{renamed}");
    let before: Vec<u64> = tabs(&first).await.iter().map(|t| t["terminal"].as_u64().unwrap()).collect();
    assert_eq!(before, ids);
    drop(ws);
    drop(first); // SIGKILL: no shutdown, nothing written on the way out

    std::fs::remove_dir(&gone).unwrap();
    let mut second = Daemon::start(&dir.0);
    let after = tabs(&second).await;
    let got: Vec<u64> = after.iter().map(|t| t["terminal"].as_u64().unwrap()).collect();
    assert_eq!(got, ids, "the same ids, in the same order");
    let states: Vec<Value> = after.iter().map(|t| t["state"]["kind"].clone()).collect();
    assert_eq!(states, [json!("running"), json!("stopped"), json!("running"), json!("folderMissing")]);
    assert!(after.iter().all(|t| t["run"] == 1), "{after:?}");
    assert_eq!(after[2]["title"], "logs", "the person's title is kept");
    let stderr = second.stderr.lock().unwrap().clone();
    assert!(stderr.contains("restored tabs: 2 started, 1 stopped, 1 with a missing folder"), "{stderr}");

    // The stopped command runs again on request; the missing folder's tab cannot.
    let mut ws = connect(&second).await;
    let again = ws.call("terminal.restart", json!({"terminal": ids[1]})).await;
    assert_eq!(
        (again["result"]["run"].clone(), again["result"]["state"]["kind"].clone()),
        (json!(2), json!("running"))
    );
    let refused = ws.call("terminal.restart", json!({"terminal": ids[3]})).await;
    assert!(refused["error"].is_object(), "{refused}");
    drop(ws);
    second.stop();
}
