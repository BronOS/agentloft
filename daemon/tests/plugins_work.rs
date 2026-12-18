//! The plugin runtime's work against a real daemon and a real Deno: what a backend's handlers can do when the daemon,
//! not a person, started the call (a kept timer, the stop hook).

mod common;
mod plugins;

use common::*;
use serde_json::{Value, json};

/// A project plugin that keeps a timer every `seconds` reading `k` and writing what it read to `seen`, and on stop
/// writes `bye`. Its command `store <set|get> <key> [json]` reaches the same store.
fn timer_plugin(dir: &std::path::Path, seconds: u32) -> std::path::PathBuf {
    let manifest = json!({
        "api": 2, "id": "dev.test.timer", "name": "Timer", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
        "main": "main.ts", "capabilities": {},
        "contributes": {"commands": [{"name": "store", "summary": "Reads or writes the project store."}]},
    });
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'

const SECONDS = $SECONDS

let store: ReturnType<Parameters<Parameters<typeof definePlugin>[0]['activate']>[0]['storage']['project']>

export default definePlugin({
  async activate(ctx) {
    store = ctx.storage.project()
    await ctx.timers.every('tick', SECONDS, async () => {
      try {
        const read = await store.get('k')
        await store.set('seen', read?.value ?? 'nothing')
      } catch (e) {
        console.error('the timer failed:', e)
      }
    })
    ctx.commands.register('store', async ({ argv }) => {
      const [verb, key, value] = argv
      const out = verb === 'set' ? await store.set(key, JSON.parse(value)) : await store.get(key)
      return { stdout: JSON.stringify(out ?? null) }
    })
  },
  async deactivate() {
    try {
      await store.set('bye', true)
    } catch (e) {
      console.error('the stop hook failed:', e)
    }
  },
})
"#
        .replace("$SECONDS", &seconds.to_string()),
    )
    .unwrap();
    dir.to_path_buf()
}

/// `aloft store argv…` in `project`; what the command printed, as JSON.
async fn store(d: &Daemon, project: &str, argv: &[&str]) -> Value {
    let answer = plugins::run_command(d, project, "store", argv).await;
    let Some(stdout) = answer["result"]["stdout"].as_str() else {
        let log = plugins::plugin_log(d, "dev.test.timer").await.join("\n");
        panic!("store {argv:?}: {answer}\n-- the plugin's log:\n{log}");
    };
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(stdout).unwrap_or_else(|e| panic!("{e}: {answer}"));
    serde_json::from_slice(&bytes).unwrap_or_else(|e| panic!("store {argv:?}: {e}: {answer}"))
}

async fn with_timer_plugin(d: &Daemon, folder: &std::path::Path, seconds: u32) -> String {
    let mut owner = plugins::owner(d).await;
    let project = owner.call("project.add", json!({"folder": folder})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let plugin = timer_plugin(&d.data.join("../timer-plugin"), seconds);
    let approved = plugins::link_and_approve(d, &plugin, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    project
}

/// Waits until `key` holds a value; its entry.
async fn until_stored(d: &Daemon, project: &str, key: &str) -> Value {
    for _ in 0..200 {
        let entry = store(d, project, &["get", key]).await;
        if !entry.is_null() {
            return entry;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let log = plugins::plugin_log(d, "dev.test.timer").await.join("\n");
    panic!("{key} was never written\n-- the plugin's log:\n{log}");
}

/// A kept timer's handler, started by the daemon with no one behind it, reads and writes the plugin's store.
#[tokio::test]
#[ignore = "ctx.timers.every refuses under 60 s in the host, before the daemon's timerMinSeconds knob applies"]
async fn a_timer_handler_reads_storage() {
    let folder = Folder::new("work-timer");
    let d = plugins::start(&folder.0, json!({"timerMinSeconds": 1}));
    let work = folder.0.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let project = with_timer_plugin(&d, &work, 1).await;
    store(&d, &project, &["set", "k", "\"hello\""]).await;
    let seen = until_stored(&d, &project, "seen").await;
    assert_eq!(seen["value"], "hello", "{seen}");
}

/// The stop hook, called by the daemon on a restart, writes to the plugin's store.
#[tokio::test]
async fn a_stop_hook_writes_storage() {
    let folder = Folder::new("work-stop");
    let d = plugins::start(&folder.0, json!({}));
    let work = folder.0.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let project = with_timer_plugin(&d, &work, 60).await;
    assert!(store(&d, &project, &["get", "bye"]).await.is_null(), "a fresh store");
    let mut owner = plugins::owner(&d).await;
    let restarted = owner.call("plugin.restart", json!({"plugin": "dev.test.timer", "project": project})).await;
    assert!(restarted.get("result").is_some(), "{restarted}");
    let bye = until_stored(&d, &project, "bye").await;
    assert_eq!(bye["value"], true, "{bye}");
}
