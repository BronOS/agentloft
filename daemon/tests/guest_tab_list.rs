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

/// What a guest's projection of a tab drops (its frame, the title its program set) changes nothing it sees, so a
/// change to it alone sends the guest nothing: an identical `terminal.changed` would tell it the moment of a change it
/// cannot see.
#[tokio::test]
async fn a_change_a_guest_cannot_see_on_its_tab_is_silent() {
    let folder = Folder::new("guest-same");
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let go = folder.0.join("go");
    // The program sets its title when the test says so, after the guest is in.
    let script = format!(
        "while [ ! -e {go} ]; do sleep 0.05; done; printf '\\033]0;Program title\\007'; exec sleep 30",
        go = go.display()
    );
    let launch = json!({"kind": "command", "argv": ["sh", "-c", script]});
    let open = json!({"project": project, "launch": launch, "cols": 80, "rows": 24});
    let main = owner.call("terminal.open", open).await["result"]["terminal"].clone();
    let invite = json!({"project": project, "name": "All", "scope": "all", "tabs": [], "expires": "hour"});
    let invite = owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let mut guest = tcp(&d).await;
    assert_eq!(guest.hello(&credential(&redeem(&d, "invite", &secret(&link)).await)).await["type"], "welcome");
    within(&mut guest, Duration::from_millis(200)).await;

    std::fs::write(&go, "").unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let seen = owner.call("state.sync", json!({})).await;
        let tabs = seen["result"]["tabs"].as_array().unwrap().clone();
        if tabs.iter().any(|t| t["terminal"] == main && t["title"] == "Program title") {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "the program sets its title: {tabs:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let framed = owner.call("frame.set", json!({"terminal": main, "title": "Working"})).await;
    assert!(framed["result"].is_object(), "{framed}");
    let got = within(&mut guest, Duration::from_millis(800)).await;
    assert!(got.is_empty(), "a program title and a frame reached the guest: {got:?}");

    // Positive control: what it sees changing is still sent.
    owner.call("terminal.rename", json!({"terminal": main, "title": "Renamed"})).await;
    let got = within(&mut guest, Duration::from_millis(1000)).await;
    assert!(got.iter().any(|e| e["topic"] == "terminal.changed"), "a rename: {got:?}");
}

/// A tab's name a guest got in a `layout.changed` counts as told: renaming it back is sent. (The tab was docked,
/// renamed and moved back, so the guest saw the new name only in the list, never in a `terminal.changed`.)
#[tokio::test]
async fn a_name_told_in_a_list_is_corrected_when_it_changes_back() {
    let folder = Folder::new("guest-back");
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let open = json!({"project": project, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    let t = owner.call("terminal.open", open.clone()).await["result"]["terminal"].clone();
    owner.call("terminal.open", open).await;
    let invite = json!({"project": project, "name": "All", "scope": "all", "tabs": [], "expires": "hour"});
    let invite = owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let mut guest = tcp(&d).await;
    assert_eq!(guest.hello(&credential(&redeem(&d, "invite", &secret(&link)).await)).await["type"], "welcome");
    within(&mut guest, Duration::from_millis(200)).await;
    let rename = |title: &str| json!({"terminal": t, "title": title});
    let place = |to: Value| json!({"project": project, "item": {"kind": "terminal", "terminal": t}, "to": to});

    owner.call("terminal.rename", rename("Alpha")).await;
    within(&mut guest, Duration::from_millis(500)).await;
    assert!(owner.call("layout.move", place(json!({"kind": "dock", "where": "bottom"}))).await["result"].is_object());
    owner.call("terminal.rename", rename("Beta")).await;
    assert!(owner.call("layout.move", place(json!({"kind": "tab"}))).await["result"].is_object());
    let back = within(&mut guest, Duration::from_millis(500)).await;
    assert!(back.iter().any(|e| e["topic"] == "layout.changed" && e.to_string().contains("Beta")), "{back:?}");

    owner.call("terminal.rename", rename("Alpha")).await;
    let got = within(&mut guest, Duration::from_millis(1000)).await;
    let told = got.iter().any(|e| e["topic"] == "terminal.changed" && e["data"]["title"] == "Alpha");
    assert!(told, "the guest still shows Beta: {got:?}");
}
