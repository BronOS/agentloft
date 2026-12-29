//! A view's files under its ticket: one holder, one plugin, its declared folders, checked live.

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use agentloft_protocol::{DeviceId, ErrorCode, GuestId, PluginId, PluginScope, ProjectId};

use super::{DataFolder, Got, PageFiles, PutRefused, page_file};
use crate::access::{Grant, Identity, Scope};
use crate::plugins::blobs::BlobStore;
use crate::plugins::record::{PluginRecord, test_record};
use crate::plugins::tickets::Tickets;
use crate::ports::Time;
use crate::ports::fake::FixedClock;

pub(crate) struct World {
    pub files: PageFiles,
    pub tickets: Arc<Tickets>,
    pub grants: Arc<Mutex<HashMap<Identity, Grant>>>,
    pub records: Arc<Mutex<HashMap<PluginId, Arc<PluginRecord>>>>,
    pub root: tempfile::TempDir,
}

pub(crate) fn pid(s: &str) -> PluginId {
    PluginId(s.into())
}

pub(crate) fn owner() -> Identity {
    Identity::Owner { device: DeviceId("d1".into()) }
}

pub(crate) fn guest() -> Identity {
    Identity::Guest { id: GuestId("g1".into()) }
}

fn p1() -> ProjectId {
    ProjectId("p1".into())
}

fn guest_grant(plugins: &[&str]) -> Grant {
    Grant::Guest {
        project: p1(),
        scope: Scope::All,
        plugins: plugins.iter().map(|p| pid(p)).collect(),
        views: BTreeSet::new(),
    }
}

/// Plugin `id` with one view whose page is `views/v/index.html`, on in p1 (or nowhere).
fn record(id: &str, on: bool) -> PluginRecord {
    let on: &[&str] = if on { &["p1"] } else { &[] };
    let mut r = test_record(id, PluginScope::App, on, Default::default());
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["contributes"] = serde_json::json!({ "views": [
        { "id": "v", "page": "views/v/index.html", "hosts": ["tab"], "title": "V" }
    ] });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    r
}

fn package(root: &std::path::Path, id: &str) -> PathBuf {
    let dir = root.join(id);
    std::fs::create_dir_all(dir.join("views/v/css")).unwrap();
    std::fs::create_dir_all(dir.join("other")).unwrap();
    std::fs::write(dir.join("views/v/index.html"), format!("<p>{id}</p>")).unwrap();
    std::fs::write(dir.join("views/v/css/app.css"), "p{}").unwrap();
    std::fs::write(dir.join("views/v/.env"), "TOKEN=x").unwrap();
    std::fs::write(dir.join("other/x.js"), "undeclared").unwrap();
    std::fs::write(dir.join("main.ts"), "backend").unwrap();
    std::fs::write(root.join("outside.txt"), "outside").unwrap();
    std::os::unix::fs::symlink(root.join("outside.txt"), dir.join("views/v/out.txt")).unwrap();
    std::os::unix::fs::symlink(dir.join("main.ts"), dir.join("views/v/main.js")).unwrap();
    // A relative link inside the folder (an absolute one is a way out to the fence, wherever it points).
    std::os::unix::fs::symlink("css/app.css", dir.join("views/v/same.css")).unwrap();
    dir
}

pub(crate) fn world() -> World {
    let root = tempfile::tempdir().unwrap();
    let tickets = Arc::new(Tickets::default());
    let grants: Arc<Mutex<HashMap<Identity, Grant>>> = Arc::default();
    grants.lock().unwrap().insert(owner(), Grant::Owner { trusted: false });
    grants.lock().unwrap().insert(guest(), guest_grant(&["a"]));
    let records: Arc<Mutex<HashMap<PluginId, Arc<PluginRecord>>>> = Arc::default();
    for id in ["a", "b"] {
        package(root.path(), id);
        records.lock().unwrap().insert(pid(id), Arc::new(record(id, true)));
    }
    let clock = Arc::new(FixedClock(Mutex::new(Time(1_000))));
    let blobs = Arc::new(BlobStore::open(&root.path().join("blobs"), clock).unwrap());
    let (t, g, r, dir) = (tickets.clone(), grants.clone(), records.clone(), root.path().to_path_buf());
    let files = PageFiles {
        holder: Arc::new(move |ticket| t.holder(ticket)),
        grant: Arc::new(move |who| g.lock().unwrap().get(who).cloned()),
        package: Arc::new(move |id| Some((r.lock().unwrap().get(id)?.clone(), dir.join(&id.0)))),
        blobs,
        never: None,
    };
    World { files, tickets, grants, records, root }
}

fn page(w: &World, ticket: &str, rest: &str) -> Option<String> {
    match w.files.get(ticket, rest)? {
        Got::Page { mut file, .. } => {
            let mut bytes = String::new();
            std::io::Read::read_to_string(&mut file, &mut bytes).unwrap();
            Some(bytes)
        }
        Got::Blob { .. } => panic!("a page, not a blob"),
    }
}

/// n3: page files are opened with the data folder refused beneath the package, as every fenced root is: a package at
/// or inside the data folder serves nothing, and neither does a data folder inside a package.
#[test]
fn page_files_never_reach_the_data_folder() {
    let mut w = world();
    let t = |w: &World, id: &str| w.tickets.mint(&owner(), &pid(id));
    let (a, b) = (t(&w, "a"), t(&w, "b"));
    w.files.never = Some(Arc::new(DataFolder::open(&w.root.path().join("a"), Vec::new())));
    assert_eq!(page(&w, &a, "a@1.0.0/views/v/index.html"), None, "a package in the data folder");
    assert!(page(&w, &b, "b@1.0.0/views/v/index.html").is_some(), "another package");
    w.files.never = Some(Arc::new(DataFolder::open(&w.root.path().join("b/views/v/css"), Vec::new())));
    assert_eq!(page(&w, &b, "b@1.0.0/views/v/css/app.css"), None, "the data folder inside a package");
    assert!(page(&w, &b, "b@1.0.0/views/v/index.html").is_some());
    // An installed package lives in the data folder, under its packages: served. A folder elsewhere in it is not.
    let data = w.root.path().join("data");
    let installed = package(&agentloft_protocol::paths::plugin_dirs(&data).packages, "c");
    let c = record("c", true);
    assert!(
        page_file(&c, &installed, "c@1.0.0/views/v/index.html", Some(&DataFolder::open(&data, Vec::new()))).is_some(),
        "installed"
    );
    let elsewhere = package(&agentloft_protocol::paths::plugin_dirs(&data).data, "c");
    assert!(
        page_file(&c, &elsewhere, "c@1.0.0/views/v/index.html", Some(&DataFolder::open(&data, Vec::new()))).is_none(),
        "another plugin's data"
    );
    // A linked plugin's folder that became a link to there is no installed package.
    let mut linked = record("c", true);
    linked.linked = true;
    let away = w.root.path().join("away");
    std::os::unix::fs::symlink(&installed, &away).unwrap();
    let never = DataFolder::open(&data, Vec::new());
    assert!(page_file(&linked, &away, "c@1.0.0/views/v/index.html", Some(&never)).is_none(), "linked");
    assert!(super::package_root(&away, true, Some(&never)).is_none(), "nor for its pictures");
    // One of agentloft's own, in the folder of an installed daemon's version (ADR 0051): served from the bundled root only.
    let root = data.join("versions/1/plugins");
    let own = package(&root, "c");
    let open = |bundled: Vec<PathBuf>| {
        page_file(&c, &own, "c@1.0.0/views/v/index.html", Some(&DataFolder::open(&data, bundled))).is_some()
    };
    assert!(open(vec![root.clone()]), "bundled");
    assert!(!open(Vec::new()), "the same folder when it is no bundled root");
}

/// r3-1: the data folder is the one held open since the start, compared by identity, not whatever its path names on
/// each request: moved into a linked package later, it is still refused there.
#[test]
fn a_data_folder_moved_into_a_package_is_still_refused() {
    let mut w = world();
    let data = w.root.path().join("data");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("local-token"), "secret").unwrap();
    w.files.never = Some(Arc::new(DataFolder::open(&data, Vec::new())));
    let b = w.tickets.mint(&owner(), &pid("b"));
    std::fs::rename(&data, w.root.path().join("b/views/v/data")).unwrap();
    assert_eq!(page(&w, &b, "b@1.0.0/views/v/data/local-token"), None, "the data folder, by its new name");
    assert!(page(&w, &b, "b@1.0.0/views/v/index.html").is_some());
}

/// r3-2: a guest's ticket, and one nobody holds, read from the guests' pool; an owner's does not.
#[test]
fn a_guests_ticket_is_told_apart() {
    let w = world();
    let (mine, theirs) = (w.tickets.mint(&owner(), &pid("a")), w.tickets.mint(&guest(), &pid("a")));
    assert!(!w.files.guest(&mine));
    assert!(w.files.guest(&theirs));
    assert!(w.files.guest("nobody"));
}

#[test]
fn a_ticket_reads_one_plugin() {
    let w = world();
    let t = w.tickets.mint(&owner(), &pid("a"));
    assert_eq!(page(&w, &t, "a@1.0.0/views/v/index.html").as_deref(), Some("<p>a</p>"));
    assert_eq!(page(&w, &t, "a@1.0.0/views/v/css/app.css").as_deref(), Some("p{}"));
    assert_eq!(page(&w, &t, "b@1.0.0/views/v/index.html"), None, "another plugin's files");
    assert_eq!(page(&w, &t, "a@0.9.0/views/v/index.html"), None, "not the version in force");
    assert_eq!(page(&w, &t, "a/views/v/index.html"), None);
    let Some(Got::Page { paths, path, .. }) = w.files.get(&t, "a@1.0.0/views/v/index.html") else { panic!() };
    assert_eq!(path, "views/v/index.html");
    assert_eq!(paths.package, format!("/v/{t}/a@1.0.0/"));
    assert_eq!(paths.blobs, format!("/v/{t}/blob"));
    assert_eq!(page(&w, &"0".repeat(32), "a@1.0.0/views/v/index.html"), None, "an unknown ticket");
    assert_eq!(page(&w, "not-hex", "a@1.0.0/views/v/index.html"), None);
}

#[test]
fn a_dotfile_and_a_dotdot_are_404() {
    let w = world();
    let t = w.tickets.mint(&owner(), &pid("a"));
    for miss in [
        "a@1.0.0/views/v/.env",
        "a@1.0.0/views/v/../../main.ts",
        "a@1.0.0/views/v/./index.html",
        "a@1.0.0/views/v/%2e%2e/main.ts",
        "a@1.0.0/views/v/out.txt",
        "a@1.0.0/views/v/main.js",
        "a@1.0.0/other/x.js",
        "a@1.0.0/main.ts",
        "a@1.0.0/views/v",
        "a@1.0.0/views/v/",
        "a@1.0.0/views/v/css",
        "a@1.0.0//views/v/index.html",
        "a@1.0.0/views/v\\index.html",
    ] {
        assert_eq!(page(&w, &t, miss), None, "{miss}");
    }
    assert_eq!(page(&w, &t, "a@1.0.0/views/v/same.css").as_deref(), Some("p{}"), "a link inside the folder is fine");
}

#[test]
fn a_page_at_the_root_declares_the_whole_package_but_no_dotfile() {
    let root = tempfile::tempdir().unwrap();
    let dir = package(root.path(), "a");
    std::fs::write(dir.join(".secret"), "x").unwrap();
    let mut r = record("a", true);
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["contributes"]["views"][0]["page"] = "index.html".into();
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    assert!(page_file(&r, &dir, "a@1.0.0/other/x.js", None).is_some());
    assert!(page_file(&r, &dir, "a@1.0.0/.secret", None).is_none());
    assert!(page_file(&r, &dir, "a@1.0.0/views/v/out.txt", None).is_none(), "a link out of the package");
}

/// S22, ADR 0028: a page file's real path is inside the package. A view folder that is (or becomes) a link out of
/// it serves nothing, even a folder the person keeps documents in.
#[test]
fn a_view_folder_linked_out_of_the_package_serves_nothing() {
    let root = tempfile::tempdir().unwrap();
    let dir = package(root.path(), "a");
    let documents = root.path().join("documents");
    std::fs::create_dir_all(&documents).unwrap();
    std::fs::write(documents.join("taxes.pdf"), "private").unwrap();
    std::fs::remove_dir_all(dir.join("views/v")).unwrap();
    std::os::unix::fs::symlink(&documents, dir.join("views/v")).unwrap();
    let r = record("a", true);
    assert!(page_file(&r, &dir, "a@1.0.0/views/v/taxes.pdf", None).is_none(), "outside the package");
}

#[test]
fn a_dead_ticket_is_404() {
    let page_of = |w: &World, t: &str| page(w, t, "a@1.0.0/views/v/index.html");
    // The device is revoked: its identity is nobody.
    let w = world();
    let t = w.tickets.mint(&owner(), &pid("a"));
    w.grants.lock().unwrap().remove(&owner());
    assert_eq!(page_of(&w, &t), None, "revoked device");
    // The guest is removed.
    let w = world();
    let t = w.tickets.mint(&guest(), &pid("a"));
    assert!(page_of(&w, &t).is_some());
    w.grants.lock().unwrap().remove(&guest());
    assert_eq!(page_of(&w, &t), None, "removed guest");
    // Disabled everywhere.
    let w = world();
    let t = w.tickets.mint(&owner(), &pid("a"));
    w.records.lock().unwrap().insert(pid("a"), Arc::new(record("a", false)));
    assert_eq!(page_of(&w, &t), None, "disabled");
    // Uninstalled.
    let w = world();
    let t = w.tickets.mint(&owner(), &pid("a"));
    w.records.lock().unwrap().remove(&pid("a"));
    assert_eq!(page_of(&w, &t), None, "uninstalled");
    // The guest's closure shrinks.
    let w = world();
    let t = w.tickets.mint(&guest(), &pid("a"));
    w.grants.lock().unwrap().insert(guest(), guest_grant(&[]));
    assert_eq!(page_of(&w, &t), None, "closure shrank");
    // A guest of a project the plugin is not on in.
    let w = world();
    let t = w.tickets.mint(&guest(), &pid("a"));
    let other = Grant::Guest {
        project: ProjectId("p2".into()),
        scope: Scope::All,
        plugins: BTreeSet::from([pid("a")]),
        views: BTreeSet::new(),
    };
    w.grants.lock().unwrap().insert(guest(), other);
    assert_eq!(page_of(&w, &t), None, "off in the guest's project");
    // An agent or a plugin holds no view ticket that works.
    let w = world();
    let agent = Identity::Agent { terminal: agentloft_protocol::TerminalId(1) };
    let t = w.tickets.mint(&agent, &pid("a"));
    w.grants
        .lock()
        .unwrap()
        .insert(agent, Grant::agent(agentloft_protocol::TerminalId(1), p1(), false, &Identity::LocalShell));
    assert_eq!(page_of(&w, &t), None, "an agent");
}

#[test]
fn a_blob_is_its_plugins_and_a_guest_ticket_cannot_post() {
    let w = world();
    let mine = w.tickets.mint(&owner(), &pid("a"));
    let blob = w.files.put(&mine, "image/png", b"png bytes").unwrap();
    assert_eq!(blob.kind, "image/png");
    let Some(Got::Blob { mut file, size, kind }) = w.files.get(&mine, &format!("blob/{}", blob.id)) else { panic!() };
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(&mut file, &mut bytes).unwrap();
    assert_eq!((bytes.as_slice(), size, kind.as_str()), (&b"png bytes"[..], 9, "image/png"));
    let theirs = w.tickets.mint(&owner(), &pid("b"));
    assert!(w.files.get(&theirs, &format!("blob/{}", blob.id)).is_none(), "another plugin's blob");
    assert!(w.files.get(&mine, "blob/../x").is_none());
    let g = w.tickets.mint(&guest(), &pid("a"));
    assert!(w.files.get(&g, &format!("blob/{}", blob.id)).is_some(), "a guest's page reads its plugin's blobs");
    match w.files.put(&g, "image/png", b"x") {
        Err(PutRefused::Refused(e)) => assert_eq!(e.code, ErrorCode::Refused),
        other => panic!("{other:?}"),
    }
    assert!(matches!(w.files.put(&"0".repeat(32), "image/png", b"x"), Err(PutRefused::Unknown)));
    match w.files.put(&mine, "png", b"x") {
        Err(PutRefused::Refused(e)) => assert_eq!(e.code, ErrorCode::BadParams),
        other => panic!("{other:?}"),
    }
    let _ = &w.root;
}
