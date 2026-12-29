//! Placements in the domain: the row and the leaf are one write, a key opens once, the loader repairs both ways, and a
//! view moves only between its hosts.

use std::collections::BTreeSet;
use std::sync::Arc;

use agentloft_protocol::{
    LayoutItem, LayoutRefusal, MoveTo, PlacementId, PluginId, PluginScope, ProjectId, SendTo, Target, TerminalId, Top,
    ViewHost, Zone,
};

use super::super::SqlDomains;
use super::super::tests::clock;
use crate::access::{Place, Resolved};
use crate::layout;
use crate::plugins::ports::PluginRecords;
use crate::plugins::record::test_record;
use crate::plugins::views::Spot;
use crate::ports::{
    DomainError, LayoutChange, LayoutError, Layouts, Model, NewPlacement, Opened, PlacementChange, Placements, Projects,
};

fn folder(root: &tempfile::TempDir, name: &str) -> std::path::PathBuf {
    let path = root.path().join(name);
    std::fs::create_dir_all(&path).unwrap();
    path
}

/// Plugin "a" installed (its row) and known (its record), with a view "v" for `hosts`, on in `on`.
fn install(d: &SqlDomains, on: &[&ProjectId], hosts: &[&str]) {
    d.store()
        .write(|tx| {
            tx.execute(
                "INSERT OR IGNORE INTO plugins (id, version, source_json, first_source, manifest_json, manifest_hash,
                     grants_json, state)
                 VALUES ('a', '1.0.0', '{}', '{}', '{}', 'h', '{}', 'ok')",
                [],
            )
        })
        .unwrap();
    let on: Vec<&str> = on.iter().map(|p| p.0.as_str()).collect();
    let mut r = test_record("a", PluginScope::App, &on, Default::default());
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["contributes"] =
        serde_json::json!({ "views": [{ "id": "v", "page": "views/v/index.html", "hosts": hosts, "title": "V" }] });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    d.set_plugin(Arc::new(r));
}

fn new(project: &ProjectId, key: Option<&str>, spot: Spot) -> NewPlacement {
    NewPlacement {
        project: project.clone(),
        plugin: PluginId("a".into()),
        view: "v".into(),
        key: key.map(String::from),
        params: Some(serde_json::json!({ "file": "notes.md" })),
        title: Some("Notes".into()),
        hosts: vec![ViewHost::Tab, ViewHost::Zone, ViewHost::Overlay],
        spot,
        overlay: None,
        send_to: None,
    }
}

fn opened(o: Result<Opened, LayoutError>) -> PlacementId {
    match o.unwrap() {
        Opened::New(id) => id,
        Opened::Existing(id) => panic!("expected a new placement, got {id:?}"),
    }
}

#[test]
fn a_key_opens_once() {
    let root = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(folder(&root, "a")).unwrap().id;
    install(&d, &[&p], &["tab"]);
    let first = opened(d.open_placement(new(&p, Some("k"), Spot::Tab)));
    assert_eq!(d.open_placement(new(&p, Some("k"), Spot::Tab)).unwrap(), Opened::Existing(first));
    let other = opened(d.open_placement(new(&p, Some("j"), Spot::Tab)));
    let unkeyed = opened(d.open_placement(new(&p, None, Spot::Tab)));
    let again = opened(d.open_placement(new(&p, None, Spot::Tab)));
    assert_eq!(BTreeSet::from([first, other, unkeyed, again]).len(), 4);
    assert_eq!(layout::placements(&d.layout(&p).unwrap().1), vec![first, other, unkeyed, again]);
    // The same key in another project is another placement.
    let q = d.add(folder(&root, "b")).unwrap().id;
    install(&d, &[&p, &q], &["tab"]);
    assert!(matches!(d.open_placement(new(&q, Some("k"), Spot::Tab)).unwrap(), Opened::New(id) if id != first));
}

fn file_overlay() -> agentloft_protocol::OverlayData {
    agentloft_protocol::OverlayData { kind: "file".into(), data: serde_json::json!({ "path": "notes.md" }) }
}

#[test]
fn a_placement_and_its_leaf_survive_a_reopen() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let (p, id, before);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        install(&d, &[&p], &["zone"]);
        let typed = NewPlacement { overlay: Some(file_overlay()), ..new(&p, Some("k"), Spot::Zone(Zone::Left)) };
        id = opened(d.open_placement(typed));
        let change = PlacementChange { meta: Some("3 files".into()), badge: Some("2".into()), ..Default::default() };
        d.set_placement(id, change).unwrap();
        before = d.layout(&p).unwrap().1;
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    assert_eq!(d.layout(&p).unwrap().1, before);
    let r = d.placement(id).unwrap();
    assert_eq!((r.title.as_deref(), r.meta.as_deref(), r.key.as_deref()), (Some("Notes"), Some("3 files"), Some("k")));
    assert_eq!(r.params, Some(serde_json::json!({ "file": "notes.md" })));
    assert_eq!(r.badge, None, "a badge is memory only");
    assert_eq!(r.overlay, Some(file_overlay()), "a typed overlay stays typed");
    // Ids are never reused, across a restart too.
    install(&d, &[&p], &["zone"]);
    d.close_placement(id).unwrap();
    assert!(opened(d.open_placement(new(&p, None, Spot::Zone(Zone::Left)))) > id);
}

/// A send default is kept with its placement: set at the open or later, changed, cleared, each as it was over a restart;
/// a change of words alone leaves it, and one this build cannot read is dropped, never the view.
#[test]
fn a_send_default_lives_as_long_as_its_placement() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let tab = SendTo::terminal(TerminalId(7));
    // Its typed line is part of it, kept in the same column (no migration).
    let new_tab = SendTo { typed: Some("please address each one.".into()), ..SendTo::new_tab("qa", Some("m".into())) };
    let set = |to| PlacementChange { send_to: Some(to), ..Default::default() };
    let (p, id, later);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        install(&d, &[&p], &["tab"]);
        id = opened(d.open_placement(NewPlacement { send_to: Some(tab.clone()), ..new(&p, None, Spot::Tab) }));
        later = opened(d.open_placement(new(&p, None, Spot::Tab)));
        assert_eq!(d.placement(id).unwrap().send_to, Some(tab.clone()));
        assert_eq!(d.placement(later).unwrap().send_to, None);
        d.set_placement(id, PlacementChange { title: Some("T".into()), ..Default::default() }).unwrap();
        assert_eq!(d.placement(id).unwrap().send_to, Some(tab.clone()), "words alone leave it");
        d.set_placement(later, set(Some(new_tab.clone()))).unwrap();
    }
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        assert_eq!(d.placement(id).unwrap().send_to, Some(tab.clone()));
        assert_eq!(d.placement(later).unwrap().send_to, Some(new_tab.clone()));
        d.set_placement(id, set(None)).unwrap();
        assert_eq!(d.placement(id).unwrap().send_to, None);
        d.store()
            .write(|tx| tx.execute("UPDATE views SET send_to_json = '{\"far\":1}' WHERE placement = ?1", [later.0]))
            .unwrap();
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    assert_eq!(d.placement(id).unwrap().send_to, None, "cleared, over a restart too");
    let r = d.placement(later).expect("the view stays");
    assert_eq!(r.send_to, None, "an unreadable default is dropped");
}

#[test]
fn the_loader_drops_a_leaf_with_no_row_and_a_row_with_no_leaf() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let (p, kept, rowless, leafless);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        install(&d, &[&p], &["tab"]);
        kept = opened(d.open_placement(new(&p, None, Spot::Tab)));
        rowless = opened(d.open_placement(new(&p, None, Spot::Tab)));
        leafless = opened(d.open_placement(new(&p, None, Spot::Tab)));
        let doc = layout::doc(&layout::remove(&d.layout(&p).unwrap().1, leafless));
        d.store()
            .write(|tx| {
                tx.execute("DELETE FROM views WHERE placement = ?1", [rowless.0])?;
                tx.execute("UPDATE layouts SET doc_json = ?1 WHERE project_id = ?2", [doc, p.0.clone()])
            })
            .unwrap();
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    assert_eq!(layout::placements(&d.layout(&p).unwrap().1), vec![kept]);
    assert!(d.placement(rowless).is_none() && d.placement(leafless).is_none());
    let rows: u32 = d.store().read(|c| c.query_row("SELECT count(*) FROM views", [], |r| r.get(0))).unwrap();
    assert_eq!(rows, 1, "the row with no leaf is deleted");
}

#[test]
fn a_layout_move_keeps_a_view_in_its_hosts() {
    let root = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(folder(&root, "a")).unwrap().id;
    install(&d, &[&p], &["tab"]);
    let id = opened(d.open_placement(new(&p, None, Spot::Tab)));
    let to_panel = |id| LayoutChange::Move {
        item: LayoutItem::View { placement: id },
        to: MoveTo::Dock { zone: Zone::Bottom, before: None },
    };
    assert!(matches!(d.change(&p, to_panel(id)), Err(LayoutError::Refused(LayoutRefusal::NoHost))));
    assert_eq!(d.layout(&p).unwrap().1.main, vec![Top::View { placement: id }], "a refusal changes nothing");
    // An update that lists zones lets it go there.
    install(&d, &[&p], &["tab", "zone"]);
    d.change(&p, to_panel(id)).unwrap();
    assert_eq!(layout::place_of(&d.layout(&p).unwrap().1, id), Some(Place::Panel));
}

#[test]
fn a_placement_resolves_while_its_plugin_is_installed() {
    let root = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(folder(&root, "a")).unwrap().id;
    install(&d, &[&p], &["overlay"]);
    let id = opened(d.open_placement(new(&p, None, Spot::Overlay { size: None, by: PluginId("a".into()) })));
    let want =
        Resolved::View { placement: id, plugin: PluginId("a".into()), project: Some(p.clone()), place: Place::Overlay };
    assert_eq!(d.resolve(&Target::View(id)), Some(want));
    assert_eq!(d.resolve(&Target::View(PlacementId(id.0 + 1))), None, "an unknown placement");
    let items = vec![LayoutItem::View { placement: id }];
    assert!(d.resolve(&Target::Layout { project: p.clone(), items: items.clone() }).is_some());
    let q = d.add(folder(&root, "b")).unwrap().id;
    assert!(d.resolve(&Target::Layout { project: q, items }).is_none(), "another project's placement");
    d.remove_plugin(&PluginId("a".into()));
    assert_eq!(d.resolve(&Target::View(id)), None, "an uninstalled plugin's placement");
}

#[test]
fn closing_a_plugins_placements_keeps_those_named() {
    let root = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(folder(&root, "a")).unwrap().id;
    let q = d.add(folder(&root, "b")).unwrap().id;
    install(&d, &[&p, &q], &["tab"]);
    let in_p = opened(d.open_placement(new(&p, None, Spot::Tab)));
    let in_q = opened(d.open_placement(new(&q, None, Spot::Tab)));
    let closed = d.close_plugin(&PluginId("a".into()), &|r| r.project.as_ref() == Some(&p));
    assert_eq!(closed.iter().map(|r| r.id).collect::<Vec<_>>(), vec![in_q]);
    assert!(layout::placements(&d.layout(&q).unwrap().1).is_empty());
    assert_eq!(layout::placements(&d.layout(&p).unwrap().1), vec![in_p]);
    let closed = d.close_plugin(&PluginId("a".into()), &|_| false);
    assert_eq!(closed.iter().map(|r| r.id).collect::<Vec<_>>(), vec![in_p]);
    assert!(d.placements_of(&PluginId("a".into())).is_empty());
    assert!(matches!(d.close_placement(in_p), Err(DomainError::NotFound)));
}

#[test]
fn a_settings_placement_id_is_never_reused() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let (p, settings);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        install(&d, &[&p], &["tab"]);
        settings = d.settings_placement(&PluginId("a".into()), None, "s").unwrap();
        assert_eq!(d.settings_placement(&PluginId("a".into()), None, "s").unwrap(), settings);
        assert!(d.layout(&p).unwrap().1 == Default::default(), "no leaf");
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    assert!(d.placement(settings).is_none(), "memory only");
    install(&d, &[&p], &["tab"]);
    assert!(opened(d.open_placement(new(&p, None, Spot::Tab))) > settings);
    assert!(matches!(d.close_placement(settings), Err(DomainError::NotFound)));
}

#[test]
fn a_view_opens_only_in_a_live_project_and_a_listed_host() {
    let root = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(folder(&root, "a")).unwrap().id;
    install(&d, &[&p], &["tab"]);
    let mut slot = new(&p, None, Spot::Slot);
    slot.hosts = vec![ViewHost::Tab];
    assert!(matches!(d.open_placement(slot), Err(LayoutError::Refused(LayoutRefusal::NoHost))));
    assert!(d.placements_of(&PluginId("a".into())).is_empty(), "a refusal writes nothing");
    let gone = ProjectId("p_gone".into());
    assert!(matches!(d.open_placement(new(&gone, None, Spot::Tab)), Err(LayoutError::Domain(DomainError::NotFound))));
}

/// Whoever asked looked at the plugin a moment ago: it may be off in the project by now, and its views there closed.
#[test]
fn no_view_opens_where_its_plugin_is_off() {
    let root = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(folder(&root, "a")).unwrap().id;
    let q = d.add(folder(&root, "b")).unwrap().id;
    install(&d, &[&p, &q], &["tab"]);
    let first = opened(d.open_placement(new(&p, Some("k"), Spot::Tab)));
    install(&d, &[&q], &["tab"]);
    let refused =
        |key| matches!(d.open_placement(new(&p, key, Spot::Tab)), Err(LayoutError::Refused(LayoutRefusal::Gone)));
    assert!(refused(None) && refused(Some("k")), "nor is the one still there, which is about to close");
    assert_eq!(layout::placements(&d.layout(&p).unwrap().1), vec![first], "a refusal changes nothing");
    opened(d.open_placement(new(&q, None, Spot::Tab)));
    d.remove_plugin(&PluginId("a".into()));
    assert!(matches!(d.open_placement(new(&q, None, Spot::Tab)), Err(LayoutError::Refused(LayoutRefusal::Gone))));
}

/// qa (goal 13): a view split beside a terminal, then moved back to the tab row, is a tab again.
#[test]
fn a_view_split_and_back_stays_in_the_main_area() {
    let root = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(folder(&root, "a")).unwrap().id;
    install(&d, &[&p], &["tab"]);
    let created = crate::ports::Records::create_terminal(
        &d,
        crate::ports::NewTerminal::tab(
            &p,
            agentloft_protocol::Launch::Shell,
            None,
            &crate::access::Identity::LocalShell,
        ),
    )
    .unwrap();
    let t1 = created.record().unwrap().id;
    crate::ports::Records::opened(&d, t1);
    let id = opened(d.open_placement(new(&p, None, Spot::Tab)));
    let item = LayoutItem::View { placement: id };
    let beside = MoveTo::Beside { pane: t1.into(), side: agentloft_protocol::Side::Right };
    d.change(&p, LayoutChange::Move { item: item.clone(), to: beside }).unwrap();
    assert_eq!(d.layout(&p).unwrap().1.main.len(), 1);
    d.change(&p, LayoutChange::Move { item, to: MoveTo::Tab { before: None } }).unwrap();
    let main = d.layout(&p).unwrap().1.main;
    assert_eq!(main, vec![Top::Pane { terminal: t1 }, Top::View { placement: id }]);
}

/// Goal 19: a guest of every tab sees, in its layout, the main-area view of a plugin in its closure; a guest of
/// some tabs and a hidden plugin's view stay out.
#[test]
fn a_guests_layout_shows_the_views_its_grant_allows() {
    use crate::access::{Grant, Identity, Scope, Visible};
    use crate::ports::{AccessStore, NewInvite, Time};
    let root = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(folder(&root, "a")).unwrap().id;
    let q = d.add(folder(&root, "b")).unwrap().id;
    install(&d, &[&p, &q], &["tab", "zone"]);
    let mut r = (*d.plugin(&PluginId("a".into())).unwrap()).clone();
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["guests"] = serde_json::json!({ "aware": true });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    r.guests.insert(p.clone());
    d.set_plugin(Arc::new(r));
    let tab = opened(d.open_placement(new(&p, None, Spot::Tab)));
    let docked = opened(d.open_placement(new(&p, None, Spot::Zone(Zone::Right))));
    opened(d.open_placement(new(&q, None, Spot::Tab)));
    let guest = |hash: u8, scope: Scope| {
        let invite = NewInvite {
            project: p.clone(),
            name: "Ann".into(),
            scope,
            hash: [hash; 32],
            expires: Time(i64::MAX),
            by: Identity::LocalShell,
        };
        d.create_invite(invite).unwrap();
        let g = d.redeem_invite(&[hash; 32], Time(1_000_000), [hash + 100; 32]).unwrap();
        Identity::Guest { id: g.id }
    };
    let ann = guest(1, Scope::All);
    let all = d.grant(&ann).unwrap();
    let Grant::Guest { views, .. } = &all else { unreachable!() };
    assert_eq!(views, &BTreeSet::from([tab, docked]), "its grant: the plugin's placements in its own project");
    let full = d.layout(&p).unwrap().1;
    let event = agentloft_protocol::LayoutChangedData { project: p.clone(), rev: 3, layout: full, tabs: vec![] };
    let seen = agentloft_protocol::LayoutChanged::view(&all, &event).unwrap();
    assert_eq!(seen.layout.main, vec![Top::View { placement: tab }], "the main area's view only");
    let some = d.grant(&guest(2, Scope::Only(BTreeSet::new()))).unwrap();
    assert!(agentloft_protocol::LayoutChanged::view(&some, &event).unwrap().layout.main.is_empty());
    // Hidden again: the plugin is no longer marked for the project.
    let mut r = (*d.plugin(&PluginId("a".into())).unwrap()).clone();
    r.guests.clear();
    d.set_plugin(Arc::new(r));
    let Grant::Guest { views, .. } = d.grant(&ann).unwrap() else { unreachable!() };
    assert!(views.is_empty());
}

/// When the closure shrinks, a connected guest is told at once: its layout without the view, and the view's removal.
/// An owner's window keeps the view (it still exists).
#[test]
fn a_shrink_reaches_a_connected_guest() {
    use crate::access::{Identity, Scope};
    use crate::domain::tests::{events, outbox, wired};
    use crate::ports::{AccessStore, NewInvite, Time};
    let root = tempfile::tempdir().unwrap();
    let d = Arc::new(SqlDomains::memory(clock()).unwrap());
    let (fanout, owner) = wired(&d);
    let p = d.add(folder(&root, "a")).unwrap().id;
    install(&d, &[&p], &["tab"]);
    let mark = |on: bool| {
        let mut r = (*d.plugin(&PluginId("a".into())).unwrap()).clone();
        let mut m = serde_json::to_value(&*r.manifest).unwrap();
        m["guests"] = serde_json::json!({ "aware": true });
        r.manifest = Arc::new(serde_json::from_value(m).unwrap());
        if on {
            r.guests.insert(p.clone());
        } else {
            r.guests.clear();
        }
        d.set_plugin(Arc::new(r));
    };
    mark(true);
    let tab = opened(d.open_placement(new(&p, None, Spot::Tab)));
    let invite = NewInvite {
        project: p.clone(),
        name: "Ann".into(),
        scope: Scope::All,
        hash: [1; 32],
        expires: Time(i64::MAX),
        by: Identity::LocalShell,
    };
    d.create_invite(invite).unwrap();
    let ann = Identity::Guest { id: d.redeem_invite(&[1; 32], Time(1_000_000), [2; 32]).unwrap().id };
    let guest = outbox(&d, ann.clone());
    fanout.add(ann, guest.clone());
    d.send_layout(&p);
    let views_in = |e: &(u64, String, serde_json::Value)| e.2["layout"]["main"].to_string().contains("placement");
    let before = events(&guest);
    assert!(before.iter().any(|e| e.1 == "layout.changed" && views_in(e)), "it sees the view: {before:?}");
    // A change that moves no closure tells nobody anything.
    let (told, owner_told) = (events(&guest).len(), events(&owner).len());
    mark(true);
    assert_eq!((events(&guest).len(), events(&owner).len()), (told, owner_told));
    // A plugin joining the closure takes nothing away from it.
    let mut b = (*d.plugin(&PluginId("a".into())).unwrap()).clone();
    b.id = PluginId("b".into());
    d.set_plugin(Arc::new(b));
    let grown: Vec<_> = events(&guest).into_iter().skip(told).collect();
    assert!(grown.iter().all(|e| e.1 != "view.removed"), "{grown:?}");
    let before = events(&guest);
    let owner_before = events(&owner).len();
    mark(false);
    let after: Vec<_> = events(&guest).into_iter().skip(before.len()).collect();
    let layout = after.iter().find(|e| e.1 == "layout.changed").expect("its new layout");
    assert!(!views_in(layout), "without the view: {layout:?}");
    let removed: Vec<_> = after.iter().filter(|e| e.1 == "view.removed").collect();
    assert_eq!(removed.len(), 1, "{after:?}");
    assert_eq!(removed[0].2["placement"], tab.0);
    let owners: Vec<_> = events(&owner).into_iter().skip(owner_before).collect();
    assert!(owners.iter().all(|e| e.1 != "view.removed"), "the owner keeps it: {owners:?}");
    // Nothing more when nothing a guest sees changed.
    let told = events(&guest).len();
    mark(false);
    assert_eq!(events(&guest).len(), told);
}

/// The same when a guest-visible plugin is removed: the connected guest's window drops its view at once.
#[test]
fn a_removed_plugin_leaves_a_connected_guests_window() {
    use crate::access::{Identity, Scope};
    use crate::domain::tests::{events, outbox, wired};
    use crate::ports::{AccessStore, NewInvite, Time};
    let root = tempfile::tempdir().unwrap();
    let d = Arc::new(SqlDomains::memory(clock()).unwrap());
    let (fanout, owner) = wired(&d);
    let p = d.add(folder(&root, "a")).unwrap().id;
    install(&d, &[&p], &["tab"]);
    let mut r = (*d.plugin(&PluginId("a".into())).unwrap()).clone();
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["guests"] = serde_json::json!({ "aware": true });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    r.guests.insert(p.clone());
    d.set_plugin(Arc::new(r));
    let tab = opened(d.open_placement(new(&p, None, Spot::Tab)));
    let invite = NewInvite {
        project: p.clone(),
        name: "Ann".into(),
        scope: Scope::All,
        hash: [1; 32],
        expires: Time(i64::MAX),
        by: Identity::LocalShell,
    };
    d.create_invite(invite).unwrap();
    let ann = Identity::Guest { id: d.redeem_invite(&[1; 32], Time(1_000_000), [2; 32]).unwrap().id };
    let guest = outbox(&d, ann.clone());
    fanout.add(ann, guest.clone());
    d.send_layout(&p);
    let (told, owner_told) = (events(&guest).len(), events(&owner).len());
    d.remove_plugin(&PluginId("a".into()));
    let after: Vec<_> = events(&guest).into_iter().skip(told).collect();
    let removed: Vec<_> = after.iter().filter(|e| e.1 == "view.removed").collect();
    assert_eq!(removed.len(), 1, "{after:?}");
    assert_eq!(removed[0].2["placement"], tab.0);
    let layout = after.iter().find(|e| e.1 == "layout.changed").expect("its new layout");
    assert!(!layout.2["layout"]["main"].to_string().contains("placement"), "{layout:?}");
    let owners: Vec<_> = events(&owner).into_iter().skip(owner_told).collect();
    assert!(owners.iter().all(|e| e.1 != "view.removed"), "the owner's removal is the views runtime's: {owners:?}");
}
