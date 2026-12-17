use crate::ports::CreateTab as _;
use std::path::{Path, PathBuf};

use agentloft_protocol::{ProjectId, TerminalId};
use serde_json::json;

use crate::ports::{Launch, TabState};
use crate::state::{Fake, RESTORED_SIZE, fake, owner};
use crate::terminal::fake::FakeScript;
use crate::viewers::testing::Conn;

fn project(f: &Fake, id: &str, folder: &Path) -> ProjectId {
    f.mem.seed_project(id, id, folder.to_path_buf());
    ProjectId(id.into())
}

fn tab(f: &Fake, project: &ProjectId, launch: Launch) -> TerminalId {
    f.state.records.create_tab(project, launch, None, &owner()).expect("a record").id
}

fn cat() -> Launch {
    Launch::Command { argv: vec!["cat".into()] }
}

fn status(f: &Fake, id: TerminalId) -> (u32, TabState) {
    f.state.live_status().status(id)
}

#[tokio::test]
async fn a_shell_record_spawns_fresh_in_its_folder() {
    let dir = tempfile::tempdir().unwrap();
    let f = fake(&[], FakeScript::default());
    let p = project(&f, "p", dir.path());
    let id = tab(&f, &p, Launch::Shell);
    let report = f.state.restore().await;
    assert_eq!((report.started, report.stopped, report.missing), (1, 0, 0));
    let spawns = f.log.spawns();
    assert_eq!(spawns.len(), 1);
    assert_eq!((spawns[0].argv.clone(), spawns[0].cwd.clone()), (None, dir.path().to_path_buf()), "the login shell");
    assert_eq!((spawns[0].cols, spawns[0].rows), RESTORED_SIZE);
    assert_eq!(status(&f, id), (1, TabState::Running));
}

#[tokio::test]
async fn a_command_record_is_stopped_and_never_spawned() {
    let dir = tempfile::tempdir().unwrap();
    let f = fake(&[], FakeScript::default());
    let p = project(&f, "p", dir.path());
    let id = tab(&f, &p, cat());
    let report = f.state.restore().await;
    assert_eq!((report.started, report.stopped, report.missing), (0, 1, 0));
    assert!(f.log.spawns().is_empty(), "never spawned");
    assert_eq!(status(&f, id), (1, TabState::Stopped));
    assert_eq!(f.state.model.terminal_records().len(), 1, "the tab stays");
}

#[tokio::test]
async fn a_missing_folder_is_folder_missing_not_spawned() {
    let f = fake(&[], FakeScript::default());
    let p = project(&f, "p", &PathBuf::from("/nonexistent/agentloft-restore-test"));
    let shell = tab(&f, &p, Launch::Shell);
    let command = tab(&f, &p, cat());
    let report = f.state.restore().await;
    assert_eq!((report.started, report.stopped, report.missing), (0, 0, 2));
    assert!(f.log.spawns().is_empty());
    for id in [shell, command] {
        assert_eq!(status(&f, id), (1, TabState::FolderMissing));
    }
    assert_eq!(f.state.model.terminal_records().len(), 2, "shown, not dropped");
}

#[tokio::test]
async fn a_folder_that_came_back_runs_again() {
    let parent = tempfile::tempdir().unwrap();
    let dir = parent.path().join("later");
    let f = fake(&[], FakeScript::default());
    let p = project(&f, "p", &dir);
    let id = tab(&f, &p, Launch::Shell);
    f.state.restore().await;
    assert_eq!(status(&f, id), (1, TabState::FolderMissing));
    let r = crate::router();
    let c = Conn::new(&f.state, owner(), 1);
    let again = json!({"terminal": id.0});
    assert!(c.call(&r, &f.state, "terminal.restart", again.clone()).is_err(), "still missing");
    assert_eq!(status(&f, id), (1, TabState::FolderMissing));
    std::fs::create_dir(&dir).unwrap();
    let info = c.call(&r, &f.state, "terminal.restart", again).unwrap();
    assert_eq!((info["run"].clone(), info["state"]["kind"].clone()), (json!(2), json!("running")));
    assert_eq!(f.log.spawns()[0].cwd, dir);
}

#[tokio::test]
async fn every_tab_comes_back_in_its_order() {
    let dir = tempfile::tempdir().unwrap();
    let f = fake(&[], FakeScript::default());
    let p = project(&f, "p", dir.path());
    let ids: Vec<TerminalId> = (0..10).map(|n| tab(&f, &p, if n % 3 == 0 { cat() } else { Launch::Shell })).collect();
    let report = f.state.restore().await;
    assert_eq!((report.started, report.stopped, report.missing), (6, 4, 0));
    let records: Vec<TerminalId> = f.state.model.terminal_records().iter().map(|r| r.id).collect();
    assert_eq!(records, ids, "restore writes nothing and keeps the order");
    for (n, id) in ids.iter().enumerate() {
        let want = if n % 3 == 0 { TabState::Stopped } else { TabState::Running };
        assert_eq!(status(&f, *id), (1, want));
    }
}

#[tokio::test]
async fn overlay_programs_do_not_come_back() {
    use crate::ports::{At, NewTerminal};
    let dir = tempfile::tempdir().unwrap();
    let f = fake(&[], FakeScript::default());
    let p = project(&f, "p", dir.path());
    let kept = tab(&f, &p, Launch::Shell);
    let over = NewTerminal {
        at: At::Overlay { size: None, opener: agentloft_protocol::Opener::Shell },
        ..NewTerminal::tab(&p, Launch::Shell, None, &owner())
    };
    let dropped = f.state.records.create_terminal(over).unwrap().record().expect("a new one").id;
    let report = f.state.restore().await;
    assert_eq!((report.started, report.stopped, report.missing), (1, 0, 0), "only the tab's shell starts");
    let ids: Vec<TerminalId> = f.state.model.terminal_records().iter().map(|t| t.id).collect();
    assert_eq!(ids, vec![kept], "the overlay's record is gone");
    let (_, layout) = f.state.layouts.layout(&p).unwrap();
    assert!(layout.overlays.is_empty() && crate::layout::place_of(&layout, dropped).is_none());
    assert_eq!(f.log.spawns().len(), 1);
}
