//! Agent tabs across a daemon restart, on the real daemon: the record an older daemon left, resumes, and what stays
//! stopped.

mod common;

use serde_json::{Value, json};

use common::{Daemon, Folder};

async fn tabs(d: &Daemon) -> Vec<Value> {
    let mut ws = common::tcp(d).await;
    ws.hello(&d.token).await;
    let state = ws.call("state.sync", json!({})).await;
    state["result"]["tabs"].as_array().unwrap_or_else(|| panic!("state.sync: {state}")).clone()
}

/// A store at schema 7, as the daemon before agents were plugins wrote it.
const BEFORE_AGENTS: &[&str] = &[
    include_str!("../migrations/0001_init.sql"),
    include_str!("../migrations/0002_created_by.sql"),
    include_str!("../migrations/0003_layouts.sql"),
    include_str!("../migrations/0004_this_computer.sql"),
    include_str!("../migrations/0005_plugins.sql"),
    include_str!("../migrations/0006_view_overlay.sql"),
    include_str!("../migrations/0007_terminal_cwd.sql"),
];

/// A tab an older daemon opened as an agent kept the command line it built from its own table. It comes back an
/// agent's tab, stopped, with no adapter, and that command line is gone from the store: nothing runs it again.
#[tokio::test]
async fn an_old_agent_row_comes_back_stopped() {
    use std::os::unix::fs::PermissionsExt;

    let dir = Folder::new("old-agent-row");
    let data = dir.0.join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700)).unwrap();
    let work = dir.0.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let db = data.join("agentloft.db");
    {
        let c = rusqlite::Connection::open(&db).unwrap();
        for sql in BEFORE_AGENTS {
            c.execute_batch(sql).unwrap();
        }
        c.pragma_update(None, "user_version", 7).unwrap();
        c.execute(
            "INSERT INTO projects (id, name, folder, color, open, position, created_at)
             VALUES ('p_old', 'old', ?1, 'blue', 1, 0, 1)",
            [work.to_str().unwrap()],
        )
        .unwrap();
        let layout = json!({"v": 1, "layout": {"main": [{"kind": "pane", "terminal": 1}], "left": [], "right": [],
            "bottom": [], "overlays": []}});
        c.execute("INSERT INTO layouts (project_id, doc_json) VALUES ('p_old', ?1)", [layout.to_string()]).unwrap();
        c.execute(
            "INSERT INTO terminals (id, project_id, kind, argv_json, opened_by, created_at, agent)
             VALUES (1, 'p_old', 'command', ?1, '{\"kind\":\"localShell\"}', 1, 'claude')",
            [json!(["claude", "--model", "opus"]).to_string()],
        )
        .unwrap();
        c.execute("UPDATE meta SET value = '2' WHERE key = 'next_terminal_id'", []).unwrap();
    }

    let mut daemon = Daemon::start(&dir.0);
    let all = tabs(&daemon).await;
    let tab = all.iter().find(|t| t["terminal"] == 1).unwrap_or_else(|| panic!("the old tab is back: {all:?}"));
    assert_eq!(tab["kind"], "agent", "{tab}");
    assert_eq!(tab["state"]["kind"], "stopped", "{tab}");
    assert_eq!(tab["argv"], Value::Null, "{tab}");
    assert_eq!((tab["agent"]["agent"].clone(), tab["agent"]["why"].clone()), (json!("claude"), json!("noAdapter")));
    daemon.stop();

    let c = rusqlite::Connection::open(&db).unwrap();
    let (kind, argv): (String, Option<String>) =
        c.query_row("SELECT kind, argv_json FROM terminals WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!((kind.as_str(), argv), ("agent", None), "the older daemon's command line is gone");
    let (adapter, session, origin): (Option<String>, Option<String>, String) = c
        .query_row("SELECT adapter, session, origin_json FROM agents WHERE terminal_id = 1", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .unwrap();
    assert_eq!((adapter, session), (None, None), "no adapter claimed it, and it has no session to resume");
    assert_eq!(serde_json::from_str::<Value>(&origin).unwrap(), json!({"kind": "owner"}), "the local shell opened it");
    assert!(data.join("agentloft.db.bak-v7").is_file(), "the store backed itself up first");
}
