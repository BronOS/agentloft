//! A bundled plugin against a real daemon: found in the bundled root the test knob names, approved on first use, and
//! its backend runs from the bundled folder itself (nothing is copied into `packages/`).

mod common;
mod plugins;

use common::*;
use serde_json::json;

/// A bundled plugin whose one command answers from its backend.
fn bundled_plugin(root: &std::path::Path) -> std::path::PathBuf {
    let dir = root.join("agentloft.ping");
    std::fs::create_dir_all(&dir).unwrap();
    let manifest = json!({
        "api": 2, "id": "agentloft.ping", "name": "Ping", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
        "main": "main.ts",
        "contributes": {"commands": [{"name": "ping", "summary": "Answers from the backend."}]},
    });
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'

export default definePlugin({
  activate(ctx) {
    ctx.commands.register('ping', () => ({ stdout: 'pong from the bundled backend' }))
  },
})
"#,
    )
    .unwrap();
    dir
}

#[tokio::test]
async fn a_bundled_plugin_s_backend_starts() {
    let folder = Folder::new("bundled-starts");
    let root = folder.0.join("bundled");
    bundled_plugin(&root);
    let d = plugins::start(&folder.0, json!({"bundledRoots": [root]}));
    let work = folder.0.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": work})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();

    let waiting = owner.call("plugin.bundled", json!({})).await;
    assert_eq!(waiting["result"]["plugins"][0]["id"], "agentloft.ping", "{waiting}");
    let staged = owner.call("plugin.stage", json!({"source": {"kind": "bundled", "id": "agentloft.ping"}})).await;
    let stage = staged["result"]["stage"].clone();
    assert!(stage.is_string(), "{staged}");
    let approved = owner.call("plugin.approve", json!({"stage": stage, "enableIn": project})).await;
    assert!(approved.get("result").is_some(), "{approved}");

    let answer = plugins::run_command(&d, &project, "ping", &[]).await;
    let Some(stdout) = answer["result"]["stdout"].as_str() else {
        let log = plugins::plugin_log(&d, "agentloft.ping").await.join("\n");
        panic!("ping: {answer}\n-- the plugin's log:\n{log}");
    };
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(stdout).unwrap();
    assert_eq!(String::from_utf8(bytes).unwrap(), "pong from the bundled backend");
    assert!(!d.data.join("plugins/packages/agentloft.ping").exists(), "run from its own folder, never copied");
}

/// A copy of the plugins agentloft ships, as the knob's root: `editor` comes on from the start, `reply` waits.
fn shipped(into: &std::path::Path) -> serde_json::Value {
    let bundled = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled").canonicalize().unwrap();
    std::fs::create_dir_all(into).unwrap();
    for name in ["agentloft.editor", "agentloft.reply"] {
        let copied = std::process::Command::new("cp").arg("-R").args([&bundled.join(name), &into.join(name)]).status();
        assert!(copied.unwrap().success());
    }
    json!({"bundledRoots": [into]})
}

async fn add_project(owner: &mut Ws<tokio::net::TcpStream>, folder: &std::path::Path) -> String {
    std::fs::create_dir_all(folder).unwrap();
    std::fs::write(folder.join("a.txt"), "text\n").unwrap();
    std::fs::write(folder.join("b.png"), [0x89, b'P', b'N', b'G', 0, 0]).unwrap();
    let added = owner.call("project.add", json!({ "folder": folder })).await;
    added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string()
}

/// The plugin and the opener a file of `project` opens with; `card` for core itself.
async fn opener_of(owner: &mut Ws<tokio::net::TcpStream>, project: &str, path: &str) -> String {
    let opened = owner.call("files.open", json!({"project": project, "path": path, "keep": true})).await;
    let file = &opened["result"]["file"];
    let by = &file["opener"];
    let words = match by["kind"].as_str() {
        Some("plugin") => format!("{} {}", by["plugin"].as_str().unwrap(), by["opener"].as_str().unwrap()),
        _ => by["kind"].as_str().unwrap_or_else(|| panic!("{opened}")).to_string(),
    };
    owner.call("files.close", json!({"file": file["id"], "generation": file["generation"]})).await;
    words
}

/// ADR 0059: the editor is there with nothing approved, in every project, until turned off; every other bundled plugin
/// still waits.
#[tokio::test]
async fn the_editor_is_on_from_the_start() {
    let folder = Folder::new("from-start");
    let knobs = shipped(&folder.0.join("bundled"));
    let mut d = plugins::start(&folder.0, knobs.clone());
    let mut owner = plugins::owner(&d).await;
    let first = add_project(&mut owner, &folder.0.join("one")).await;
    assert_eq!(opener_of(&mut owner, &first, "a.txt").await, "agentloft.editor editor");
    assert_eq!(opener_of(&mut owner, &first, "b.png").await, "agentloft.editor picture");
    let waiting = owner.call("plugin.bundled", json!({})).await;
    let waiting: Vec<_> = waiting["result"]["plugins"].as_array().unwrap().iter().map(|p| p["id"].clone()).collect();
    assert_eq!(waiting, [json!("agentloft.reply")]);

    // Off in one project: a new one still gets it.
    let off = json!({"plugin": "agentloft.editor", "project": first, "on": false});
    owner.call("plugin.enable", off).await;
    assert_eq!(opener_of(&mut owner, &first, "a.txt").await, "card", "core's own text");
    let second = add_project(&mut owner, &folder.0.join("two")).await;
    assert_eq!(opener_of(&mut owner, &second, "a.txt").await, "agentloft.editor editor");
    // Adding a folder that is a project already changes nothing.
    assert_eq!(add_project(&mut owner, &folder.0.join("one")).await, first);
    assert_eq!(opener_of(&mut owner, &first, "a.txt").await, "card");

    // Off everywhere: also after a restart, and in a project added later.
    owner.call("plugin.enable", json!({"plugin": "agentloft.editor", "project": null, "on": false})).await;
    d.stop();
    let d = plugins::start(&folder.0, knobs);
    let mut owner = plugins::owner(&d).await;
    let third = add_project(&mut owner, &folder.0.join("three")).await;
    for project in [&first, &second, &third] {
        assert_eq!(opener_of(&mut owner, project, "a.txt").await, "card");
    }
    let listed = owner.call("plugin.list", json!({})).await;
    assert_eq!(listed["result"]["plugins"][0]["newProjects"], false, "{listed}");
}
