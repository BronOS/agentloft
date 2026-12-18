//! A plugin's data over the wire, against the daemon binary on throwaway data: a secret setting is never answered,
//! only said to be set, and outlives an uninstall unless the person deletes the data; plain settings go with the
//! install.

mod common;
mod plugins;

use std::path::{Path, PathBuf};

use common::*;
use serde_json::{Value, json};

fn manifest(id: &str, version: &str, extra: Value) -> Value {
    let mut m = json!({
        "api": 2, "id": id, "name": "N", "version": version, "sdk": "^1.0", "scope": "project", "main": "main.ts",
    });
    for (k, v) in extra.as_object().unwrap() {
        m[k] = v.clone();
    }
    m
}

fn write_plugin(dir: &Path, m: &Value) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(dir.join("plugin.json"), m.to_string()).unwrap();
    std::fs::write(dir.join("main.ts"), "export default {}").unwrap();
    dir.to_path_buf()
}

async fn settings(ws: &mut Ws<tokio::net::TcpStream>) -> Value {
    let got = ws.call("plugin.settings.get", json!({"plugin": "dev.it.data"})).await;
    got["result"]["fields"].clone()
}

fn field<'a>(fields: &'a Value, key: &str) -> &'a Value {
    fields.as_array().unwrap().iter().find(|f| f["key"] == key).unwrap_or_else(|| panic!("{key}: {fields}"))
}

#[tokio::test]
async fn uninstall_keeps_data_unless_asked() {
    let folder = Folder::new("pl-data");
    let fields = json!([
        {"key": "name", "type": "string", "label": "Name"},
        {"key": "token", "type": "secret", "label": "Token"}
    ]);
    let m = manifest("dev.it.data", "1.0.0", json!({"contributes": {"settings": {"fields": fields}}}));
    let dir = write_plugin(&folder.0.join("pl"), &m);
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    plugins::link_and_approve(&d, &dir, None).await;
    for (key, value) in [("name", "Ann"), ("token", "TOKEN-DATA-9f1")] {
        let set = ws.call("plugin.settings.set", json!({"plugin": "dev.it.data", "key": key, "value": value})).await;
        assert!(set.get("result").is_some(), "{set}");
    }
    let got = settings(&mut ws).await;
    assert_eq!(field(&got, "name")["value"], "Ann");
    assert_eq!(field(&got, "token")["set"], true);
    assert!(!got.to_string().contains("TOKEN-DATA-9f1"), "a secret is never answered: {got}");

    ws.call("plugin.uninstall", json!({"plugin": "dev.it.data", "deleteData": false})).await;
    plugins::link_and_approve(&d, &dir, None).await;
    let got = settings(&mut ws).await;
    assert_eq!(field(&got, "token")["set"], true, "the secret is kept");
    assert!(field(&got, "name").get("value").is_none_or(Value::is_null), "plain settings go: {got}");

    ws.call("plugin.uninstall", json!({"plugin": "dev.it.data", "deleteData": true})).await;
    plugins::link_and_approve(&d, &dir, None).await;
    let got = settings(&mut ws).await;
    assert_eq!(field(&got, "token")["set"], false, "deleted when asked: {got}");
}

/// A host saved while the backend runs reaches it at once: the grant restarts the backend with the host in Deno's
/// allow list, so its next fetch to that host passes Deno's permission check (refused as NotCapable before). The
/// fetch itself still fails: a test has no host but this machine, and a backend never reaches loopback.
#[tokio::test]
async fn a_granted_host_reaches_the_running_backend() {
    let folder = Folder::new("pl-host");
    let m = manifest(
        "dev.it.host",
        "1.0.0",
        json!({
            "capabilities": {"net": ["$setting:server"]},
            "contributes": {
                "settings": {"fields": [{"key": "server", "type": "host", "label": "Server"}]},
                "commands": [{"name": "get", "summary": "Fetches a URL."}]
            }
        }),
    );
    let dir = write_plugin(&folder.0.join("pl"), &m);
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'
export default definePlugin({
  activate(ctx) {
    ctx.commands.register('get', async ({ argv }) => {
      try {
        const r = await fetch(argv[0])
        return { stdout: 'got ' + (await r.text()) }
      } catch (e) {
        return { stdout: 'refused ' + (e as Error).name + ': ' + (e as Error).message, code: 1 }
      }
    })
  },
})
"#,
    )
    .unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    let added = ws.call("project.add", json!({"folder": folder.0})).await;
    let project = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    let approved = plugins::link_and_approve(&d, &dir, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    // Deno's allow list takes names, never addresses.
    let host = "grant.localhost:8080".to_string();
    let url = format!("http://{host}/");
    let stdout = |answer: &Value| {
        use base64::Engine;
        let s = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}")).to_string();
        String::from_utf8(base64::engine::general_purpose::STANDARD.decode(&s).unwrap_or(s.into_bytes())).unwrap()
    };
    let before = plugins::run_command(&d, &project, "get", &[&url]).await;
    assert!(stdout(&before).starts_with("refused NotCapable"), "no host granted yet: {}", stdout(&before));
    let grant = json!({"plugin": "dev.it.host", "key": "server", "value": host});
    let granted = ws.call("plugin.settings.grant", grant).await;
    assert!(granted.get("result").is_some(), "{granted}");
    let after = plugins::run_command(&d, &project, "get", &[&url]).await;
    let after = stdout(&after);
    assert!(after.starts_with("refused") && !after.contains("NotCapable"), "the grant reached Deno's flags: {after}");
}

/// Turning a plugin off in a project stops its backend first and waits: its deactivate still has the plugin's grants,
/// so what it saves is kept.
#[tokio::test]
async fn disable_lets_deactivate_save() {
    let folder = Folder::new("pl-off");
    let m = manifest("dev.it.off", "1.0.0", json!({"contributes": {"commands": [{"name": "bye", "summary": "s"}]}}));
    let dir = write_plugin(&folder.0.join("pl"), &m);
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'
let store: { get(k: string): Promise<{ value: unknown } | null>; set(k: string, v: unknown): Promise<unknown> }
export default definePlugin({
  activate(ctx) {
    store = ctx.storage.project()
    ctx.commands.register('bye', async () => ({ stdout: JSON.stringify((await store.get('bye'))?.value ?? null) }))
  },
  async deactivate(reason) {
    await store.set('bye', reason)
  },
})
"#,
    )
    .unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    let added = ws.call("project.add", json!({"folder": folder.0})).await;
    let project = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    let approved = plugins::link_and_approve(&d, &dir, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let said = |answer: &Value| {
        use base64::Engine;
        let s = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}")).to_string();
        String::from_utf8(base64::engine::general_purpose::STANDARD.decode(&s).unwrap_or(s.into_bytes())).unwrap()
    };
    assert_eq!(said(&plugins::run_command(&d, &project, "bye", &[]).await), "null", "running, nothing saved yet");
    let off = ws.call("plugin.enable", json!({"plugin": "dev.it.off", "project": project, "on": false})).await;
    assert!(off.get("result").is_some(), "{off}");
    let on = ws.call("plugin.enable", json!({"plugin": "dev.it.off", "project": project, "on": true})).await;
    assert!(on.get("result").is_some(), "{on}");
    let after = plugins::run_command(&d, &project, "bye", &[]).await;
    let log = plugins::plugin_log(&d, "dev.it.off").await;
    assert_eq!(said(&after), "\"disabled\"", "deactivate saved its reason; log: {log:?}");
}

/// Uninstall keeping the data stops the backend first and waits: its deactivate still has the plugin's grants, so
/// what it saves is there when the plugin comes back.
#[tokio::test]
async fn uninstall_keeping_data_lets_deactivate_save() {
    let folder = Folder::new("pl-unin");
    let m = manifest("dev.it.unin", "1.0.0", json!({"contributes": {"commands": [{"name": "bye", "summary": "s"}]}}));
    let dir = write_plugin(&folder.0.join("pl"), &m);
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'
let store: { get(k: string): Promise<{ value: unknown } | null>; set(k: string, v: unknown): Promise<unknown> }
export default definePlugin({
  activate(ctx) {
    store = ctx.storage.project()
    ctx.commands.register('bye', async () => ({ stdout: JSON.stringify((await store.get('bye'))?.value ?? null) }))
  },
  async deactivate(reason) {
    await store.set('bye', reason)
  },
})
"#,
    )
    .unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    let added = ws.call("project.add", json!({"folder": folder.0})).await;
    let project = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    let approved = plugins::link_and_approve(&d, &dir, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let said = |answer: &Value| {
        use base64::Engine;
        let s = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}")).to_string();
        String::from_utf8(base64::engine::general_purpose::STANDARD.decode(&s).unwrap_or(s.into_bytes())).unwrap()
    };
    assert_eq!(said(&plugins::run_command(&d, &project, "bye", &[]).await), "null", "running, nothing saved yet");
    let gone = ws.call("plugin.uninstall", json!({"plugin": "dev.it.unin", "deleteData": false})).await;
    assert!(gone.get("result").is_some(), "{gone}");
    let again = plugins::link_and_approve(&d, &dir, Some(&project)).await;
    assert!(again.get("result").is_some(), "{again}");
    let after = plugins::run_command(&d, &project, "bye", &[]).await;
    let log = plugins::plugin_log(&d, "dev.it.unin").await;
    assert_eq!(said(&after), "\"uninstall\"", "deactivate saved its reason; log: {log:?}");
}

/// Removing a project stops the backends that served it and waits, while the project is still there: the stop hook
/// runs, with the project's grants (it saves to the project's storage), and only then does the project go.
#[tokio::test]
async fn removing_a_project_runs_the_stop_hook_with_the_project() {
    let folder = Folder::new("pl-prm");
    let m = manifest("dev.it.prm", "1.0.0", json!({"contributes": {"commands": [{"name": "where", "summary": "s"}]}}));
    let dir = write_plugin(&folder.0.join("pl"), &m);
    std::fs::write(
        dir.join("main.ts"),
        r#"import { definePlugin } from 'agentloft:plugin'
let store: { set(k: string, v: unknown): Promise<unknown> }
let dataDir = '.'
export default definePlugin({
  activate(ctx) {
    store = ctx.storage.project()
    dataDir = ctx.plugin.dataDir
    ctx.commands.register('where', async () => ({ stdout: dataDir }))
  },
  async deactivate(reason) {
    let saved = 'ok'
    try {
      await store.set('bye', reason)
    } catch (_) {
      saved = 'refused'
    }
    await Deno.writeTextFile(dataDir + '/stopped', reason + ' ' + saved)
  },
})
"#,
    )
    .unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    let work = folder.0.join("work");
    std::fs::create_dir_all(&work).unwrap();
    let added = ws.call("project.add", json!({"folder": work})).await;
    let project = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    let approved = plugins::link_and_approve(&d, &dir, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let said = |answer: &Value| {
        use base64::Engine;
        let s = answer["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{answer}")).to_string();
        String::from_utf8(base64::engine::general_purpose::STANDARD.decode(&s).unwrap_or(s.into_bytes())).unwrap()
    };
    let data_dir = PathBuf::from(said(&plugins::run_command(&d, &project, "where", &[]).await));
    let removed = ws.call("project.remove", json!({"project": project})).await;
    assert!(removed.get("result").is_some(), "{removed}");
    // Answered once the backend stopped: the hook's mark is there already.
    let mark = std::fs::read_to_string(data_dir.join("stopped"));
    let log = plugins::plugin_log(&d, "dev.it.prm").await;
    assert_eq!(mark.ok().as_deref(), Some("disabled ok"), "the stop hook ran with the project; log: {log:?}");
}
