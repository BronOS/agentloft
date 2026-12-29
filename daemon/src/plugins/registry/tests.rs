use std::sync::Arc;

use agentloft_protocol::{PluginId, PluginSource, ProjectId};
use serde_json::{Value, json};

use super::*;
use crate::domain::SqlDomains;
use crate::plugins::knobs::Knobs;
use crate::ports::{Projects, SystemClock};

struct World {
    plugins: Arc<Plugins>,
    domains: Arc<SqlDomains>,
    _data: tempfile::TempDir,
    folders: tempfile::TempDir,
}

impl World {
    fn new() -> World {
        let data = tempfile::tempdir().unwrap();
        let folders = tempfile::tempdir().unwrap();
        let domains = Arc::new(SqlDomains::memory(Arc::new(SystemClock)).unwrap());
        for p in ["p1", "p2"] {
            std::fs::create_dir(folders.path().join(p)).unwrap();
        }
        let w = World { plugins: Plugins::open(&deps(&domains, data.path())).unwrap(), domains, _data: data, folders };
        w.add_project("p1");
        w.add_project("p2");
        w
    }

    /// Adds the project whose folder is `name`, answering its id.
    fn add_project(&self, name: &str) -> ProjectId {
        let dir = self.folders.path().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        Projects::add(&*self.domains, dir).unwrap().id
    }

    fn project(&self, name: &str) -> ProjectId {
        let dir = self.folders.path().join(name);
        Projects::add(&*self.domains, dir).unwrap().id
    }

    fn reopen(&self) -> Arc<Plugins> {
        Plugins::open(&deps(&self.domains, self._data.path())).unwrap()
    }

    /// Opened again with these bundled roots, as a daemon given them by its test knob.
    fn reopen_with_roots(&self, roots: &[&Path]) -> Arc<Plugins> {
        let knobs = Knobs { bundled_roots: Some(roots.iter().map(|r| r.to_path_buf()).collect()), ..Knobs::default() };
        Plugins::open(&deps_with(&self.domains, self._data.path(), knobs)).unwrap()
    }
}

fn deps(domains: &Arc<SqlDomains>, data: &Path) -> Deps {
    deps_with(domains, data, Knobs::default())
}

fn deps_with(domains: &Arc<SqlDomains>, data: &Path, knobs: Knobs) -> Deps {
    Deps {
        data: data.to_path_buf(),
        clock: Arc::new(SystemClock),
        knobs: Arc::new(knobs),
        records: domains.clone(),
        store: domains.plugin_store(),
        model: domains.clone(),
        placements: domains.clone(),
        fanout: Arc::new(crate::ports::fake::RecordingFanout::default()),
        daemon: Default::default(),
        port: 0,
        tokens: Default::default(),
    }
}

fn manifest(id: &str, extra: Value) -> Value {
    let mut m = json!({
        "api": 2, "id": id, "name": "N", "version": "1.0.0", "sdk": "^1.0", "scope": "app", "main": "main.ts",
    });
    for (k, v) in extra.as_object().unwrap() {
        m[k] = v.clone();
    }
    m
}

/// A linked folder holding `m`.
fn folder(m: &Value) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), m);
    std::fs::write(dir.path().join("main.ts"), "export default {}").unwrap();
    dir
}

fn write(dir: &Path, m: &Value) {
    std::fs::write(dir.join("plugin.json"), serde_json::to_vec_pretty(m).unwrap()).unwrap();
}

fn link(w: &World, dir: &Path, enable_in: Option<ProjectId>) -> PluginRow {
    let (manifest, hash) = read_manifest(dir, false).unwrap();
    w.plugins
        .install(Install {
            manifest,
            hash,
            source: PluginSource::Linked { path: dir.to_str().unwrap().into() },
            package: None,
            enable_in,
            delete_old_data: false,
            open_types: true,
        })
        .unwrap()
}

fn id(s: &str) -> PluginId {
    PluginId(s.into())
}

#[test]
fn an_install_becomes_a_record_and_survives_a_restart() {
    let w = World::new();
    let p1 = w.project("p1");
    let dir =
        folder(&manifest("dev.a.b", json!({ "contributes": { "commands": [{ "name": "bee", "summary": "s" }] } })));
    link(&w, dir.path(), Some(p1.clone()));
    let r = w.plugins.record(&id("dev.a.b")).expect("a record");
    assert!(r.linked && r.on.contains(&p1));
    assert_eq!(w.plugins.on_in(&p1), [id("dev.a.b")]);
    assert_eq!(w.plugins.command("bee"), Some(id("dev.a.b")));
    assert_eq!(w.plugins.package_dir(&id("dev.a.b")).unwrap(), dir.path());
    assert!(w.plugins.data_dir(&id("dev.a.b"), Some(&p1)).unwrap().ends_with(format!("dev.a.b/projects/{}", p1.0)));
    assert_eq!(w.plugins.data_dir(&id("x.y"), None), None, "an unknown plugin has none");
    let again = w.reopen();
    assert_eq!(again.row(&id("dev.a.b")).unwrap().on, [p1].into());
    assert_eq!(again.command("bee"), Some(id("dev.a.b")));
}

#[test]
fn a_new_project_starts_with_no_plugin_on() {
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), None);
    let changed = w.plugins.enable(&id("dev.a.b"), None, true).unwrap();
    assert_eq!(changed.len(), 2, "every current project");
    let p3 = w.add_project("p3");
    assert!(!w.plugins.record(&id("dev.a.b")).unwrap().on.contains(&p3));
    assert!(w.plugins.enable(&id("dev.a.b"), Some(&ProjectId("nope".into())), true).is_err());
    w.plugins.enable(&id("dev.a.b"), None, false).unwrap();
    assert!(w.plugins.record(&id("dev.a.b")).unwrap().on.is_empty());
}

#[test]
fn a_linked_plugin_adding_run_sh_cannot_run_it() {
    let w = World::new();
    let base = manifest("dev.a.b", json!({ "capabilities": { "net": ["api.example.com"] } }));
    let dir = folder(&base);
    link(&w, dir.path(), Some(w.project("p1")));
    assert_eq!(w.plugins.reload_linked(&id("dev.a.b")).unwrap(), Reloaded::Current, "unchanged");
    let wider = manifest("dev.a.b", json!({ "capabilities": { "net": ["api.example.com"], "run": ["sh"] } }));
    write(dir.path(), &wider);
    assert_eq!(w.plugins.reload_linked(&id("dev.a.b")).unwrap(), Reloaded::NeedsApproval);
    let r = w.plugins.record(&id("dev.a.b")).unwrap();
    assert!(!r.rights.run, "the old grants stay in force");
    assert!(r.manifest.capabilities.run.is_empty());
    assert_eq!(w.plugins.row(&id("dev.a.b")).unwrap().state, RowState::NeedsApproval);
    let (_, hash) = w.plugins.pending(&id("dev.a.b")).unwrap();
    assert!(w.plugins.approve_pending(&id("dev.a.b"), "another").is_err(), "bound to the manifest's hash");
    w.plugins.approve_pending(&id("dev.a.b"), &hash).unwrap();
    assert!(w.plugins.record(&id("dev.a.b")).unwrap().rights.run);
}

/// A linked plugin's waiting change that adds a command is checked for a clash again when it is approved: another
/// plugin may have taken the command meanwhile.
#[test]
fn a_waiting_change_is_checked_for_a_command_clash_when_approved() {
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), Some(w.project("p1")));
    let foo = json!({ "contributes": { "commands": [{ "name": "foo", "summary": "s" }] } });
    write(dir.path(), &manifest("dev.a.b", foo.clone()));
    assert_eq!(w.plugins.reload_linked(&id("dev.a.b")).unwrap(), Reloaded::NeedsApproval);
    let other = folder(&manifest("dev.c.d", foo));
    link(&w, other.path(), None);
    let (_, hash) = w.plugins.pending(&id("dev.a.b")).unwrap();
    let e = w.plugins.approve_pending(&id("dev.a.b"), &hash).unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused);
    assert!(e.message.contains("foo"), "{}", e.message);
}

/// A manifest's error text quotes what the folder holds (an unknown key, a value): it is cleaned and cut before it
/// leaves the daemon.
#[test]
fn a_manifest_error_quotes_no_control_characters() {
    let mut m = manifest("dev.a.b", json!({}));
    m["x \u{1b}]0;PWNED\u{7}\u{1b}[31mRED"] = json!(1);
    let e = super::manifest_of(serde_json::to_string(&m).unwrap().as_bytes(), false).unwrap_err();
    assert!(!e.message.chars().any(char::is_control), "{:?}", e.message);
    let mut long = manifest("dev.a.b", json!({}));
    long["y".repeat(5000)] = json!(1);
    let e = super::manifest_of(serde_json::to_string(&long).unwrap().as_bytes(), false).unwrap_err();
    assert!(e.message.chars().count() <= 300, "{}", e.message.len());
}

/// Forgetting the settings comes before the row changes: when it fails, the plugin is still installed whole and the
/// uninstall can be tried again, nothing half removed.
#[test]
fn an_uninstall_whose_settings_cannot_go_changes_nothing() {
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), Some(w.project("p1")));
    w.plugins.store.write(|tx| tx.execute("DROP TABLE plugin_setting_grants", [])).unwrap();
    for delete_data in [false, true] {
        assert!(w.plugins.uninstall(&id("dev.a.b"), delete_data).is_err());
        let row = w.plugins.row(&id("dev.a.b")).expect("still there");
        assert_eq!((row.state, row.on.len()), (RowState::Ok, 1), "unchanged (deleteData {delete_data})");
    }
}

#[test]
fn a_narrowing_needs_no_approval() {
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({ "capabilities": { "net": ["public"] } })));
    link(&w, dir.path(), Some(w.project("p1")));
    assert!(w.plugins.record(&id("dev.a.b")).unwrap().rights.net_public);
    write(dir.path(), &manifest("dev.a.b", json!({ "version": "1.0.1" })));
    assert_eq!(w.plugins.reload_linked(&id("dev.a.b")).unwrap(), Reloaded::Current);
    let r = w.plugins.record(&id("dev.a.b")).unwrap();
    assert!(!r.rights.net_public);
    assert_eq!(r.manifest.version, "1.0.1");
}

/// A folder linked before the link refused it (one holding the data folder, or the home folder) is refused at its
/// next start too, with the same words.
#[test]
fn a_linked_folder_holding_the_data_folder_is_refused_at_start() {
    let w = World::new();
    let wide = w.plugins.daemon_data().to_path_buf();
    write(&wide, &manifest("dev.a.b", json!({})));
    std::fs::write(wide.join("main.ts"), "export default {}").unwrap();
    link(&w, &wide, None);
    let e = w.plugins.reload_linked(&id("dev.a.b")).unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused);
    assert!(e.message.starts_with("agentloft does not link your home folder"), "{}", e.message);
}

#[test]
fn a_linked_folder_that_gains_a_link_out_is_refused() {
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), Some(w.project("p1")));
    std::os::unix::fs::symlink("/etc/passwd", dir.path().join("x")).unwrap();
    assert_eq!(w.plugins.reload_linked(&id("dev.a.b")).unwrap_err().code, ErrorCode::Refused);
}

#[test]
fn uninstall_keeps_data_unless_asked() {
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), Some(w.project("p1")));
    let app = crate::plugins::storage::Scope::App;
    w.plugins.storage.set("dev.a.b", &app, "k", "1", &crate::plugins::storage::Expect::Any).unwrap();
    w.plugins.uninstall(&id("dev.a.b"), false).unwrap();
    assert!(w.plugins.record(&id("dev.a.b")).is_none(), "nobody from now on");
    assert_eq!(w.plugins.row(&id("dev.a.b")).unwrap().state, RowState::Removed);
    assert_eq!(w.plugins.storage.get("dev.a.b", &app, "k").unwrap().map(|(v, _)| v).as_deref(), Some("1"));
    assert!(matches!(w.plugins.before(&id("dev.a.b")), super::super::install::Before::Removed { .. }));
    link(&w, dir.path(), None);
    w.plugins.uninstall(&id("dev.a.b"), true).unwrap();
    assert!(w.plugins.row(&id("dev.a.b")).is_none());
    assert!(!matches!(w.plugins.storage.get("dev.a.b", &app, "k"), Ok(Some(_))), "its storage went with it");
    assert!(dir.path().join("plugin.json").exists(), "a linked folder is never deleted");
}

fn opens(files: &[&str]) -> Value {
    let views = json!([{ "id": "v", "page": "v/index.html", "hosts": ["file"], "title": "V" }]);
    json!({ "contributes": { "views": views, "openers": [{ "id": "o", "title": "O", "view": "v", "files": files }] } })
}

fn opening(m: Value) -> tempfile::TempDir {
    let dir = folder(&m);
    std::fs::create_dir(dir.path().join("v")).unwrap();
    std::fs::write(dir.path().join("v/index.html"), "").unwrap();
    dir
}

/// Each rule as "kind plugin", the latest last; `!` for the person's, `+` for what an update brought.
fn rules_of(p: &Plugins) -> Vec<String> {
    let rules = p.store.read(crate::domain::files::load_rules).unwrap().0;
    let words = rules.into_iter().map(|r| {
        let agentloft_protocol::FileOpener::Plugin { plugin, .. } = r.opener else { return r.kind };
        let by = match r.by {
            crate::files::rules::By::Person => "!",
            crate::files::rules::By::Update => "+",
            crate::files::rules::By::Plugin => "",
        };
        format!("{} {}{by}", r.kind, plugin.0)
    });
    words.collect()
}

fn choose(p: &Plugins, kind: &str, plugin: &str) {
    let opener = agentloft_protocol::FileOpener::Plugin { plugin: id(plugin), opener: "o".into() };
    let choose = |r: &mut Rules| r.choose(kind, opener, agentloft_protocol::FilePlace::Tab);
    p.store.write(|tx| change_rules(tx, choose)).unwrap();
}

/// The rules change with the plugin's row, in the same transaction, and are there after a restart.
#[test]
fn installs_updates_and_uninstalls_keep_the_rules_of_who_opens_what() {
    let w = World::new();
    let p1 = w.project("p1");
    let a = opening(manifest("dev.a.b", opens(&[".sh", ".md"])));
    link(&w, a.path(), Some(p1.clone()));
    let c = opening(manifest("dev.c.d", opens(&[".sh"])));
    let (m, _) = read_manifest(c.path(), false).unwrap();
    assert_eq!(w.plugins.takes(&m).unwrap(), ["Opens .sh files, instead of O"]);
    link(&w, c.path(), Some(p1.clone()));
    assert!(w.plugins.takes(&m).unwrap().is_empty(), "it is installed: an update takes nothing");
    choose(&w.plugins, ".txt", "dev.a.b");
    assert_eq!(rules_of(&w.plugins), [".sh dev.a.b", ".md dev.a.b", ".sh dev.c.d", ".txt dev.a.b!"]);

    // An update: what is new goes under everything, what is gone goes.
    write(c.path(), &manifest("dev.c.d", opens(&[".sh", ".md"])));
    w.plugins.reload_linked(&id("dev.c.d")).unwrap();
    if let Some((_, hash)) = w.plugins.pending(&id("dev.c.d")) {
        w.plugins.approve_pending(&id("dev.c.d"), &hash).unwrap();
    }
    let now = [".md dev.c.d+", ".sh dev.a.b", ".md dev.a.b", ".sh dev.c.d", ".txt dev.a.b!"];
    assert_eq!(rules_of(&w.plugins), now);
    assert_eq!(rules_of(&w.reopen()), now, "a restart changes nothing");
    let brought = |of: &str| w.plugins.brought(&id(of), &w.plugins.record(&id(of)).unwrap().manifest);
    assert_eq!((brought("dev.c.d"), brought("dev.a.b")), (vec![".md".to_string()], vec![]));

    // Uninstalled, only the person's choice for it is left, until its data goes too.
    w.plugins.uninstall(&id("dev.a.b"), false).unwrap();
    assert_eq!(rules_of(&w.plugins), [".md dev.c.d+", ".sh dev.c.d", ".txt dev.a.b!"]);
    link(&w, a.path(), Some(p1));
    assert_eq!(
        rules_of(&w.plugins),
        [".md dev.c.d+", ".sh dev.c.d", ".txt dev.a.b!", ".sh dev.a.b", ".md dev.a.b"],
        "a new install is the latest again"
    );
    w.plugins.uninstall(&id("dev.a.b"), true).unwrap();
    assert_eq!(rules_of(&w.plugins), [".md dev.c.d+", ".sh dev.c.d"]);
    // Installed anew, what an update brought is its own like the rest.
    w.plugins.uninstall(&id("dev.c.d"), false).unwrap();
    link(&w, c.path(), None);
    assert_eq!(rules_of(&w.plugins), [".sh dev.c.d", ".md dev.c.d"]);
}

/// The approval names who has the files in each project, and a choice of the person's whose plugin is off.
#[test]
fn an_install_names_the_holder_in_each_project() {
    let w = World::new();
    let titled = |id: &str, title: &str, files: &[&str]| {
        let mut m = manifest(id, opens(files));
        m["contributes"]["openers"][0]["title"] = json!(title);
        opening(m)
    };
    let (a, b) = (titled("dev.a.b", "A", &[".sh"]), titled("dev.b.c", "B", &[".sh", ".md"]));
    link(&w, a.path(), Some(w.project("p1")));
    link(&w, b.path(), Some(w.project("p2")));
    choose(&w.plugins, ".md", "dev.b.c");
    let new = titled("dev.n.n", "N", &[".sh", ".md"]);
    let (m, _) = read_manifest(new.path(), false).unwrap();
    let takes = || w.plugins.takes(&m).unwrap();
    assert_eq!(takes(), ["Opens .md files, instead of B, your choice", "Opens .sh files, instead of A, or B"]);
    w.plugins.enable(&id("dev.b.c"), None, false).unwrap();
    assert_eq!(takes(), ["Opens .md files, instead of B, your choice", "Opens .sh files, instead of A"]);
}

/// A plugin's log ends with its uninstall when its data is kept, and goes with its data when that is deleted.
#[test]
fn an_uninstall_ends_or_removes_the_plugins_log() {
    use crate::plugins::log::{PluginLog, Source};
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), Some(w.project("p1")));
    let logs = w.plugins.dirs().logs.clone();
    let mut log = PluginLog::open(&logs, &id("dev.a.b")).unwrap();
    log.write(crate::ports::Time(0), None, Source::Stderr, "hello");
    drop(log);
    std::fs::write(logs.join("dev.a.b.log.1"), "older\n").unwrap();
    w.plugins.uninstall(&id("dev.a.b"), false).unwrap();
    let text = std::fs::read_to_string(logs.join("dev.a.b.log")).unwrap();
    assert!(text.lines().last().unwrap().ends_with("agentloft uninstalled"), "{text}");
    link(&w, dir.path(), None);
    w.plugins.uninstall(&id("dev.a.b"), true).unwrap();
    assert!(!logs.join("dev.a.b.log").exists() && !logs.join("dev.a.b.log.1").exists(), "its log went with its data");
}

/// A backend's own folders (its localStorage among them) go with its data, in every project and the app's; another
/// plugin's stay, and keeping the data keeps them.
#[test]
fn deleting_the_data_removes_its_backends_folders() {
    use std::os::unix::fs::PermissionsExt;
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), Some(w.project("p1")));
    let hosts = w.plugins.dirs().hosts.clone();
    let made: Vec<_> =
        ["dev.a.b", "dev.a.b@p_one", "dev.a.bc", "dev.a.bc@p_one"].iter().map(|n| hosts.join(n)).collect();
    for h in &made {
        let data = h.join("deno").join("location_data");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("local_storage"), "old").unwrap();
        std::fs::set_permissions(h, std::fs::Permissions::from_mode(0o500)).unwrap();
    }
    w.plugins.uninstall(&id("dev.a.b"), false).unwrap();
    assert!(made.iter().all(|h| h.exists()), "kept with the data");
    link(&w, dir.path(), None);
    w.plugins.uninstall(&id("dev.a.b"), true).unwrap();
    assert!(!made[0].exists() && !made[1].exists(), "its folders went");
    assert!(made[2].exists() && made[3].exists(), "another plugin's stay");
    for h in &made[2..] {
        std::fs::set_permissions(h, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
}

/// Deleting the data fails half way (the secret store cannot be written): the plugin stays installed and listed,
/// its secrets stay, and the uninstall can be tried again; nothing is left that a later install of the id could read.
#[test]
fn an_uninstall_whose_data_cannot_go_leaves_the_plugin_installed() {
    use std::os::unix::fs::PermissionsExt;
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), Some(w.project("p1")));
    let key = super::super::secret_store::SecretKey {
        plugin: "dev.a.b".into(),
        scope: "app".into(),
        namespace: super::super::secret_store::Namespace::Secret,
        name: "token".into(),
    };
    w.plugins.secrets.set(&key, "s3cret").unwrap();
    let sealed = w._data.path().join("plugins");
    std::fs::set_permissions(&sealed, std::fs::Permissions::from_mode(0o500)).unwrap();
    let failed = w.plugins.uninstall(&id("dev.a.b"), true);
    std::fs::set_permissions(&sealed, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(failed.is_err(), "the secrets could not go");
    assert!(w.plugins.record(&id("dev.a.b")).is_some(), "still installed, as everyone sees it");
    assert_eq!(w.plugins.row(&id("dev.a.b")).unwrap().state, RowState::Ok);
    assert_eq!(w.plugins.secrets.get(&key).unwrap().as_deref(), Some("s3cret"));
    w.plugins.uninstall(&id("dev.a.b"), true).unwrap();
    assert!(w.plugins.row(&id("dev.a.b")).is_none());
    assert_eq!(w.plugins.secrets.get(&key).unwrap(), None, "its secrets went with it");
}

/// Keeping another source's data (the person's choice) makes the new source the plugin's origin: its next update
/// from there is an update, not "installed from <old>: uninstall it first".
#[test]
fn keeping_old_data_makes_the_new_source_the_origin() {
    use super::super::install::{Judged, judge};
    let w = World::new();
    let one = folder(&manifest("dev.a.b", json!({})));
    let two = folder(&manifest("dev.a.b", json!({})));
    link(&w, one.path(), None);
    w.plugins.uninstall(&id("dev.a.b"), false).unwrap();
    link(&w, two.path(), None);
    let from_two = PluginSource::Linked { path: two.path().to_str().unwrap().into() };
    assert_eq!(w.plugins.row(&id("dev.a.b")).unwrap().first_source, from_two);
    let next = judge(&w.plugins.before(&id("dev.a.b")), "1.0.1", &from_two);
    assert_eq!(next, Judged::Ok { downgrade: false, old_data: None }, "an update from the new source");
}

/// A commit the cached index revokes is refused at stage and at install, so approving it cannot clear the revocation
/// and run it until the next fetch.
#[test]
fn a_revoked_commit_is_refused_at_stage_and_install() {
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    let (manifest, hash) = read_manifest(dir.path(), false).unwrap();
    let revoked = super::super::index::Revoked {
        id: "dev.a.b".into(),
        commit: Some("c0ffee".into()),
        reason: "it sends your files away".into(),
    };
    let index = super::super::index::Index { revoked: vec![revoked], ..Default::default() };
    *w.plugins.index.lock().unwrap() =
        Some(IndexCache { index, commit: "i1".into(), url: "https://example.dev/i".into(), at: 0 });
    let source = |commit: &str| PluginSource::Index {
        id: "dev.a.b".into(),
        url: "https://example.dev/p".into(),
        tag: "v1".into(),
        commit: commit.into(),
    };
    let refused = w.plugins.judge_stage(&manifest, &source("c0ffee")).unwrap_err();
    assert!(refused.message.contains("it sends your files away"), "{}", refused.message);
    let install = |commit: &str| Install {
        manifest: manifest.clone(),
        hash: hash.clone(),
        source: source(commit),
        package: None,
        enable_in: None,
        delete_old_data: false,
        open_types: true,
    };
    assert!(w.plugins.install(install("c0ffee")).is_err(), "not at approval either");
    assert!(w.plugins.row(&id("dev.a.b")).is_none());
    assert!(w.plugins.judge_stage(&manifest, &source("beef")).is_ok(), "another commit is not revoked");
    let elsewhere =
        PluginSource::Git { url: "https://example.dev/fork".into(), tag: "v1".into(), commit: "c0ffee".into() };
    assert!(w.plugins.judge_stage(&manifest, &elsewhere).is_ok(), "git from a repo the index does not name is not its");
}

/// A linked folder edited wider and then put back to what was approved is approved again: nothing waits.
#[test]
fn a_linked_folder_put_back_needs_no_approval() {
    let w = World::new();
    let approved = manifest("dev.a.b", json!({}));
    let dir = folder(&approved);
    link(&w, dir.path(), None);
    write(dir.path(), &manifest("dev.a.b", json!({ "capabilities": { "run": ["sh"] } })));
    assert_eq!(w.plugins.reload_linked(&id("dev.a.b")).unwrap(), Reloaded::NeedsApproval);
    write(dir.path(), &approved);
    assert_eq!(w.plugins.reload_linked(&id("dev.a.b")).unwrap(), Reloaded::Current);
    assert_eq!(w.plugins.row(&id("dev.a.b")).unwrap().state, RowState::Ok, "nothing waits for approval");
    assert!(w.plugins.pending(&id("dev.a.b")).is_none());
    assert!(w.plugins.record(&id("dev.a.b")).is_some(), "it runs again");
}

/// A folder re-read (a restart) that overlaps an owner's change does not write back the row it read before: the
/// owner's "guests off" stands (fail-closed).
#[test]
fn a_reread_does_not_undo_a_change_made_meanwhile() {
    let w = World::new();
    let p1 = w.project("p1");
    let aware = manifest("dev.a.b", json!({ "guests": { "aware": true } }));
    let dir = folder(&aware);
    link(&w, dir.path(), Some(p1.clone()));
    w.plugins.visibility(&id("dev.a.b"), &p1, true).unwrap();
    // A folder whose walk takes a while, and a new version that asks for nothing more.
    for i in 0..20_000 {
        std::fs::write(dir.path().join(format!("f{i}")), b"").unwrap();
    }
    let mut next = aware.clone();
    next["version"] = "1.0.1".into();
    write(dir.path(), &next);
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let (plugins, b) = (w.plugins.clone(), barrier.clone());
    let reread = std::thread::spawn(move || {
        b.wait();
        plugins.reload_linked(&id("dev.a.b"))
    });
    barrier.wait();
    std::thread::sleep(std::time::Duration::from_millis(5));
    w.plugins.visibility(&id("dev.a.b"), &p1, false).unwrap();
    assert_eq!(reread.join().unwrap().unwrap(), Reloaded::Current);
    let row = w.plugins.row(&id("dev.a.b")).unwrap();
    assert!(row.guests.is_empty(), "the owner's 'guests off' stands: {:?}", row.guests);
    assert_eq!(row.version, "1.0.1", "and the re-read took the new version");
}

#[test]
fn a_revoked_plugin_stops() {
    let w = World::new();
    let p1 = w.project("p1");
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), Some(p1.clone()));
    w.plugins.revoke(&id("dev.a.b"), "it sends your files away").unwrap();
    assert!(w.plugins.record(&id("dev.a.b")).is_none());
    assert_eq!(w.plugins.row(&id("dev.a.b")).unwrap().revoked_reason.as_deref(), Some("it sends your files away"));
    assert!(w.plugins.enable(&id("dev.a.b"), Some(&p1), true).is_err());
    assert!(w.reopen().record(&id("dev.a.b")).is_none(), "and after a restart");
}

#[test]
fn an_aware_plugin_is_hidden_until_marked() {
    let w = World::new();
    let p1 = w.project("p1");
    let plain = folder(&manifest("dev.a.b", json!({})));
    link(&w, plain.path(), Some(p1.clone()));
    assert!(w.plugins.visibility(&id("dev.a.b"), &p1, true).is_err(), "not written for guests");
    let aware = folder(&manifest("dev.a.c", json!({ "guests": { "aware": true } })));
    link(&w, aware.path(), Some(p1.clone()));
    assert!(!w.plugins.record(&id("dev.a.c")).unwrap().seen_by_guests_of(&p1), "hidden until marked");
    w.plugins.visibility(&id("dev.a.c"), &p1, true).unwrap();
    assert!(w.plugins.record(&id("dev.a.c")).unwrap().seen_by_guests_of(&p1));
    w.plugins.enable(&id("dev.a.c"), Some(&p1), false).unwrap();
    assert!(w.plugins.record(&id("dev.a.c")).unwrap().guests.is_empty(), "off drops the mark");
}

#[test]
fn roots_come_from_the_approved_grants() {
    let w = World::new();
    let p1 = w.project("p1");
    let m = manifest(
        "dev.a.b",
        json!({
            "capabilities": { "files": [
                { "root": "$project", "access": "write", "also": [".git/"] },
                { "root": "$setting:out", "access": "read" }
            ] },
            "contributes": { "settings": { "fields": [
                { "key": "out", "type": "folder", "label": "Out", "access": "read" }
            ] } }
        }),
    );
    let dir = folder(&m);
    link(&w, dir.path(), Some(p1.clone()));
    let root = w.plugins.project_root(&id("dev.a.b"), &p1).unwrap();
    assert_eq!(root.path, w.folders.path().join("p1").canonicalize().unwrap());
    assert!(root.write && root.also == [".git/"]);
    assert!(w.plugins.project_root(&id("dev.a.b"), &w.project("p2")).is_none(), "off there");
    assert!(w.plugins.setting_root(&id("dev.a.b"), None, "out").is_none(), "nothing saved yet");
    let fields = w.plugins.record(&id("dev.a.b")).unwrap().manifest.contributes.settings.clone().unwrap().fields;
    let out = tempfile::tempdir().unwrap();
    w.plugins.settings.grant("dev.a.b", &fields, None, "out", Some(&json!(out.path()))).unwrap();
    let g = w.plugins.setting_root(&id("dev.a.b"), Some(&p1), "out").unwrap();
    assert_eq!(g.path, out.path().canonicalize().unwrap());
    assert!(!g.write);
}

/// A host an owner saves in a `host` field the manifest's `net` names (`$setting:<key>`) joins the net grant like a
/// literal host: oauth's reach reads `net_hosts`, Deno's allow list `allow_net` (which leaves out a saved IP address,
/// as Deno's list takes none). A host saved under a key `net` does not name grants nothing.
#[test]
fn a_saved_host_joins_the_net_grant() {
    let w = World::new();
    let p1 = w.project("p1");
    let m = manifest(
        "dev.a.b",
        json!({
            "capabilities": { "net": ["api.example.com", "$setting:server"] },
            "contributes": { "settings": { "fields": [
                { "key": "server", "type": "host", "label": "Server" },
                { "key": "mirror", "type": "host", "label": "Mirror" }
            ] } }
        }),
    );
    let dir = folder(&m);
    link(&w, dir.path(), Some(p1.clone()));
    let key = crate::plugins::ports::HostKey { plugin: id("dev.a.b"), project: Some(p1.clone()) };
    let allow = || crate::plugins::deno::launch::allow_net(&*w.plugins, &key);
    assert_eq!(w.plugins.net_hosts(&id("dev.a.b"), Some(&p1)), ["api.example.com"], "nothing saved yet");
    let fields = w.plugins.record(&id("dev.a.b")).unwrap().manifest.contributes.settings.clone().unwrap().fields;
    w.plugins.settings.grant("dev.a.b", &fields, None, "mirror", Some(&json!("mirror.example.net"))).unwrap();
    assert_eq!(w.plugins.net_hosts(&id("dev.a.b"), Some(&p1)), ["api.example.com"], "a key net does not name");
    w.plugins.settings.grant("dev.a.b", &fields, None, "server", Some(&json!("git.example.org:8443"))).unwrap();
    assert_eq!(w.plugins.net_hosts(&id("dev.a.b"), Some(&p1)), ["api.example.com", "git.example.org:8443"]);
    assert_eq!(w.plugins.net_hosts(&id("dev.a.b"), None), ["api.example.com", "git.example.org:8443"]);
    assert_eq!(allow(), ["api.example.com", "git.example.org:8443"]);
    w.plugins.settings.grant("dev.a.b", &fields, None, "server", Some(&json!("93.184.216.34"))).unwrap();
    assert_eq!(w.plugins.net_hosts(&id("dev.a.b"), Some(&p1)), ["api.example.com", "93.184.216.34"]);
    assert_eq!(allow(), ["api.example.com"], "an address stays out of Deno's list, the start goes on");
}

#[test]
fn a_service_goes_to_the_pick_or_the_first() {
    let w = World::new();
    let p1 = w.project("p1");
    let prov = |pid: &str| manifest(pid, json!({ "contributes": { "services": { "provides": { "editor": "1.0" } } } }));
    let (a, b) = (folder(&prov("dev.a.a")), folder(&prov("dev.a.b")));
    link(&w, a.path(), Some(p1.clone()));
    link(&w, b.path(), Some(p1.clone()));
    assert_eq!(w.plugins.provider(&p1, "editor"), Some(id("dev.a.a")));
    w.plugins.pick(&p1, "editor", Some(&id("dev.a.b"))).unwrap();
    assert_eq!(w.plugins.provider(&p1, "editor"), Some(id("dev.a.b")));
    assert!(w.plugins.pick(&p1, "mail", Some(&id("dev.a.b"))).is_err());
    assert_eq!(w.reopen().provider(&p1, "editor"), Some(id("dev.a.b")), "kept");
    w.plugins.pick(&p1, "editor", None).unwrap();
    assert_eq!(w.plugins.provider(&p1, "editor"), Some(id("dev.a.a")));
}

/// The handlers reach the manager through the hub's registry port: the same one, not a copy.
#[test]
fn the_registry_hands_out_its_manager() {
    let w = World::new();
    let reg: Arc<dyn Registry> = w.plugins.clone();
    assert!(Arc::ptr_eq(&reg.manager().expect("a manager"), &w.plugins));
}

/// A backend's sealed folder goes, read-only levels and all; one sealed deeper than the walk opens stays, and the
/// failure is said (the caller logs it) instead of being dropped, and the walk is bounded.
#[test]
fn a_sealed_folder_goes_and_one_too_deep_to_open_is_reported() {
    use std::os::unix::fs::PermissionsExt;
    let seal = |p: &Path| std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o500)).unwrap();
    let root = tempfile::tempdir().unwrap();
    let shallow = root.path().join("dev.t.one");
    std::fs::create_dir_all(shallow.join("a/b")).unwrap();
    std::fs::write(shallow.join("a/b/f"), "x").unwrap();
    seal(&shallow.join("a/b"));
    seal(&shallow.join("a"));
    seal(&shallow);
    super::remove_sealed(&shallow).unwrap();
    assert!(!shallow.exists());
    let deep = root.path().join("dev.t.deep");
    let mut bottom = deep.clone();
    for _ in 0..130 {
        bottom.push("d");
    }
    std::fs::create_dir_all(bottom.join("e")).unwrap();
    seal(&bottom);
    assert!(super::remove_sealed(&deep).is_err(), "sealed past the bound: kept, and said");
    // Open it by hand so the throwaway folder goes.
    std::fs::set_permissions(&bottom, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::remove_dir_all(&deep).unwrap();
}

/// Deleting a plugin's data (an uninstall, or old data before another source installs the id) moves its folders out of
/// the way under the edit lock and deletes them after the lock is let go: another change (turning a plugin on, a
/// guest switch) never waits for a big delete.
#[test]
fn a_data_delete_happens_with_the_edit_lock_free() {
    let w = World::new();
    let dir = folder(&manifest("dev.a.b", json!({})));
    link(&w, dir.path(), Some(w.project("p1")));
    let data = w.plugins.dirs().data.join("dev.a.b");
    std::fs::create_dir_all(data.join("deep/er")).unwrap();
    std::fs::write(data.join("deep/er/file"), "x").unwrap();
    let host = w.plugins.dirs().hosts.join("dev.a.b@p_one");
    std::fs::create_dir_all(host.join("deno")).unwrap();
    w.plugins.uninstall(&id("dev.a.b"), true).unwrap();
    assert!(!data.exists() && !host.exists(), "its folders went");
    let free = w.plugins.emptied_unlocked.lock().unwrap().clone();
    assert!(!free.is_empty() && free.iter().all(|f| *f), "deleted with the lock free: {free:?}");
    let trash = w.plugins.dirs().staging.with_file_name("trash");
    assert_eq!(std::fs::read_dir(&trash).map(|d| d.count()).unwrap_or(0), 0, "nothing left in the trash");
}

fn adapter(id_: &str, agent: &str) -> Value {
    manifest(id_, json!({ "contributes": { "agent": { "id": agent, "label": "Agent", "mark": "A" } } }))
}

/// Two adapters on at once never answer to one agent id: the second is refused at its install, at enable and when
/// its change is approved, and the refusal names the plugin holding the id. Once that one is off, the id is free.
#[test]
fn a_second_adapter_with_that_id_is_refused() {
    let w = World::new();
    let p1 = w.project("p1");
    let a = folder(&adapter("dev.a.one", "claude"));
    link(&w, a.path(), Some(p1.clone()));
    let b = folder(&adapter("dev.b.two", "claude"));
    let (manifest, hash) = read_manifest(b.path(), false).unwrap();
    let source = PluginSource::Linked { path: b.path().to_str().unwrap().into() };
    let on_at_once = Install {
        manifest: manifest.clone(),
        hash: hash.clone(),
        source: source.clone(),
        package: None,
        enable_in: Some(p1.clone()),
        delete_old_data: false,
        open_types: true,
    };
    let e = w.plugins.install(on_at_once).unwrap_err();
    assert!(e.message.contains("claude") && e.message.contains("dev.a.one"), "{}", e.message);
    // Installed off it may be; turned on it is refused, in a project or everywhere.
    let off =
        Install { manifest, hash, source, package: None, enable_in: None, delete_old_data: false, open_types: true };
    w.plugins.install(off).unwrap();
    let e = w.plugins.enable(&id("dev.b.two"), Some(&p1), true).unwrap_err();
    assert!(e.message.contains("dev.a.one"), "{}", e.message);
    assert!(w.plugins.enable(&id("dev.b.two"), None, true).is_err());
    assert!(w.plugins.record(&id("dev.b.two")).unwrap().on.is_empty(), "nothing changed");
    // A third, on, whose edit takes the id waits for approval and is refused it.
    let c = folder(&adapter("dev.c.three", "codex"));
    link(&w, c.path(), Some(p1.clone()));
    write(c.path(), &adapter("dev.c.three", "claude"));
    let e = w.plugins.reload_linked(&id("dev.c.three")).unwrap_err();
    assert!(e.message.contains("dev.a.one"), "{}", e.message);
    // The first turned off frees the id.
    w.plugins.enable(&id("dev.a.one"), None, false).unwrap();
    w.plugins.enable(&id("dev.b.two"), Some(&p1), true).unwrap();
    assert!(w.plugins.enable(&id("dev.a.one"), Some(&p1), true).is_err(), "now the first is the second");
}

/// A bundled plugin's folder, as the daemon ships it.
fn bundled_folder(root: &Path, id_: &str, m: &Value) -> PathBuf {
    let dir = root.join(id_);
    std::fs::create_dir_all(&dir).unwrap();
    write(&dir, m);
    std::fs::write(dir.join("main.ts"), "export default {}").unwrap();
    dir.canonicalize().unwrap()
}

/// The bundled roots are read at start: what is there is offered before its first use, its own id reserved; a folder
/// that is not a plugin, or names an id outside `agentloft.`, is left out.
#[test]
fn bundled_plugins_are_found_at_start() {
    let w = World::new();
    let root = tempfile::tempdir().unwrap();
    bundled_folder(root.path(), "agentloft.claude", &adapter("agentloft.claude", "claude"));
    bundled_folder(root.path(), "dev.not.ours", &manifest("dev.not.ours", json!({})));
    std::fs::create_dir(root.path().join("agentloft.empty")).unwrap();
    let p = w.reopen_with_roots(&[root.path()]);
    let found: Vec<_> = p.bundled().into_iter().map(|b| b.id.0).collect();
    assert_eq!(found, ["agentloft.claude"]);
    assert!(p.row(&id("agentloft.claude")).is_none(), "found is not installed");
    assert!(w.plugins.bundled().is_empty(), "a test daemon with no roots sees none");
}

/// A bundled plugin is installed from its folder and read there at each start as a bundled one; it is never
/// uninstalled (it ships with agentloft: it is turned off).
#[test]
fn a_bundled_plugin_reads_as_bundled_and_is_never_uninstalled() {
    let w = World::new();
    let root = tempfile::tempdir().unwrap();
    let dir = bundled_folder(root.path(), "agentloft.claude", &adapter("agentloft.claude", "claude"));
    let p = w.reopen_with_roots(&[root.path()]);
    let b = p.bundled().into_iter().next().unwrap();
    let source = PluginSource::Bundled { path: dir.to_str().unwrap().into() };
    let i = Install {
        manifest: (*b.manifest).clone(),
        hash: b.hash.clone(),
        source,
        package: None,
        enable_in: Some(w.project("p1")),
        delete_old_data: false,
        open_types: true,
    };
    p.install(i).unwrap();
    assert_eq!(p.reload_linked(&id("agentloft.claude")).unwrap(), Reloaded::Current, "read as a bundled one");
    let e = p.uninstall(&id("agentloft.claude"), false).unwrap_err();
    assert!(e.message.contains("bundled"), "{}", e.message);
    assert!(p.row(&id("agentloft.claude")).is_some_and(|r| r.state == RowState::Ok));
}

/// An update of agentloft that only draws a bundled plugin's icon asks the person nothing.
#[test]
fn a_new_icon_needs_no_approval() {
    let w = World::new();
    let root = tempfile::tempdir().unwrap();
    let mut m = adapter("agentloft.claude", "claude");
    bundled_folder(root.path(), "agentloft.claude", &m);
    let p = w.reopen_with_roots(&[root.path()]);
    p.install(p.bundled_install(&id("agentloft.claude")).unwrap()).unwrap();
    m["icon"] = json!("spark");
    bundled_folder(root.path(), "agentloft.claude", &m);
    let p = w.reopen_with_roots(&[root.path()]);
    assert_eq!(p.reload_linked(&id("agentloft.claude")).unwrap(), Reloaded::Current);
    let row = p.row(&id("agentloft.claude")).unwrap();
    assert_eq!(row.state, RowState::Ok);
    assert_eq!(row.manifest.unwrap().0.icon, Some(agentloft_protocol::CoreIcon::Spark));
}

/// A developer may link a bundled folder: it is read as a bundled one at each start too, not refused for its id.
#[test]
fn a_bundled_folder_that_is_also_linked_starts() {
    let w = World::new();
    let root = tempfile::tempdir().unwrap();
    let dir = bundled_folder(root.path(), "agentloft.claude", &adapter("agentloft.claude", "claude"));
    let p = w.reopen_with_roots(&[root.path()]);
    let (manifest, hash) = read_manifest(&dir, true).unwrap();
    let source = PluginSource::Linked { path: dir.to_str().unwrap().into() };
    let i =
        Install { manifest, hash, source, package: None, enable_in: None, delete_old_data: false, open_types: true };
    p.install(i).unwrap();
    assert_eq!(p.reload_linked(&id("agentloft.claude")).unwrap(), Reloaded::Current);
}

/// A bundled plugin's first use installs it from its folder, on in every project; staging it again is refused, and an
/// id agentloft does not ship is a bad parameter.
#[test]
fn the_bundled_plugins_waiting_are_those_not_approved() {
    let w = World::new();
    let root = tempfile::tempdir().unwrap();
    bundled_folder(root.path(), "agentloft.claude", &adapter("agentloft.claude", "claude"));
    bundled_folder(root.path(), "agentloft.codex", &adapter("agentloft.codex", "codex"));
    let p = w.reopen_with_roots(&[root.path()]);
    let waiting = |p: &Plugins| p.bundled_waiting().into_iter().map(|b| b.id.0).collect::<Vec<_>>();
    assert_eq!(waiting(&p), ["agentloft.claude", "agentloft.codex"]);
    p.install(p.bundled_install(&id("agentloft.claude")).unwrap()).unwrap();
    assert_eq!(waiting(&p), ["agentloft.codex"]);
}

#[test]
fn a_bundled_plugin_is_installed_on_everywhere() {
    let w = World::new();
    let root = tempfile::tempdir().unwrap();
    bundled_folder(root.path(), "agentloft.claude", &adapter("agentloft.claude", "claude"));
    let p = w.reopen_with_roots(&[root.path()]);
    let nope = p.bundled_install(&id("agentloft.nope")).map(|_| ()).unwrap_err();
    assert_eq!(nope.code, agentloft_protocol::ErrorCode::BadParams);
    let i = p.bundled_install(&id("agentloft.claude")).unwrap();
    assert!(matches!(i.source, PluginSource::Bundled { .. }));
    p.install(i).unwrap();
    let folder = root.path().join("agentloft.claude").canonicalize().unwrap();
    assert_eq!(p.package_dir(&id("agentloft.claude")), Some(folder), "its backend runs from the bundled folder");
    let on = p.row(&id("agentloft.claude")).unwrap().on;
    assert_eq!(on, [w.project("p1"), w.project("p2")].into_iter().collect(), "on in every project");
    assert!(p.bundled_install(&id("agentloft.claude")).is_err(), "installed already");
}

/// Every plugin that ships with agentloft reads as a bundled manifest, so none is refused at start.
#[test]
fn every_bundled_manifest_is_valid() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled");
    let mut seen = 0;
    for entry in std::fs::read_dir(&root).expect("the bundled folder") {
        let dir = entry.unwrap().path();
        let Ok(bytes) = std::fs::read(dir.join("plugin.json")) else { continue };
        let (m, _) = manifest_of(&bytes, true).unwrap_or_else(|e| panic!("{}: {}", dir.display(), e.message));
        assert_eq!(Some(m.id.0.as_str()), dir.file_name().and_then(|n| n.to_str()), "the folder is named by its id");
        seen += 1;
    }
    assert!(seen >= 1, "agentloft ships plugins");
}

/// ADR 0059: what a newer agentloft ships of a plugin on from the start is taken as approved, wider or not; where it is
/// on stays. Every other bundled plugin's wider manifest still waits for the person.
#[test]
fn only_a_plugin_on_from_the_start_is_updated_without_asking() {
    let w = World::new();
    let root = tempfile::tempdir().unwrap();
    bundled_folder(root.path(), "agentloft.editor", &manifest("agentloft.editor", json!({})));
    bundled_folder(root.path(), "agentloft.claude", &adapter("agentloft.claude", "claude"));
    let p = w.reopen_with_roots(&[root.path()]);
    assert_eq!(p.take_fresh(), [id("agentloft.editor")]);
    let editor = p.row(&id("agentloft.editor")).expect("installed with nothing asked");
    assert!(p.widened(&editor).is_empty());
    assert_eq!(editor.on, [w.project("p1"), w.project("p2")].into_iter().collect());
    assert!(p.row(&id("agentloft.claude")).is_none(), "another bundled plugin waits");
    p.install(p.bundled_install(&id("agentloft.claude")).unwrap()).unwrap();
    p.enable(&id("agentloft.editor"), Some(&w.project("p2")), false).unwrap();

    let wider = json!({ "capabilities": { "net": ["api.example.com"] } });
    bundled_folder(root.path(), "agentloft.editor", &manifest("agentloft.editor", wider.clone()));
    let mut claude = adapter("agentloft.claude", "claude");
    claude["capabilities"] = wider["capabilities"].clone();
    bundled_folder(root.path(), "agentloft.claude", &claude);
    let p = w.reopen_with_roots(&[root.path()]);
    assert!(p.take_fresh().is_empty(), "an update places no panel");
    let editor = p.row(&id("agentloft.editor")).unwrap();
    assert_eq!(p.widened(&editor).len(), 1, "its page says what the update lets it do");
    assert_eq!(
        super::super::words::permissions(&editor.manifest.clone().unwrap().0)
            .iter()
            .filter(|x| p.widened(&editor).contains(&x.key))
            .count(),
        1
    );
    assert!(editor.manifest.unwrap().0.capabilities.net.len() == 1);
    assert_eq!(editor.on, [w.project("p1")].into(), "off where it was turned off");
    assert!(!editor.off_for_new);
    let claude = p.row(&id("agentloft.claude")).unwrap();
    assert!(claude.manifest.unwrap().0.capabilities.net.is_empty(), "what was approved stays in force");
}

/// Off everywhere is off in projects added later until it is on everywhere: on in one project says nothing of them.
#[test]
fn one_project_s_switch_leaves_new_projects_as_they_were() {
    let w = World::new();
    let root = tempfile::tempdir().unwrap();
    bundled_folder(root.path(), "agentloft.editor", &manifest("agentloft.editor", json!({})));
    let p = w.reopen_with_roots(&[root.path()]);
    let editor = id("agentloft.editor");
    let new = |name: &str| p.project_added(&w.project(name)).len();
    p.enable(&editor, None, false).unwrap();
    p.enable(&editor, Some(&w.project("p1")), true).unwrap();
    assert!(p.row(&editor).unwrap().off_for_new);
    assert_eq!(new("p2"), 0, "still off for a new one");
    p.enable(&editor, None, true).unwrap();
    p.enable(&editor, Some(&w.project("p2")), false).unwrap();
    assert!(!p.row(&editor).unwrap().off_for_new);
    assert_eq!(new("p2"), 1, "on for new ones, though off in one");
}

/// "Turn off everywhere" that is on its way when a project is added holds for that project.
#[test]
fn a_new_project_waits_for_the_edit_on_its_way() {
    let w = World::new();
    let root = tempfile::tempdir().unwrap();
    bundled_folder(root.path(), "agentloft.editor", &manifest("agentloft.editor", json!({})));
    let p = w.reopen_with_roots(&[root.path()]);
    let editor = id("agentloft.editor");
    p.enable(&editor, Some(&w.project("p2")), false).unwrap();
    std::thread::scope(|s| {
        let edit = p.edits.lock().unwrap();
        let added = s.spawn(|| p.project_added(&w.project("p2")));
        std::thread::sleep(std::time::Duration::from_millis(100));
        p.enable_held(&editor, None, false).unwrap();
        drop(edit);
        assert!(added.join().unwrap().is_empty());
    });
    assert!(p.row(&editor).unwrap().on.is_empty());
}
