//! The bundled Claude and Codex adapters on the real daemon, end to end, over the stand-in agent posing as `claude` and
//! `codex` (the test PATH's shims): approval, detect and the version gate, a start, the status from hooks through
//! `aloft hook`, a turn and its latest reply, Codex's private home, and a resume after a daemon restart. The person's
//! own `~/.claude` and `~/.codex` (HOME is the test's folder) are never written.

mod common;
mod plugins;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use common::{Daemon, Folder};

const WAIT: Duration = Duration::from_secs(20);
const AGENTS: [(&str, &str); 2] = [("agentloft.claude", "claude"), ("agentloft.codex", "codex")];

/// The bundled plugins where an installed daemon has them: in its version's folder, inside the data folder (ADR 0051).
/// Any other version's folder goes, as at an update.
fn knobs(dir: &Path, version: &str) -> Value {
    let bundled = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled").canonicalize().unwrap();
    let versions = dir.join("data/versions");
    let _ = std::fs::remove_dir_all(&versions);
    let to = versions.join(version);
    std::fs::create_dir_all(&to).unwrap();
    std::fs::set_permissions(dir.join("data"), std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
    assert!(
        std::process::Command::new("cp").arg("-R").args([&bundled, &to.join("plugins")]).status().unwrap().success()
    );
    json!({ "bundledRoots": [to.join("plugins")] })
}

/// Stages a bundled plugin and approves it, on in `project`, as Settings › Plugins does.
async fn approve_bundled(d: &Daemon, id: &str, project: &str) {
    let mut ws = plugins::owner(d).await;
    let staged = ws.call("plugin.stage", json!({"source": {"kind": "bundled", "id": id}})).await;
    let stage = staged["result"]["stage"].clone();
    assert!(stage.is_string(), "staged {id}: {staged}");
    let approved = ws.call("plugin.approve", json!({"stage": stage, "enableIn": project})).await;
    assert!(approved.get("result").is_some(), "approve {id}: {approved}");
}

/// Polls `read` until `done` holds; panics with the last value and the daemon's stderr after [`WAIT`].
async fn until<F, Fut>(d: &Daemon, what: &str, read: F, done: impl Fn(&Value) -> bool) -> Value
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = Value>,
{
    let deadline = Instant::now() + WAIT;
    loop {
        let v = read().await;
        if done(&v) {
            return v;
        }
        if Instant::now() > deadline {
            let stderr = d.stderr.lock().unwrap().clone();
            panic!("{what}: last {v}\n-- stderr:\n{stderr}");
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

async fn agent_entry(d: &Daemon, plugin: &str) -> Value {
    let list = plugins::owner(d).await.call("agents.list", json!({})).await;
    list["result"]["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|a| a["plugin"] == plugin)
        .cloned()
        .unwrap_or_default()
}

async fn tab(d: &Daemon, terminal: u64) -> Value {
    let state = plugins::owner(d).await.call("state.sync", json!({})).await;
    state["result"]["tabs"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|t| t["terminal"] == terminal)
        .cloned()
        .unwrap_or_default()
}

async fn waiting(d: &Daemon, terminal: u64) -> Value {
    until(
        d,
        &format!("terminal {terminal} waits"),
        || tab(d, terminal),
        |t| t["state"]["kind"] == "running" && t["agent"]["status"] == "waiting",
    )
    .await
}

/// The person's agent dot folders under HOME, as a person signed in to both CLIs has them (dummy values).
fn seed_home(home: &Path) {
    std::fs::create_dir_all(home.join(".codex")).unwrap();
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    std::fs::write(home.join(".codex/auth.json"), r#"{"tokens":{"access_token":"qa-dummy"}}"#).unwrap();
    std::fs::create_dir_all(home.join(".codex/plugins/cache")).unwrap();
    std::fs::write(
        home.join(".codex/config.toml"),
        "# the person's comment\nmodel = \"theirs\"\n\n[profiles.mine]\nmodel = \"y\"\n\n[hooks]\n",
    )
    .unwrap();
    // A hook of the person's that they trusted, keyed as Codex keys it: by their CODEX_HOME's real path.
    let real = home.join(".codex").canonicalize().unwrap();
    let trusted = format!(
        "\n[[hooks.stop]]\ncommand = \"theirs\"\n\n[hooks.state.\"{}/config.toml:stop:0:0\"]\ntrusted_hash = \"sha256:qa-theirs\"\n",
        real.display()
    );
    let mut config = std::fs::OpenOptions::new().append(true).open(home.join(".codex/config.toml")).unwrap();
    std::io::Write::write_all(&mut config, trusted.as_bytes()).unwrap();
    std::fs::write(home.join(".claude/settings.json"), r#"{"model":"theirs"}"#).unwrap();
    std::fs::write(home.join(".claude.json"), r#"{"projects":{}}"#).unwrap();
}

/// Every entry under the dot folders, never following a link: its content, or where it links.
fn dot_folders(home: &Path) -> BTreeMap<String, String> {
    fn walk(p: &Path, out: &mut BTreeMap<String, String>) {
        let Ok(meta) = std::fs::symlink_metadata(p) else { return };
        let key = p.display().to_string();
        if meta.file_type().is_symlink() {
            out.insert(key, format!("link {}", std::fs::read_link(p).unwrap().display()));
        } else if meta.is_dir() {
            out.insert(key, "dir".into());
            for e in std::fs::read_dir(p).unwrap().flatten() {
                walk(&e.path(), out);
            }
        } else {
            out.insert(key, String::from_utf8_lossy(&std::fs::read(p).unwrap()).into_owned());
        }
    }
    let mut out = BTreeMap::new();
    for name in [".claude", ".codex", ".claude.json", ".cache"] {
        walk(&home.join(name), &mut out);
    }
    out
}

/// The session each stand-in process ran, by pid (its `pids/` files).
fn stand_in_runs(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir.join("stand-in/pids"))
        .map(|r| r.flatten().map(|e| std::fs::read_to_string(e.path()).unwrap_or_default()).collect())
        .unwrap_or_default()
}

/// The files under `dir`, by path relative to it.
fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(files_under(&p));
        } else {
            out.push(p);
        }
    }
    out
}

/// The folder the daemon and the person's home are reached by: a link to a folder beside it, as `/tmp` is a link on
/// macOS, so that what keys by a real path is checked through one.
fn via(folder: &Folder) -> PathBuf {
    let (real, via) = (folder.0.join("real"), folder.0.join("via"));
    if !via.exists() {
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &via).unwrap();
    }
    via
}

/// A daemon with both bundled adapters approved in a fresh project, and a plugin that reads `ctx.agents`.
async fn with_bundled(tag: &str) -> (Folder, Daemon, String) {
    // The adapters' gate reads the stand-in's answers: an old build of it fails here, saying so, not on a timeout.
    common::stand_in();
    let folder = Folder::new(tag);
    let dir = via(&folder);
    seed_home(&dir);
    std::fs::create_dir_all(dir.join("project")).unwrap();
    let d = plugins::start(&dir, knobs(&dir, "1"));
    let added = plugins::owner(&d).await.call("project.add", json!({"folder": dir.join("project")})).await;
    let project = added["result"]["id"].as_str().unwrap().to_string();
    for (id, _) in AGENTS {
        approve_bundled(&d, id, &project).await;
    }
    let reach = plugins::reach_plugin(&dir.join("reach"), json!({"protocol": ["agents.read"]}));
    let linked = plugins::link_and_approve(&d, &reach, Some(&project)).await;
    assert!(linked.get("result").is_some(), "{linked}");
    (folder, d, project)
}

fn ids(list: &Value) -> Vec<&str> {
    list.as_array().into_iter().flatten().filter_map(|m| m["id"].as_str()).collect()
}

/// Before the person approves them, the bundled adapters' agents are listed from their manifests alone, as not
/// approved yet, with their own label and mark: the + menu offers them as any agent and asks on the first start.
#[tokio::test]
async fn bundled_agents_are_listed_before_approval_as_not_approved() {
    common::stand_in();
    let folder = Folder::new("bnd0");
    let dir = via(&folder);
    std::fs::create_dir_all(dir.join("project")).unwrap();
    let mut d = plugins::start(&dir, knobs(&dir, "1"));
    let claude = agent_entry(&d, "agentloft.claude").await;
    let codex = agent_entry(&d, "agentloft.codex").await;
    assert_eq!(
        (&claude["id"], &claude["label"], &claude["mark"]),
        (&json!("claude"), &json!("Claude Code"), &json!("C"))
    );
    assert_eq!((&codex["id"], &codex["label"], &codex["mark"]), (&json!("codex"), &json!("Codex"), &json!("X")));
    for e in [&claude, &codex] {
        assert_eq!(e["state"], "notApproved", "{e}");
        // Nothing ran to find out: no version, no check, only the agent's own default.
        assert!(e.get("version").is_none() && e.get("checkedAt").is_none(), "{e}");
        assert_eq!(ids(&e["models"]), ["default"], "{e}");
    }
    // Approved, it leaves "not approved" for its check's answer.
    let added = plugins::owner(&d).await.call("project.add", json!({"folder": dir.join("project")})).await;
    let project = added["result"]["id"].as_str().unwrap().to_string();
    approve_bundled(&d, "agentloft.codex", &project).await;
    until(&d, "codex is checked", || agent_entry(&d, "agentloft.codex"), |e| e["state"] != "notApproved").await;
    assert_eq!(agent_entry(&d, "agentloft.claude").await["state"], "notApproved");
    d.stop();
}

#[tokio::test]
async fn bundled_adapters_find_the_stand_in_ready() {
    let (_folder, mut d, _project) = with_bundled("bnd1").await;
    let claude = until(&d, "claude is ready", || agent_entry(&d, "agentloft.claude"), |e| e["state"] == "ready").await;
    let codex = until(&d, "codex is ready", || agent_entry(&d, "agentloft.codex"), |e| e["state"] == "ready").await;
    assert_eq!(claude["version"], "2.1.353 (Claude Code)", "{claude}");
    assert_eq!(codex["version"], "codex-cli 0.177.4", "{codex}");
    // Codex lists the models `codex debug models` gave, after core's own "Default".
    assert_eq!(ids(&codex["models"]), ["default", "qa-model-a", "qa-model-b"], "{codex}");
    // Claude's efforts are those its --help lists.
    assert_eq!(ids(&claude["efforts"]), ["default", "low", "medium", "high", "xhigh"], "{claude}");
    d.stop();
}

#[tokio::test]
async fn bundled_agents_run_a_turn_and_resume_after_a_restart() {
    let (folder, mut d, project) = with_bundled("bnd2").await;
    let dir = via(&folder);
    let before = dot_folders(&dir);
    let mut terminals = Vec::new();
    for (id, agent) in AGENTS {
        until(&d, &format!("{agent} is ready"), || agent_entry(&d, id), |e| e["state"] == "ready").await;
        let open = json!({"project": project, "launch": {"kind": "agent", "agent": agent}, "cols": 80, "rows": 24});
        let opened = plugins::owner(&d).await.call("terminal.open", open).await;
        let t = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("open {agent}: {opened}"));
        let started = waiting(&d, t).await;
        assert_eq!(started["agent"]["adapter"], id, "{started}");

        // A turn: the hooks say busy, then waiting with the reply, which the adapter keeps as the latest.
        let mut ws = plugins::owner(&d).await;
        ws.call("terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).await;
        ws.call("terminal.input", json!({"terminal": t, "data": format!("reply pong from {agent}\r")})).await;
        let reply = until(
            &d,
            &format!("{agent}'s latest reply"),
            || plugins::reach(&d, &project, "agents.latestReply", json!([t])),
            |r| r["result"]["markdown"].as_str().is_some_and(|s| s.contains(&format!("pong from {agent}"))),
        )
        .await;
        assert!(reply["result"]["turnId"].is_string(), "{reply}");
        waiting(&d, t).await;
        terminals.push((agent, t));
    }

    // Codex runs in a home of its own: agentloft's hooks, trusted there and only there; the person's auth linked; its
    // session file kept in that home.
    let (_, codex_t) = terminals[1];
    let home = d.data.join("agents/agentloft.codex/homes").join(codex_t.to_string());
    let hooks = std::fs::read_to_string(home.join("hooks.json")).expect("the home's hooks.json");
    assert!(hooks.contains("Stop"), "{hooks}");
    let config = std::fs::read_to_string(home.join("config.toml")).expect("the home's config.toml");
    assert!(config.contains("trusted_hash"), "{config}");
    // Keyed by the home's real path, as Codex resolves it (on macOS the data folder's /tmp is a link).
    let key = format!("\"{}:", home.canonicalize().unwrap().join("hooks.json").display());
    assert!(config.contains(&key), "trusts this home's hooks by {key}: {config}");
    // The person's own trusted hook stays trusted, keyed by the home now.
    let theirs = format!("\"{}:stop:0:0\"", home.canonicalize().unwrap().join("config.toml").display());
    assert!(config.contains(&theirs) && config.contains("sha256:qa-theirs"), "{theirs}: {config}");
    assert!(!config.contains(".codex/config.toml"), "{config}");
    assert_eq!(std::fs::read_link(home.join("auth.json")).unwrap(), dir.join(".codex/auth.json"));
    // The person's Codex plugins, which their copied config.toml names, are theirs in the home too.
    assert_eq!(std::fs::read_link(home.join("plugins")).unwrap(), dir.join(".codex/plugins"));
    let sessions = files_under(&home.join("sessions"));
    assert_eq!(sessions.len(), 1, "one session file in the home: {sessions:?}");

    // Nothing of the person's was written.
    assert_eq!(dot_folders(&dir), before);

    // After the daemon restarts, each agent resumes its own session: a second run of the same session id.
    let runs = stand_in_runs(&dir);
    assert_eq!(runs.len(), 2, "{runs:?}");
    d.stop();
    drop(d);
    let mut d = plugins::start(&dir, knobs(&dir, "2"));
    for (_, t) in &terminals {
        waiting(&d, *t).await;
    }
    let mut again = stand_in_runs(&dir);
    again.sort();
    let mut doubled: Vec<String> = runs.iter().flat_map(|s| [s.clone(), s.clone()]).collect();
    doubled.sort();
    assert_eq!(again, doubled, "each session ran twice: started, then resumed");
    // Codex resumed from the session file in its home: still the one file.
    assert_eq!(files_under(&home.join("sessions")), sessions);
    assert_eq!(dot_folders(&dir), before);
    d.stop();
}

/// Codex runs no hook before its first prompt: a fresh Codex tab shows waiting once its prompt is up, and a text sent
/// at once, before then, goes in as its first prompt.
#[tokio::test]
async fn a_fresh_codex_tab_takes_a_text_sent_at_once() {
    let (_folder, mut d, project) = with_bundled("bnd3").await;
    until(&d, "codex is ready", || agent_entry(&d, "agentloft.codex"), |e| e["state"] == "ready").await;
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "codex"}, "cols": 80, "rows": 24});
    let mut ws = plugins::owner(&d).await;
    let opened = ws.call("terminal.open", open).await;
    let t = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("open codex: {opened}"));
    let sent = ws.call("agents.send", json!({"terminal": t, "text": "reply first from codex"})).await;
    assert!(sent["result"]["send"].is_string() && sent["result"].get("refused").is_none(), "{sent}");
    let reply = until(
        &d,
        "codex's reply to the text sent at once",
        || plugins::reach(&d, &project, "agents.latestReply", json!([t])),
        |r| r["result"]["markdown"].as_str().is_some_and(|s| s.contains("first from codex")),
    )
    .await;
    assert!(reply["result"]["turnId"].is_string(), "{reply}");
    waiting(&d, t).await;
    d.stop();
}
