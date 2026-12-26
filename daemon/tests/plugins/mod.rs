//! Helpers for the plugin runtime's integration tests, over `common`: a daemon on throwaway data with the test knobs,
//! a plugin folder linked and approved by the owner, a plugin command run, a plugin's log read. A test file declares
//! both: `mod common; mod plugins;`.

#![allow(dead_code)]

use std::path::Path;

use serde_json::{Value, json};

use super::common::{Daemon, Ws, tcp};

/// A daemon on `dir` with these `--plugin-test` knobs (a debug build's).
pub fn start(dir: &Path, knobs: Value) -> Daemon {
    Daemon::start_args(dir, &[], &["--plugin-test", &knobs.to_string()])
}

/// The owner: this machine's trusted device, signed in with its token.
pub async fn owner(d: &Daemon) -> Ws<tokio::net::TcpStream> {
    let mut ws = tcp(d).await;
    let welcome = ws.hello(&d.token).await;
    assert_eq!(welcome["type"], "welcome", "{welcome}");
    ws
}

/// Links the plugin folder `dir` and approves it, turned on in `project` when given; the approve's answer.
pub async fn link_and_approve(d: &Daemon, dir: &Path, project: Option<&str>) -> Value {
    let mut ws = owner(d).await;
    let staged = ws.call("plugin.link", json!({"path": dir})).await;
    let stage = staged["result"]["stage"].clone();
    assert!(stage.is_string(), "staged: {staged}");
    ws.call("plugin.approve", json!({"stage": stage, "enableIn": project})).await
}

/// `aloft <name> argv…` as the owner would run it in `project`'s folder; the whole answer.
pub async fn run_command(d: &Daemon, project: &str, name: &str, argv: &[&str]) -> Value {
    let mut ws = owner(d).await;
    let params = json!({"run": 1, "name": name, "argv": argv, "cwd": "/", "project": project});
    ws.call("command.run", params).await
}

/// The tail of a plugin's log.
pub async fn plugin_log(d: &Daemon, plugin: &str) -> Vec<String> {
    let mut ws = owner(d).await;
    let answer = ws.call("plugin.log", json!({"plugin": plugin})).await;
    serde_json::from_value(answer["result"]["lines"].clone()).unwrap_or_default()
}

/// A plugin whose one command, `reach <namespace.call> <json args>`, calls `ctx.<namespace>.<call>(...args)` in its
/// backend and prints the answer as JSON: `{"result": …}` (bytes as `{"utf8": …}`) or `{"error": {"code", "reason"}}`.
/// Written into `dir` with these capabilities.
pub fn reach_plugin(dir: &Path, capabilities: Value) -> std::path::PathBuf {
    let manifest = json!({
        "api": 2, "id": "dev.test.reach", "name": "Reach", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
        "main": "main.ts", "capabilities": capabilities,
        "contributes": {"commands": [{"name": "reach", "summary": "Makes one ctx call."}]},
    });
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'

const show = (v: unknown): unknown =>
  v instanceof Uint8Array ? { utf8: new TextDecoder().decode(v) }
  : Array.isArray(v) ? v.map(show)
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, show(x)]))
  : v

export default definePlugin({
  activate(ctx) {
    ctx.commands.register('reach', async ({ argv }) => {
      const [call, args] = argv
      const [space, name] = call.split('.')
      try {
        const target = (ctx as unknown as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>)[space]
        const result = await target[name](...JSON.parse(args ?? '[]'))
        return { stdout: JSON.stringify({ result: show(result) ?? null }) }
      } catch (e) {
        const err = e as { code?: string; reason?: string; message?: string }
        return { stdout: JSON.stringify({ error: { code: err.code, reason: err.reason, message: err.message } }), code: 1 }
      }
    })
  },
})
"#,
    )
    .unwrap();
    dir.to_path_buf()
}

/// What `reach_plugin`'s backend answered to `ctx.<call>(...args)`, run for the owner in `project`.
pub async fn reach(d: &Daemon, project: &str, call: &str, args: Value) -> Value {
    let answer = run_command(d, project, "reach", &[call, &args.to_string()]).await;
    let Some(stdout) = answer["result"]["stdout"].as_str() else {
        let log = plugin_log(d, "dev.test.reach").await.join("\n");
        let stderr = d.stderr.lock().unwrap().clone();
        panic!("reach {call}: {answer}\n-- the plugin's log:\n{log}\n-- the daemon's stderr:\n{stderr}");
    };
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(stdout).unwrap_or_else(|e| panic!("{e}: {answer}"));
    serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("reach {call}: {e}: {answer}"))
}

/// A plugin whose one page opens any text file and may change it: what a window saves with. Its backend does nothing.
/// Written into `dir`.
pub fn editor_plugin(dir: &Path) -> std::path::PathBuf {
    let manifest = json!({
        "api": 2, "id": "dev.test.editor", "name": "Editor", "version": "1.0.0", "sdk": "^1.0", "scope": "app",
        "main": "main.ts",
        "contributes": {
            "views": [{"id": "text", "page": "text.html", "hosts": ["file"], "title": "Text"}],
            "openers": [{"id": "text", "title": "Text", "view": "text", "files": ["*"], "write": true}],
        },
    });
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    let main = "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate() {} })\n";
    std::fs::write(dir.join("main.ts"), main).unwrap();
    std::fs::write(dir.join("text.html"), "<!doctype html>").unwrap();
    dir.to_path_buf()
}
