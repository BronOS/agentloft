use serde_json::{Value, json};

use super::*;
use crate::handlers::files::tests::{Rig, rig_on};
use crate::terminal::fake::{FakeBackend, FakeLog, FakeScript};
use crate::viewers::testing::Conn;

/// A project with a shell in terminal 1, and what is written to its program.
async fn dropping() -> (Rig, Conn, Arc<FakeLog>) {
    let backend = FakeBackend::new(FakeScript::default());
    let log = backend.log.clone();
    let r = rig_on(backend, |_, _, _| {});
    r.s.transfers.drops.at(r.base.join("drops"));
    let me = r.owner();
    let open = json!({"project": r.p.0, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    assert_eq!(r.call(&me, "terminal.open", open).await.unwrap()["terminal"], 1);
    r.call(&me, "terminal.attach", json!({"terminal": 1, "cols": 80, "rows": 24})).await.unwrap();
    (r, me, log)
}

/// Drops `names` on terminal 1 and sends them whole.
async fn drop_all(r: &Rig, me: &Conn, names: &[&str]) -> (Value, Vec<String>) {
    let files: Vec<Value> = names.iter().map(|n| json!({"path": n, "size": 1})).collect();
    let begun = r.call(me, "terminal.drop", json!({"terminal": 1, "files": files})).await.unwrap();
    let mut paths = Vec::new();
    for n in 0..names.len() {
        let of = json!({"upload": begun["upload"], "file": n});
        let token = r.call(me, "files.uploadFile", of).await.unwrap()["token"].as_str().unwrap().to_string();
        let held = r.s.transfers.uploads.held(&token, crate::auth::front_door::Place::Here).unwrap();
        paths.push(r.s.transfers.uploads.piece(&held, 0, b"x").unwrap().path.unwrap());
    }
    (begun["upload"].clone(), paths)
}

async fn type_it(r: &Rig, me: &Conn, upload: &Value, clicked: bool) -> Result<bool, WireError> {
    let params = json!({"terminal": 1, "upload": upload, "clicked": clicked});
    r.call(me, "terminal.typeDrop", params).await.map(|got| got["typed"] == true)
}

/// Until the program got `want` last; the writes go through a queue.
async fn got(log: &FakeLog, want: &str) {
    for _ in 0..300 {
        if String::from_utf8_lossy(&log.writes()).ends_with(want) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("{want:?} is not at the end of {:?}", String::from_utf8_lossy(&log.writes()));
}

#[tokio::test]
async fn dropped_files_go_to_a_private_folder_and_their_paths_are_typed_without_an_enter() {
    let (r, me, log) = dropping().await;
    let (upload, paths) = drop_all(&r, &me, &["a.png", "it's $(x).txt"]).await;
    let folder = std::path::Path::new(&paths[0]).parent().unwrap();
    assert_eq!(folder.parent().unwrap(), r.base.join("drops"));
    assert!(!r.base.join("project/a.png").exists());
    use std::os::unix::fs::PermissionsExt as _;
    for (at, mode) in [(folder, 0o700), (std::path::Path::new(&paths[1]), 0o600)] {
        assert_eq!(at.metadata().unwrap().permissions().mode() & 0o777, mode);
    }
    assert!(type_it(&r, &me, &upload, false).await.unwrap());
    let text = format!("{} '{}' ", paths[0], paths[1].replace('\'', r"'\''"));
    got(&log, &text).await;
    // Ended by the window: what came stays for its week.
    let ended = r.call(&me, "files.endUpload", json!({"upload": upload})).await.unwrap();
    assert_eq!(ended["files"], json!([{"file": 0, "path": paths[0]}, {"file": 1, "path": paths[1]}]));
    assert!(folder.join("a.png").exists());
    assert!(type_it(&r, &me, &upload, true).await.is_err());
}

/// A drop that is given up, or that is not whole when it ends, leaves nothing: nobody was told where its files are. One
/// that is whole stays, also when the window goes away before its path was typed.
#[tokio::test]
async fn a_drop_stays_whole_or_not_at_all() {
    let (r, _me, _log) = dropping().await;
    let left = || std::fs::read_dir(r.base.join("drops")).unwrap().count();
    for whole in [false, true] {
        for how in ["ended", "discarded", "disconnected"] {
            let me = Conn::new(&r.s, crate::state::owner(), 7);
            let (upload, paths) = drop_all(&r, &me, &["a", "b"][..if whole { 2 } else { 1 }]).await;
            let (upload, at) = if whole {
                (upload, paths[0].clone())
            } else {
                r.call(&me, "files.endUpload", json!({"upload": upload, "discard": true})).await.unwrap();
                // Two files, and only one is up.
                let files = json!([{"path": "a", "size": 1}, {"path": "b", "size": 2}]);
                let begun = r.call(&me, "terminal.drop", json!({"terminal": 1, "files": files})).await.unwrap();
                let mut at = String::new();
                for (n, bytes) in [(0, b"x"), (1, b"y")] {
                    let of = json!({"upload": begun["upload"], "file": n});
                    let got = r.call(&me, "files.uploadFile", of).await.unwrap();
                    let token = got["token"].as_str().unwrap();
                    let held = r.s.transfers.uploads.held(token, crate::auth::front_door::Place::Here).unwrap();
                    at = r.s.transfers.uploads.piece(&held, 0, bytes).unwrap().path.unwrap_or(at);
                }
                assert!(!type_it(&r, &me, &begun["upload"], true).await.unwrap(), "never a part of them");
                (begun["upload"].clone(), at)
            };
            assert!(std::path::Path::new(&at).exists());
            let stays = whole && how != "discarded";
            let end = |discard: bool| json!({"upload": upload, "discard": discard});
            match how {
                "disconnected" => r.s.transfers.disconnected(me.caller.connection),
                _ => {
                    let ended = r.call(&me, "files.endUpload", end(how == "discarded")).await.unwrap();
                    assert_eq!(ended["files"].as_array().unwrap().len(), if stays { 2 } else { 0 });
                }
            }
            for _ in 0..300 {
                if r.s.transfers.uploads.count() == 0 && left() == usize::from(stays) {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            assert_eq!((left(), std::path::Path::new(&at).exists()), (usize::from(stays), stays), "{whole} {how}");
            for entry in std::fs::read_dir(r.base.join("drops")).unwrap() {
                std::fs::remove_dir_all(entry.unwrap().path()).unwrap();
            }
        }
    }
}

/// The button waits for as long as the person takes, not the minute of a piece.
#[tokio::test(start_paused = true)]
async fn a_whole_drop_waits_for_the_person() {
    let (r, me, _log) = dropping().await;
    let (upload, _) = drop_all(&r, &me, &["a"]).await;
    tokio::time::sleep(crate::transfers::upload::IDLE * 60).await;
    assert!(type_it(&r, &me, &upload, true).await.unwrap());
}

#[tokio::test]
async fn what_was_typed_since_the_drop_leaves_it_to_the_person() {
    let (r, me, log) = dropping().await;
    // Typed before the drop is the word the path goes after.
    r.call(&me, "terminal.input", json!({"terminal": 1, "data": "cat "})).await.unwrap();
    let (first, paths) = drop_all(&r, &me, &["a"]).await;
    assert!(type_it(&r, &me, &first, false).await.unwrap());
    got(&log, &format!("cat {} ", paths[0])).await;

    let (upload, paths) = drop_all(&r, &me, &["b"]).await;
    r.call(&me, "terminal.input", json!({"terminal": 1, "data": "rm "})).await.unwrap();
    assert!(!type_it(&r, &me, &upload, false).await.unwrap());
    got(&log, "rm ").await;
    assert!(type_it(&r, &me, &upload, true).await.unwrap(), "the button types it");
    got(&log, &format!("rm {} ", paths[0])).await;
}

/// The answer was lost, and it is asked again: the paths are there already.
#[tokio::test]
async fn the_paths_of_a_drop_are_typed_once() {
    let (r, me, log) = dropping().await;
    for first in [false, true] {
        let (upload, paths) = drop_all(&r, &me, &["a"]).await;
        assert!(type_it(&r, &me, &upload, first).await.unwrap());
        for clicked in [false, true] {
            assert!(type_it(&r, &me, &upload, clicked).await.unwrap(), "it is typed");
        }
        r.call(&me, "terminal.input", json!({"terminal": 1, "data": "#"})).await.unwrap();
        got(&log, &format!("{} #", paths[0])).await;
        assert_eq!(String::from_utf8_lossy(&log.writes()).matches(&paths[0]).count(), 1);
    }
}

#[tokio::test]
async fn a_drop_belongs_to_its_window_and_its_terminal() {
    let (r, me, _log) = dropping().await;
    let other = Conn::new(&r.s, crate::state::owner(), 2);
    let (upload, _) = drop_all(&r, &me, &["a"]).await;
    assert!(type_it(&r, &other, &upload, true).await.is_err());
    let open = json!({"project": r.p.0, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    r.call(&me, "terminal.open", open).await.unwrap();
    let elsewhere = json!({"terminal": 2, "upload": upload, "clicked": true});
    assert_eq!(r.call(&me, "terminal.typeDrop", elsewhere).await.unwrap_err().code, ErrorCode::BadParams);
    // An upload into the project is no drop.
    let files = json!([{"path": "n", "size": 1}]);
    let begun = r.call(&me, "files.upload", json!({"project": r.p.0, "folder": "", "files": files})).await.unwrap();
    assert!(type_it(&r, &me, &begun["upload"], true).await.is_err());
    // No file came: nothing to type, asked or not.
    let begun = r.call(&me, "terminal.drop", json!({"terminal": 1, "files": files})).await.unwrap();
    assert!(!type_it(&r, &me, &begun["upload"], true).await.unwrap());
    // The program ended: the files are where they are, and nothing is typed anywhere.
    r.call(&me, "terminal.close", json!({"terminal": 1})).await.unwrap();
    assert!(type_it(&r, &me, &upload, true).await.is_err());
}

impl Rig {
    /// A pane that shows `edit`'s view.
    fn view(&self) -> PlacementId {
        use crate::plugins::ports::PluginRecords as _;
        use crate::plugins::record::test_record;
        use crate::plugins::views::Spot;
        use crate::ports::{NewPlacement, Opened, Placements as _};
        use agentloft_protocol::PluginScope;
        let row = "INSERT OR IGNORE INTO plugins (id, version, source_json, first_source, manifest_json, manifest_hash,
                       grants_json, state)
                   VALUES ('edit', '1.0.0', '{}', '{}', '{}', 'h', '{}', 'ok')";
        self.d.plugin_store().write(|tx| tx.execute(row, [])).unwrap();
        if self.d.plugin(&PluginId("edit".into())).is_none() {
            let on = [self.p.0.as_str()];
            self.d.set_plugin(Arc::new(test_record("edit", PluginScope::App, &on, Default::default())));
        }
        let new = NewPlacement {
            project: self.p.clone(),
            plugin: PluginId("edit".into()),
            view: "v".into(),
            key: None,
            params: None,
            title: None,
            hosts: vec![ViewHost::Tab],
            spot: Spot::Tab,
            overlay: None,
            send_to: None,
        };
        match self.d.open_placement(new).unwrap() {
            Opened::New(id) | Opened::Existing(id) => id,
        }
    }
}

#[tokio::test]
async fn a_page_uploads_only_while_its_plugin_may_write() {
    use crate::handlers::files::tests::rig_with_clickers;
    use crate::ports::Placements as _;
    for (reach, may) in [(None, false), (Some(false), false), (Some(true), true)] {
        let r = rig_with_clickers(&[], reach);
        let me = r.owner();
        let view = r.view();
        let files = json!([{"path": "n.md", "size": 1}, {"path": ".vscode/tasks.json", "size": 1}]);
        let ask = |view: u32| json!({"project": r.p.0, "folder": "", "files": files, "view": view});
        assert!(r.call(&me, "files.upload", ask(404)).await.is_err());
        let begun = match r.call(&me, "files.upload", ask(view.0)).await {
            Ok(begun) => begun,
            Err(e) => {
                assert_eq!((e.code, e.reason.as_deref(), may), (ErrorCode::Refused, Some("notAllowed"), false));
                continue;
            }
        };
        assert!(may);
        let refused = begun["refused"].as_array().unwrap();
        assert!(refused.len() == 1 && refused[0]["file"] == 1, "what a tool would run is not for a plugin of others");
        let of = json!({"upload": begun["upload"], "file": 0});
        let token = r.call(&me, "files.uploadFile", of.clone()).await.unwrap()["token"].as_str().unwrap().to_string();
        let held = r.s.transfers.uploads.held(&token, crate::auth::front_door::Place::Here).unwrap();
        // The pane is closed between two pieces.
        r.d.close_placement(view).unwrap();
        assert!(r.s.transfers.uploads.piece(&held, 0, b"x").is_err());
        assert!(r.call(&me, "files.uploadFile", of).await.is_err());
        assert!(!r.base.join("project/n.md").exists());
    }
}
