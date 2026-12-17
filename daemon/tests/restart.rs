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

/// An agent's tab keeps the command line it was opened with: "Run again" repeats it as stored, even when the agent
/// table no longer lists its model (the stored argv is edited here to one it never listed).
#[tokio::test]
async fn run_again_repeats_the_argv() {
    use std::os::unix::fs::PermissionsExt;

    let dir = Folder::new("run-again-argv");
    // A fake `claude`, first on the daemon's PATH: it writes its arguments down and waits.
    let bin = dir.0.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let fake = bin.join("claude");
    std::fs::write(&fake, "#!/bin/sh\necho \"$*\" >> \"$HOME/claude-args\"\nexec sleep 300\n").unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = std::ffi::OsString::from(format!("{}:/usr/bin:/bin", bin.display()));
    let args = dir.0.join("claude-args");
    let ran = |n: usize| {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            let lines: Vec<String> =
                std::fs::read_to_string(&args).unwrap_or_default().lines().map(str::to_string).collect();
            if lines.len() >= n {
                return lines;
            }
            assert!(std::time::Instant::now() < deadline, "the fake claude ran {} times, not {n}", lines.len());
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    };

    let first = Daemon::start_with(&dir.0, &[("PATH", &path)]);
    let mut ws = connect(&first).await;
    let p = project(&ws.call("project.add", json!({"folder": dir.0})).await);
    let launch = json!({"kind": "agent", "agent": "claude", "model": "opus", "effort": "high"});
    let id = opened(&ws.call("terminal.open", json!({"project": p, "launch": launch, "cols": 80, "rows": 24})).await);
    assert_eq!(ran(1), ["--model opus --effort high"]);
    let tab = tabs(&first).await.into_iter().find(|t| t["terminal"] == id).unwrap();
    assert_eq!(tab["argv"], json!(["claude", "--model", "opus", "--effort", "high"]));
    assert_eq!((tab["title"].clone(), tab["agent"].clone()), (json!("Claude"), json!("claude")));
    let unlisted = ws.call("terminal.open", json!({"project": p, "launch": {"kind": "agent", "agent": "claude", "model": "gpt-4"}, "cols": 80, "rows": 24})).await;
    assert_eq!(unlisted["error"]["code"], "failed", "a choice not in the table: {unlisted}");
    drop(ws);
    drop(first); // SIGKILL

    // The table moved on: the stored model is one it does not list.
    let db = rusqlite::Connection::open(dir.0.join("data/agentloft.db")).unwrap();
    let stored = json!(["claude", "--model", "retired-model", "--effort", "high"]).to_string();
    let changed =
        db.execute("UPDATE terminals SET argv_json = ?1 WHERE id = ?2", rusqlite::params![stored, id]).unwrap();
    assert_eq!(changed, 1);
    drop(db);

    let mut second = Daemon::start_with(&dir.0, &[("PATH", &path)]);
    let mut ws = connect(&second).await;
    let again = ws.call("terminal.restart", json!({"terminal": id})).await;
    assert_eq!(again["result"]["state"]["kind"], "running", "{again}");
    assert_eq!(ran(2)[1], "--model retired-model --effort high", "as stored, never rebuilt");
    drop(ws);
    second.stop();
}
