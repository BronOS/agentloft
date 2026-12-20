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
