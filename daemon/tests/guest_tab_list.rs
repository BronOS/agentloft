//! A guest that never calls `state.sync` learns nothing from a change outside its view: its tab list as of `hello`
//! counts as sent, so an unchanged restatement is never sent to it.

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};

/// Frames that arrive within `wait`.
async fn within<S>(ws: &mut Ws<S>, wait: Duration) -> Vec<Value>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut got = Vec::new();
    let _ = tokio::time::timeout(wait, async {
        while let Some(v) = ws.next_text().await {
            got.push(v);
        }
    })
    .await;
    got
}

#[tokio::test]
async fn a_guest_that_never_syncs_is_not_told_of_a_tab_outside_its_view() {
    let folder = Folder::new("guest-tabs");
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let open = json!({"project": project, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    let mine = owner.call("terminal.open", open.clone()).await;
    let mine = mine["result"]["terminal"].clone();
    let invite = json!({"project": project, "name": "One tab", "scope": "only", "tabs": [mine], "expires": "hour"});
    let invite = owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let credential = credential(&redeem(&d, "invite", &secret(&link)).await);

    let mut guest = tcp(&d).await;
    assert_eq!(guest.hello(&credential).await["type"], "welcome");
    within(&mut guest, Duration::from_millis(200)).await;

    owner.call("terminal.open", open).await;
    let got = within(&mut guest, Duration::from_millis(500)).await;
    let lists: Vec<&Value> = got.iter().filter(|v| v["topic"] == "layout.changed").collect();
    assert!(lists.is_empty(), "a tab outside its view opened, and it was told: {lists:?}");

    // Positive control: its own tab closing changes its list, and that is sent.
    owner.call("terminal.close", json!({"terminal": mine})).await;
    let got = within(&mut guest, Duration::from_millis(1000)).await;
    assert!(got.iter().any(|v| v["topic"] == "layout.changed"), "its own tab closed: {got:?}");
}

/// A terminal in a panel is not the guest's to see: renaming it or moving it between panels sends a guest of scope
/// `all` nothing. Renaming a tab of the main area does reach it.
#[tokio::test]
async fn a_change_in_a_panel_is_silent_for_a_guest() {
    let folder = Folder::new("guest-panel");
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let open = json!({"project": project, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    let main = owner.call("terminal.open", open.clone()).await["result"]["terminal"].clone();
    let panel = owner.call("terminal.open", open).await["result"]["terminal"].clone();
    let dock = |zone: &str| json!({"project": project, "item": {"kind": "terminal", "terminal": panel}, "to": {"kind": "dock", "where": zone}});
    assert!(owner.call("layout.move", dock("bottom")).await["result"].is_object());
    let invite = json!({"project": project, "name": "All", "scope": "all", "tabs": [], "expires": "hour"});
    let invite = owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let mut guest = tcp(&d).await;
    assert_eq!(guest.hello(&credential(&redeem(&d, "invite", &secret(&link)).await)).await["type"], "welcome");
    within(&mut guest, Duration::from_millis(200)).await;

    owner.call("terminal.rename", json!({"terminal": panel, "title": "Hidden name"})).await;
    assert!(owner.call("layout.move", dock("right")).await["result"].is_object());
    let got = within(&mut guest, Duration::from_millis(500)).await;
    assert!(got.is_empty(), "a change in a panel reached the guest: {got:?}");
    assert!(!guest.seen.iter().any(|f| f.contains("Hidden name")));

    // Positive control: a tab of the main area renamed is sent.
    owner.call("terminal.rename", json!({"terminal": main, "title": "Shared"})).await;
    let got = within(&mut guest, Duration::from_millis(1000)).await;
    assert!(!got.is_empty(), "a main tab renamed: nothing sent");
}

/// A change a guest is told of (a main tab renamed) is not told again by the next change it cannot see (a panel
/// rearranged): one event, not two, so the hidden change's moment does not reach it.
#[tokio::test]
async fn a_hidden_change_after_a_visible_one_is_silent() {
    let folder = Folder::new("guest-amend");
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let open = json!({"project": project, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    let main = owner.call("terminal.open", open.clone()).await["result"]["terminal"].clone();
    let panel = owner.call("terminal.open", open).await["result"]["terminal"].clone();
    let dock = |zone: &str| json!({"project": project, "item": {"kind": "terminal", "terminal": panel}, "to": {"kind": "dock", "where": zone}});
    assert!(owner.call("layout.move", dock("bottom")).await["result"].is_object());
    let invite = json!({"project": project, "name": "All", "scope": "all", "tabs": [], "expires": "hour"});
    let invite = owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let mut guest = tcp(&d).await;
    assert_eq!(guest.hello(&credential(&redeem(&d, "invite", &secret(&link)).await)).await["type"], "welcome");
    within(&mut guest, Duration::from_millis(200)).await;

    owner.call("terminal.rename", json!({"terminal": main, "title": "Shared"})).await;
    let told = within(&mut guest, Duration::from_millis(500)).await;
    assert_eq!(told.iter().map(|e| e["topic"].clone()).collect::<Vec<_>>(), [json!("terminal.changed")], "{told:?}");
    assert!(owner.call("layout.move", dock("right")).await["result"].is_object());
    let got = within(&mut guest, Duration::from_millis(500)).await;
    assert!(got.is_empty(), "a panel rearranged after a rename reached the guest: {got:?}");
}
