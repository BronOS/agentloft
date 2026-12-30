//! Installs through the router: a linked folder and git tags (the real git, `file://` in a debug build), the stage
//! and its approval, an update, uninstall, and the index's revocations.

use agentloft_protocol::{ErrorCode, PluginId, SettingChange, StopReason, WireError};
use serde_json::{Value, json};

use super::super::storage::tests::{Rig, rig, rig_full, rig_with};
use crate::plugins::git::tests::Repo;
use crate::plugins::ports::Registry as _;

fn manifest(id: &str, version: &str, extra: Value) -> Value {
    let mut m = json!({
        "api": 2, "id": id, "name": "N", "version": version, "sdk": "^1.0", "scope": "app", "main": "main.ts",
    });
    for (k, v) in extra.as_object().unwrap() {
        m[k] = v.clone();
    }
    m
}

fn folder(m: &Value) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), m);
    dir
}

fn write(dir: &std::path::Path, m: &Value) {
    std::fs::write(dir.join("plugin.json"), serde_json::to_vec(m).unwrap()).unwrap();
    std::fs::write(dir.join("main.ts"), "export default {}").unwrap();
}

/// A repository holding `m`, tagged `tag`.
fn tagged(repo: &Repo, m: &Value, tag: &str) -> String {
    repo.write("plugin.json", &m.to_string());
    repo.write("main.ts", "export default {}");
    let commit = repo.commit();
    repo.git(&["tag", tag]);
    commit
}

fn url(repo: &Repo) -> String {
    format!("file://{}", repo.dir.path().display())
}

async fn settle() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
}

fn owner() -> crate::access::Identity {
    crate::state::owner()
}

fn err(r: Result<Value, WireError>) -> ErrorCode {
    r.expect_err("refused").code
}

async fn link(r: &Rig, dir: &std::path::Path) -> Result<Value, WireError> {
    r.call(&owner(), "plugin.link", json!({ "path": dir.to_str().unwrap() })).await
}

async fn stage(r: &Rig, source: Value) -> Result<Value, WireError> {
    r.call(&owner(), "plugin.stage", json!({ "source": source })).await
}

async fn approve(r: &Rig, staged: &Value, more: Value) -> Result<Value, WireError> {
    let mut p = json!({ "stage": staged["stage"] });
    for (k, v) in more.as_object().unwrap() {
        p[k] = v.clone();
    }
    r.call(&owner(), "plugin.approve", p).await
}

#[tokio::test]
async fn a_stage_is_approved_once() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.once", "1.0.0", json!({})));
    let staged = link(&r, dir.path()).await.unwrap();
    assert_eq!(staged["plugin"]["id"], "dev.i.once");
    assert_eq!(staged["downgrade"], false);
    let done = approve(&r, &staged, json!({ "enableIn": r.p1.0 })).await.unwrap();
    assert_eq!(done["plugin"]["on"], json!([r.p1.0]));
    assert_eq!(err(approve(&r, &staged, json!({})).await), ErrorCode::Refused, "taken by the first");
    assert!(r.plugins.record(&PluginId("dev.i.once".into())).is_some());
}

#[tokio::test]
async fn an_approval_dies_when_the_manifest_changes() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.edit", "1.0.0", json!({})));
    let staged = link(&r, dir.path()).await.unwrap();
    write(dir.path(), &manifest("dev.i.edit", "1.0.0", json!({ "capabilities": { "run": ["sh"] } })));
    assert_eq!(err(approve(&r, &staged, json!({})).await), ErrorCode::Refused);
    assert!(r.plugins.row(&PluginId("dev.i.edit".into())).is_none(), "nothing installed");
}

#[tokio::test]
async fn a_stage_is_its_makers_and_a_window_needs_its_approval() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.win", "1.0.0", json!({})));
    let window = r.caller(&owner()).by_ticket();
    let staged = r.call_by(&window, "plugin.link", json!({ "path": dir.path().to_str().unwrap() })).await.unwrap();
    let stage = json!({ "stage": staged["stage"] });
    assert_eq!(err(r.call_by(&window, "plugin.approve", stage.clone()).await), ErrorCode::Refused, "no approval");
    let read = r.call_by(&window, "plugin.staged", stage.clone()).await.unwrap();
    assert_eq!(read["manifestHash"], staged["manifestHash"], "the stage is kept");
    let what = agentloft_protocol::Approve::Install {
        stage: agentloft_protocol::StageId(staged["stage"].as_str().unwrap().into()),
        manifest_hash: staged["manifestHash"].as_str().unwrap().into(),
        old_data: None,
        enable_in: None,
        open_types: true,
    };
    let now = crate::ports::Clock::now(r.state.clock.as_ref()).0;
    let approval = r.links.approvals.mint(what, now).unwrap().0.text().to_string();
    let with = json!({ "stage": staged["stage"], "approval": approval });
    r.call_by(&window, "plugin.approve", with).await.unwrap();
}

/// A window's approval names what the system dialog worded: the project it turns on in, the old data's fate. A call
/// that adds either to an approval minted without it is refused.
#[tokio::test]
async fn a_window_approval_binds_the_project_and_the_old_data() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.bind", "1.0.0", json!({})));
    let window = r.caller(&owner()).by_ticket();
    let staged = r.call_by(&window, "plugin.link", json!({ "path": dir.path().to_str().unwrap() })).await.unwrap();
    let mint = |what: agentloft_protocol::Approve| {
        let now = crate::ports::Clock::now(r.state.clock.as_ref()).0;
        r.links.approvals.mint(what, now).unwrap().0.text().to_string()
    };
    let install = |enable_in: Option<agentloft_protocol::ProjectId>| agentloft_protocol::Approve::Install {
        stage: agentloft_protocol::StageId(staged["stage"].as_str().unwrap().into()),
        manifest_hash: staged["manifestHash"].as_str().unwrap().into(),
        old_data: None,
        enable_in,
        open_types: true,
    };
    let bare = mint(install(None));
    let p1 = r.p1.0.clone();
    let on_p1 = json!({ "stage": staged["stage"], "enableIn": p1, "approval": bare });
    assert_eq!(
        err(r.call_by(&window, "plugin.approve", on_p1).await),
        ErrorCode::Refused,
        "the dialog named no project"
    );
    assert!(r.plugins.row(&PluginId("dev.i.bind".into())).is_none());
    let named = mint(install(Some(r.p1.clone())));
    let on_p1 = json!({ "stage": staged["stage"], "enableIn": p1, "approval": named });
    r.call_by(&window, "plugin.approve", on_p1).await.unwrap();
    assert!(r.plugins.row(&PluginId("dev.i.bind".into())).unwrap().on.contains(&r.p1));
}

/// A stage says which files open with it from now on; the person's no, the window's approval says too.
#[tokio::test]
async fn a_stage_says_what_it_opens_and_the_person_may_say_no() {
    let r = rig(&[]);
    let opens = json!({ "contributes": {
        "views": [{ "id": "v", "page": "v/index.html", "hosts": ["file"], "title": "V" }],
        "openers": [{ "id": "o", "title": "O", "view": "v", "files": [".sh", ".md", "*"] }],
    } });
    let made = |id: &str| {
        let dir = folder(&manifest(id, "1.0.0", opens.clone()));
        std::fs::create_dir(dir.path().join("v")).unwrap();
        std::fs::write(dir.path().join("v/index.html"), "").unwrap();
        dir
    };
    let first = made("dev.i.first");
    let staged = link(&r, first.path()).await.unwrap();
    assert_eq!(staged["takes"], json!(["Opens .sh and .md files"]));
    approve(&r, &staged, json!({ "enableIn": r.p1.0 })).await.unwrap();
    let again = link(&r, first.path()).await.unwrap();
    assert_eq!(again.get("takes"), None, "an update takes nothing");
    let gone = json!({ "plugin": "dev.i.first", "deleteData": false });
    r.call(&owner(), "plugin.uninstall", gone).await.unwrap();
    let e = err(approve(&r, &again, json!({})).await);
    assert_eq!(e, ErrorCode::Refused, "it said nothing of what a new install takes");
    let staged = link(&r, first.path()).await.unwrap();
    approve(&r, &staged, json!({ "enableIn": r.p1.0 })).await.unwrap();

    let second = made("dev.i.second");
    let window = r.caller(&owner()).by_ticket();
    let path = json!({ "path": second.path().to_str().unwrap() });
    let staged = r.call_by(&window, "plugin.link", path).await.unwrap();
    assert_eq!(staged["takes"], json!(["Opens .sh and .md files, instead of O"]));
    let mint = |open_types: bool| {
        let what = agentloft_protocol::Approve::Install {
            stage: agentloft_protocol::StageId(staged["stage"].as_str().unwrap().into()),
            manifest_hash: staged["manifestHash"].as_str().unwrap().into(),
            old_data: None,
            enable_in: None,
            open_types,
        };
        let now = crate::ports::Clock::now(r.state.clock.as_ref()).0;
        r.links.approvals.mint(what, now).unwrap().0.text().to_string()
    };
    let rules = || r.d.plugin_store().read(crate::domain::files::load_rules).unwrap().0.len();
    let before = rules();
    let takes = json!({ "stage": staged["stage"], "approval": mint(false) });
    assert_eq!(
        err(r.call_by(&window, "plugin.approve", takes).await),
        ErrorCode::Refused,
        "the dialog said it does not"
    );
    let no = json!({ "stage": staged["stage"], "openTypes": false, "approval": mint(false) });
    r.call_by(&window, "plugin.approve", no).await.unwrap();
    assert_eq!(rules(), before, "only offered");
}

/// An uninstalled plugin's blobs go with it, data kept or not: a later install under its id reads none of them.
#[tokio::test]
async fn uninstall_removes_the_plugins_blobs() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.blob", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    let id = PluginId("dev.i.blob".into());
    let blobs = r.state.plugins.blobs.clone();
    let blob = blobs.put_from(&id, "text/plain", 2, &mut &b"hi"[..]).unwrap();
    assert!(blobs.open(&id, &blob).is_some());
    r.call(&owner(), "plugin.uninstall", json!({ "plugin": "dev.i.blob", "deleteData": false })).await.unwrap();
    assert!(blobs.open(&id, &blob).is_none(), "the blob went with the plugin");
}

/// What a stage judged is judged again when it is approved: another origin installed meanwhile, or a command taken
/// meanwhile, refuses the older stage; an install drops the id's other stages.
#[tokio::test]
async fn a_stage_is_judged_again_when_approved() {
    let r = rig(&[]);
    let (x, y) =
        (folder(&manifest("dev.i.twice", "1.0.0", json!({}))), folder(&manifest("dev.i.twice", "1.0.0", json!({}))));
    let from_x = link(&r, x.path()).await.unwrap();
    let from_y = link(&r, y.path()).await.unwrap();
    approve(&r, &from_y, json!({})).await.unwrap();
    assert_eq!(
        err(approve(&r, &from_x, json!({})).await),
        ErrorCode::Refused,
        "installed from another folder meanwhile"
    );
    let row = r.plugins.row(&PluginId("dev.i.twice".into())).unwrap();
    assert!(
        matches!(row.source, agentloft_protocol::PluginSource::Linked { ref path } if path.contains(y.path().file_name().unwrap().to_str().unwrap()))
    );
    let bee = json!({ "contributes": { "commands": [{ "name": "bee", "summary": "s" }] } });
    let (a, b) = (folder(&manifest("dev.i.ca", "1.0.0", bee.clone())), folder(&manifest("dev.i.cb", "1.0.0", bee)));
    let (sa, sb) = (link(&r, a.path()).await.unwrap(), link(&r, b.path()).await.unwrap());
    approve(&r, &sa, json!({})).await.unwrap();
    assert_eq!(err(approve(&r, &sb, json!({})).await), ErrorCode::Refused, "bee was taken meanwhile");
    assert!(r.plugins.row(&PluginId("dev.i.cb".into())).is_none());
}

/// An app plugin taken off one project while still on in another (turned off there, or the project removed): its one
/// backend restarts, so nothing it held for that project (watches, children, a cwd there) outlives the change.
#[tokio::test]
async fn an_app_plugin_leaving_one_project_restarts_its_backend() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.both", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    let id = PluginId("dev.i.both".into());
    let on = |project: &agentloft_protocol::ProjectId, on: bool| json!({ "plugin": "dev.i.both", "project": project.0, "on": on });
    for p in [&r.p1, &r.p2] {
        r.call(&owner(), "plugin.enable", on(p, true)).await.unwrap();
    }
    let restarts = || r.hosts.restarts.lock().unwrap().iter().filter(|(p, _)| *p == id).count();
    assert_eq!(restarts(), 0);
    r.call(&owner(), "plugin.enable", on(&r.p2, false)).await.unwrap();
    assert_eq!(restarts(), 1, "off in p2, still on in p1");
    r.call(&owner(), "plugin.enable", on(&r.p2, true)).await.unwrap();
    remove_project(&r, &r.p2).await;
    tokio::task::yield_now().await;
    assert_eq!(restarts(), 2, "p2 removed, still on in p1");
}

/// A fetch takes a stage's place before it starts: with every place taken, a git stage is refused before any git
/// runs (here, before its address is even looked at).
#[tokio::test]
async fn a_fetch_waits_for_a_free_stage_before_it_starts() {
    let r = rig(&[]);
    let dirs: Vec<_> = (0..crate::plugins::install::MAX_STAGES)
        .map(|i| folder(&manifest(&format!("dev.i.full{i}"), "1.0.0", json!({}))))
        .collect();
    for d in &dirs {
        link(&r, d.path()).await.unwrap();
    }
    let e = stage(&r, json!({ "kind": "git", "url": "https://127.0.0.1/x", "tag": "v1" })).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Limited, "{e:?}");
}

#[tokio::test]
async fn a_command_clash_refuses_the_install() {
    let r = rig(&[]);
    let bee = json!({ "contributes": { "commands": [{ "name": "bee", "summary": "s" }] } });
    let a = folder(&manifest("dev.i.a", "1.0.0", bee.clone()));
    let staged = link(&r, a.path()).await.unwrap();
    approve(&r, &staged, json!({})).await.unwrap();
    let b = folder(&manifest("dev.i.b", "1.0.0", bee));
    let e = link(&r, b.path()).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused);
    assert!(e.message.contains("bee") && e.message.contains("dev.i.a"), "{}", e.message);
}

#[tokio::test]
async fn a_downgrade_is_never_silent() {
    let r = rig(&[]);
    let repo = Repo::new();
    tagged(&repo, &manifest("dev.i.down", "1.2.0", json!({})), "v1.2.0");
    tagged(&repo, &manifest("dev.i.down", "1.1.0", json!({})), "v1.1.0");
    let stage = |tag: &str| json!({ "source": { "kind": "git", "url": url(&repo), "tag": tag } });
    let first = r.call(&owner(), "plugin.stage", stage("v1.2.0")).await.unwrap();
    assert!(first["source"]["commit"].as_str().is_some_and(|c| c.len() == 40), "{first}");
    approve(&r, &first, json!({})).await.unwrap();
    let older = r.call(&owner(), "plugin.stage", stage("v1.1.0")).await.unwrap();
    assert_eq!(older["downgrade"], true);
    assert_eq!(older["installed"]["version"], "1.2.0");
    assert_eq!(err(approve(&r, &older, json!({})).await), ErrorCode::BadParams);
    approve(&r, &older, json!({ "downgrade": true })).await.unwrap();
    assert_eq!(r.plugins.row(&PluginId("dev.i.down".into())).unwrap().version, "1.1.0");
    let kept = r.plugins.dirs().packages.join("dev.i.down");
    assert_eq!(std::fs::read_dir(kept).unwrap().count(), 2, "each version's package stays as it was");
}

#[tokio::test]
async fn an_id_from_another_repo_is_refused() {
    let r = rig(&[]);
    let (one, two) = (Repo::new(), Repo::new());
    tagged(&one, &manifest("dev.i.bound", "1.0.0", json!({})), "v1");
    tagged(&two, &manifest("dev.i.bound", "2.0.0", json!({})), "v2");
    let first = stage(&r, json!({ "kind": "git", "url": url(&one), "tag": "v1" })).await.unwrap();
    approve(&r, &first, json!({})).await.unwrap();
    let e = stage(&r, json!({ "kind": "git", "url": url(&two), "tag": "v2" })).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused);
    assert!(e.message.contains("uninstall"), "{}", e.message);
    let staging = std::fs::read_dir(&r.plugins.dirs().staging).unwrap().filter_map(|e| e.ok());
    assert!(staging.filter(|e| e.file_name() != "home").count() == 0, "a refused fetch leaves nothing in staging");
}

#[tokio::test]
async fn another_source_must_be_told_about_old_data() {
    let r = rig(&[]);
    let first = folder(&manifest("dev.i.old", "1.0.0", json!({})));
    approve(&r, &link(&r, first.path()).await.unwrap(), json!({})).await.unwrap();
    r.call(&owner(), "plugin.uninstall", json!({ "plugin": "dev.i.old", "deleteData": false })).await.unwrap();
    let second = folder(&manifest("dev.i.old", "1.0.0", json!({})));
    let staged = link(&r, second.path()).await.unwrap();
    assert_eq!(staged["oldData"]["source"]["path"], first.path().canonicalize().unwrap().to_str().unwrap());
    assert_eq!(err(approve(&r, &staged, json!({})).await), ErrorCode::BadParams);
    approve(&r, &staged, json!({ "oldData": "keep" })).await.unwrap();
}

#[tokio::test]
async fn uninstall_stops_the_backends_and_says_so() {
    let r = rig(&["gone"]);
    r.call(&owner(), "plugin.uninstall", json!({ "plugin": "dev.t.gone", "deleteData": true })).await.unwrap();
    tokio::task::yield_now().await;
    let stops = r.hosts.inner.stops.lock().unwrap().clone();
    let gone = (PluginId("dev.t.gone".into()), None, agentloft_protocol::StopReason::Uninstall);
    // The stop waited for before the removal, and one after it for a backend a call started meanwhile.
    assert_eq!(stops, [gone.clone(), gone]);
    assert!(r.plugins.row(&PluginId("dev.t.gone".into())).is_none());
    let list = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    assert_eq!(list["plugins"], json!([]));
}

#[tokio::test]
async fn a_linked_update_is_staged_from_its_folder() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.up", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    let update = json!({ "source": { "kind": "update", "plugin": "dev.i.up" } });
    assert_eq!(err(r.call(&owner(), "plugin.stage", update.clone()).await), ErrorCode::Refused, "nothing new");
    write(dir.path(), &manifest("dev.i.up", "1.1.0", json!({ "capabilities": { "run": ["sh"] } })));
    let staged = r.call(&owner(), "plugin.stage", update).await.unwrap();
    assert_eq!(staged["installed"]["version"], "1.0.0");
    assert!(staged["permissions"].to_string().contains("sh"), "only what is new: {}", staged["permissions"]);
    let id = PluginId("dev.i.up".into());
    assert!(r.plugins.record(&id).unwrap().manifest.capabilities.run.is_empty(), "the old grants until approved");
    approve(&r, &staged, json!({})).await.unwrap();
    assert_eq!(r.plugins.record(&id).unwrap().manifest.capabilities.run, ["sh"]);
}

/// A newer version in the index is said of the installed plugin, from the index or its repository's address; its stage
/// is that version, and once approved nothing is said any more.
#[tokio::test]
async fn an_update_in_the_index_is_said_and_staged() {
    for from_git in [false, true] {
        let (index, plugin) = (Repo::new(), Repo::new());
        tagged(&plugin, &manifest("dev.i.new", "1.0.0", json!({})), "v1");
        let list = |version: &str, tag: &str| {
            let entry = json!({ "id": "dev.i.new", "name": "New", "repo": url(&plugin), "tag": tag, "version": version,
                "sdk": "^1.0" });
            index.write("index.json", &json!({ "version": 1, "plugins": [entry], "revoked": [] }).to_string());
            index.commit();
        };
        list("1.0.0", "v1");
        let r = rig_with(&[], false, Some(url(&index)));
        let source = match from_git {
            true => json!({ "kind": "git", "url": url(&plugin), "tag": "v1" }),
            false => json!({ "kind": "index", "id": "dev.i.new" }),
        };
        approve(&r, &stage(&r, source).await.unwrap(), json!({})).await.unwrap();
        let said = async || r.call(&owner(), "plugin.list", json!({})).await.unwrap()["plugins"][0]["update"].clone();
        r.call(&owner(), "plugin.index.list", json!({ "refresh": true })).await.unwrap();
        assert_eq!(said().await, json!(null), "the same version");

        tagged(&plugin, &manifest("dev.i.new", "1.1.0", json!({ "capabilities": { "run": ["sh"] } })), "v2");
        list("1.1.0", "v2");
        r.call(&owner(), "plugin.index.list", json!({ "refresh": true })).await.unwrap();
        assert_eq!(said().await, json!({ "version": "1.1.0" }));
        let staged = stage(&r, json!({ "kind": "update", "plugin": "dev.i.new" })).await.unwrap();
        assert_eq!((&staged["plugin"]["version"], &staged["installed"]["version"]), (&json!("1.1.0"), &json!("1.0.0")));
        assert_eq!(staged["permissions"].as_array().unwrap().len(), 1, "what is new is asked");
        approve(&r, &staged, json!({})).await.unwrap();
        assert_eq!(said().await, json!(null), "up to date");
    }
}

#[tokio::test]
async fn a_revoked_plugin_stops_when_the_index_says_so() {
    let index = Repo::new();
    let plugin = Repo::new();
    let commit = tagged(&plugin, &manifest("dev.i.rev", "1.0.0", json!({})), "v1");
    let entry = json!({ "id": "dev.i.rev", "name": "Rev", "repo": url(&plugin), "tag": "v1", "version": "1.0.0",
        "sdk": "^1.0" });
    let newer = json!({ "id": "dev.i.new", "name": "New", "repo": url(&plugin), "tag": "v1", "version": "1.0.0",
        "sdk": "^9.0" });
    index.write("index.json", &json!({ "version": 1, "plugins": [entry, newer], "revoked": [] }).to_string());
    index.commit();
    let r = rig_with(&[], false, Some(url(&index)));
    let list = r.call(&owner(), "plugin.index.list", json!({})).await.unwrap();
    assert_eq!(list["entries"][0]["id"], "dev.i.rev");
    assert_eq!(list["hidden"][0]["needs"], "agentloft >= 9.0", "an entry for a newer sdk is hidden");
    let staged = stage(&r, json!({ "kind": "index", "id": "dev.i.rev" })).await.unwrap();
    assert_eq!(staged["source"]["kind"], "index");
    approve(&r, &staged, json!({})).await.unwrap();
    let revoked = json!({ "id": "dev.i.rev", "commit": commit, "reason": "it sends your files away" });
    index.write("index.json", &json!({ "version": 1, "plugins": [], "revoked": [revoked] }).to_string());
    index.commit();
    r.call(&owner(), "plugin.index.list", json!({ "refresh": true })).await.unwrap();
    tokio::task::yield_now().await;
    let id = PluginId("dev.i.rev".into());
    assert!(r.plugins.record(&id).is_none(), "nothing of it runs");
    let list = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    assert_eq!(list["plugins"][0]["state"], "revoked");
    assert_eq!(list["plugins"][0]["revokedReason"], "it sends your files away");
    let stops = r.hosts.inner.stops.lock().unwrap().clone();
    assert!(stops.iter().any(|(p, _, _)| *p == id), "{stops:?}");
}

/// An index revokes only what was installed through it (or from its entry's repo): a linked folder, or a git install
/// from another repo, that shares the id stays as approved (ADR 0030: a forged index cannot change what is approved).
#[tokio::test]
async fn a_revocation_reaches_only_what_came_from_that_entry() {
    let index = Repo::new();
    let other = Repo::new();
    let commit = tagged(&other, &manifest("dev.i.git", "1.0.0", json!({})), "v1");
    let revoked = json!([{ "id": "dev.i.mine", "reason": "bad" }, { "id": "dev.i.git", "reason": "bad" }]);
    index.write("index.json", &json!({ "version": 1, "plugins": [], "revoked": [] }).to_string());
    index.commit();
    let r = rig_with(&[], false, Some(url(&index)));
    let dir = folder(&manifest("dev.i.mine", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    let staged = stage(&r, json!({ "kind": "git", "url": url(&other), "tag": "v1" })).await.unwrap();
    approve(&r, &staged, json!({})).await.unwrap();
    index.write("index.json", &json!({ "version": 1, "plugins": [], "revoked": revoked }).to_string());
    index.commit();
    r.call(&owner(), "plugin.index.list", json!({ "refresh": true })).await.unwrap();
    tokio::task::yield_now().await;
    for id in ["dev.i.mine", "dev.i.git"] {
        let row = r.plugins.row(&PluginId(id.into())).unwrap();
        assert_eq!(row.state, crate::domain::plugins::RowState::Ok, "{id} was not installed through the index");
    }
    let _ = commit;
}

#[tokio::test]
async fn the_index_address_is_the_setting_unless_a_test_names_one() {
    let r = rig(&[]);
    assert_eq!(
        super::index_url(&r.state).unwrap(),
        crate::domain::settings::PLUGIN_INDEX,
        "the public index by default"
    );
    let mine = "https://example.dev/my-index";
    crate::ports::SettingsStore::set(r.state.settings_store.as_ref(), SettingChange::PluginIndex(mine.into())).unwrap();
    assert_eq!(super::index_url(&r.state).unwrap(), mine);
    let r = rig_with(&[], false, Some("file:///knob".into()));
    assert_eq!(super::index_url(&r.state).unwrap(), "file:///knob", "a test daemon's knob wins");
}

/// The daily look fetches only while an owner client is connected and only when the index is a day old; a
/// revocation it reads stops the plugin without anyone opening Discover.
#[tokio::test]
async fn the_daily_look_applies_a_revocation_while_an_owner_is_connected() {
    let index = Repo::new();
    let plugin = Repo::new();
    let commit = tagged(&plugin, &manifest("dev.i.day", "1.0.0", json!({})), "v1");
    let entry = json!({ "id": "dev.i.day", "name": "Day", "repo": url(&plugin), "tag": "v1", "version": "1.0.0",
        "sdk": "^1.0" });
    index.write("index.json", &json!({ "version": 1, "plugins": [entry], "revoked": [] }).to_string());
    index.commit();
    let r = rig_with(&[], false, Some(url(&index)));
    let staged = stage(&r, json!({ "kind": "index", "id": "dev.i.day" })).await.unwrap();
    approve(&r, &staged, json!({})).await.unwrap();
    let revoked = json!({ "id": "dev.i.day", "commit": commit, "reason": "bad" });
    index.write("index.json", &json!({ "version": 1, "plugins": [], "revoked": [revoked] }).to_string());
    index.commit();
    let id = PluginId("dev.i.day".into());
    let age = |r: &Rig| r.plugins.index.lock().unwrap().as_mut().unwrap().at -= super::INDEX_EVERY_MS;

    age(&r);
    assert!(!super::index_tick(&r.state).await, "no owner client: no fetch");
    let shell = crate::access::Identity::LocalShell;
    r.fanout.add(shell.clone(), crate::outbox::Outbox::new(shell, r.state.clone(), Default::default()));
    assert!(!super::index_tick(&r.state).await, "aloft is not a client");
    r.fanout.add(owner(), crate::outbox::Outbox::new(owner(), r.state.clone(), Default::default()));
    assert!(super::index_tick(&r.state).await);
    assert!(r.plugins.record(&id).is_none(), "the revocation stopped it");
    let stops = r.hosts.stops.lock().unwrap().clone();
    assert!(
        stops.iter().any(|(p, _, row)| p == &id && row.as_deref() == Some("Ok 1.0.0")),
        "stopped while still installed, before the revocation is recorded: {stops:?}"
    );
    assert!(!super::index_tick(&r.state).await, "fresh: no second fetch");
}

/// Views that give `dev.t.one` a standing settings view, and note each `removed` with the projects the plugin is
/// still on in then.
#[derive(Default)]
struct SettingsViews {
    records: std::sync::OnceLock<std::sync::Arc<crate::plugins::registry::Plugins>>,
    removed: std::sync::Mutex<Vec<(PluginId, Vec<agentloft_protocol::ProjectId>)>>,
    projects_removed: std::sync::Mutex<Vec<agentloft_protocol::ProjectId>>,
    updated: std::sync::Mutex<Vec<PluginId>>,
    placed: std::sync::Mutex<Vec<agentloft_protocol::ProjectId>>,
    raised: std::sync::Mutex<Vec<agentloft_protocol::PlacementId>>,
}

mod views {
    use std::collections::BTreeSet;

    use agentloft_protocol::*;

    use crate::plugins::fake::NotBuilt;
    use crate::plugins::ports::*;
    use crate::router::ConnectionId;

    /// The stand-in's answers, but every plugin has a standing settings view: 9 for the app, 10 in a project.
    impl Views for super::SettingsViews {
        fn settings_view(&self, _: &PluginId, project: Option<&ProjectId>) -> Option<PlacementId> {
            Some(PlacementId(if project.is_some() { 10 } else { 9 }))
        }
        fn shown_projects(&self) -> BTreeSet<ProjectId> {
            Views::shown_projects(&NotBuilt)
        }
        fn removed(&self, p: &PluginId) {
            let on = self.records.get().and_then(|r| r.record(p)).map(|r| r.on.iter().cloned().collect());
            self.removed.lock().unwrap().push((p.clone(), on.unwrap_or_default()));
        }
        fn project_removed(&self, project: &ProjectId) {
            self.projects_removed.lock().unwrap().push(project.clone());
        }
        fn updated(&self, p: &PluginId) {
            self.updated.lock().unwrap().push(p.clone());
        }
        fn place_panels(&self, _: &PluginId, project: &ProjectId) {
            self.placed.lock().unwrap().push(project.clone());
        }
        fn panel(&self, _: &PluginId, _: &ProjectId, _: &str) -> Result<PlacementId, WireError> {
            Ok(PlacementId(5))
        }
        fn open(&self, by: &HostKey, p: HostViewsOpenParams) -> Result<HostViewsOpenResult, WireError> {
            Views::open(&NotBuilt, by, p)
        }
        fn close(&self, at: PlacementId, how: &str) -> Result<(), WireError> {
            Views::close(&NotBuilt, at, how)
        }
        fn raise(&self, at: PlacementId) -> Result<(), WireError> {
            self.raised.lock().unwrap().push(at);
            Views::raise(&NotBuilt, at)
        }
        fn set(&self, p: HostViewsSetParams) -> Result<(), WireError> {
            Views::set(&NotBuilt, p)
        }
        fn list(&self, by: &HostKey, view: Option<&str>, project: Option<&ProjectId>) -> Vec<PlacementInfo> {
            Views::list(&NotBuilt, by, view, project)
        }
        fn attach(&self, who: Attacher, at: PlacementId) -> Result<ViewAttachResult, WireError> {
            Views::attach(&NotBuilt, who, at)
        }
        fn detach(&self, c: ConnectionId, at: PlacementId, i: InstanceId) -> Result<(), WireError> {
            Views::detach(&NotBuilt, c, at, i)
        }
        fn shown(&self, c: ConnectionId, p: &ViewShownParams) -> Result<(), WireError> {
            Views::shown(&NotBuilt, c, p)
        }
        fn dirty(&self, c: ConnectionId, p: &ViewDirtyParams) -> Result<(), WireError> {
            Views::dirty(&NotBuilt, c, p)
        }
        fn disconnected(&self, c: ConnectionId) {
            Views::disconnected(&NotBuilt, c)
        }
        fn infos(&self) -> Vec<ViewInfo> {
            Views::infos(&NotBuilt)
        }
    }
}

/// An app plugin's settings view is named; a project plugin's is per project, and plugin.list names no project.
#[tokio::test]
async fn the_list_names_an_app_plugins_settings_view() {
    let r = rig_full(&["one"], false, None, Some(std::sync::Arc::new(SettingsViews::default())));
    let dir = folder(&manifest("dev.i.app", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    let list = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    let rows = list["plugins"].as_array().unwrap();
    let view = |id: &str| rows.iter().find(|p| p["id"] == id).unwrap()["settingsView"].clone();
    assert_eq!(view("dev.i.app"), 9);
    assert_eq!(view("dev.t.one"), Value::Null, "a project plugin listed without a project");
    let list = r.call(&owner(), "plugin.list", json!({ "project": r.p1.0 })).await.unwrap();
    let rows = list["plugins"].as_array().unwrap();
    let view = |id: &str| rows.iter().find(|p| p["id"] == id).unwrap()["settingsView"].clone();
    assert_eq!(view("dev.t.one"), 10, "that project's");
    assert_eq!(view("dev.i.app"), 9, "an app plugin's has no project");
    let gone = r.call(&owner(), "plugin.list", json!({ "project": "nope" })).await.unwrap_err();
    assert_eq!(gone.code, ErrorCode::Refused, "an unknown project is refused");
}

/// Turning a plugin off in a project closes its views there (design §Placement), once it is recorded off: the views
/// runtime keeps those of the projects it is still on in. Turning it on closes none.
#[tokio::test]
async fn turning_a_plugin_off_closes_its_views_there() {
    let views = std::sync::Arc::new(SettingsViews::default());
    let r = rig_full(&["one"], false, None, Some(views.clone()));
    views.records.set(r.plugins.clone()).ok().unwrap();
    let one = PluginId("dev.t.one".into());
    r.call(&owner(), "plugin.enable", json!({ "plugin": one, "project": r.p1, "on": false })).await.unwrap();
    assert_eq!(*views.removed.lock().unwrap(), vec![(one.clone(), vec![r.p2.clone()])], "after it is off in p1");
    r.call(&owner(), "plugin.enable", json!({ "plugin": one, "project": r.p1, "on": true })).await.unwrap();
    assert_eq!(views.removed.lock().unwrap().len(), 1, "on closes nothing");
    r.call(&owner(), "plugin.enable", json!({ "plugin": one, "project": null, "on": false })).await.unwrap();
    assert_eq!(views.removed.lock().unwrap().last(), Some(&(one, vec![])), "off everywhere");
}

/// Removing a project takes its plugins off there: it is no longer on in it (nor shown to its guests), the backend
/// that served it stops, and its views close while its layout is still there. An app plugin on only there stops too.
#[tokio::test]
async fn removing_a_project_takes_its_plugins_off_there() {
    let views = std::sync::Arc::new(SettingsViews::default());
    let r = rig_full(&["one"], false, None, Some(views.clone()));
    let dir = folder(&manifest("dev.i.app", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({ "enableIn": r.p1.0 })).await.unwrap();
    let (one, app) = (PluginId("dev.t.one".into()), PluginId("dev.i.app".into()));
    remove_project(&r, &r.p1).await;
    assert_eq!(r.plugins.record(&one).unwrap().on, [r.p2.clone()].into());
    assert!(r.plugins.record(&app).is_none_or(|a| a.on.is_empty()), "on nowhere now");
    settle().await;
    let mut stops = r.hosts.inner.stops.lock().unwrap().clone();
    stops.sort_by(|a, b| a.0.cmp(&b.0));
    use agentloft_protocol::StopReason::Disabled;
    assert_eq!(stops, vec![(app.clone(), None, Disabled), (one.clone(), Some(r.p1.clone()), Disabled)]);
    assert_eq!(*views.projects_removed.lock().unwrap(), vec![r.p1.clone()]);
    let list = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    let row = list["plugins"].as_array().unwrap().iter().find(|p| p["id"] == "dev.t.one").cloned().unwrap();
    assert_eq!(row["on"], json!([r.p2.0]), "the list says so");
}

/// A person's close waits for the person (row 31): a dirty view's question may stand for minutes, not the 10 s of
/// a plain call, so `view.close` takes a long limit, its most as its default.
#[tokio::test]
async fn a_persons_close_may_wait_minutes() {
    use crate::ports::Placements as _;
    let r = rig(&["one"]);
    let new = crate::ports::NewPlacement {
        project: r.p1.clone(),
        plugin: PluginId("dev.t.one".into()),
        view: "v".into(),
        key: None,
        params: None,
        title: None,
        hosts: vec![agentloft_protocol::ViewHost::Tab],
        spot: crate::plugins::views::Spot::Tab,
        overlay: None,
        send_to: None,
    };
    let (crate::ports::Opened::New(id) | crate::ports::Opened::Existing(id)) = r.d.open_placement(new).unwrap();
    let ask = |ms| crate::router::Ask { cause: None, timeout_ms: Some(ms) };
    let close = json!({ "project": r.p1, "placement": id });
    let d = r.router.handle(&r.state, &r.caller(&owner()), "view.close", close.clone(), ask(300_000));
    if let crate::router::Answer::Now(e) = &d.answer {
        panic!("five minutes asked: {e:?}");
    }
    let d = r.router.handle(&r.state, &r.caller(&owner()), "view.close", close, ask(300_001));
    assert!(matches!(d.answer, crate::router::Answer::Now(Err(_))), "past the most: refused");
}

/// Being shown to guests is not an ask: the words leave it out and the stage says it on its own. A plugin's kept
/// secrets count its sign-ins apart from its secret settings.
#[tokio::test]
async fn guests_are_not_an_ask_and_a_secret_setting_is_not_a_sign_in() {
    use crate::plugins::ports::{SecretKey, SecretStore};
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.aware", "1.0.0", json!({ "guests": { "aware": true } })));
    let staged = link(&r, dir.path()).await.unwrap();
    assert_eq!(staged["guestAware"], json!(true), "{staged}");
    let keys: Vec<&str> =
        staged["permissions"].as_array().unwrap().iter().map(|p| p["key"].as_str().unwrap()).collect();
    assert!(!keys.contains(&"guests"), "{keys:?}");
    approve(&r, &staged, json!({})).await.unwrap();
    let key = |name: &str| SecretKey { plugin: PluginId("dev.i.aware".into()), project: None, name: name.into() };
    let store = r.plugins.manager().unwrap().secrets.clone();
    SecretStore::set(&*store, &key("setting:token"), "a").unwrap();
    SecretStore::set(&*store, &key("oauth:github.com"), "b").unwrap();
    let list = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    let row = list["plugins"].as_array().unwrap().iter().find(|p| p["id"] == "dev.i.aware").unwrap().clone();
    assert_eq!((row["data"]["secrets"].clone(), row["data"]["signIns"].clone()), (json!(2), json!(1)), "{row}");
}

/// Drives `call` until a stop is asked (the gate holds it open), then drops it, as a closed window drops its call;
/// then lets the stop end and gives the work up to 10,000 short waits to be done.
async fn dropped_mid_stop(
    r: &Rig,
    call: impl std::future::Future<Output = Result<Value, WireError>>,
    done: impl Fn() -> bool,
) -> bool {
    let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
    *r.hosts.stop_gate.lock().unwrap() = Some(gate.clone());
    let asked = r.hosts.stops.lock().unwrap().len();
    {
        let mut call = std::pin::pin!(call);
        let mut turns = 0;
        while r.hosts.stops.lock().unwrap().len() == asked {
            assert!(turns < 10_000, "no stop was asked");
            turns += 1;
            tokio::select! {
                biased;
                got = &mut call => panic!("the call ended before its stop: {got:?}"),
                _ = tokio::time::sleep(std::time::Duration::from_millis(1)) => {}
            }
        }
    }
    gate.add_permits(100);
    *r.hosts.stop_gate.lock().unwrap() = None;
    for _ in 0..10_000 {
        if done() {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(1)).await;
    }
    false
}

/// Uninstall, an update's approval and a revocation stop the backends and then record the change in a task of their
/// own, holding a turn-off across both: a caller that goes away mid-stop (its window closed) never leaves the plugin
/// stopped but still recorded as it was.
#[tokio::test]
async fn a_caller_gone_mid_stop_still_gets_the_change_recorded() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.gone", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({ "enableIn": r.p1.0 })).await.unwrap();
    let id = PluginId("dev.i.gone".into());
    // An update.
    write(dir.path(), &manifest("dev.i.gone", "1.0.1", json!({ "capabilities": { "net": ["api.example.dev"] } })));
    let staged = link(&r, dir.path()).await.unwrap();
    let call = approve(&r, &staged, json!({}));
    let updated = dropped_mid_stop(&r, call, || r.plugins.row(&id).is_some_and(|row| row.version == "1.0.1")).await;
    assert!(updated, "the update was recorded");
    // An uninstall.
    let me = owner();
    let call = r.call(&me, "plugin.uninstall", json!({ "plugin": "dev.i.gone", "deleteData": false }));
    let gone = dropped_mid_stop(&r, call, || {
        r.plugins.row(&id).is_some_and(|row| row.state == crate::domain::plugins::RowState::Removed)
    })
    .await;
    assert!(gone, "the uninstall was recorded");
    assert!(r.hosts.off_held.lock().unwrap().iter().all(|held| *held), "a turn-off was held at every stop");
}

#[tokio::test]
async fn a_caller_gone_mid_revoke_still_gets_it_recorded() {
    let index = Repo::new();
    let plugin = Repo::new();
    let commit = tagged(&plugin, &manifest("dev.i.revgone", "1.0.0", json!({})), "v1");
    let entry = json!({ "id": "dev.i.revgone", "name": "Rev", "repo": url(&plugin), "tag": "v1", "version": "1.0.0",
        "sdk": "^1.0" });
    index.write("index.json", &json!({ "version": 1, "plugins": [entry], "revoked": [] }).to_string());
    index.commit();
    let r = rig_with(&[], false, Some(url(&index)));
    let staged = stage(&r, json!({ "kind": "index", "id": "dev.i.revgone" })).await.unwrap();
    approve(&r, &staged, json!({})).await.unwrap();
    let revoked = json!({ "id": "dev.i.revgone", "commit": commit, "reason": "bad" });
    index.write("index.json", &json!({ "version": 1, "plugins": [], "revoked": [revoked] }).to_string());
    index.commit();
    let id = PluginId("dev.i.revgone".into());
    let me = owner();
    let call = r.call(&me, "plugin.index.list", json!({ "refresh": true }));
    let revoked = dropped_mid_stop(&r, call, || {
        r.plugins.row(&id).is_some_and(|row| row.state == crate::domain::plugins::RowState::Revoked)
    })
    .await;
    assert!(revoked, "the revocation was recorded");
    assert!(r.hosts.off_held.lock().unwrap().iter().all(|held| *held), "a turn-off was held at every stop");
}

/// An approval places the panels where it turned the plugin on itself: a project where the person switched it on while the
/// old version was stopping had its panels then, and they may have closed one since.
#[tokio::test]
async fn an_update_places_no_panel_where_the_person_switched_it_on_meanwhile() {
    let views = std::sync::Arc::new(SettingsViews::default());
    let r = rig_full(&[], false, None, Some(views.clone()));
    let dir = folder(&manifest("dev.i.race", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({ "enableIn": r.p1.0 })).await.unwrap();
    assert_eq!(*views.placed.lock().unwrap(), vec![r.p1.clone()]);
    write(dir.path(), &manifest("dev.i.race", "1.0.1", json!({})));
    let staged = link(&r, dir.path()).await.unwrap();
    let gate = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
    *r.hosts.stop_gate.lock().unwrap() = Some(gate.clone());
    let asked = r.hosts.stops.lock().unwrap().len();
    let meanwhile = async {
        while r.hosts.stops.lock().unwrap().len() == asked {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
        let on = json!({ "plugin": "dev.i.race", "project": r.p2.0, "on": true });
        r.call(&owner(), "plugin.enable", on).await.unwrap();
        assert_eq!(*views.placed.lock().unwrap(), vec![r.p1.clone(), r.p2.clone()]);
        *r.hosts.stop_gate.lock().unwrap() = None;
        gate.add_permits(100);
    };
    let (done, ()) = tokio::join!(approve(&r, &staged, json!({})), meanwhile);
    let on = done.unwrap()["plugin"]["on"].as_array().unwrap().len();
    assert_eq!(on, 2, "still on in both");
    assert_eq!(views.placed.lock().unwrap().len(), 2, "no panel a second time");
}

/// Show on the plugin's page: the panel may be an overlay by now, under another one, and its window waits for it on top.
#[tokio::test]
async fn the_panel_the_owner_asks_for_comes_up() {
    let views = std::sync::Arc::new(SettingsViews::default());
    let r = rig_full(&["one"], false, None, Some(views.clone()));
    let ask = json!({ "plugin": "dev.t.one", "project": r.p1.0, "view": "v" });
    let got = r.call(&owner(), "plugin.panel.open", ask).await.unwrap();
    assert_eq!(got["placement"], 5);
    assert_eq!(*views.raised.lock().unwrap(), vec![agentloft_protocol::PlacementId(5)]);
}

/// `project.remove` through the router, as the server calls it; it answers once the backends that served it stopped.
async fn remove_project(r: &Rig, project: &agentloft_protocol::ProjectId) {
    let mut router = crate::router::Router::default();
    crate::projects::register(&mut router);
    let ask = crate::router::Ask::default();
    match router.handle(&r.state, &r.caller(&owner()), "project.remove", json!({ "project": project }), ask).answer {
        crate::router::Answer::Now(out) => out.unwrap(),
        crate::router::Answer::Later { future, .. } => future.await.0.unwrap(),
    };
}

/// A removal whose caller goes away while the backends stop still ends: the project is deleted, not left retired
/// (hidden, its terminals running, its folder refused).
#[tokio::test]
async fn a_caller_gone_mid_project_removal_still_gets_it_removed() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.prj", "1.0.0", json!({ "scope": "project" })));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({ "enableIn": r.p1.0 })).await.unwrap();
    let mut router = crate::router::Router::default();
    crate::projects::register(&mut router);
    let ask = crate::router::Ask::default();
    let answer = router.handle(&r.state, &r.caller(&owner()), "project.remove", json!({ "project": r.p1 }), ask).answer;
    let call = async move {
        match answer {
            crate::router::Answer::Now(out) => out,
            crate::router::Answer::Later { future, .. } => future.await.0,
        }
    };
    let rows = || {
        let p = r.p1.0.clone();
        r.d.store()
            .read(|c| c.query_row("SELECT count(*) FROM projects WHERE id = ?1", [&p], |row| row.get::<_, i64>(0)))
    };
    assert_eq!(rows().unwrap(), 1);
    let removed = dropped_mid_stop(&r, call, || rows().is_ok_and(|n| n == 0)).await;
    assert!(removed, "the project's rows were deleted");
}

/// An update closes every placement of the plugin, in every project it is still on in (design: an update removes
/// the plugin's placements), so the new code's views start afresh; a first install closes none.
#[tokio::test]
async fn an_update_closes_all_of_the_plugins_placements() {
    let views = std::sync::Arc::new(SettingsViews::default());
    let r = rig_full(&[], false, None, Some(views.clone()));
    let dir = folder(&manifest("dev.i.upd", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({ "enableIn": r.p1.0 })).await.unwrap();
    assert!(views.updated.lock().unwrap().is_empty(), "a first install closes nothing");
    write(dir.path(), &manifest("dev.i.upd", "1.0.1", json!({ "capabilities": { "net": ["api.example.dev"] } })));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    assert_eq!(*views.updated.lock().unwrap(), [PluginId("dev.i.upd".into())]);
}

/// Removing a project stops the backends that served it and waits for them before it takes the plugins off it
/// (their stop hooks still have the project), with a turn-off held, then removes the project.
#[tokio::test]
async fn removing_a_project_stops_its_backends_before_taking_them_off_it() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.proj", "1.0.0", json!({ "scope": "project" })));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({ "enableIn": r.p1.0 })).await.unwrap();
    let id = PluginId("dev.i.proj".into());
    remove_project(&r, &r.p1).await;
    let at_stop = r.hosts.on_at_stop.lock().unwrap().clone();
    let first = at_stop.iter().find(|(p, _)| *p == id).expect("its backend was stopped");
    assert!(first.1.contains(&r.p1), "stopped while still on there: {at_stop:?}");
    assert!(r.plugins.row(&id).unwrap().on.is_empty(), "then taken off it");
    assert!(r.state.model.project(&r.p1).is_none(), "and the project is gone");
    assert!(r.hosts.off_held.lock().unwrap().iter().all(|held| *held), "a turn-off was held at every stop");
}

/// A plugin marked visible that the closure still hides names, per project, the linked plugins guests cannot
/// see that hold it back; marking those shows it, and its row is sent again although only the other one changed.
#[tokio::test]
async fn the_list_names_what_holds_a_plugin_back_from_guests() {
    let r = rig(&[]);
    let aware = |services: Value| json!({ "guests": { "aware": true }, "contributes": { "services": services } });
    let provider = folder(&manifest("dev.i.prov", "1.0.0", aware(json!({ "provides": { "echo": "1.0" } }))));
    let user = folder(&manifest("dev.i.user", "1.0.0", aware(json!({ "uses": { "echo": "^1.0" } }))));
    for dir in [&provider, &user] {
        approve(&r, &link(&r, dir.path()).await.unwrap(), json!({ "enableIn": r.p1.0 })).await.unwrap();
    }
    let (prov, user) = (PluginId("dev.i.prov".into()), PluginId("dev.i.user".into()));
    r.plugins.visibility(&user, &r.p1, true).unwrap();
    let list = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    let held = |list: &Value, id: &str| {
        list["plugins"].as_array().unwrap().iter().find(|p| p["id"] == id).unwrap()["guestsHeldBy"].clone()
    };
    assert_eq!(held(&list, "dev.i.user"), json!([{ "project": r.p1.0, "by": ["dev.i.prov"] }]));
    assert_eq!(held(&list, "dev.i.prov"), Value::Null, "not marked: nothing to explain");
    let window = crate::outbox::Outbox::new(owner(), r.state.clone(), Default::default());
    r.fanout.add(owner(), window.clone());
    r.plugins.visibility(&prov, &r.p1, true).unwrap();
    super::changed(&r.state, &r.plugins, &prov);
    let list = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    assert_eq!((held(&list, "dev.i.user"), held(&list, "dev.i.prov")), (Value::Null, Value::Null), "both seen");
    let told: Vec<Value> = crate::domain::tests::events(&window)
        .into_iter()
        .filter(|e| e.1 == "plugin.changed")
        .map(|e| e.2["plugin"].clone())
        .collect();
    let user_row = told.iter().find(|p| p["id"] == user.0).expect("the held plugin's row is sent again");
    assert_eq!(user_row.get("guestsHeldBy"), None);
}

/// The Plugins page shows "Check" only when the manifest says the plugin answers it.
#[tokio::test]
async fn the_list_says_when_a_plugin_answers_check() {
    let r = rig(&[]);
    for (id, setup) in [("dev.i.chk", json!({"setup": {"check": true}})), ("dev.i.nochk", json!({}))] {
        let dir = folder(&manifest(id, "1.0.0", setup));
        approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    }
    let list = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    let rows = list["plugins"].as_array().unwrap();
    let check = |id: &str| rows.iter().find(|p| p["id"] == id).unwrap()["setupCheck"].clone();
    assert_eq!(check("dev.i.chk"), true);
    assert_eq!(check("dev.i.nochk"), Value::Null, "absent when it does not");
}

/// A window loaded after an install shows it: state.sync carries the same plugin list plugin.list gives.
#[tokio::test]
async fn state_sync_lists_the_installed_plugins() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.sync", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    let mut router = crate::router::Router::default();
    crate::handlers::state::register(&mut router);
    let synced = router.dispatch(&r.state, &r.caller(&owner()), "state.sync", json!({})).unwrap();
    let listed = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    assert_eq!(synced["plugins"][0]["id"], "dev.i.sync", "{synced}");
    assert_eq!(synced["plugins"][0]["name"], "N");
    assert_eq!(synced["plugins"], listed["plugins"]);
}

/// This computer's person (the desktop app's main process, over the local shell) reads and approves a window's stage,
/// to word the system dialog from the daemon's record; no other device reaches it (`Stages::get_by`).
#[tokio::test]
async fn the_local_shell_reaches_a_windows_stage() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.desk", "1.0.0", json!({})));
    let window = r.caller(&owner()).by_ticket();
    let staged = r.call_by(&window, "plugin.link", json!({ "path": dir.path().to_str().unwrap() })).await.unwrap();
    let stage = json!({ "stage": staged["stage"] });
    let shell = crate::access::Identity::LocalShell;
    let read = r.call(&shell, "plugin.staged", stage.clone()).await.unwrap();
    assert_eq!(read["manifestHash"], staged["manifestHash"]);
    r.call(&shell, "plugin.approve", stage.clone()).await.unwrap();
    let list = r.call(&owner(), "plugin.list", json!({})).await.unwrap();
    assert_eq!(list["plugins"][0]["id"], "dev.i.desk");
    let gone = r.call_by(&window, "plugin.staged", stage).await.unwrap_err();
    assert_eq!((gone.code, gone.reason.as_deref()), (ErrorCode::Refused, Some("notFound")), "approved once");
    assert_eq!(super::reach(&owner()), Some(&owner()), "an owner device reaches only its own");
}

/// A missing or private index repository is said in the daemon's words with its address; git's own words (which read
/// like a sign-in problem) stay out of the answer.
#[tokio::test]
async fn an_unreadable_index_names_its_address_not_gits_words() {
    let gone = tempfile::tempdir().unwrap();
    let url = format!("file://{}", gone.path().join("no-such-index").display());
    let r = rig_with(&[], false, Some(url.clone()));
    let e = r.call(&owner(), "plugin.index.list", json!({})).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Failed);
    assert_eq!(e.message, format!("The index at {url} could not be read: it may not exist or may be private."));
    assert!(!e.message.contains("git") && !e.message.contains("fatal"), "{}", e.message);
}

#[test]
fn a_linked_folder_under_tilde_is_read_from_the_home_folder() {
    let home = tempfile::tempdir().unwrap();
    let real = home.path().canonicalize().unwrap();
    std::fs::create_dir(real.join("plug")).unwrap();
    write(&real.join("plug"), &manifest("dev.i.home", "1.0.0", json!({})));
    let (m, _, source) =
        super::read_folder("~/plug", Some(&real), std::path::Path::new("/nonexistent-data"), &[]).expect("expanded");
    assert_eq!(m.id.0, "dev.i.home");
    assert!(format!("{source:?}").contains(real.join("plug").to_str().unwrap()), "linked at its full path: {source:?}");
    let refused = |p: &str, home: Option<&std::path::Path>| {
        let e = super::read_folder(p, home, std::path::Path::new("/nonexistent-data"), &[]).map(|_| ()).expect_err(p);
        (e.code, e.message)
    };
    assert_eq!(refused("plug", Some(&real)), (ErrorCode::BadParams, "a folder is a full path, or ~/…".into()));
    assert_eq!(refused("~root/plug", Some(&real)).1, "only ~/ is expanded, not another person's ~");
    assert_eq!(refused("~/plug", None).1, "there is no home folder to expand ~ in");
}

/// Linking the home folder, a folder holding it, or one holding the data folder would let a backend read all of it
/// (its package folder is readable): each is refused, with or without a manifest in it, by any path that names it.
#[test]
fn the_home_folder_and_what_holds_it_or_the_data_are_not_linked() {
    let top = tempfile::tempdir().unwrap();
    let top = top.path().canonicalize().unwrap();
    let home = top.join("home");
    let data = top.join("srv").join("agentloft");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    std::os::unix::fs::symlink(&home, top.join("alias")).unwrap();
    for dir in [&home, &top, &top.join("srv"), &data] {
        write(dir, &manifest("dev.i.wide", "1.0.0", json!({})));
    }
    let words = "agentloft does not link your home folder or a folder that holds it; link the plugin's own folder.";
    for p in ["~", "~/..", top.to_str().unwrap(), top.join("srv").to_str().unwrap(), data.to_str().unwrap()] {
        let e = super::read_folder(p, Some(&home), &data, &[]).map(|_| ()).expect_err(p);
        assert_eq!((e.code, e.message.as_str()), (ErrorCode::Refused, words), "{p}");
    }
    let alias = top.join("alias");
    assert!(super::read_folder(alias.to_str().unwrap(), Some(&home), &data, &[]).is_err(), "a link to home is home");
    std::fs::create_dir(home.join("plug")).unwrap();
    write(&home.join("plug"), &manifest("dev.i.own", "1.0.0", json!({})));
    assert!(super::read_folder("~/plug", Some(&home), &data, &[]).is_ok(), "a folder inside home is fine");
}

/// A folder at or inside the data folder is not linked either (another plugin's data, a package, the store's
/// folder): the plugin would read what agentloft keeps.
#[test]
fn a_folder_inside_the_data_folder_is_not_linked() {
    let top = tempfile::tempdir().unwrap();
    let top = top.path().canonicalize().unwrap();
    let data = top.join("agentloft");
    let inside = data.join("plugins").join("data").join("dev.i.other");
    std::fs::create_dir_all(&inside).unwrap();
    write(&inside, &manifest("dev.i.in", "1.0.0", json!({})));
    std::os::unix::fs::symlink(&inside, top.join("alias")).unwrap();
    let words = "agentloft does not link its own data folder or a folder inside it; link the plugin's own folder.";
    for p in [inside.to_str().unwrap(), top.join("alias").to_str().unwrap()] {
        let e = super::read_folder(p, None, &data, &[]).map(|_| ()).expect_err(p);
        assert_eq!((e.code, e.message.as_str()), (ErrorCode::Refused, words), "{p}");
    }
}

/// Through the router, the daemon's own home is the one expanded: a missing folder there is not found, not refused.
/// (Only looked up, never made: the name is one nobody has.)
#[tokio::test]
async fn plugin_link_expands_tilde_with_the_daemons_home() {
    let r = rig(&[]);
    let e = r.call(&owner(), "plugin.link", json!({ "path": "~/agentloft-no-such-folder-7f3c" })).await.unwrap_err();
    assert_eq!((e.code, e.message.as_str()), (ErrorCode::BadParams, "no such folder"));
}

/// Uninstall and update stop the backend and wait for it before anything is recorded: its stop hook still runs under
/// the version it is (D77's order); an update then closes the old version's placements.
#[tokio::test]
async fn uninstall_and_update_stop_the_backend_first() {
    let views = std::sync::Arc::new(SettingsViews::default());
    let r = rig_full(&[], false, None, Some(views.clone()));
    let _ = views.records.set(r.plugins.clone());
    let dir = folder(&manifest("dev.i.order", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    let id = PluginId("dev.i.order".into());
    std::fs::write(dir.path().join("plugin.json"), manifest("dev.i.order", "1.0.1", json!({})).to_string()).unwrap();
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    let stops = r.hosts.stops.lock().unwrap().clone();
    assert_eq!(stops[0], (id.clone(), StopReason::Update, Some("Ok 1.0.0".into())), "the old version stops first");
    let after = stops.len();
    assert!(views.updated.lock().unwrap().contains(&id), "the old version's placements close");
    r.call(&owner(), "plugin.uninstall", json!({ "plugin": "dev.i.order", "deleteData": false })).await.unwrap();
    let stops = r.hosts.stops.lock().unwrap().clone();
    assert_eq!(stops[after], (id, StopReason::Uninstall, Some("Ok 1.0.1".into())), "stopped while still installed");
}

/// A fetch (a stage or the index) stops at the install limit the messages name ("git took longer than 60 s"), well
/// inside the call's own deadline.
#[test]
fn a_fetch_stops_at_the_install_limit() {
    assert_eq!(super::FETCH_LIMIT, crate::plugins::git::INSTALL_LIMITS.time);
    assert!(super::FETCH_LIMIT.as_secs() + 10 <= super::STAGE_SECS, "room to answer before the call's deadline");
}

/// A linked folder's change is approved only where a folder may be linked: the trusted device or the local shell,
/// and what is approved is the folder as it is at approval.
#[tokio::test]
async fn a_linked_folders_change_is_approved_only_by_the_trusted_device_as_it_is_then() {
    let r = rig(&[]);
    let dir = folder(&manifest("dev.i.edit", "1.0.0", json!({})));
    approve(&r, &link(&r, dir.path()).await.unwrap(), json!({})).await.unwrap();
    let wider = |v: &str| manifest("dev.i.edit", v, json!({ "capabilities": { "run": ["sh"] } })).to_string();
    std::fs::write(dir.path().join("plugin.json"), wider("1.0.1")).unwrap();
    let update = json!({ "source": { "kind": "update", "plugin": "dev.i.edit" } });
    let phone = crate::ports::AccessStore::add_device(&*r.d, "Phone", [7; 32], false, false).unwrap();
    let phone = crate::access::Identity::Owner { device: phone.id };
    assert_eq!(err(r.call(&phone, "plugin.stage", update.clone()).await), ErrorCode::Refused, "another device");
    let staged = r.call(&owner(), "plugin.stage", update).await.unwrap();
    std::fs::write(dir.path().join("plugin.json"), wider("1.0.2")).unwrap();
    assert_eq!(err(approve(&r, &staged, json!({})).await), ErrorCode::Refused, "the folder changed since the stage");
    assert_eq!(r.plugins.row(&PluginId("dev.i.edit".into())).unwrap().version, "1.0.0");
}

/// QA: what a project's guests see is recomputed by every kind of change to its inputs. That covers an install, a
/// plugin marked visible, turned off and on, uninstalled, installed, updated to a manifest that needs another, and
/// its project removed. Each step is checked against the closure computed afresh from the records.
#[tokio::test]
async fn every_kind_of_change_recomputes_what_guests_see() {
    use crate::access::{Grant, Identity, Scope};
    use crate::plugins::ports::PluginRecords as _;
    use crate::ports::{AccessStore as _, Model as _, NewInvite, Time};
    let r = rig(&[]);
    let invite = NewInvite {
        project: r.p1.clone(),
        name: "Ann".into(),
        scope: Scope::All,
        hash: [1; 32],
        expires: Time(i64::MAX),
        by: Identity::LocalShell,
    };
    r.d.create_invite(invite).unwrap();
    let ann = Identity::Guest { id: r.d.redeem_invite(&[1; 32], Time(1_000_000), [2; 32]).unwrap().id };
    let sees = |step: &str| -> Vec<&'static str> {
        let fresh = crate::plugins::record::guest_plugins(r.d.plugins().iter().map(|p| &**p), &r.p1);
        let seen = match r.d.grant(&ann) {
            Some(Grant::Guest { plugins, .. }) => plugins,
            other => panic!("{step}: {other:?}"),
        };
        assert_eq!(seen, fresh, "{step}: recomputed");
        ["dev.i.prov", "dev.i.user"].into_iter().filter(|id| seen.contains(&PluginId(id.to_string()))).collect()
    };
    let aware = |services: Value| json!({ "guests": { "aware": true }, "contributes": { "services": services } });
    let provider = folder(&manifest("dev.i.prov", "1.0.0", aware(json!({ "provides": { "echo": "1.0" } }))));
    let user = folder(&manifest("dev.i.user", "1.0.0", aware(json!({ "uses": { "echo": "^1.0" } }))));
    for dir in [&provider, &user] {
        approve(&r, &link(&r, dir.path()).await.unwrap(), json!({ "enableIn": r.p1.0 })).await.unwrap();
    }
    assert_eq!(sees("installed"), [] as [&str; 0]);
    let (prov, user_id) = (PluginId("dev.i.prov".into()), PluginId("dev.i.user".into()));
    r.plugins.visibility(&user_id, &r.p1, true).unwrap();
    assert_eq!(sees("the user marked: held back by its provider"), [] as [&str; 0]);
    r.plugins.visibility(&prov, &r.p1, true).unwrap();
    assert_eq!(sees("both marked"), ["dev.i.prov", "dev.i.user"]);
    r.call(&owner(), "plugin.enable", json!({ "plugin": prov, "project": r.p1, "on": false })).await.unwrap();
    // Off in the project, it links to nothing there: nothing hidden holds the user back.
    assert_eq!(sees("the provider off"), ["dev.i.user"]);
    r.call(&owner(), "plugin.enable", json!({ "plugin": prov, "project": r.p1, "on": true })).await.unwrap();
    // Off cleared its mark there: back on, it is unmarked and holds the user back until marked again.
    assert_eq!(sees("the provider on again"), [] as [&str; 0]);
    r.plugins.visibility(&prov, &r.p1, true).unwrap();
    assert_eq!(sees("the provider marked again"), ["dev.i.prov", "dev.i.user"]);
    r.call(&owner(), "plugin.uninstall", json!({ "plugin": prov, "deleteData": true })).await.unwrap();
    assert_eq!(sees("the provider uninstalled"), ["dev.i.user"]);
    let other = folder(&manifest("dev.i.log", "1.0.0", aware(json!({ "provides": { "log": "1.0" } }))));
    approve(&r, &link(&r, other.path()).await.unwrap(), json!({ "enableIn": r.p1.0 })).await.unwrap();
    assert_eq!(sees("an unmarked plugin it does not use"), ["dev.i.user"]);
    write(user.path(), &manifest("dev.i.user", "1.1.0", aware(json!({ "uses": { "log": "^1.0" } }))));
    let staged = r.call(&owner(), "plugin.stage", json!({ "source": { "kind": "update", "plugin": user_id } })).await;
    approve(&r, &staged.unwrap(), json!({})).await.unwrap();
    assert_eq!(sees("the user updated to use the unmarked one"), [] as [&str; 0]);
    remove_project(&r, &r.p1).await;
    let left = match r.d.grant(&ann) {
        Some(Grant::Guest { plugins, .. }) => plugins,
        _ => Default::default(),
    };
    assert!(left.is_empty(), "the project removed: its guests see nothing: {left:?}");
}
