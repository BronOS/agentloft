//! The folders outside a project, over the open files; the Browser's side is in `browser_tests.rs`.

use serde_json::json;

use super::super::files::tests::{Rig, rig, rig_with_openers, why};
use super::*;
use crate::auth::front_door::Place;
use crate::ports::{FilePanes, Folders};
use crate::viewers::testing::Conn;

impl Rig {
    async fn allow(&self, c: &Conn, folder: &str, change: bool) -> Result<serde_json::Value, WireError> {
        let folder = self.base.join(folder).display().to_string();
        self.call(c, "folders.allow", json!({"project": self.p.0, "folder": folder, "change": change})).await
    }
    /// Asks to save the file as it is now.
    async fn change(&self, c: &Conn, file: &FileInfo) -> Result<FilesSaveResult, WireError> {
        let revision = self.read(c, file, None).await.unwrap().revision;
        self.save(c, file, Some(&revision)).await
    }
}

fn refused(reason: &str) -> (ErrorCode, Option<String>) {
    (ErrorCode::Refused, Some(reason.into()))
}

#[tokio::test]
async fn a_file_outside_asks_first_and_shows_after_the_yes() {
    let r = rig_with_openers();
    let (me, agent) = (r.owner(), r.agent(2));
    let (path, folder) = (r.base.join("elsewhere/secret"), r.base.join("elsewhere").display().to_string());
    let path = path.to_str().unwrap();
    for who in [&me, &agent] {
        let file = r.open(who, path).await.unwrap();
        assert_eq!((file.path.as_str(), file.asks.as_deref()), (path, Some(folder.as_str())));
        assert_eq!(file.opener, FileOpener::Card);
    }
    let file = r.d.files_of(&r.p).remove(0);
    // Nothing of it is told until then.
    assert_eq!(why(r.read(&me, &file, Some("bytes")).await.unwrap_err()), refused("asksFolder"));
    let at = json!({"file": file.id.0, "generation": file.generation});
    assert_eq!(why(r.call(&me, "files.openers", at).await.unwrap_err()), refused("asksFolder"));
    // An agent, which asked, does not answer.
    assert_eq!(r.allow(&agent, "elsewhere", false).await.unwrap_err().code, ErrorCode::Refused);

    r.allow(&me, "elsewhere", false).await.unwrap();
    let shown = r.d.file(file.id).unwrap();
    assert_eq!((shown.asks.clone(), shown.generation), (None, file.generation + 1));
    assert_ne!(shown.opener, FileOpener::Card, "with what opens such files");
    let told = r.read(&me, &shown, Some("text")).await.unwrap();
    assert_eq!(told.show_only, Some(folder.clone()));
    let token = told.bytes.unwrap().token;

    // Taken back: it asks again, and what was given out is good for nothing.
    r.call(&me, "folders.forget", json!({"project": r.p.0, "folder": folder})).await.unwrap();
    let again = r.d.file(file.id).unwrap();
    assert_eq!(again.asks, Some(folder));
    assert!(r.s.transfers.take(&token, Place::Here).is_none());
    assert_eq!(why(r.read(&me, &again, Some("text")).await.unwrap_err()), refused("asksFolder"));
}

/// The one for showing never lets a file be changed, and the one for changing is not taken for less later.
#[tokio::test]
async fn showing_and_changing_are_two_yeses() {
    let r = rig_with_openers();
    let me = r.owner();
    let path = r.base.join("elsewhere/secret").display().to_string();
    r.allow(&me, "elsewhere", false).await.unwrap();
    let file = r.kept(&me, &path).await;
    assert_eq!(why(r.change(&me, &file).await.unwrap_err()), refused("showOnly"));
    r.allow(&me, "elsewhere", true).await.unwrap();
    let same = r.d.file(file.id).unwrap();
    assert_eq!(same, file, "what is typed in it stays");
    assert_eq!(r.read(&me, &same, None).await.unwrap().show_only, None);
    r.change(&me, &same).await.unwrap();
    r.allow(&me, "elsewhere", false).await.unwrap();
    r.change(&me, &same).await.unwrap();
    let list = r.call(&me, "folders.allowed", json!({"project": r.p.0})).await.unwrap();
    assert_eq!(list["folders"], json!([{"folder": r.base.join("elsewhere").to_str(), "change": true}]));
}

/// A window's approval is for the very yes the system's dialog named.
#[tokio::test]
async fn a_yes_to_showing_is_none_to_changing() {
    let r = rig();
    let shell = Conn::new(&r.s, crate::access::Identity::LocalShell, 8);
    let mut window = Conn::new(&r.s, crate::state::owner(), 9);
    window.caller = window.caller.by_ticket();
    let folder = r.base.join("elsewhere").display().to_string();
    let approval = async |change: bool| {
        let what = json!({"kind": "folder", "project": r.p.0, "folder": folder, "change": change});
        r.call(&shell, "access.approve", json!({"what": what})).await.unwrap()["approval"].clone()
    };
    let allow = async |change: bool, approval: serde_json::Value| {
        let params = json!({"project": r.p.0, "folder": folder, "change": change, "approval": approval});
        r.call(&window, "folders.allow", params).await.map_err(|e| e.code)
    };
    assert_eq!(allow(true, approval(false).await).await, Err(ErrorCode::Refused));
    assert!(r.d.folders_of(&r.p).is_empty());
    assert!(allow(false, approval(false).await).await.is_ok());
    assert!(allow(true, approval(true).await).await.is_ok());
}
