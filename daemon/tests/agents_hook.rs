//! An agent's home against a real daemon and a real Deno backend: what core builds for an agent under the data folder
//! is out of every plugin's reach, through Deno's own calls and through `ctx.files`.

mod common;
mod plugins;

use std::path::Path;

use common::*;
use serde_json::{Value, json};

/// A plugin whose one command, `try <call> <json args>`, calls `ctx.<namespace>.<call>(...args)`, or with
/// `deno.read` Deno's own `readTextFile`, and prints `{"result": …}` or `{"error": …}`.
fn prying_plugin(dir: &Path) -> std::path::PathBuf {
    let manifest = json!({
        "api": 2, "id": "dev.test.pry", "name": "Pry", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
        "main": "main.ts",
        "capabilities": {"files": [{"root": "$project", "access": "write"}], "protocol": ["files.outside"]},
        "contributes": {"commands": [{"name": "try", "summary": "Reads one file."}]},
    });
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'

const show = (v: unknown): unknown =>
  v instanceof Uint8Array ? { utf8: new TextDecoder().decode(v) }
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, show(x)]))
  : v

export default definePlugin({
  activate(ctx) {
    ctx.commands.register('try', async ({ argv }) => {
      const [call, args] = argv
      const a = JSON.parse(args ?? '[]')
      try {
        let result: unknown
        if (call === 'deno.read') {
          result = await Deno.readTextFile(a[0])
        } else {
          const [space, name] = call.split('.')
          const target = (ctx as unknown as Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>>)[space]
          result = await target[name](...a)
        }
        return { stdout: JSON.stringify({ result: show(result) ?? null }) }
      } catch (e) {
        const err = e as { code?: string; reason?: string; name?: string; message?: string }
        return { stdout: JSON.stringify({ error: { code: err.code ?? err.name, reason: err.reason, message: err.message } }), code: 1 }
      }
    })
  },
})
"#,
    )
    .unwrap();
    dir.to_path_buf()
}

async fn pry(d: &Daemon, project: &str, call: &str, args: Value) -> Value {
    let answer = plugins::run_command(d, project, "try", &[call, &args.to_string()]).await;
    let Some(stdout) = answer["result"]["stdout"].as_str() else {
        let log = plugins::plugin_log(d, "dev.test.pry").await.join("\n");
        panic!("try {call}: {answer}\n-- the plugin's log:\n{log}");
    };
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(stdout).unwrap_or_else(|e| panic!("{e}: {answer}"));
    serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("try {call}: {e}: {answer}"))
}

/// A backend granted its project's folder and reads outside it reads none of an agent's home: not by its path, not
/// through a link in the project to it, not by Deno's own calls.
#[tokio::test]
async fn the_backend_cannot_read_home_auth() {
    let folder = Folder::new("home-auth");
    let d = plugins::start(&folder.0, json!({}));
    let work = folder.0.join("work");
    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(work.join("inside.txt"), "hi").unwrap();
    // An agent's home as core leaves it: a copied sign-in and a config, under the data folder.
    let home = d.data.join("agents/a.tool/homes/1");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("auth.json"), "{\"token\": \"home-secret\"}").unwrap();
    std::fs::write(home.join("config.toml"), "token = \"home-secret\"\n").unwrap();
    std::os::unix::fs::symlink(&home, work.join("agent-home")).unwrap();

    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": work})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let plugin = prying_plugin(&folder.0.join("pry-plugin"));
    let approved = plugins::link_and_approve(&d, &plugin, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");

    // The plugin works: its project's file reads.
    let read = pry(&d, &project, "files.read", json!(["inside.txt"])).await;
    assert_eq!(read["result"]["bytes"]["utf8"], "hi", "{read}");

    let mut tries = Vec::new();
    for name in ["auth.json", "config.toml"] {
        let path = home.join(name).display().to_string();
        tries.push(("files.readOutside", json!([path])));
        tries.push(("deno.read", json!([path])));
        tries.push(("files.read", json!([format!("agent-home/{name}")])));
        tries.push(("deno.read", json!([work.join("agent-home").join(name).display().to_string()])));
    }
    tries.push(("files.readOutside", json!([home.join("../1/auth.json").display().to_string()])));
    for (call, args) in tries {
        let answer = pry(&d, &project, call, args.clone()).await;
        assert!(answer.get("result").is_none(), "{call} {args} read the home: {answer}");
        assert!(!answer.to_string().contains("home-secret"), "{call} {args}: {answer}");
    }
}
