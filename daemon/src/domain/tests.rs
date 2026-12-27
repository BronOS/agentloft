//! The domain's own acceptance: no SQLite on a hot path, commit-then-memory-then-emit in one order, and every domain
//! surviving a reopen of its store.

use crate::ports::CreateTab as _;

use std::sync::{Arc, Barrier, Mutex};

use agentloft_protocol::{ProjectColor, ProjectId, SettingChange, Target};
use serde_json::{Value, json};

use super::*;
use crate::access::{Lookup, Resolve};
use crate::outbox::{Limits, Outbox};
use crate::ports::fake::{FixedClock, NotBuilt, RecordingFanout};
use crate::ports::{AccessStore, Ending, NewInvite, ProjectChange, Projects, Records, SettingsStore, TerminalChange};
use crate::router::{Caller, ConnectionId};
use crate::state::{Ports, Spawner, State};

pub(crate) fn clock() -> Arc<FixedClock> {
    Arc::new(FixedClock(Mutex::new(Time(1_000_000))))
}

/// The domain as the router and an outbox hold it.
struct AsLookup(Arc<SqlDomains>);

impl Resolve for AsLookup {
    fn resolve(&self, target: &Target) -> Option<Resolved> {
        self.0.resolve(target)
    }
}

impl Lookup for AsLookup {
    fn grant(&self, who: &Identity) -> Option<Grant> {
        self.0.grant(who)
    }
}

/// An outbox of `who` over `d`, with room for every event a test sends.
pub(crate) fn outbox(d: &Arc<SqlDomains>, who: Identity) -> Outbox {
    Outbox::new(who, Arc::new(AsLookup(d.clone())), Limits { cap: 64 * 1024 * 1024, ..Default::default() })
}

/// The events an outbox queued, as `(seq, topic, data)`.
pub(crate) fn events(o: &Outbox) -> Vec<(u64, String, Value)> {
    o.queued_text()
        .into_iter()
        .filter_map(|t| {
            let v: Value = serde_json::from_str(&t).ok()?;
            Some((v["seq"].as_u64()?, v["topic"].as_str()?.to_string(), v["data"].clone()))
        })
        .collect()
}

/// `d` wired to a fanout with one local-shell outbox, which is returned.
pub(crate) fn wired(d: &Arc<SqlDomains>) -> (Arc<RecordingFanout>, Outbox) {
    let fanout = Arc::new(RecordingFanout::default());
    let o = outbox(d, Identity::LocalShell);
    fanout.add(Identity::LocalShell, o.clone());
    d.wire(fanout.clone(), Arc::new(AllRunning));
    (fanout, o)
}

/// A state whose every store port is `d`; the ports not built here are stubs.
pub(crate) fn state(d: &Arc<SqlDomains>) -> State {
    state_with(d, |_| {})
}

/// As [`state`], with some ports replaced.
pub(crate) fn state_with(d: &Arc<SqlDomains>, change: impl FnOnce(&mut Ports)) -> State {
    state_on(d, Spawner::none(), change)
}

pub(crate) fn state_on(d: &Arc<SqlDomains>, spawner: Spawner, change: impl FnOnce(&mut Ports)) -> State {
    let not_built = Arc::new(NotBuilt);
    let mut ports = Ports {
        model: d.clone(),
        records: d.clone(),
        access: d.clone(),
        revoke: not_built.clone(),
        terminals_port: not_built.clone(),
        project_store: d.clone(),
        settings_store: d.clone(),
        fanout: Arc::new(RecordingFanout::default()),
        agent_tokens: not_built,
        clock: Arc::new(crate::ports::SystemClock),
        layouts: d.clone(),
        pages: d.clone(),
        folders: d.clone(),
        rooms: d.clone(),
        file_panes: d.clone(),
        save_temps: d.clone(),
        plugins: crate::plugins::Hub::fake(),
    };
    change(&mut ports);
    State::new(spawner, ports)
}

fn folder(root: &tempfile::TempDir, name: &str) -> std::path::PathBuf {
    let path = root.path().join(name);
    std::fs::create_dir_all(&path).unwrap();
    path
}

#[test]
fn grant_and_resolve_never_query_sqlite() {
    let root = tempfile::tempdir().unwrap();
    let d = SqlDomains::memory(clock()).unwrap();
    let p = d.add(folder(&root, "a")).unwrap().id;
    let t = d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
    d.create_invite(NewInvite {
        project: p.clone(),
        name: "Ann".into(),
        scope: Scope::All,
        hash: [1; 32],
        expires: Time(i64::MAX),
        by: crate::access::Identity::LocalShell,
    })
    .unwrap();
    let g = d.redeem_invite(&[1; 32], Time(1_000_000), [2; 32]).unwrap();
    let dev = d.add_device("Phone", [3; 32], false, false).unwrap();
    let who = [
        Identity::LocalShell,
        Identity::Owner { device: DeviceId::local() },
        Identity::Owner { device: dev.id },
        Identity::Guest { id: g.id },
        Identity::Agent { terminal: t },
        Identity::Guest { id: GuestId("g_unknown".into()) },
    ];
    let targets = [Target::None, Target::Project(p), Target::Terminal(t), Target::Terminal(TerminalId(99))];
    let before = d.store().accesses();
    for i in 0..10_000 {
        assert!(d.grant(&who[i % who.len()]).is_some() || i % who.len() == 5);
        let _ = d.resolve(&targets[i % targets.len()]);
    }
    let _ = d.device_by_hash(&[3; 32]);
    let _ = d.guest_by_hash(&[2; 32]);
    assert_eq!(d.store().accesses(), before, "grant, resolve and the credential lookups ran a statement");
}

#[test]
fn a_failed_commit_changes_neither_memory_nor_clients() {
    let root = tempfile::tempdir().unwrap();
    let d = Arc::new(SqlDomains::memory(clock()).unwrap());
    let (_fanout, o) = wired(&d);
    let p = d.add(folder(&root, "a")).unwrap().id;
    let t = d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
    let before = (d.snapshot(&AllRunning, &mut || 0), events(&o).len());

    d.store().fail_commits(true);
    let failures: Vec<Result<(), DomainError>> = vec![
        d.add(folder(&root, "b")).map(drop),
        d.add(folder(&root, "a")).map(drop),
        d.update(&p, ProjectChange { name: Some("x".into()), ..Default::default() }).map(drop),
        d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).map(drop).map_err(|e| match e {
            crate::ports::LayoutError::Domain(e) => e,
            e => panic!("{e:?}"),
        }),
        d.update_terminal(t, TerminalChange { title: Some("x".into()) }).map(drop),
        d.remove_terminal(t),
        d.delete_terminal(t),
        d.set(SettingChange::SwitchToOpened(false)).map(drop),
        d.add_device("Phone", [3; 32], false, false).map(drop),
        d.create_invite(NewInvite {
            project: p.clone(),
            name: "Ann".into(),
            scope: Scope::All,
            hash: [1; 32],
            expires: Time(i64::MAX),
            by: crate::access::Identity::LocalShell,
        })
        .map(drop),
        d.end(&Ending::ProjectGuests(p.clone()), &mut |_| {}).map(drop),
        d.remove(&p),
    ];
    for (i, r) in failures.into_iter().enumerate() {
        assert!(matches!(r, Err(DomainError::Store(_))), "write {i} did not fail: {r:?}");
    }
    assert_eq!(d.snapshot(&AllRunning, &mut || 0), before.0, "memory changed");
    assert_eq!(events(&o).len(), before.1, "a client was told of a write that did not happen");

    // A remove that fails after the project was retired brings it back, so it can be removed again.
    d.retire(&p).unwrap();
    assert!(matches!(d.remove(&p), Err(DomainError::Store(_))));
    assert_eq!(d.snapshot(&AllRunning, &mut || 0), before.0, "the project is back as it was");
    assert_eq!(d.resolve(&Target::Project(p.clone())), Some(Resolved::Project(p.clone())));

    d.store().fail_commits(false);
    d.retire(&p).unwrap();
    d.remove(&p).expect("removed on the second try");
    d.set(SettingChange::SwitchToOpened(false)).unwrap();
    assert_eq!(events(&o).len(), before.1 + 3, "project.removed, access.changed, then the setting");
}

/// Offers an event to its outboxes with a pause between them on every other event, so two broadcasts that overlap
/// reach the outboxes in different orders: only the emit mutex keeps them apart.
struct SlowFanout(Vec<Outbox>, std::sync::atomic::AtomicU32);

impl Fanout for SlowFanout {
    fn each(&self, f: &mut dyn FnMut(&Outbox)) {
        let slow = self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst).is_multiple_of(2);
        for (i, o) in self.0.iter().enumerate() {
            if i > 0 && slow {
                std::thread::sleep(std::time::Duration::from_micros(500));
            }
            f(o);
        }
    }

    fn of(&self, _: &Identity, _: &mut dyn FnMut(&Outbox)) {}
}

#[test]
fn two_writers_emit_in_commit_order() {
    let root = Arc::new(tempfile::tempdir().unwrap());
    let d = Arc::new(SqlDomains::memory(clock()).unwrap());
    let (first, second) = (outbox(&d, Identity::LocalShell), outbox(&d, Identity::Owner { device: DeviceId::local() }));
    d.wire(Arc::new(SlowFanout(vec![first.clone(), second.clone()], Default::default())), Arc::new(AllRunning));
    let p = d.add(folder(&root, "shared")).unwrap().id;
    let barrier = Arc::new(Barrier::new(2));
    let writers: Vec<_> = (0..2)
        .map(|w| {
            let (d, p, root, barrier) = (d.clone(), p.clone(), root.clone(), barrier.clone());
            std::thread::spawn(move || {
                barrier.wait();
                for i in 0..50 {
                    let color = ProjectColor::ALL[(w + i) % 8];
                    d.update(
                        &p,
                        ProjectChange { name: Some(format!("w{w} {i}")), color: Some(color), ..Default::default() },
                    )
                    .unwrap();
                    d.add(folder(&root, &format!("w{w}-{i}"))).unwrap();
                }
            })
        })
        .collect();
    for w in writers {
        w.join().unwrap();
    }
    let strip = |o: &Outbox| -> Vec<(String, Value)> { events(o).into_iter().map(|(_, t, d)| (t, d)).collect() };
    let (a, b) = (strip(&first), strip(&second));
    assert_eq!(a.len(), 201);
    assert_eq!(a, b, "two connections saw the writes in different orders");
    // The last event about the shared project is its state in the store: events left in commit order.
    let last = a.iter().rev().find(|(_, d)| d["id"] == json!(p.0)).unwrap();
    let stored: String =
        d.store().read(|c| c.query_row("SELECT name FROM projects WHERE id = ?1", [&p.0], |r| r.get(0))).unwrap();
    assert_eq!(last.1["name"], json!(stored));
    let seqs: Vec<u64> = events(&first).iter().map(|e| e.0).collect();
    assert!(seqs.windows(2).all(|w| w[1] == w[0] + 1), "one order, no gaps");
}

#[tokio::test]
async fn every_domain_survives_a_reopen() {
    let data = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let clock = clock();
    let before = {
        let d = Arc::new(SqlDomains::open(data.path(), clock.clone()).unwrap());
        let s = Arc::new(state(&d));
        let router = crate::router();
        let caller = Caller::new(Identity::LocalShell, ConnectionId(1), outbox(&d, Identity::LocalShell));
        let call = |method: &str, params: Value| router.dispatch(&s, &caller, method, params).unwrap();
        let a = call("project.add", json!({ "folder": folder(&work, "alpha") }));
        let b = call("project.add", json!({ "folder": folder(&work, "beta") }));
        let gone = call("project.add", json!({ "folder": folder(&work, "gone") }));
        call("project.update", json!({ "project": a["id"], "name": "Alpha", "color": "red" }));
        call("project.update", json!({ "project": b["id"], "open": false }));
        // Answered later (it waits for the plugins' backends that served it); with none, done on its first poll.
        let ask = crate::router::Ask::default();
        let remove = json!({ "project": gone["id"] });
        match router.handle(&s, &caller, "project.remove", remove, ask).answer {
            crate::router::Answer::Later { future, .. } => future.await.0.unwrap(),
            crate::router::Answer::Now(out) => out.unwrap(),
        };
        call("settings.set", json!({ "key": "switchToOpened", "value": false }));
        call("settings.set", json!({ "key": "browserHome", "value": "https://example.com" }));
        call(
            "settings.set",
            json!({ "key": "newTabMenu", "value": [
                { "id": "shell", "label": "Shell", "launch": { "kind": "shell" }, "scope": "all" },
                { "id": "top", "label": "top", "launch": { "kind": "command", "argv": ["top", "-o", "cpu"] },
                  "scope": { "project": a["id"] } },
                serde_json::to_value(crate::domain::settings::quick_entry()).unwrap()
            ] }),
        );
        call("settings.set", json!({ "key": "newTabDefault", "value": "top" }));

        let a = ProjectId(a["id"].as_str().unwrap().into());
        let b = ProjectId(b["id"].as_str().unwrap().into());
        let by = Identity::Owner { device: DeviceId::local() };
        let t1 = d.create_tab(&a, Launch::Shell, None, &by).unwrap().id;
        let t2 =
            d.create_tab(&b, Launch::Command { argv: vec!["make".into(), "test".into()] }, Some("Tests".into()), &by);
        let t2 = t2.unwrap().id;
        let t3 = d.create_tab(&a, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
        d.update_terminal(t3, TerminalChange { title: Some("Logs".into()) }).unwrap();
        d.set_program_title(t1, "vim".into());

        let phone = d.add_device("Phone", [10; 32], false, false).unwrap();
        let gone_device = d.add_device("Old laptop", [11; 32], false, false).unwrap();
        d.end(&Ending::Device(gone_device.id), &mut |_| {}).unwrap();
        let invite = |hash, scope| NewInvite {
            project: a.clone(),
            name: "Ann".into(),
            scope,
            hash,
            expires: Time(2_000_000),
            by: crate::access::Identity::LocalShell,
        };
        d.create_invite(invite([1; 32], Scope::Only([t1, t3].into()))).unwrap();
        d.redeem_invite(&[1; 32], Time(1_500_000), [2; 32]).unwrap();
        d.create_invite(invite([3; 32], Scope::All)).unwrap();
        // An open invite for chosen tabs, one of which is closed before the restart.
        let t4 = d.create_tab(&a, Launch::Shell, None, &by).unwrap().id;
        d.create_invite(invite([5; 32], Scope::Only([t1, t4].into()))).unwrap();
        d.remove_terminal(t4).unwrap();
        let revoked = d.create_invite(invite([4; 32], Scope::All)).unwrap();
        d.end(&Ending::Invite(revoked.id), &mut |_| {}).unwrap();
        d.presence(&Identity::Owner { device: phone.id.clone() }, true, Time(1_600_000));
        d.presence(&Identity::Owner { device: phone.id }, false, Time(1_700_000));
        let _ = t2;

        let mut snap = d.snapshot(&AllRunning, &mut || 0);
        // A program's title is not kept: after a restart its shell is fresh.
        for tab in &mut snap.tabs {
            if tab.terminal == t1 {
                assert_eq!(tab.title, "vim");
                tab.title = "Shell".into();
            }
        }
        snap
        // Everything holding the store is dropped here, so the folder lock goes with it.
    };
    let d = SqlDomains::open(data.path(), clock).unwrap();
    let mut after = d.snapshot(&AllRunning, &mut || 0);
    // A layout's revision is counted in memory: it starts over with each open.
    let mut before = before;
    for l in before.layouts.iter_mut().chain(after.layouts.iter_mut()) {
        l.rev = 0;
    }
    assert_eq!(after, before);
    assert_eq!(after.projects.len(), 2);
    assert_eq!(after.tabs.len(), 3);
    let access = after.access.unwrap();
    assert_eq!((access.devices.len(), access.guests.len(), access.invites.len()), (2, 1, 2));
    let only = access.invites.iter().find(|i| i.scope == agentloft_protocol::ScopeKind::Only).unwrap();
    assert_eq!(only.tabs, vec![TerminalId(1)], "the closed tab is gone from the invite after the restart");
    assert_eq!(access.guests[0].tabs.len(), 2);
    assert!(access.devices.iter().any(|d| d.last_seen.is_some()));
    assert_eq!(after.settings.unwrap().new_tab_default, "top");
}

/// Who made an invite and its guest is kept across a restart: after one, removing the device still revokes the
/// invite it left pending, and the guest still names its maker.
#[test]
fn an_invite_s_maker_is_kept_across_a_restart() {
    let data = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let (phone, guest) = {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        let p = d.add(work.path().to_path_buf()).unwrap();
        let phone = Identity::Owner { device: d.add_device("Phone", [9; 32], false, false).unwrap().id };
        let invite = |hash| NewInvite {
            project: p.id.clone(),
            name: "Ann".into(),
            scope: Scope::All,
            hash,
            expires: Time(i64::MAX),
            by: phone.clone(),
        };
        d.create_invite(invite([1; 32])).unwrap();
        let guest = d.redeem_invite(&[1; 32], Time(1), [2; 32]).unwrap();
        d.create_invite(invite([3; 32])).unwrap();
        (phone, guest)
    };
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    assert_eq!(d.guest_by_hash(&[2; 32]).unwrap().by, Some(phone.clone()));
    assert!(d.invite_open(&[3; 32], Time(1)), "a pending invite is found by its hash after a restart");
    let Identity::Owner { device } = &phone else { unreachable!() };
    d.end(&Ending::Device(device.clone()), &mut |_| {}).unwrap();
    assert_eq!(d.redeem_invite(&[3; 32], Time(1), [4; 32]).unwrap_err(), crate::ports::Redeem::Unknown);
    drop(d);
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    assert!(d.snapshot(&AllRunning, &mut || 0).access.unwrap().invites.is_empty(), "revoked in the store");
    assert_eq!(d.guest_by_hash(&[2; 32]).is_none(), crate::ports::GUESTS_END_WITH_THEIR_DEVICE, "{guest:?}");
}

// ── Layouts in the store ───────────────────────────────────────────────────────────────────────────────────────────

fn shell(d: &SqlDomains, p: &ProjectId) -> TerminalId {
    d.create_tab(p, crate::ports::Launch::Shell, None, &Identity::LocalShell).unwrap().id
}

fn moved(terminal: TerminalId, to: agentloft_protocol::MoveTo) -> crate::ports::LayoutChange {
    crate::ports::LayoutChange::Move { item: agentloft_protocol::LayoutItem::Terminal { terminal }, to }
}

fn layout_of(d: &SqlDomains, p: &ProjectId) -> agentloft_protocol::ProjectLayout {
    d.snapshot(&AllRunning, &mut || 0).layouts.into_iter().find(|l| &l.project == p).expect("its layout")
}

/// D86: the folder a plugin's terminal runs in is kept; a restart runs there while it is still a folder.
#[test]
fn a_terminals_folder_survives_a_reopen() {
    use crate::ports::{Model, NewTerminal, Records};
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let (p, id, inner);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        inner = folder(&root, "a/web");
        let new = NewTerminal {
            cwd: Some(inner.clone()),
            ..NewTerminal::tab(&p, crate::ports::Launch::Shell, None, &Identity::LocalShell)
        };
        id = match d.create_terminal(new).unwrap() {
            crate::ports::Created::New(r) => r.id,
            other => panic!("{other:?}"),
        };
    }
    let d = Arc::new(SqlDomains::open(data.path(), clock()).unwrap());
    let record = d.terminal_records().into_iter().find(|r| r.id == id).unwrap();
    assert_eq!(record.cwd.as_deref(), Some(inner.as_path()));
    let s = state(&d);
    assert_eq!(s.dir_of(&record), Some(inner.clone()));
    std::fs::remove_dir(&inner).unwrap();
    // The project's folder as it was stored: canonical (on macOS the temp folder is behind `/var` → `/private/var`).
    let project = root.path().join("a").canonicalize().unwrap();
    assert_eq!(s.dir_of(&record), Some(project), "gone: the project's folder");
    let plain = shell(&d, &p);
    assert_eq!(d.terminal_records().into_iter().find(|r| r.id == plain).unwrap().cwd, None);
}

#[test]
fn a_layout_survives_a_reopen() {
    use crate::ports::{LayoutChange, Layouts};
    use agentloft_protocol::{MoveTo, Side, Zone};
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let (p, before);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        let [a, b, c, e, f] = [(); 5].map(|_| shell(&d, &p));
        d.change(&p, moved(b, MoveTo::Beside { pane: a.into(), side: Side::Right })).unwrap();
        d.change(
            &p,
            moved(c, MoveTo::Into { target: agentloft_protocol::LayoutItem::Terminal { terminal: a }, before: None }),
        )
        .unwrap();
        let group = match &d.layout(&p).unwrap().1.main[0] {
            agentloft_protocol::Top::Group(g) => g.id.clone(),
            other => panic!("a group first: {other:?}"),
        };
        d.change(&p, LayoutChange::Rename { node: group, name: "build".into() }).unwrap();
        d.change(&p, moved(e, MoveTo::Dock { zone: Zone::Bottom, before: None })).unwrap();
        d.change(&p, moved(f, MoveTo::Dock { zone: Zone::Right, before: None })).unwrap();
        before = d.layout(&p).unwrap().1;
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    let after = layout_of(&d, &p);
    assert_eq!(after.layout, before, "splits, groups, names and panels, ids included");
    assert!(after.repaired.is_empty());
    assert_eq!(after.rev, 0, "the revision counts from 0 at each start");
}

#[test]
fn a_broken_layout_loads_into_the_bottom_panel() {
    use agentloft_protocol::{Docked, Top};
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let (p, q, ids);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        q = d.add(folder(&root, "b")).unwrap().id;
        ids = [(); 3].map(|_| shell(&d, &p));
        shell(&d, &q);
        // p: one pane whose terminal is gone, one of its own, and one terminal with no place. q: no document at all.
        let doc = json!({ "v": 1, "layout": { "main": [{ "kind": "pane", "terminal": 999 }, { "kind": "pane", "terminal": ids[0].0 }],
            "left": [], "right": [], "bottom": [], "overlays": [] } });
        d.store()
            .write(|tx| {
                tx.execute(
                    "UPDATE layouts SET doc_json = ?1 WHERE project_id = ?2",
                    rusqlite::params![doc.to_string(), p.0],
                )
            })
            .unwrap();
        d.store()
            .write(|tx| tx.execute("UPDATE layouts SET doc_json = 'not json' WHERE project_id = ?1", [q.0.clone()]))
            .unwrap();
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    let l = layout_of(&d, &p);
    assert_eq!(l.layout.main, vec![Top::Pane { terminal: ids[0] }], "the gone pane is dropped");
    let bottom = |ts: &[TerminalId]| ts.iter().map(|&terminal| Docked::terminal(terminal)).collect::<Vec<_>>();
    assert_eq!(l.layout.bottom, bottom(&ids[1..]), "a terminal with no place goes to the bottom panel");
    assert_eq!(l.repaired, ids[1..].to_vec(), "and is named");
    let lq = layout_of(&d, &q);
    assert!(lq.layout.main.is_empty() && lq.layout.bottom.len() == 1, "an unreadable document: all to the bottom");
    assert_eq!(lq.repaired.len(), 1);
    let tabs: Vec<TerminalId> =
        d.snapshot(&AllRunning, &mut || 0).tabs.iter().filter(|t| t.project == p).map(|t| t.terminal).collect();
    assert_eq!(tabs, ids.to_vec(), "the tabs follow the layout");
}

#[test]
fn a_repair_is_told_by_one_run() {
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let p;
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        shell(&d, &p);
        d.store().write(|tx| tx.execute("UPDATE layouts SET doc_json = '{}'", [])).unwrap();
    }
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        assert_eq!(layout_of(&d, &p).repaired.len(), 1, "this run tells it");
        assert_eq!(layout_of(&d, &p).repaired.len(), 1, "to every client of this run");
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    let l = layout_of(&d, &p);
    assert!(l.repaired.is_empty(), "the next start does not");
    assert_eq!(l.layout.bottom.len(), 1, "the repair was written back");
}

/// A domain over a store in `data` whose commits stop in the hook until released.
fn held(data: &std::path::Path) -> (Arc<SqlDomains>, std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
    let d = Arc::new(SqlDomains::open(data, clock()).unwrap());
    let (arrived_tx, arrived) = std::sync::mpsc::channel();
    let (release, release_rx) = std::sync::mpsc::channel();
    d.store().hold_commits(arrived_tx, release_rx);
    (d, arrived, release)
}

#[test]
fn a_layout_commit_does_not_block_grants() {
    use crate::ports::Layouts;
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let (p, one, two);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        (one, two) = (shell(&d, &p), shell(&d, &p));
    }
    let (d, arrived, release) = held(data.path());
    let before = layout_of(&d, &p);
    std::thread::scope(|s| {
        let to = agentloft_protocol::MoveTo::Tab {
            before: Some(agentloft_protocol::LayoutItem::Terminal { terminal: one }),
        };
        let commit = s.spawn(|| d.change(&p, moved(two, to)));
        arrived.recv().unwrap();
        // Mid-commit: the model is free to read, so a grant, a resolve or a snapshot does not wait for SQLite.
        assert!(d.mem.try_read().is_ok(), "the model's lock is not held across the commit");
        assert!(d.grant(&Identity::LocalShell).is_some());
        assert_eq!(d.read().layout(&p), before, "nothing changed yet in memory");
        drop(release);
        assert_eq!(commit.join().unwrap(), Ok(before.rev + 1));
    });
    assert_eq!(layout_of(&d, &p).layout, crate::layout::flat(&[two, one]));
}

#[test]
fn a_delete_waits_for_a_layout_commit() {
    use crate::ports::Layouts;
    let data = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let (p, ids);
    {
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        p = d.add(folder(&root, "a")).unwrap().id;
        ids = [(); 3].map(|_| shell(&d, &p));
    }
    {
        let (d, arrived, release) = held(data.path());
        std::thread::scope(|s| {
            let to = agentloft_protocol::MoveTo::Tab {
                before: Some(agentloft_protocol::LayoutItem::Terminal { terminal: ids[0] }),
            };
            let commit = s.spawn(|| d.change(&p, moved(ids[1], to)));
            arrived.recv().unwrap();
            // The delete starts while the move is mid-commit. Were it free to, it would read the layout before the
            // move and write it back without it.
            let delete = s.spawn(|| d.delete_terminal(ids[2]));
            for _ in 0..1000 {
                std::thread::yield_now();
            }
            assert!(d.emit.try_lock().is_err(), "the move holds the emit mutex");
            drop(release);
            commit.join().unwrap().unwrap();
            delete.join().unwrap().unwrap();
        });
    }
    let d = SqlDomains::open(data.path(), clock()).unwrap();
    assert_eq!(layout_of(&d, &p).layout, crate::layout::flat(&[ids[1], ids[0]]), "the move and the delete, both");
}
