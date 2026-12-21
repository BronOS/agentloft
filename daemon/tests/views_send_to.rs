//! A view's send default through the plugin API on a real daemon: a backend opens its view with one and changes it with
//! `setSendTo`, the owner's windows read it with the view, a default no adapter offers is refused (at a keyed re-open
//! too), and it outlives a
//! daemon restart with its placement.

mod agents;
mod common;
mod plugins;

use std::path::Path;

use serde_json::{Value, json};

use agents::{printed, tab_when, with_adapter};

const PLUGIN: &str = "dev.test.sendto";

/// A project plugin that may send to agents, with one view and the command `vs open|set <json>`: `open` opens the view
/// under `key` with `sendTo`, `set` gives the view under `key` that `sendTo` (`null` clears it).
fn sender_plugin(dir: &Path) -> std::path::PathBuf {
    let manifest = json!({
        "api": 2, "id": PLUGIN, "name": "Send to", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
        "main": "main.ts", "capabilities": {"protocol": ["agents.send"]},
        "contributes": {
            "views": [{"id": "notes", "page": "view/index.html", "title": "Notes", "hosts": ["tab"]}],
            "commands": [{"name": "vs", "summary": "Opens the view with a send default, or sets it."}],
        },
    });
    std::fs::create_dir_all(dir.join("view")).unwrap();
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(dir.join("view/index.html"), "<!doctype html><title>Notes</title>").unwrap();
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'

export default definePlugin({
  activate(ctx) {
    ctx.commands.register('vs', async ({ argv }) => {
      const [op, arg] = argv
      const a = JSON.parse(arg ?? '{}')
      try {
        if (op === 'open') {
          const h = await ctx.views.open({ view: 'notes', host: 'tab', key: a.key, sendTo: a.sendTo })
          return { stdout: JSON.stringify({ placement: h.placement }) }
        }
        const [h] = (await ctx.views.list({ view: 'notes' })).filter((v) => v.key === a.key)
        await h.setSendTo(a.sendTo)
        return { stdout: JSON.stringify({ ok: true }) }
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

async fn vs(d: &common::Daemon, project: &str, op: &str, args: Value) -> Value {
    printed(&plugins::run_command(d, project, "vs", &[op, &args.to_string()]).await)
}

/// The send default the owner's windows read for `placement` (null when it has none).
async fn send_to(d: &common::Daemon, placement: &Value) -> Value {
    let mut owner = plugins::owner(d).await;
    let state = owner.call("state.sync", json!({})).await;
    let views = state["result"]["views"].as_array().cloned().unwrap_or_default();
    let view = views.into_iter().find(|v| v["placement"] == *placement).unwrap_or_else(|| panic!("no view: {state}"));
    view.get("sendTo").cloned().unwrap_or(Value::Null)
}

#[tokio::test]
async fn a_view_s_send_default_through_the_plugin_api() {
    let (folder, mut d, mut owner, project) = with_adapter("view-send-to").await;
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 80, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let tab = tab_when(&d, terminal, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(tab["agent"]["status"], "waiting", "{tab}");
    let approved = plugins::link_and_approve(&d, &sender_plugin(&folder.0.join("sender")), Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");

    let to_tab = json!({"terminal": terminal});
    let placement = vs(&d, &project, "open", json!({"key": "a", "sendTo": to_tab})).await["placement"].clone();
    assert!(placement.is_number(), "{placement}");
    assert_eq!(send_to(&d, &placement).await, to_tab, "set at the open");

    let to_new = json!({"newTab": {"agent": "qa", "model": "qa-model-b"}});
    assert_eq!(vs(&d, &project, "set", json!({"key": "a", "sendTo": to_new})).await["ok"], true);
    assert_eq!(send_to(&d, &placement).await, to_new, "changed");
    assert_eq!(vs(&d, &project, "set", json!({"key": "a", "sendTo": null})).await["ok"], true);
    assert_eq!(send_to(&d, &placement).await, Value::Null, "cleared");

    // An agent no adapter offers is refused, and the view is not opened.
    let refused = vs(&d, &project, "open", json!({"key": "b", "sendTo": {"newTab": {"agent": "nobody"}}})).await;
    assert!(refused["error"]["message"].as_str().is_some_and(|m| m.contains("no adapter")), "{refused}");
    let mut ws = plugins::owner(&d).await;
    let state = ws.call("state.sync", json!({})).await;
    let mine = state["result"]["views"].as_array().unwrap().iter().filter(|v| v["plugin"] == PLUGIN).count();
    assert_eq!(mine, 1, "{state}");

    // A keyed re-open is checked as an open is: a default no adapter offers is refused, and the open view's stays.
    let again = vs(&d, &project, "open", json!({"key": "a", "sendTo": {"newTab": {"agent": "nobody"}}})).await;
    assert!(again["error"]["message"].as_str().is_some_and(|m| m.contains("no adapter")), "{again}");
    assert_eq!(send_to(&d, &placement).await, Value::Null, "the refused re-open changed nothing");
    let again =
        vs(&d, &project, "open", json!({"key": "a", "sendTo": {"newTab": {"agent": "qa", "model": "none-such"}}}));
    let again = again.await;
    assert!(again["error"]["message"].as_str().is_some_and(|m| m.contains("does not list")), "{again}");
    assert_eq!(send_to(&d, &placement).await, Value::Null, "nor a model the adapter does not list");
    let again = vs(&d, &project, "open", json!({"key": "a", "sendTo": to_new})).await;
    assert_eq!(again["placement"], placement, "the same view: {again}");
    assert_eq!(send_to(&d, &placement).await, to_new, "an allowed one is applied");

    // It lives as long as its placement: over a restart too.
    assert_eq!(vs(&d, &project, "set", json!({"key": "a", "sendTo": to_tab})).await["ok"], true);
    d.stop();
    let d = plugins::start(&folder.0, json!({}));
    assert_eq!(send_to(&d, &placement).await, to_tab, "after a restart");
}
