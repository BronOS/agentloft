//! Installs over the wire, against the daemon binary on throwaway data: a linked folder approved by the owner stays
//! installed across a restart, an edited manifest kills its approval, a desktop window installs only with the
//! person's approval, and a revocation the index lists stops the plugin.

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

async fn add_project(d: &Daemon, folder: &Path) -> String {
    let dir = folder.join("p");
    std::fs::create_dir_all(&dir).unwrap();
    let mut ws = plugins::owner(d).await;
    let added = ws.call("project.add", json!({"folder": dir})).await;
    added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string()
}

fn code(answer: &Value) -> &str {
    answer["error"]["code"].as_str().unwrap_or_else(|| panic!("not an error: {answer}"))
}

#[tokio::test]
async fn an_install_and_its_projects_survive_a_restart() {
    let folder = Folder::new("pl-restart");
    let dir = write_plugin(&folder.0.join("pl"), &manifest("dev.it.keep", "1.0.0", json!({})));
    let project = {
        let d = plugins::start(&folder.0, json!({}));
        let project = add_project(&d, &folder.0).await;
        let approved = plugins::link_and_approve(&d, &dir, Some(&project)).await;
        assert_eq!(approved["result"]["plugin"]["on"], json!([project]), "{approved}");
        project
    };
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    let list = ws.call("plugin.list", json!({})).await;
    let row = &list["result"]["plugins"][0];
    assert_eq!((row["id"].as_str(), row["state"].as_str()), (Some("dev.it.keep"), Some("ok")), "{list}");
    assert_eq!(row["on"], json!([project]));
}

#[tokio::test]
async fn an_edited_manifest_kills_its_approval() {
    let folder = Folder::new("pl-edit");
    let dir = write_plugin(&folder.0.join("pl"), &manifest("dev.it.edit", "1.0.0", json!({})));
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    let staged = ws.call("plugin.link", json!({"path": dir})).await;
    write_plugin(&dir, &manifest("dev.it.edit", "1.0.0", json!({"capabilities": {"run": ["sh"]}})));
    let approved = ws.call("plugin.approve", json!({"stage": staged["result"]["stage"]})).await;
    assert_eq!(code(&approved), "refused", "{approved}");
    let list = ws.call("plugin.list", json!({})).await;
    assert_eq!(list["result"]["plugins"], json!([]));
}

#[tokio::test]
async fn a_window_installs_only_with_the_persons_approval() {
    let folder = Folder::new("pl-window");
    let dir = write_plugin(&folder.0.join("pl"), &manifest("dev.it.win", "1.0.0", json!({})));
    let d = plugins::start(&folder.0, json!({}));
    let mut shell = unix(&d).await;
    shell.hello("").await;
    let ticket = shell.call("access.windowTicket", json!({})).await["result"]["ticket"].as_str().unwrap().to_string();
    let mut window = tcp(&d).await;
    window.hello(&ticket).await;
    let staged = window.call("plugin.link", json!({"path": dir})).await;
    let (stage, hash) = (staged["result"]["stage"].clone(), staged["result"]["manifestHash"].clone());
    let bare = window.call("plugin.approve", json!({"stage": stage})).await;
    assert_eq!(code(&bare), "refused", "{bare}");
    let other =
        shell.call("access.approve", json!({"what": {"kind": "install", "stage": stage, "manifestHash": "0"}})).await;
    let wrong = window.call("plugin.approve", json!({"stage": stage, "approval": other["result"]["approval"]})).await;
    assert_eq!(code(&wrong), "refused", "an approval of another manifest: {wrong}");
    let mine =
        shell.call("access.approve", json!({"what": {"kind": "install", "stage": stage, "manifestHash": hash}})).await;
    let done = window.call("plugin.approve", json!({"stage": stage, "approval": mine["result"]["approval"]})).await;
    assert_eq!(done["result"]["plugin"]["id"], "dev.it.win", "{done}");
}

/// A repository on disk through the system's git, for `file://` sources (a debug daemon takes them).
struct Repo(tempfile::TempDir);

impl Repo {
    fn new() -> Repo {
        let r = Repo(tempfile::tempdir().unwrap());
        r.git(&["init", "-q", "-b", "main", "."]);
        r
    }

    fn git(&self, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args([
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "tag.gpgsign=false",
            ])
            .args(args)
            .current_dir(self.0.path())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    fn put(&self, path: &str, text: &str) -> String {
        std::fs::write(self.0.path().join(path), text).unwrap();
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", "c"]);
        self.git(&["rev-parse", "HEAD"])
    }

    fn url(&self) -> String {
        format!("file://{}", self.0.path().display())
    }
}

#[tokio::test]
async fn a_revocation_in_the_index_stops_the_plugin() {
    let plugin = Repo::new();
    std::fs::write(plugin.0.path().join("main.ts"), "export default {}").unwrap();
    let commit = plugin.put("plugin.json", &manifest("dev.it.rev", "1.0.0", json!({})).to_string());
    plugin.git(&["tag", "v1"]);
    let index = Repo::new();
    let entry = json!({"id": "dev.it.rev", "name": "Rev", "repo": plugin.url(), "tag": "v1", "version": "1.0.0",
        "sdk": "^1.0"});
    index.put("index.json", &json!({"version": 1, "plugins": [entry], "revoked": []}).to_string());

    let folder = Folder::new("pl-revoke");
    let d = plugins::start(&folder.0, json!({"indexUrl": index.url()}));
    let mut ws = plugins::owner(&d).await;
    let listed = ws.call("plugin.index.list", json!({})).await;
    assert_eq!(listed["result"]["entries"][0]["id"], "dev.it.rev", "{listed}");
    let staged = ws.call("plugin.stage", json!({"source": {"kind": "index", "id": "dev.it.rev"}})).await;
    let approved = ws.call("plugin.approve", json!({"stage": staged["result"]["stage"]})).await;
    assert_eq!(approved["result"]["plugin"]["source"]["commit"], commit, "{approved}");

    let revoked = json!({"id": "dev.it.rev", "commit": commit, "reason": "it sends your files away"});
    index.put("index.json", &json!({"version": 1, "plugins": [], "revoked": [revoked]}).to_string());
    ws.call("plugin.index.list", json!({"refresh": true})).await;
    let list = ws.call("plugin.list", json!({})).await;
    let row = &list["result"]["plugins"][0];
    assert_eq!(row["state"], "revoked", "{list}");
    assert_eq!(row["revokedReason"], "it sends your files away");
    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap();
    assert!(log.contains("\"event\":\"plugin-revoked\""), "{log}");
}

/// Restart reads a linked plugin's folder again even when no backend runs: an edited manifest is taken (or waits for
/// approval when it asks for more), and the owner's clients hear plugin.changed.
#[tokio::test]
async fn restart_reads_a_linked_folder_again() {
    let folder = Folder::new("pl-reread");
    let dir = write_plugin(&folder.0.join("pl"), &manifest("dev.it.reread", "1.0.0", json!({})));
    let d = plugins::start(&folder.0, json!({}));
    let approved = plugins::link_and_approve(&d, &dir, None).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let mut ws = plugins::owner(&d).await;
    write_plugin(&dir, &manifest("dev.it.reread", "1.0.1", json!({})));
    let restarted = ws.call("plugin.restart", json!({"plugin": "dev.it.reread"})).await;
    assert!(restarted.get("result").is_some(), "{restarted}");
    ws.drain(std::time::Duration::from_millis(200)).await;
    let heard = ws.seen.iter().any(|f| f.contains("plugin.changed") && f.contains("1.0.1"));
    assert!(heard, "no plugin.changed with the new version: {:?}", ws.seen);
    let list = ws.call("plugin.list", json!({})).await;
    assert_eq!(list["result"]["plugins"][0]["version"], "1.0.1", "{list}");
    write_plugin(&dir, &manifest("dev.it.reread", "1.0.2", json!({"capabilities": {"run": ["sh"]}})));
    ws.call("plugin.restart", json!({"plugin": "dev.it.reread"})).await;
    let list = ws.call("plugin.list", json!({})).await;
    assert_eq!(list["result"]["plugins"][0]["state"], "needsApproval", "a wider manifest waits: {list}");
}

/// A stage that is not there is refused as any missing target is, and the access log says not found: it is not the
/// grant refusing `plugin.read`.
#[tokio::test]
async fn a_missing_stage_is_logged_as_not_found() {
    let folder = Folder::new("pl-nostage");
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    let answer = ws.call("plugin.staged", json!({"stage": "0".repeat(32)})).await;
    assert_eq!(answer["error"]["code"], "refused", "{answer}");
    assert_eq!(answer["error"]["reason"], "notFound", "{answer}");
    let staged_lines = |log: &str| -> Vec<String> {
        log.lines().filter(|l| l.contains("\"method\":\"plugin.staged\"")).map(str::to_string).collect()
    };
    let mut lines = Vec::new();
    for _ in 0..100 {
        lines = staged_lines(&std::fs::read_to_string(d.data.join("access.log")).unwrap_or_default());
        if !lines.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].contains("\"event\":\"not-found\""), "{lines:?}");
}
