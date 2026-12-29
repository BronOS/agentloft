//! A plugin's panels show up where the person switches it on (ADR 0072), against the real daemon and the real Deno: by
//! `plugin.enable`, by an install, by a bundled plugin's first approval and in a new project; never again for a panel the
//! person closed or moved, over a restart and an update; one panel, not two, for a plugin that opens its own; and
//! `plugin.panel.open`, the way back.

mod common;
mod plugins;

use std::path::{Path, PathBuf};

use common::*;
use serde_json::{Value, json};

type Owner = Ws<tokio::net::TcpStream>;

/// A plugin with two panels, `board` (left) and `side` (its manifest names no panel, and lists a tab first), and a view for
/// every other host. `aloft opens` opens `board` itself, as Vault and Team do: with the view's id as the key.
fn panels_plugin(dir: &Path, id: &str, version: &str) -> PathBuf {
    let page = |id: &str, hosts: Value| json!({"id": id, "page": "page.html", "hosts": hosts, "title": id});
    let mut board = page("board", json!(["zone", "tab"]));
    board["zone"] = json!("left");
    let manifest = json!({
        "api": 2, "id": id, "name": "Panels", "version": version, "sdk": "^1.0", "scope": "project", "main": "main.ts",
        "contributes": {
            "commands": [{"name": "opens", "summary": "Opens the board."}],
            "views": [board, page("side", json!(["tab", "zone"])), page("settings", json!(["settings"])),
                page("over", json!(["overlay"])), page("bar", json!(["slot"])), page("tab", json!(["tab"])),
                page("text", json!(["file"]))],
            "openers": [{"id": "text", "title": "Text", "view": "text", "files": [".panels"]}],
        },
    });
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(dir.join("page.html"), "<!doctype html>").unwrap();
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'

export default definePlugin({
  activate(ctx) {
    ctx.commands.register('opens', async () => {
      const view = await ctx.views.open({ view: 'board', host: 'zone', key: 'board', focus: 'none' })
      await view.setTitle('Said by the old code')
      return { stdout: 'opened' }
    })
  },
})
"#,
    )
    .unwrap();
    dir.to_path_buf()
}

const ID: &str = "dev.test.panels";

async fn ok(owner: &mut Owner, method: &str, params: Value) -> Value {
    let answer = owner.call(method, params).await;
    assert!(answer.get("result").is_some(), "{method}: {answer}");
    answer["result"].clone()
}

async fn add_project(owner: &mut Owner, folder: &Path) -> String {
    std::fs::create_dir_all(folder).unwrap();
    let added = ok(owner, "project.add", json!({"folder": folder})).await;
    added["id"].as_str().unwrap().to_string()
}

async fn enable(owner: &mut Owner, project: Option<&str>, on: bool) {
    ok(owner, "plugin.enable", json!({"plugin": ID, "project": project, "on": on})).await;
}

/// The plugin's views placed in `project`, each with its side and its placement, in the strips' order; one that is in no
/// panel says where it is.
async fn placed(owner: &mut Owner, project: &str) -> Vec<(String, String, u64)> {
    let state = ok(owner, "state.sync", json!({})).await;
    let views = state["views"].as_array().unwrap();
    let mine = views.iter().filter(|v| v["project"] == project && v["place"] != "settings");
    let layouts = state["layouts"].as_array().unwrap();
    let layout = &layouts.iter().find(|l| l["project"] == project).unwrap()["layout"];
    let mut out = Vec::new();
    for v in mine {
        let side = ["left", "right", "bottom"].into_iter().find(|side| {
            let docked = layout[side].as_array().unwrap();
            docked.iter().any(|d| d["placement"] == v["placement"])
        });
        let at = side.unwrap_or_else(|| v["place"].as_str().unwrap());
        out.push((v["view"].as_str().unwrap().to_string(), at.to_string(), v["placement"].as_u64().unwrap()));
    }
    out.sort();
    out
}

/// [`placed`], without the placements.
async fn where_they_are(owner: &mut Owner, project: &str) -> Vec<(String, String)> {
    placed(owner, project).await.into_iter().map(|(view, at, _)| (view, at)).collect()
}

fn both() -> Vec<(String, String)> {
    [("board", "left"), ("side", "right")].map(|(v, at)| (v.to_string(), at.to_string())).to_vec()
}

async fn close(owner: &mut Owner, project: &str, view: &str) {
    let all = placed(owner, project).await;
    let id = all.iter().find(|(v, ..)| v == view).unwrap_or_else(|| panic!("no {view} in {all:?}")).2;
    ok(owner, "view.close", json!({"project": project, "placement": id})).await;
}

/// Whether no backend of the plugin ever ran.
async fn never_ran(owner: &mut Owner) -> bool {
    let status = ok(owner, "plugin.status", json!({"plugin": ID})).await;
    status["hosts"].as_array().unwrap().iter().all(|h| h["state"] == "absent" && h.get("lastExit").is_none())
}

struct World {
    d: Daemon,
    owner: Owner,
    dir: PathBuf,
    one: String,
    two: String,
    folder: Folder,
}

/// Two projects and the plugin's folder, not linked yet.
async fn world(tag: &str) -> World {
    let folder = Folder::new(tag);
    let dir = panels_plugin(&folder.0.join("pl"), ID, "1.0.0");
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let one = add_project(&mut owner, &folder.0.join("one")).await;
    let two = add_project(&mut owner, &folder.0.join("two")).await;
    World { d, owner, dir, one, two, folder }
}

#[tokio::test]
async fn switching_a_plugin_on_places_its_panels() {
    let World { d, mut owner, dir, one, two, folder: _folder } = world("pan-enable").await;
    plugins::link_and_approve(&d, &dir, None).await;
    assert_eq!(where_they_are(&mut owner, &one).await, [], "installed and off");

    enable(&mut owner, Some(&one), true).await;
    assert_eq!(where_they_are(&mut owner, &one).await, both(), "its panels, and no other view");
    assert_eq!(where_they_are(&mut owner, &two).await, [], "off there");
    assert!(never_ran(&mut owner).await, "a panel nobody looks at starts nothing");

    // On again where it is on changes nothing: what the person closed stays closed.
    close(&mut owner, &one, "board").await;
    enable(&mut owner, Some(&one), true).await;
    assert_eq!(where_they_are(&mut owner, &one).await, both()[1..]);
    // Everywhere: only where it was off.
    enable(&mut owner, None, true).await;
    assert_eq!(where_they_are(&mut owner, &one).await, both()[1..]);
    assert_eq!(where_they_are(&mut owner, &two).await, both());
    // Off closes its views, and on again is the person's act.
    enable(&mut owner, Some(&one), false).await;
    assert_eq!(where_they_are(&mut owner, &one).await, []);
    enable(&mut owner, Some(&one), true).await;
    assert_eq!(where_they_are(&mut owner, &one).await, both());
}

#[tokio::test]
async fn an_install_that_turns_a_plugin_on_places_its_panels() {
    let World { d, mut owner, dir, one, two, folder: _folder } = world("pan-install").await;
    let approved = plugins::link_and_approve(&d, &dir, Some(&one)).await;
    let listed = &approved["result"]["plugin"]["panels"];
    assert_eq!(*listed, json!([{"view": "board", "title": "board"}, {"view": "side", "title": "side"}]), "{approved}");
    assert_eq!(where_they_are(&mut owner, &one).await, both());
    assert_eq!(where_they_are(&mut owner, &two).await, []);
    assert!(never_ran(&mut owner).await);

    // An update that turns it on in one more project: there alone.
    close(&mut owner, &one, "side").await;
    panels_plugin(&dir, ID, "1.0.1");
    plugins::link_and_approve(&d, &dir, Some(&two)).await;
    assert_eq!(where_they_are(&mut owner, &one).await, both()[..1]);
    assert_eq!(where_they_are(&mut owner, &two).await, both());
}

/// A bundled plugin's first approval turns it on in every project, and one that is on from the start comes on in a project
/// that is added.
#[tokio::test]
async fn a_bundled_plugin_places_its_panels_where_it_comes_on() {
    let folder = Folder::new("pan-bundled");
    let root = folder.0.join("bundled");
    panels_plugin(&root.join("agentloft.files"), "agentloft.files", "1.0.0");
    panels_plugin(&root.join("agentloft.ping"), "agentloft.ping", "1.0.0");
    // The two may not both have the command.
    let path = root.join("agentloft.ping/plugin.json");
    let text = std::fs::read_to_string(&path).unwrap().replace(r#""name":"opens""#, r#""name":"ping""#);
    std::fs::write(&path, text).unwrap();
    let d = plugins::start(&folder.0, json!({"bundledRoots": [root]}));
    let mut owner = plugins::owner(&d).await;
    let one = add_project(&mut owner, &folder.0.join("one")).await;
    assert_eq!(where_they_are(&mut owner, &one).await, both(), "of the one on from the start");
    let two = add_project(&mut owner, &folder.0.join("two")).await;

    let staged = ok(&mut owner, "plugin.stage", json!({"source": {"kind": "bundled", "id": "agentloft.ping"}})).await;
    ok(&mut owner, "plugin.approve", json!({"stage": staged["stage"]})).await;
    let twice = [&both()[..1], &both()[..1], &both()[1..], &both()[1..]].concat();
    for project in [&one, &two] {
        assert_eq!(where_they_are(&mut owner, project).await, twice, "each plugin's two");
    }
}

#[tokio::test]
async fn a_closed_or_moved_panel_stays_so_over_a_restart() {
    let World { mut d, mut owner, dir, one, two, folder } = world("pan-restart").await;
    plugins::link_and_approve(&d, &dir, Some(&one)).await;
    enable(&mut owner, Some(&two), true).await;
    close(&mut owner, &one, "board").await;
    let side = placed(&mut owner, &one).await[0].2;
    let to = json!({"kind": "dock", "where": "bottom"});
    let item = json!({"kind": "view", "placement": side});
    ok(&mut owner, "layout.move", json!({"project": one, "item": item, "to": to})).await;
    let left = placed(&mut owner, &one).await;
    assert_eq!(left, [("side".to_string(), "bottom".to_string(), side)]);

    ok(&mut owner, "plugin.restart", json!({"plugin": ID, "project": one})).await;
    assert_eq!(placed(&mut owner, &one).await, left, "after a restart of the plugin");
    d.stop();
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    assert_eq!(placed(&mut owner, &one).await, left, "after a restart of the daemon");
    assert_eq!(where_they_are(&mut owner, &two).await, both());
}

/// The new code's views start afresh, but a panel stays where the person has it, and one they closed stays closed.
#[tokio::test]
async fn an_update_leaves_the_panels_as_the_person_has_them() {
    let World { d, mut owner, dir, one, two, folder: _folder } = world("pan-update").await;
    plugins::link_and_approve(&d, &dir, Some(&one)).await;
    enable(&mut owner, Some(&two), true).await;
    let opened = plugins::run_command(&d, &one, "opens", &[]).await;
    assert!(opened.get("result").is_some(), "{opened}");
    let board = placed(&mut owner, &one).await[0].2;
    let item = json!({"kind": "view", "placement": board});
    ok(&mut owner, "layout.move", json!({"project": one, "item": item, "to": {"kind": "tab"}})).await;
    close(&mut owner, &one, "side").await;
    let (in_one, in_two) = (placed(&mut owner, &one).await, placed(&mut owner, &two).await);
    assert_eq!(in_one, [("board".to_string(), "tab".to_string(), board)]);
    let old = ok(&mut owner, "view.attach", json!({"placement": board})).await;
    assert!(old["url"].as_str().unwrap().contains("@1.0.0/"), "{old}");

    // The new version has one more panel, which nobody is told of here: its page in Settings lists it.
    panels_plugin(&dir, ID, "2.0.0");
    let path = dir.join("plugin.json");
    let mut manifest: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let more = json!({"id": "more", "page": "page.html", "hosts": ["zone"], "title": "more"});
    manifest["contributes"]["views"].as_array_mut().unwrap().push(more);
    std::fs::write(&path, manifest.to_string()).unwrap();
    let approved = plugins::link_and_approve(&d, &dir, None).await;
    assert_eq!(approved["result"]["plugin"]["version"], "2.0.0", "{approved}");
    assert_eq!(placed(&mut owner, &one).await, in_one);
    assert_eq!(placed(&mut owner, &two).await, in_two);

    // With the new code's page, and nothing of what the old code said of it.
    let new = ok(&mut owner, "view.attach", json!({"placement": board})).await;
    assert!(new["url"].as_str().unwrap().contains("@2.0.0/"), "{new}");
    let state = ok(&mut owner, "state.sync", json!({})).await;
    let view = state["views"].as_array().unwrap().iter().find(|v| v["placement"] == board).unwrap().clone();
    assert_eq!(view["title"], "board", "{view}");
}

/// Vault and Team open their panel by themselves, with the view's id as the key.
#[tokio::test]
async fn a_plugin_that_opens_its_own_panel_has_one_not_two() {
    let World { d, mut owner, dir, one, two: _two, folder: _folder } = world("pan-own").await;
    plugins::link_and_approve(&d, &dir, Some(&one)).await;
    let before = placed(&mut owner, &one).await;
    let opened = plugins::run_command(&d, &one, "opens", &[]).await;
    assert!(opened.get("result").is_some(), "{opened}");
    assert_eq!(placed(&mut owner, &one).await, before, "the same panel");
    let state = ok(&mut owner, "state.sync", json!({})).await;
    let title = |v: &Value| v["title"] == "Said by the old code" && v["placement"] == before[0].2;
    assert!(state["views"].as_array().unwrap().iter().any(title), "and the plugin's handle is on it: {state}");
}

/// What Show on the plugin's page asks: the panel comes back after it was closed, and is not placed twice.
#[tokio::test]
async fn the_owner_brings_a_closed_panel_back() {
    let World { d, mut owner, dir, one, two, folder: _folder } = world("pan-show").await;
    plugins::link_and_approve(&d, &dir, Some(&one)).await;
    let show = |project: &str, view: &str| json!({"plugin": ID, "project": project, "view": view});
    let board = placed(&mut owner, &one).await[0].2;
    let there = ok(&mut owner, "plugin.panel.open", show(&one, "board")).await;
    assert_eq!(there["placement"], board, "where it is");
    close(&mut owner, &one, "board").await;
    let back = ok(&mut owner, "plugin.panel.open", show(&one, "board")).await;
    assert_ne!(back["placement"], board);
    assert_eq!(where_they_are(&mut owner, &one).await, both());
    assert!(never_ran(&mut owner).await);
    for (project, view, code) in
        [(two.as_str(), "board", "refused"), (&one, "tab", "badParams"), (&one, "no", "badParams")]
    {
        let refused = owner.call("plugin.panel.open", show(project, view)).await;
        assert_eq!(refused["error"]["code"], code, "{view}: {refused}");
    }
    assert_eq!(where_they_are(&mut owner, &two).await, []);
}
