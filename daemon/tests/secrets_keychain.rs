//! The secrets' key in a Mac's keychain (ADR 0076), from outside, on a keychain file of the test's own: who may move it, that a
//! plugin's secret outlives the move, a restart and a locked keychain, and that the clients hear of it.
#![cfg(target_os = "macos")]

mod common;
mod plugins;

use common::*;
use security_framework::os::macos::keychain::{CreateOptions, SecKeychain};
use serde_json::{Value, json};

const SECRET: &str = "MADE-UP-KEYCHAIN-VALUE-3f";
const PASSWORD: &str = "made-up";

const MAIN: &str = r#"import { definePlugin } from 'agentloft:plugin'
export default definePlugin({
  activate(ctx) {
    ctx.commands.register('keep', async ({ argv }) => {
      if (argv[0]) await ctx.secrets.set('t', argv[0])
      try { return { stdout: await ctx.secrets.get('t') ?? 'none' } } catch (e) { return { stdout: `${e.code} ${e.reason}` } }
    })
  },
})
"#;

async fn shell(d: &Daemon) -> Ws<tokio::net::UnixStream> {
    let mut shell = unix(d).await;
    shell.hello("").await;
    shell
}

async fn keep(shell: &mut Ws<tokio::net::UnixStream>, folder: &std::path::Path, argv: Value) -> String {
    let got = shell.call("command.run", json!({"run": 1, "name": "keep", "argv": argv, "cwd": folder})).await;
    let out = got["result"]["stdout"].as_str().unwrap_or_else(|| panic!("{got}"));
    use base64::Engine as _;
    String::from_utf8(base64::engine::general_purpose::STANDARD.decode(out).unwrap()).unwrap()
}

#[tokio::test]
async fn the_key_moves_and_every_secret_stays() {
    let dir = Folder::new("keychain");
    let file = dir.0.join("t.keychain");
    CreateOptions::new().password(PASSWORD).create(&file).unwrap();
    let knobs = json!({"readyMs": 10_000, "keychain": file});
    let mut d = plugins::start(&dir.0, knobs.clone());
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": dir.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let folder = dir.0.join("plugins/keep");
    std::fs::create_dir_all(&folder).unwrap();
    let manifest = json!({"api": 2, "id": "dev.test.keep", "name": "Keep", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
        "main": "main.ts", "contributes": {"commands": [{"name": "keep", "summary": "s"}]}});
    std::fs::write(folder.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(folder.join("main.ts"), MAIN).unwrap();
    let approved = plugins::link_and_approve(&d, &folder, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let mut sh = shell(&d).await;
    assert_eq!(keep(&mut sh, &dir.0, json!([SECRET])).await, SECRET);

    // The desktop app's own device may not move it: only the local shell.
    let refused = owner.call("secrets.migrate", json!({"to": "keychain"})).await;
    assert_eq!(refused["error"]["code"], "refused", "{refused}");
    let moved = sh.call("secrets.migrate", json!({"to": "keychain"})).await;
    assert_eq!(moved["result"], json!({"backend": "keychain", "state": "ready"}), "{moved}");
    assert_eq!(keep(&mut sh, &dir.0, json!([])).await, SECRET);

    // The next daemon, with the keychain locked: the plugin hears `locked`, and gets its secret once it opens.
    d.stop();
    lock(&file);
    let mut d = plugins::start(&dir.0, knobs.clone());
    let mut sh = shell(&d).await;
    let list = sh.call("plugin.list", json!({})).await;
    assert_eq!(
        list["result"]["secrets"],
        json!({"backend": "keychain", "state": "locked", "why": "refused"}),
        "{list}"
    );
    assert_eq!(keep(&mut sh, &dir.0, json!([])).await, "unavailable locked");
    let refused = sh.call("secrets.migrate", json!({"to": "keyfile"})).await;
    assert_eq!(refused["error"]["reason"], "locked", "{refused}");
    let mut owner = plugins::owner(&d).await;
    SecKeychain::open(&file).unwrap().unlock(Some(PASSWORD)).unwrap();
    sh.call("secrets.unlock", json!({})).await;
    let opened = loop {
        let frame = tokio::time::timeout(WAIT, owner.next_text()).await.expect("the client hears").expect("open");
        if frame["topic"] == "secrets.changed" && frame["data"]["state"] == "ready" {
            break frame;
        }
    };
    assert_eq!(opened["data"], json!({"backend": "keychain", "state": "ready"}));
    assert_eq!(keep(&mut sh, &dir.0, json!([])).await, SECRET);

    // And back into a file, which the daemon after it reads.
    let back = sh.call("secrets.migrate", json!({"to": "keyfile"})).await;
    assert_eq!(back["result"], json!({"backend": "keyfile", "state": "ready"}), "{back}");
    d.stop();
    let d = plugins::start(&dir.0, json!({"readyMs": 10_000}));
    assert_eq!(keep(&mut shell(&d).await, &dir.0, json!([])).await, SECRET);
    assert!(!d.stderr.lock().unwrap().contains(SECRET));
}

/// The library has no call for it: the system's own tool, on this file alone.
fn lock(file: &std::path::Path) {
    let done = std::process::Command::new("/usr/bin/security").arg("lock-keychain").arg(file).status().unwrap();
    assert!(done.success());
}
