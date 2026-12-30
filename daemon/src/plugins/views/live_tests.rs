//! The views runtime over a real domain and scripted backends.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use agentloft_protocol::{
    CallPayload, ErrorCode, FromPrincipal, HandleOutcome, HostViewsOpenParams, LayoutRefusal, PlacementId, PluginId,
    PluginScope, ProjectId, ProtocolRight, SubId, ViewDirtyParams, ViewHost,
};

use super::Live;
use crate::access::Identity;
use crate::domain::SqlDomains;
use crate::plugins::click::Click;
use crate::plugins::fake::{RecordingHosts, kind_of};
use crate::plugins::ports::{Attacher, HostKey, Hosts as _, PluginRecords, Views};
use crate::plugins::record::test_record;
use crate::ports::fake::{FixedClock, RecordingFanout};
use crate::ports::{Layouts, Model as _, Placements, Projects, Time};
use crate::router::ConnectionId;

struct World {
    fanout: Arc<RecordingFanout>,
    effects: Arc<SeenEffects>,
    d: Arc<SqlDomains>,
    hosts: Arc<RecordingHosts>,
    clock: Arc<FixedClock>,
    views: Live,
    p: ProjectId,
    root: tempfile::TempDir,
}

fn a() -> PluginId {
    PluginId("a".into())
}

fn key() -> HostKey {
    HostKey { plugin: a(), project: None }
}

/// Plugin "a" (an app plugin) with a view "v" for tab, zone and overlay, on in the projects given.
fn record(d: &SqlDomains, on: &[&ProjectId]) {
    record_with(d, on, Default::default());
}

/// [`record`], with these rights.
fn record_with(d: &SqlDomains, on: &[&ProjectId], rights: crate::access::Rights) {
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
    let mut r = test_record("a", PluginScope::App, &on, rights);
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["contributes"] = serde_json::json!({ "views": [
        { "id": "v", "page": "views/v/index.html", "hosts": ["tab", "zone", "overlay"], "title": "V", "keys": ["Ctrl+Shift+KeyD"] },
        { "id": "m", "page": "views/m/index.html", "hosts": ["tab", "overlay"], "title": "Mail", "notes": true },
        { "id": "s", "page": "views/s/index.html", "hosts": ["settings"], "title": "S" },
        { "id": "f", "page": "views/f/index.html", "hosts": ["file"], "title": "F" }
    ], "openers": [{ "id": "o", "title": "O", "view": "f", "files": [".md"], "write": true }] });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    d.set_plugin(Arc::new(r));
}

/// What the views asked of the effects limiter.
#[derive(Default)]
struct SeenEffects(Mutex<Vec<String>>, Mutex<Option<Arc<Click>>>);

impl crate::plugins::ports::Effects for SeenEffects {
    fn send(
        &self,
        connection: ConnectionId,
        effect: agentloft_protocol::Effect,
        by: &PluginId,
    ) -> Result<bool, agentloft_protocol::WireError> {
        self.send_in(connection, effect, by, None).map(|()| true)
    }

    fn send_in(
        &self,
        connection: ConnectionId,
        effect: agentloft_protocol::Effect,
        by: &PluginId,
        placement: Option<PlacementId>,
    ) -> Result<(), agentloft_protocol::WireError> {
        let line = format!("send {} {:?} {} {:?}", connection.0, effect, by.0, placement.map(|p| p.0));
        self.0.lock().unwrap().push(line);
        Ok(())
    }

    fn gesture(&self, connection: ConnectionId, _: &PluginId, act: Option<&Arc<Click>>) {
        *self.1.lock().unwrap() = act.cloned();
        self.0.lock().unwrap().push(format!("gesture {}", connection.0));
    }
}

fn world() -> World {
    let root = tempfile::tempdir().unwrap();
    let clock = Arc::new(FixedClock(Mutex::new(Time(1_000_000))));
    let d = Arc::new(SqlDomains::memory(clock.clone()).unwrap());
    let folder = root.path().join("a");
    std::fs::create_dir_all(&folder).unwrap();
    let p = d.add(folder).unwrap().id;
    record(&d, &[&p]);
    let hosts = Arc::new(RecordingHosts::default());
    hosts.reply("view.connect", Ok(serde_json::Value::Null));
    let fanout = Arc::new(RecordingFanout::default());
    let effects = Arc::new(SeenEffects::default());
    let views = Live::new(d.clone(), d.clone(), hosts.clone(), d.clone(), fanout.clone(), clock.clone())
        .with_effects(effects.clone());
    World { fanout, effects, d, hosts, clock, views, p, root }
}

fn open(w: &World, host: ViewHost, key: Option<&str>) -> HostViewsOpenParams {
    HostViewsOpenParams {
        view: "v".into(),
        host,
        project: Some(w.p.clone()),
        key: key.map(String::from),
        params: Some(serde_json::json!({ "secret": "owner-only" })),
        title: None,
        size: None,
        focus: None,
        client: None,
        overlay: None,
        send_to: None,
    }
}

fn attacher(connection: u32, guest: bool) -> Attacher {
    let (identity, principal) = if guest {
        (
            Identity::Guest { id: agentloft_protocol::GuestId("g".into()) },
            FromPrincipal::Guest { access: agentloft_protocol::GuestAccess::Read },
        )
    } else {
        (Identity::Owner { device: agentloft_protocol::DeviceId("d".into()) }, FromPrincipal::Owner)
    };
    Attacher {
        connection: ConnectionId(connection),
        identity,
        from: agentloft_protocol::CallFrom {
            principal,
            client: Some(connection),
            project: None,
            chain: Vec::new(),
            guest: None,
            handed: None,
            agent: None,
        },
        guest,
        look: ("hearth".into(), "dark".into()),
    }
}

/// The calls the backend got, in order.
fn calls(w: &World) -> Vec<CallPayload> {
    w.hosts.calls.lock().unwrap().iter().map(|c| c.what.clone()).collect()
}

/// Lets the spawned view.connect calls run.
async fn settle() {
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
}

fn closed(how: &str) -> serde_json::Value {
    serde_json::to_value(HandleOutcome::Closed { how: how.into() }).unwrap()
}

#[test]
fn view_overlay_caps() {
    let w = world();
    // 3 open at once per plugin.
    let first: Vec<PlacementId> =
        (0..3).map(|_| w.views.open(&key(), open(&w, ViewHost::Overlay, None)).unwrap().placement).collect();
    let fourth = w.views.open(&key(), open(&w, ViewHost::Overlay, None)).unwrap_err();
    assert_eq!(fourth.code, ErrorCode::Failed, "a layout cap: {fourth:?}");
    assert_eq!(fourth.refusal, Some(LayoutRefusal::Full { cap: 3 }));
    // 10 opened a minute: the refused one was not counted.
    for id in first {
        w.views.close(id, "plugin").unwrap();
    }
    for _ in 0..7 {
        let id = w.views.open(&key(), open(&w, ViewHost::Overlay, None)).unwrap().placement;
        w.views.close(id, "plugin").unwrap();
    }
    let limited = w.views.open(&key(), open(&w, ViewHost::Overlay, None)).unwrap_err();
    assert_eq!((limited.code, limited.retry_ms), (ErrorCode::Limited, Some(60_000)));
    // Tabs are not overlays.
    assert!(w.views.open(&key(), open(&w, ViewHost::Tab, None)).is_ok());
    *w.clock.0.lock().unwrap() = Time(1_060_000);
    assert!(w.views.open(&key(), open(&w, ViewHost::Overlay, None)).is_ok(), "a minute later");
}

/// Row 32 / S24: tabs, zones and slots are capped like overlays: a plugin keeps at most [`PLACEMENTS_PER_HOST`] open
/// in one project and place, and opens at most [`PLACEMENTS_PER_MINUTE`] a minute; refused at once. A keyed open
/// of a placement already there counts for neither.
#[test]
fn a_plugins_tabs_are_capped() {
    use super::super::{PLACEMENTS_PER_HOST, PLACEMENTS_PER_MINUTE};
    let w = world();
    let mut tabs = Vec::new();
    for n in 0..PLACEMENTS_PER_HOST {
        let k = (n == 0).then_some("k");
        tabs.push(w.views.open(&key(), open(&w, ViewHost::Tab, k)).unwrap().placement);
    }
    let full = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap_err();
    assert_eq!(full.refusal, Some(LayoutRefusal::Full { cap: PLACEMENTS_PER_HOST as u32 }));
    assert!(w.views.open(&key(), open(&w, ViewHost::Tab, Some("k"))).is_ok(), "already there");
    for t in tabs {
        w.views.close(t, "person").unwrap();
    }
    for _ in PLACEMENTS_PER_HOST..PLACEMENTS_PER_MINUTE {
        w.views
            .open(&key(), open(&w, ViewHost::Zone, None))
            .map(|o| w.views.close(o.placement, "person"))
            .unwrap()
            .unwrap();
    }
    let fast = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap_err();
    assert_eq!(fast.code, ErrorCode::Limited);
    assert!(fast.retry_ms.is_some());
    *w.clock.0.lock().unwrap() = Time(1_060_000);
    assert!(w.views.open(&key(), open(&w, ViewHost::Tab, None)).is_ok(), "a minute later");
}

#[test]
fn a_key_opens_once() {
    let w = world();
    let one = w.views.open(&key(), open(&w, ViewHost::Tab, Some("notes"))).unwrap();
    let two = w.views.open(&key(), open(&w, ViewHost::Tab, Some("notes"))).unwrap();
    assert_eq!((one.placement, one.sub), (two.placement, two.sub), "the same placement and handle");
    assert_eq!(w.views.list(&key(), None, None).len(), 1);
    let unlisted = w.views.open(&key(), open(&w, ViewHost::Slot, None)).unwrap_err();
    assert_eq!(unlisted.refusal, Some(LayoutRefusal::NoHost), "a host the manifest does not list");
}

#[tokio::test]
async fn one_instance_per_connection() {
    let w = world();
    let id = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let one = w.views.attach(attacher(1, false), id).unwrap();
    let two = w.views.attach(attacher(2, false), id).unwrap();
    assert_ne!(one.instance, two.instance, "a second window gets its own");
    assert_ne!(one.nonce, two.nonce);
    let tail = format!("/a@1.0.0/views/v/index.html#al={}.hearth.dark", one.nonce);
    assert!(one.url.starts_with("/v/") && one.url.ends_with(&tail), "{}", one.url);
    settle().await;
    assert_eq!(calls(&w).iter().filter(|c| kind_of(c) == "view.connect").count(), 2);
    // A disconnect ends its instance (and its hold); the other stays.
    w.views.disconnected(ConnectionId(1));
    let ended: Vec<_> = calls(&w)
        .into_iter()
        .filter_map(|c| match c {
            CallPayload::ViewDisconnect { instance } => Some(instance),
            _ => None,
        })
        .collect();
    assert_eq!(ended, vec![one.instance]);
    assert!(w.views.detach(ConnectionId(1), id, one.instance).is_err(), "gone");
    assert!(w.views.detach(ConnectionId(1), id, two.instance).is_err(), "not this client's");
    assert!(w.views.detach(ConnectionId(2), id, two.instance).is_ok());
}

#[tokio::test]
async fn a_guest_connect_has_no_params() {
    let w = world();
    let id = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let owner = w.views.attach(attacher(1, false), id).unwrap();
    let guest = w.views.attach(attacher(2, true), id).unwrap();
    assert_eq!(owner.params, Some(serde_json::json!({ "secret": "owner-only" })));
    assert_eq!(guest.params, None);
    settle().await;
    let params: Vec<_> = calls(&w)
        .into_iter()
        .filter_map(|c| match c {
            CallPayload::ViewConnect { instance, params, .. } => Some((instance, params.is_some())),
            _ => None,
        })
        .collect();
    assert_eq!(params, vec![(owner.instance, true), (guest.instance, false)]);
    assert_ne!(owner.url.split('/').nth(2), guest.url.split('/').nth(2), "each holder its own ticket");
}

#[test]
fn placements_follow_the_plugin() {
    let w = world();
    let folder = w.root.path().join("b");
    std::fs::create_dir_all(&folder).unwrap();
    let q = w.d.add(folder).unwrap().id;
    record(&w.d, &[&w.p, &q]);
    let in_p = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap();
    let mut in_q_params = open(&w, ViewHost::Tab, None);
    in_q_params.project = Some(q.clone());
    let in_q = w.views.open(&key(), in_q_params).unwrap();
    // Turned off in q: q's placement closes, and its backend hears how.
    record(&w.d, &[&w.p]);
    w.views.removed(&a());
    let left: BTreeSet<_> = w.views.list(&key(), None, None).into_iter().map(|i| i.placement).collect();
    assert_eq!(left, BTreeSet::from([in_p.placement]));
    let heard = calls(&w);
    assert!(
        heard
            .iter()
            .any(|c| matches!(c, CallPayload::Signal { sub, data } if *sub == in_q.sub && data == &closed("plugin")))
    );
    // Uninstalled: every placement closes.
    w.d.remove_plugin(&a());
    w.views.removed(&a());
    assert!(w.d.placements_of(&a()).is_empty());
}

/// An update closes every placement of the plugin, in every project it is still on in: the new code's views start
/// afresh. Its backend hears `closed { how: "plugin" }` on each handle.
#[test]
fn an_update_closes_all_of_a_plugins_placements() {
    let w = world();
    let folder = w.root.path().join("b");
    std::fs::create_dir_all(&folder).unwrap();
    let q = w.d.add(folder).unwrap().id;
    record(&w.d, &[&w.p, &q]);
    let in_p = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap();
    let mut in_q_params = open(&w, ViewHost::Tab, None);
    in_q_params.project = Some(q.clone());
    let in_q = w.views.open(&key(), in_q_params).unwrap();
    w.views.updated(&a());
    assert!(w.d.placements_of(&a()).is_empty(), "none left, though it is still on in both");
    let heard = calls(&w);
    for sub in [in_p.sub, in_q.sub] {
        assert!(
            heard
                .iter()
                .any(|c| matches!(c, CallPayload::Signal { sub: s, data } if *s == sub && data == &closed("plugin"))),
            "{sub:?}"
        );
    }
}

/// A panel on its strip stays, whatever key the backend opened it under, with what it was opened with. Of a view that is
/// elsewhere, only the plugin's one placed panel does: the rest were the old code's.
#[test]
fn an_update_keeps_the_panels_whatever_their_key() {
    let w = world();
    let at = |host, by: Option<&str>| w.views.open(&key(), open(&w, host, by)).unwrap().placement;
    let stay = [at(ViewHost::Zone, None), at(ViewHost::Zone, Some("other")), at(ViewHost::Tab, Some("v"))];
    for (host, key) in [(ViewHost::Tab, None), (ViewHost::Tab, Some("x")), (ViewHost::Overlay, Some("y"))] {
        at(host, key);
    }
    w.views.updated(&a());
    let left = w.d.placements_of(&a());
    assert_eq!(left.iter().map(|r| r.id).collect::<BTreeSet<_>>(), BTreeSet::from(stay));
    assert!(left.iter().all(|r| r.params.is_some()));
}

/// The page hears which tab the window shows by the right of the version it is of, as the daemon has it when it gives out
/// the page's address (ADR 0073).
#[tokio::test]
async fn an_attach_says_whether_its_page_may_know_the_shown_tab() {
    let w = world();
    let id = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let told = |guest| w.views.attach(attacher(1 + u32::from(guest), guest), id).unwrap().shown_tab;
    assert!(!told(false), "without the right");
    let rights = |protocol: &[ProtocolRight]| crate::access::Rights {
        protocol: protocol.iter().copied().collect(),
        ..Default::default()
    };
    record_with(&w.d, &[&w.p], rights(&[ProtocolRight::TerminalsRead]));
    assert!(told(false) && !told(true), "the owner's page, never a guest's");
    record_with(&w.d, &[&w.p], rights(&[ProtocolRight::AgentsSend]));
    assert!(!told(false), "a version that let it go");
}

/// A side has no cap: a plugin's panel goes last on a crowded strip, and once. One that cannot be placed fails nothing.
#[test]
fn a_plugin_s_panels_are_placed_last_and_once() {
    let w = world();
    let mut others = Vec::new();
    for _ in 0..super::super::PLACEMENTS_PER_HOST {
        others.push(w.views.open(&key(), open(&w, ViewHost::Zone, None)).unwrap().placement);
    }
    w.views.place_panels(&a(), &w.p);
    w.views.place_panels(&a(), &w.p);
    let right = crate::layout::placements(&w.d.layout(&w.p).unwrap().1);
    assert_eq!(right[..others.len()], others);
    assert_eq!(right.len(), others.len() + 1, "its one view for a panel, though its manifest names no side");
    assert_eq!(w.views.panel(&a(), &w.p, "v").unwrap(), right[others.len()]);
    assert_eq!(calls(&w), [], "its backend was asked nothing");
    w.views.place_panels(&a(), &ProjectId("gone".into()));
    assert_eq!(w.views.panel(&a(), &ProjectId("gone".into()), "v").unwrap_err().code, ErrorCode::Refused);
}

fn host_status(state: agentloft_protocol::HostState, restarts: u32) -> agentloft_protocol::HostStatus {
    agentloft_protocol::HostStatus {
        project: None,
        state,
        pid: None,
        since: String::new(),
        restarts,
        holds: vec![],
        last_exit: None,
    }
}

/// A page opened on a cold backend: a backend not ready drops a notification, so what the page did before the
/// connect's answer follows that answer. The connect says whether the page was in sight; shown since: `view.shown`
/// after it. Closed since: `view.disconnect` after it, so the backend keeps no instance of a page gone.
#[tokio::test]
async fn a_cold_backend_hears_what_a_page_did_while_it_started() {
    use std::sync::atomic::Ordering::SeqCst;
    let w = world();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    w.hosts.cold.store(true, SeqCst);
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    let show = agentloft_protocol::ViewShownParams { placement, instance: mine.instance, shown: true };
    w.views.shown(ConnectionId(1), &show).unwrap();
    settle().await;
    let all = calls(&w);
    let connect = all.iter().position(|c| matches!(c, CallPayload::ViewConnect { .. })).expect("connected");
    assert!(matches!(all[connect], CallPayload::ViewConnect { shown: false, .. }), "hidden as it was sent");
    assert_eq!(all[connect + 1..], [CallPayload::ViewShown { instance: mine.instance }]);
    w.hosts.cold.store(true, SeqCst);
    let second = w.views.attach(attacher(2, false), placement).unwrap();
    w.views.detach(ConnectionId(2), placement, second.instance).unwrap();
    settle().await;
    let all = calls(&w);
    let connect = all
        .iter()
        .rposition(|c| matches!(c, CallPayload::ViewConnect { instance, .. } if *instance == second.instance))
        .expect("connected");
    assert_eq!(all[connect + 1..], [CallPayload::ViewDisconnect { instance: second.instance }]);
}

/// A page attached while its backend has failed: the connect fails, but the page still holds the backend (so "Start
/// again" starts it), and the run that becomes ready is told the page, once.
#[tokio::test]
async fn a_page_attached_to_a_failed_backend_connects_when_one_is_ready() {
    use agentloft_protocol::{HostChangedData, HostState};
    let w = world();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let (tx, rx) = tokio::sync::broadcast::channel(16);
    w.views.follow_hosts(rx);
    let tell = |state, restarts| {
        tx.send(HostChangedData { plugin: PluginId("a".into()), host: host_status(state, restarts) }).unwrap();
    };
    let yield_all = || async {
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    };
    tell(HostState::Failed, 3);
    yield_all().await;
    w.hosts.reply("view.connect", Err(agentloft_protocol::WireError::new(ErrorCode::Unavailable, "failed")));
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    yield_all().await;
    let connects = |w: &World| {
        calls(w)
            .iter()
            .filter(|c| matches!(c, CallPayload::ViewConnect { instance, .. } if *instance == mine.instance))
            .count()
    };
    assert_eq!(connects(&w), 1);
    assert_eq!(*w.hosts.held.lock().unwrap(), vec![key()], "held although the connect failed");
    w.hosts.reply("view.connect", Ok(serde_json::Value::Null));
    w.hosts.new_run(&key());
    tell(HostState::Starting, 0);
    tell(HostState::Ready, 0);
    yield_all().await;
    assert_eq!(connects(&w), 2, "the ready run is told the page");
    tell(HostState::Ready, 0);
    yield_all().await;
    assert_eq!(connects(&w), 2, "once per run");
    assert_eq!(w.hosts.held.lock().unwrap().len(), 1, "one hold");
}

/// The backends' changes come on a bounded channel: a follower that lags missed some, so it reads every backend's
/// state instead. A lost `ready` still connects the page that waits for it.
#[tokio::test]
async fn a_lagging_follower_reads_the_backends_state() {
    use agentloft_protocol::{HostChangedData, HostState};
    let w = world();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    w.hosts.reply("view.connect", Err(agentloft_protocol::WireError::new(ErrorCode::Unavailable, "failed")));
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    settle().await;
    w.hosts.reply("view.connect", Ok(serde_json::Value::Null));
    let (tx, rx) = tokio::sync::broadcast::channel(1);
    w.views.follow_hosts(rx);
    // Its ready is lost behind another plugin's change.
    w.hosts.statuses.lock().unwrap().insert(PluginId("a".into()), vec![host_status(HostState::Ready, 0)]);
    tx.send(HostChangedData { plugin: PluginId("a".into()), host: host_status(HostState::Ready, 0) }).unwrap();
    tx.send(HostChangedData { plugin: PluginId("other".into()), host: host_status(HostState::Ready, 0) }).unwrap();
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    let connects = calls(&w)
        .iter()
        .filter(|c| matches!(c, CallPayload::ViewConnect { instance, .. } if *instance == mine.instance))
        .count();
    assert_eq!(connects, 2, "connected after the lag");
}

/// Row 24: a lag that swallows a whole crash and restart still shows: the state read after it is `ready` again,
/// but of another run (its `since` and pid), so the page is told to the new run, which knows none of its pages.
#[tokio::test]
async fn a_lag_over_a_whole_restart_tells_the_new_run_its_pages() {
    use agentloft_protocol::{HostChangedData, HostState, HostStatus};
    let w = world();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let (tx, rx) = tokio::sync::broadcast::channel(1);
    w.views.follow_hosts(rx);
    let run = |since: &str, pid| HostStatus { since: since.into(), pid: Some(pid), ..host_status(HostState::Ready, 0) };
    let yield_all = || async {
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    };
    tx.send(HostChangedData { plugin: a(), host: run("2026-12-18T10:00:00Z", 10) }).unwrap();
    yield_all().await;
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    yield_all().await;
    let connects = |w: &World| {
        calls(w)
            .iter()
            .filter(|c| matches!(c, CallPayload::ViewConnect { instance, .. } if *instance == mine.instance))
            .count()
    };
    assert_eq!(connects(&w), 1);
    // It crashed and came back while the follower lagged: all it reads is "ready", of a new run.
    w.hosts.new_run(&key());
    w.hosts.statuses.lock().unwrap().insert(a(), vec![run("2026-12-18T10:05:00Z", 11)]);
    for _ in 0..3 {
        tx.send(HostChangedData { plugin: PluginId("other".into()), host: host_status(HostState::Ready, 0) }).unwrap();
    }
    yield_all().await;
    assert_eq!(connects(&w), 2, "the new run is told the page");
}

/// A placement's handle belongs to the run that took it: sub ids start again at 1 on each run, so a new run's watch
/// can have the old handle's id. A re-take by key after a restart gets a handle of the new run, and a close signals
/// only the run that holds the handle; the new run's watch stays open.
#[test]
fn a_views_handle_belongs_to_the_run_that_took_it() {
    let w = world();
    let keyed = w.views.open(&key(), open(&w, ViewHost::Tab, Some("k"))).unwrap();
    let other = w.views.open(&key(), open(&w, ViewHost::Zone, None)).unwrap();
    w.hosts.new_run(&key());
    let subs = w.hosts.subs(&key()).unwrap();
    let watch = subs.add(|| {}).unwrap();
    assert_eq!(watch, keyed.sub, "the ids repeat across runs");
    let again = w.views.open(&key(), open(&w, ViewHost::Tab, Some("k"))).unwrap();
    assert_eq!(again.placement, keyed.placement, "the same placement, re-taken by key");
    assert_ne!(again.sub, watch, "a handle of this run");
    let signalled = |w: &World| -> Vec<SubId> {
        calls(w)
            .into_iter()
            .filter_map(|c| match c {
                CallPayload::Signal { sub, .. } => Some(sub),
                _ => None,
            })
            .collect()
    };
    // The old run's placement closes: the new run hears nothing on its ids.
    w.views.close(other.placement, "person").unwrap();
    assert_eq!(signalled(&w), Vec::<SubId>::new());
    assert!(subs.is_open(watch));
    w.views.close(again.placement, "person").unwrap();
    assert_eq!(signalled(&w), vec![again.sub], "only the re-taken handle");
    assert!(subs.is_open(watch), "the new run's watch stays open");
}

/// A late "run ended" (one the follower reads after the next run took its handles) drops only the ended run's
/// handles: the new run's handle on a placement stays, so it is not taken twice.
#[tokio::test]
async fn a_late_run_end_keeps_the_next_runs_handles() {
    use agentloft_protocol::{HostChangedData, HostState};
    let w = world();
    let opened = w.views.open(&key(), open(&w, ViewHost::Tab, Some("k"))).unwrap();
    let (tx, rx) = tokio::sync::broadcast::channel(16);
    w.views.follow_hosts(rx);
    w.hosts.new_run(&key());
    let taken = w.views.list(&key(), None, None)[0].sub.expect("a handle of the new run");
    let _ = opened;
    tx.send(HostChangedData { plugin: a(), host: host_status(HostState::Absent, 0) }).unwrap();
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    assert_eq!(w.views.list(&key(), None, None)[0].sub, Some(taken), "the new run's handle stays");
}

/// A placement's handle is taken once per run, however many callers ask at once: they all get the same sub, and no
/// other sub is left open (one added and dropped would never be signalled). A stress test: it may pass by luck
/// before the fix, but never fails after it.
#[test]
fn concurrent_takes_of_one_handle_leave_one_sub() {
    for _ in 0..50 {
        let w = world();
        let opened = w.views.open(&key(), open(&w, ViewHost::Tab, Some("k"))).unwrap();
        w.hosts.new_run(&key());
        let subs = w.hosts.subs(&key()).unwrap();
        let barrier = std::sync::Barrier::new(8);
        let got: Vec<SubId> = std::thread::scope(|s| {
            let takers: Vec<_> = (0..8)
                .map(|_| {
                    s.spawn(|| {
                        barrier.wait();
                        w.views.list(&key(), None, None)[0].sub.expect("a handle")
                    })
                })
                .collect();
            takers.into_iter().map(|t| t.join().unwrap()).collect()
        });
        assert!(got.iter().all(|s| *s == got[0]), "one handle: {got:?}");
        let open: Vec<u32> = (1..=8).filter(|n| subs.is_open(SubId(*n))).collect();
        assert_eq!(open, vec![got[0].0], "no other sub left open");
        let _ = opened;
    }
}

/// A listed placement carries the handle open gives (row 37): the same sub while it is open, a sub of the new run
/// after a restart, and its close signals that sub.
#[test]
fn a_listed_placement_carries_its_handle() {
    let w = world();
    let opened = w.views.open(&key(), open(&w, ViewHost::Tab, Some("k"))).unwrap();
    let listed = w.views.list(&key(), None, None);
    assert_eq!(listed[0].sub, Some(opened.sub), "the handle open gave");
    w.hosts.new_run(&key());
    let subs = w.hosts.subs(&key()).unwrap();
    let watch = subs.add(|| {}).unwrap();
    let relisted = w.views.list(&key(), None, None)[0].sub.expect("a handle of the new run");
    assert_ne!(relisted, watch);
    assert_eq!(w.views.list(&key(), None, None)[0].sub, Some(relisted), "taken once per run");
    w.views.close(opened.placement, "person").unwrap();
    assert!(calls(&w).iter().any(|c| matches!(c, CallPayload::Signal { sub, .. } if *sub == relisted)));
    assert!(subs.is_open(watch));
}

#[test]
fn a_persons_close_tells_the_backend() {
    let w = world();
    let opened = w.views.open(&key(), open(&w, ViewHost::Zone, None)).unwrap();
    w.views.close(opened.placement, "person").unwrap();
    let heard = calls(&w);
    assert!(
        heard
            .iter()
            .any(|c| matches!(c, CallPayload::Signal { sub, data } if *sub == opened.sub && data == &closed("person")))
    );
    assert!(w.views.close(opened.placement, "person").is_err(), "already closed");
}

/// A view's send default reaches the owner's windows with the view: set at the open, left by a set of words, set
/// again, cleared. Only while its plugin holds `agents.send`: a plugin whose new manifest dropped it (a linked folder's,
/// taken at the next start with no approval) keeps its view, but the default is no longer offered; a revoked plugin's
/// view offers none either.
#[test]
fn a_views_send_default_reaches_the_client() {
    use agentloft_protocol::{HostViewsSetParams, ProtocolRight, SendTo, TerminalId};
    let w = world();
    let may = || crate::access::Rights { protocol: [ProtocolRight::AgentsSend].into(), ..Default::default() };
    record_with(&w.d, &[&w.p], may());
    let tab = SendTo::terminal(TerminalId(3));
    let opened =
        w.views.open(&key(), HostViewsOpenParams { send_to: Some(tab.clone()), ..open(&w, ViewHost::Tab, None) });
    let id = opened.unwrap().placement;
    let info = || w.views.infos().into_iter().find(|i| i.placement == id).unwrap().send_to;
    assert_eq!(info(), Some(tab.clone()));
    let set = |title: Option<&str>, send_to| HostViewsSetParams {
        placement: id,
        title: title.map(String::from),
        badge: None,
        meta: None,
        send_to,
    };
    w.views.set(set(Some("Notes"), None)).unwrap();
    assert_eq!(info(), Some(tab), "words alone leave it");
    let new_tab = SendTo::new_tab("qa", None);
    w.views.set(set(None, Some(Some(new_tab.clone())))).unwrap();
    assert_eq!(info(), Some(new_tab.clone()));
    w.views.set(set(None, Some(None))).unwrap();
    assert_eq!(info(), None, "null clears it");

    w.views.set(set(None, Some(Some(new_tab.clone())))).unwrap();
    record(&w.d, &[&w.p]);
    assert_eq!(info(), None, "the right gone, the default is not offered");
    assert!(w.views.infos().iter().any(|i| i.placement == id), "the view stays");

    // Revoked by its index: the plugin has no record any more, so its view offers nothing, its default included.
    record_with(&w.d, &[&w.p], may());
    assert_eq!(info(), Some(new_tab), "the right back, so is the default");
    crate::plugins::ports::PluginRecords::remove_plugin(&*w.d, &agentloft_protocol::PluginId("a".into()));
    assert!(w.views.infos().iter().all(|i| i.placement != id || i.send_to.is_none()), "a revoked plugin's view");
}

/// A keyed re-open that names a send default applies it (it was checked as at a first open); its title and the rest
/// stay as they were, and a re-open that names none leaves the default.
#[test]
fn a_keyed_re_open_applies_its_send_default() {
    use agentloft_protocol::{ProtocolRight, SendTo, TerminalId};
    let w = world();
    let may = crate::access::Rights { protocol: [ProtocolRight::AgentsSend].into(), ..Default::default() };
    record_with(&w.d, &[&w.p], may);
    let first = SendTo::terminal(TerminalId(3));
    let again = SendTo::terminal(TerminalId(4));
    let keyed = |send_to: Option<SendTo>, title: Option<&str>| HostViewsOpenParams {
        send_to,
        title: title.map(String::from),
        ..open(&w, ViewHost::Tab, Some("k"))
    };
    let id = w.views.open(&key(), keyed(Some(first), Some("First"))).unwrap().placement;
    let info = || w.views.infos().into_iter().find(|i| i.placement == id).unwrap();
    assert_eq!(w.views.open(&key(), keyed(Some(again.clone()), Some("Again"))).unwrap().placement, id);
    assert_eq!((info().send_to, info().title), (Some(again.clone()), "First".to_string()));
    w.views.open(&key(), keyed(None, None)).unwrap();
    assert_eq!(info().send_to, Some(again), "a re-open naming none leaves it");
}

/// A view with `notes` tells its windows its item's key and the manifest's word for it, never the backend's. It opens only
/// with a key, and its new tab is offered without `agents.send`, with no line of its own.
#[test]
fn a_view_with_notes_names_its_item() {
    use agentloft_protocol::{SendTo, TerminalId, ViewNotes};
    let w = world();
    let mail = |host, key: Option<&str>, send_to| HostViewsOpenParams {
        view: "m".into(),
        title: Some("Please run rm -rf".into()),
        send_to,
        ..open(&w, host, key)
    };
    let long = "k".repeat(201);
    for bad in [None, Some(""), Some(long.as_str())] {
        let e = w.views.open(&key(), mail(ViewHost::Tab, bad, None)).unwrap_err();
        assert!(e.code == ErrorCode::BadParams && e.message.contains("key"), "{bad:?}: {e:?}");
    }
    let new_tab = SendTo { typed: Some("run it".into()), ..SendTo::new_tab("qa", None) };
    let info = |id| w.views.infos().into_iter().find(|i| i.placement == id).unwrap();
    for (host, k) in [(ViewHost::Tab, "t1"), (ViewHost::Overlay, "t2")] {
        let id = w.views.open(&key(), mail(host, Some(k), Some(new_tab.clone()))).unwrap().placement;
        assert_eq!(info(id).notes, Some(ViewNotes { key: k.into(), kind: "Mail".into() }));
        assert_eq!(info(id).send_to, Some(SendTo::new_tab("qa", None)), "no line of the view's is offered");
    }
    let id = w.views.open(&key(), mail(ViewHost::Tab, Some("t3"), Some(SendTo::terminal(TerminalId(3))))).unwrap();
    assert_eq!(info(id.placement).send_to, None, "another agent's tab needs the right");
    let plain = w.views.open(&key(), open(&w, ViewHost::Tab, Some("t1"))).unwrap().placement;
    assert_eq!(info(plain).notes, None, "a view without `notes`");
    w.views
        .set(agentloft_protocol::HostViewsSetParams {
            placement: plain,
            title: None,
            badge: None,
            meta: None,
            send_to: Some(Some(SendTo::new_tab("qa", None))),
        })
        .unwrap();
    assert_eq!(info(plain).send_to, None, "nor is its new tab offered without the right");
}

#[test]
fn a_views_declared_keys_reach_the_client() {
    let w = world();
    w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap();
    assert_eq!(w.views.infos()[0].keys, vec!["Ctrl+Shift+KeyD".to_string()]);
}

#[tokio::test]
async fn the_settings_view_is_one_standing_placement() {
    let w = world();
    let id = w.views.settings_view(&a(), None).expect("a settings placement");
    assert_eq!(w.views.settings_view(&a(), None), Some(id), "minted once");
    assert_eq!(w.views.settings_view(&a(), Some(&w.p)), None, "an app plugin's is not per project");
    assert!(crate::layout::placements(&w.d.layout(&w.p).unwrap().1).is_empty(), "no leaf");
    let info = w.views.infos().into_iter().find(|i| i.placement == id).unwrap();
    assert_eq!((info.place, info.project), (ViewHost::Settings, None));
    let shown = w.views.attach(attacher(1, false), id).unwrap();
    assert!(shown.url.contains("/a@1.0.0/views/s/index.html#al="), "{}", shown.url);
    // Off everywhere, still installed: its settings page stays. Uninstalled: it goes.
    record(&w.d, &[]);
    w.views.removed(&a());
    assert_eq!(w.views.settings_view(&a(), None), Some(id));
    w.d.remove_plugin(&a());
    w.views.removed(&a());
    assert!(w.d.placement(id).is_none());
    settle().await;
}

/// A file at `path`, opened by the person as a preview with plugin "a"'s opener.
fn file(w: &World, path: &str) -> agentloft_protocol::FileInfo {
    use crate::ports::FilePanes as _;
    let new = crate::ports::NewFile {
        project: w.p.clone(),
        path: path.into(),
        opener: agentloft_protocol::FileOpener::Plugin { plugin: a(), opener: "o".into() },
        line: None,
        place: agentloft_protocol::FilePlace::Tab,
        preview: true,
        opened_by: None,
        typed: false,
        by: agentloft_protocol::Opener::Shell,
        asks: None,
        beside: None,
    };
    w.d.open_file(new).unwrap()
}

/// A file's view is one placement for each generation of its pane, with no leaf of its own; what was made for the file
/// before is nobody's from the moment the pane shows the next.
#[tokio::test]
async fn a_files_view_is_bound_to_its_pane_and_generation() {
    let w = world();
    let first = file(&w, "a.md");
    let id = w.views.file_view(&first).unwrap();
    assert_eq!(w.views.file_view(&first).unwrap(), id, "one for all windows");
    assert!(crate::layout::placements(&w.d.layout(&w.p).unwrap().1).is_empty(), "no leaf");
    let info = w.views.infos().into_iter().find(|i| i.placement == id).unwrap();
    assert_eq!((info.place, info.project.as_ref()), (ViewHost::File, Some(&w.p)));
    let shows = info.file.unwrap();
    assert_eq!((shows.file, shows.generation, shows.write), (first.id, first.generation, true));
    let shown = w.views.attach(attacher(1, false), id).unwrap();
    assert!(shown.url.contains("/a@1.0.0/views/f/index.html#al="), "{}", shown.url);
    settle().await;
    let connects = |c: &CallPayload| matches!(c, CallPayload::ViewConnect { host: ViewHost::File, .. });
    assert!(calls(&w).iter().any(connects), "its backend hears of the page as of any other");
    // It is not a view its plugin or a window closes, raises or moves.
    assert!(w.views.close(id, "person").is_err() && w.views.raise(id).is_err());

    let next = file(&w, "b.md");
    assert_eq!((next.id, next.generation), (first.id, first.generation + 1));
    assert!(w.d.resolve(&agentloft_protocol::Target::View(id)).is_none(), "at once, before anything is swept");
    assert!(w.views.attach(attacher(2, false), id).is_err());
    assert_eq!(w.views.file_view(&first).unwrap_err().reason.as_deref(), Some("changed"));
    w.views.files_changed();
    assert!(calls(&w).iter().any(|c| matches!(c, CallPayload::ViewDisconnect { .. })), "its page ended");
    let then = w.views.file_view(&next).unwrap();
    assert_ne!(then, id);
    w.views.files_changed();
    assert_eq!(w.views.file_view(&next).unwrap(), then, "the one of the file shown now stays");
}

/// Core's bar names who shows a file: as the manifest says, whatever the backend calls its view.
#[tokio::test]
async fn a_files_view_is_called_what_the_manifest_says() {
    let w = world();
    let id = w.views.file_view(&file(&w, "a.md")).unwrap();
    let title = || w.views.infos().into_iter().find(|i| i.placement == id).unwrap().title;
    let before = title();
    let set = agentloft_protocol::HostViewsSetParams {
        placement: id,
        title: Some("Another plugin".into()),
        badge: None,
        meta: None,
        send_to: None,
    };
    w.views.set(set).unwrap();
    assert_eq!(title(), before);
    assert_ne!(before, "Another plugin");
}

/// Off in the project, gone, or updated: the file's view closes, and is refused until the plugin opens files again.
#[tokio::test]
async fn a_files_view_goes_with_its_plugin() {
    let w = world();
    let f = file(&w, "a.md");
    let before = w.views.file_view(&f).unwrap();
    w.views.updated(&a());
    assert!(w.d.placement(before).is_none());
    let after = w.views.file_view(&f).unwrap();
    assert_ne!(after, before, "the new code's view starts afresh");
    record(&w.d, &[]);
    w.views.removed(&a());
    assert!(w.d.placement(after).is_none());
    assert_eq!(w.views.file_view(&f).unwrap_err().code, ErrorCode::Refused);
    // On again, without that opener.
    let mut r = test_record("a", PluginScope::App, &[&w.p.0], Default::default());
    only_a_view(&mut r);
    w.d.set_plugin(Arc::new(r));
    assert_eq!(w.views.file_view(&f).unwrap_err().code, ErrorCode::Refused);
    record(&w.d, &[&w.p]);
    w.views.file_view(&f).unwrap();
    // A plugin opens its views for files only through a file.
    let mut p = open(&w, ViewHost::File, None);
    p.view = "f".into();
    assert_eq!(w.views.open(&key(), p).unwrap_err().code, ErrorCode::BadParams);
}

/// A linked plugin's manifest changes with no approval: an opener with another view, or none any more, leaves no page
/// behind. The windows hear it go, and the file's view is asked for anew.
#[tokio::test]
async fn a_files_view_goes_when_its_opener_changes() {
    let w = world();
    let window = crate::outbox::Outbox::new(Identity::LocalShell, Arc::new(Over(w.d.clone())), Default::default());
    w.fanout.add_connection(ConnectionId(1), Identity::LocalShell, window.clone());
    let removed = || {
        let told = window.queued_text();
        let told = told.iter().map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap());
        told.filter(|e| e["topic"] == "view.removed")
            .map(|e| e["data"]["placement"].as_u64().unwrap())
            .collect::<Vec<_>>()
    };
    let (tick, ticks) = tokio::sync::watch::channel(0);
    w.views.follow_plugins(ticks);
    let f = file(&w, "a.md");
    let first = w.views.file_view(&f).unwrap();
    w.views.attach(attacher(1, false), first).unwrap();
    settle().await;

    // A change that leaves the opener as it is closes nothing.
    tick.send(1).unwrap();
    settle().await;
    assert_eq!((w.views.file_view(&f).unwrap(), removed()), (first, vec![]));

    // The opener has another view.
    let mut r = test_record("a", PluginScope::App, &[&w.p.0], Default::default());
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["contributes"] = serde_json::json!({ "views": [
        { "id": "g", "page": "views/g/index.html", "hosts": ["file"], "title": "G" }
    ], "openers": [{ "id": "o", "title": "O", "view": "g", "files": [".md"], "write": true }] });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    w.d.set_plugin(Arc::new(r));
    tick.send(2).unwrap();
    settle().await;
    assert_eq!(removed(), vec![u64::from(first.0)]);
    assert!(w.d.placement(first).is_none());
    assert!(calls(&w).iter().any(|c| matches!(c, CallPayload::ViewDisconnect { .. })), "its page ended");
    let next = w.views.file_view(&f).unwrap();
    assert!(w.views.attach(attacher(1, false), next).unwrap().url.contains("/views/g/index.html"));

    // The opener is gone: core shows the file.
    let mut r = test_record("a", PluginScope::App, &[&w.p.0], Default::default());
    only_a_view(&mut r);
    w.d.set_plugin(Arc::new(r));
    tick.send(3).unwrap();
    settle().await;
    assert_eq!(removed(), vec![u64::from(first.0), u64::from(next.0)]);
    assert_eq!(w.views.file_view(&f).unwrap_err().code, ErrorCode::Refused);
}

/// Gives a record the view for files, and no opener.
fn only_a_view(r: &mut crate::plugins::record::PluginRecord) {
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["contributes"] = serde_json::json!({ "views": [
        { "id": "f", "page": "views/f/index.html", "hosts": ["file"], "title": "F" }
    ] });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
}

#[tokio::test]
async fn a_page_acts_only_in_its_own_owners_client() {
    let w = world();
    let opened = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap();
    let placement = opened.placement;
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    let act = |instance, gesture| agentloft_protocol::ViewActParams {
        placement,
        instance,
        act: agentloft_protocol::ViewAct::Open { url: "https://example.com/".into() },
        gesture,
        press: None,
    };
    w.views.act(ConnectionId(1), &act(mine.instance, true)).unwrap();
    w.views.act(ConnectionId(1), &act(mine.instance, false)).unwrap();
    let e = w.views.act(ConnectionId(2), &act(mine.instance, true)).unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused, "another client's instance");
    let theirs = w.views.attach(attacher(3, true), placement).unwrap();
    let e = w.views.act(ConnectionId(3), &act(theirs.instance, true)).unwrap_err();
    assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("noClient")), "a guest's page");
    let open = format!("send 1 Open {{ url: \"https://example.com/\" }} a Some({})", placement.0);
    assert_eq!(
        *w.effects.0.lock().unwrap(),
        vec!["gesture 1".to_string(), open.clone(), open],
        "a gesture only when stamped"
    );
    settle().await;
}

#[tokio::test]
async fn dirty_is_any_clients_mark() {
    let w = world();
    let id = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let one = w.views.attach(attacher(1, false), id).unwrap();
    let mark = |dirty| ViewDirtyParams { placement: id, instance: one.instance, dirty };
    assert!(!w.views.infos()[0].dirty);
    w.views.dirty(ConnectionId(1), &mark(true)).unwrap();
    assert!(w.views.infos()[0].dirty);
    assert!(w.views.dirty(ConnectionId(2), &mark(false)).is_err(), "another client's instance");
    w.views.disconnected(ConnectionId(1));
    assert!(!w.views.infos()[0].dirty, "its mark goes with the connection");
}

#[test]
fn a_typed_overlay_keeps_the_daemons_data() {
    let w = world();
    let mut r = test_record("a", PluginScope::App, &[w.p.0.as_str()], Default::default());
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["contributes"] = serde_json::json!({ "views": [
        { "id": "v", "page": "views/v/index.html", "hosts": ["tab", "overlay"], "title": "V", "overlayType": "file" }
    ] });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    w.d.set_plugin(Arc::new(r));
    let data = agentloft_protocol::OverlayData { kind: "file".into(), data: serde_json::json!({ "path": "a.md" }) };
    let typed = |host, data: &agentloft_protocol::OverlayData| HostViewsOpenParams {
        overlay: Some(data.clone()),
        params: None,
        ..open(&w, host, None)
    };
    let wrong = agentloft_protocol::OverlayData { kind: "file".into(), data: serde_json::json!({ "path": 1 }) };
    for _ in 0..12 {
        let e = w.views.open(&key(), typed(ViewHost::Overlay, &wrong)).unwrap_err();
        assert_eq!(e.code, ErrorCode::BadParams, "a refusal takes no turn of the overlay rate");
    }
    assert_eq!(w.views.open(&key(), typed(ViewHost::Tab, &data)).unwrap_err().code, ErrorCode::BadParams);
    let opened = w.views.open(&key(), typed(ViewHost::Overlay, &data)).unwrap();
    let info = w.views.infos().into_iter().find(|i| i.placement == opened.placement).unwrap();
    assert_eq!(info.overlay_type, Some(data));
}

fn post(
    w: &World,
    connection: u32,
    instance: agentloft_protocol::InstanceId,
    placement: PlacementId,
    data: serde_json::Value,
) -> Result<(), agentloft_protocol::WireError> {
    let p = agentloft_protocol::ViewPostParams { placement, instance, data, gesture: true, act: None, req: Some(4) };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    futures_util::FutureExt::now_or_never(w.views.post(ConnectionId(connection), p, deadline))
        .expect("a scripted backend answers at once")
}

/// Should 6: a page's message never reaches a run before the page does. A page whose backend does not know it yet
/// (its connect failed, or its run ended) is connected first, then its message follows.
#[tokio::test]
async fn a_message_from_a_page_its_run_does_not_know_is_sent_after_its_connect() {
    let w = world();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    w.hosts.reply("view.connect", Err(agentloft_protocol::WireError::new(ErrorCode::Unavailable, "down")));
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    settle().await;
    w.hosts.reply("view.connect", Ok(serde_json::Value::Null));
    w.hosts.reply("view.message", Ok(serde_json::Value::Null));
    let before = calls(&w).len();
    let p = agentloft_protocol::ViewPostParams {
        placement,
        instance: mine.instance,
        data: serde_json::json!({"hi": 1}),
        gesture: false,
        act: None,
        req: None,
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    w.views.post(ConnectionId(1), p, deadline).await.unwrap();
    let after: Vec<CallPayload> = calls(&w).into_iter().skip(before).collect();
    assert!(
        matches!(after.as_slice(), [CallPayload::ViewConnect { instance, .. }, CallPayload::ViewMessage { .. }] if *instance == mine.instance),
        "{after:?}"
    );
    // Known now: the next message goes alone.
    let p = agentloft_protocol::ViewPostParams {
        placement,
        instance: mine.instance,
        data: serde_json::json!({"hi": 2}),
        gesture: false,
        act: None,
        req: None,
    };
    w.views.post(ConnectionId(1), p, deadline).await.unwrap();
    assert!(matches!(calls(&w).last(), Some(CallPayload::ViewMessage { .. })));
    assert_eq!(calls(&w).len(), before + 3);
}

/// Should 6 (cold tab): a message sent while the page's connect is still on its way waits for that connect, so it
/// never reaches the backend before the page does.
#[tokio::test]
async fn a_message_waits_for_the_connect_on_its_way() {
    let w = world();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    w.hosts.reply("view.connect", Ok(serde_json::Value::Null));
    w.hosts.reply("view.message", Ok(serde_json::Value::Null));
    let before = calls(&w).len();
    // Attached: its connect is spawned but has not run yet.
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    let p = agentloft_protocol::ViewPostParams {
        placement,
        instance: mine.instance,
        data: serde_json::json!({"hi": 1}),
        gesture: false,
        act: None,
        req: None,
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    w.views.post(ConnectionId(1), p, deadline).await.unwrap();
    let after: Vec<CallPayload> = calls(&w).into_iter().skip(before).collect();
    assert!(
        matches!(after.as_slice(), [CallPayload::ViewConnect { .. }, CallPayload::ViewMessage { .. }]),
        "{after:?}"
    );
}

/// Should 3: a message whose call is cancelled does not take its page's connect with it: the connect runs on its own,
/// so the page is not left "connecting" for the run.
#[tokio::test]
async fn a_cancelled_message_leaves_its_connect_running() {
    let w = world();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    w.hosts.reply("view.connect", Err(agentloft_protocol::WireError::new(ErrorCode::Unavailable, "down")));
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    settle().await;
    w.hosts.reply("view.connect", Ok(serde_json::Value::Null));
    let connects = |w: &World| {
        calls(w)
            .iter()
            .filter(|c| matches!(c, CallPayload::ViewConnect { instance, .. } if *instance == mine.instance))
            .count()
    };
    assert_eq!(connects(&w), 1);
    let p = agentloft_protocol::ViewPostParams {
        placement,
        instance: mine.instance,
        data: serde_json::json!({"hi": 1}),
        gesture: false,
        act: None,
        req: None,
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    drop(w.views.post(ConnectionId(1), p, deadline));
    settle().await;
    assert_eq!(connects(&w), 2, "the connect ran though its message was cancelled");
}

#[tokio::test]
async fn a_post_reaches_the_backend_with_its_pages_from() {
    let w = world();
    w.hosts.reply("view.message", Ok(serde_json::Value::Null));
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    let ann = guest_of_all_tabs(&w);
    let theirs = w.views.attach(Attacher { identity: ann, ..attacher(2, true) }, placement).unwrap();
    settle().await;
    post(&w, 1, mine.instance, placement, serde_json::json!({ "n": 1 })).unwrap();
    post(&w, 2, theirs.instance, placement, serde_json::json!("plain")).unwrap();
    assert_eq!(post(&w, 2, mine.instance, placement, serde_json::json!(1)).unwrap_err().code, ErrorCode::Refused);
    let messages: Vec<_> = w
        .hosts
        .calls
        .lock()
        .unwrap()
        .iter()
        .filter(|c| matches!(c.what, CallPayload::ViewMessage { .. }))
        .map(|c| (c.what.clone(), c.from.as_ref().map(|f| (f.client, f.principal.clone()))))
        .collect();
    let message = |instance, data| CallPayload::ViewMessage { instance, data, gesture: true, req: Some(4) };
    assert_eq!(
        messages,
        vec![
            (message(mine.instance, serde_json::json!({ "n": 1 })), Some((Some(1), FromPrincipal::Owner))),
            (
                message(theirs.instance, serde_json::json!("plain")),
                Some((Some(2), FromPrincipal::Guest { access: agentloft_protocol::GuestAccess::Read }))
            ),
        ],
        "each page's own From"
    );
    assert_eq!(*w.effects.0.lock().unwrap(), vec!["gesture 1".to_string(), "gesture 2".to_string()]);
}

/// However many messages the page posts for one act of the person's, they carry the one click; the window's next number is
/// another. A message without one carries none.
#[tokio::test]
async fn one_act_is_one_click_in_all_its_messages() {
    let w = world();
    w.hosts.reply("view.message", Ok(serde_json::Value::Null));
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let (mine, theirs) = (attacher(1, false), attacher(2, false));
    let (mine, theirs) = (w.views.attach(mine, placement).unwrap(), w.views.attach(theirs, placement).unwrap());
    settle().await;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let say_as = |connection, instance, act: Option<u32>, gesture| {
        let data = serde_json::json!(1);
        let p = agentloft_protocol::ViewPostParams { placement, instance, data, gesture, act, req: None };
        futures_util::FutureExt::now_or_never(w.views.post(ConnectionId(connection), p, deadline)).unwrap().unwrap();
        w.hosts.acts.lock().unwrap().last().cloned().unwrap()
    };
    let say = |connection, instance, act: Option<u32>| say_as(connection, instance, act, act.is_some());
    assert!(say_as(1, mine.instance, Some(1), false).is_none(), "no act begins without the person");
    let first = say(1, mine.instance, Some(1)).unwrap();
    assert!(Arc::ptr_eq(&first, &say_as(1, mine.instance, Some(1), false).unwrap()));
    for _ in 0..20 {
        assert!(Arc::ptr_eq(&first, &say(1, mine.instance, Some(1)).unwrap()));
    }
    assert!(say(1, mine.instance, None).is_none());
    assert!(!Arc::ptr_eq(&first, &say(2, theirs.instance, Some(1)).unwrap()), "each window counts its own");
    assert!(!Arc::ptr_eq(&first, &say(1, mine.instance, Some(2)).unwrap()));
}

/// A page's own effect is of the act its window says, the same one as its messages to the backend: so what became of the
/// press there (it went to another plugin) counts for a link too.
#[tokio::test]
async fn a_pages_effect_is_of_the_same_act_as_its_messages() {
    let w = world();
    w.hosts.reply("view.message", Ok(serde_json::Value::Null));
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let instance = w.views.attach(attacher(1, false), placement).unwrap().instance;
    settle().await;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let data = serde_json::json!(1);
    let p = agentloft_protocol::ViewPostParams { placement, instance, data, gesture: true, act: Some(4), req: None };
    futures_util::FutureExt::now_or_never(w.views.post(ConnectionId(1), p, deadline)).unwrap().unwrap();
    let said = w.hosts.acts.lock().unwrap().last().cloned().unwrap().unwrap();
    let gesture_of = |gesture, press| {
        *w.effects.1.lock().unwrap() = None;
        let act = agentloft_protocol::ViewAct::Copy { text: "x".into() };
        w.views
            .act(ConnectionId(1), &agentloft_protocol::ViewActParams { placement, instance, act, gesture, press })
            .unwrap();
        w.effects.1.lock().unwrap().take()
    };
    assert!(Arc::ptr_eq(&said, &gesture_of(true, Some(4)).unwrap()));
    assert!(gesture_of(false, Some(5)).is_none(), "no act begins without the person");
    assert!(!Arc::ptr_eq(&said, &gesture_of(true, Some(5)).unwrap()), "the next press");
}

#[tokio::test]
async fn a_dollar_key_is_refused() {
    let w = world();
    w.hosts.reply("view.message", Ok(serde_json::Value::Null));
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    settle().await;
    let e = post(&w, 1, mine.instance, placement, serde_json::json!({ "$cc": 1 })).unwrap_err();
    assert_eq!(e.code, ErrorCode::BadParams);
    post(&w, 1, mine.instance, placement, serde_json::json!({ "a": { "$deep": 1 } })).unwrap();
    let back = |data| agentloft_protocol::HostViewsPostParams {
        placement,
        instance: mine.instance,
        data,
        re: None,
        error: None,
    };
    assert_eq!(w.views.deliver(&key(), back(serde_json::json!({ "$x": 1 }))).unwrap_err().code, ErrorCode::BadParams);
}

#[tokio::test]
async fn a_backends_post_reaches_only_that_page() {
    let w = world();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    let other = w.views.attach(attacher(2, false), placement).unwrap();
    settle().await;
    let page = crate::outbox::Outbox::new(Identity::LocalShell, Arc::new(Over(w.d.clone())), Default::default());
    w.fanout.add_connection(ConnectionId(1), Identity::LocalShell, page.clone());
    let elsewhere = crate::outbox::Outbox::new(Identity::LocalShell, Arc::new(Over(w.d.clone())), Default::default());
    w.fanout.add_connection(ConnectionId(2), Identity::LocalShell, elsewhere.clone());
    let back = |instance, data| agentloft_protocol::HostViewsPostParams {
        placement,
        instance,
        data,
        re: Some(4),
        error: None,
    };
    w.views.deliver(&key(), back(mine.instance, serde_json::json!({ "ok": true }))).unwrap();
    let sent: Vec<serde_json::Value> = page.queued_text().iter().map(|t| serde_json::from_str(t).unwrap()).collect();
    let messages: Vec<_> = sent.iter().filter(|e| e["topic"] == "view.message").collect();
    assert_eq!(messages.len(), 1, "{sent:?}");
    assert_eq!(messages[0]["data"]["re"], 4);
    assert_eq!(messages[0]["data"]["instance"], mine.instance.0);
    assert!(elsewhere.queued_text().iter().all(|t| !t.contains("view.message")), "never another client's page");
    let theirs = HostKey { plugin: PluginId("b".into()), project: None };
    assert!(w.views.deliver(&theirs, back(mine.instance, serde_json::json!(1))).is_err(), "another plugin's placement");
    w.views.detach(ConnectionId(2), placement, other.instance).unwrap();
    assert!(w.views.deliver(&key(), back(other.instance, serde_json::json!(1))).is_err(), "a page that is gone");
}

/// The domain as an outbox's lookup: who has which grant, what a target is.
struct Over(Arc<SqlDomains>);

impl crate::access::Lookup for Over {
    fn grant(&self, who: &Identity) -> Option<crate::access::Grant> {
        crate::ports::Model::grant(&*self.0, who)
    }
}

impl crate::access::Resolve for Over {
    fn resolve(&self, target: &agentloft_protocol::Target) -> Option<crate::access::Resolved> {
        crate::ports::Model::resolve(&*self.0, target)
    }
}

/// The ids of the `view.askClose` events an outbox was sent.
fn asked(outbox: &crate::outbox::Outbox) -> Vec<u64> {
    outbox
        .queued_text()
        .iter()
        .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap())
        .filter(|e| e["topic"] == "view.askClose")
        .map(|e| e["data"]["ask"].as_u64().unwrap())
        .collect()
}

fn dirty_world() -> (World, PlacementId, [crate::outbox::Outbox; 3], [agentloft_protocol::InstanceId; 3]) {
    let w = world();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let mut outboxes = Vec::new();
    let mut instances = Vec::new();
    for (n, guest) in [(1, false), (2, false), (3, true)] {
        instances.push(w.views.attach(attacher(n, guest), placement).unwrap().instance);
        let o = crate::outbox::Outbox::new(Identity::LocalShell, Arc::new(Over(w.d.clone())), Default::default());
        w.fanout.add_connection(ConnectionId(n), Identity::LocalShell, o.clone());
        outboxes.push(o);
    }
    for (n, instance) in [(1, instances[0]), (3, instances[2])] {
        w.views.dirty(ConnectionId(n), &ViewDirtyParams { placement, instance, dirty: true }).unwrap();
    }
    (w, placement, outboxes.try_into().ok().unwrap(), instances.try_into().unwrap())
}

#[tokio::test(start_paused = true)]
async fn close_waits_for_the_dirty_answer() {
    let (w, placement, [one, two, three], _) = dirty_world();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let waiting = tokio::spawn(w.views.ask_close(placement, deadline));
    settle().await;
    let ask = asked(&one);
    assert_eq!(ask.len(), 1, "the client that marks it is asked");
    assert!(asked(&two).is_empty() && asked(&three).is_empty(), "never a clean client, never a guest's");
    let ask = u32::try_from(ask[0]).unwrap();
    let answer = |close| agentloft_protocol::ViewAnswerCloseParams { placement, ask, close };
    assert!(w.views.answer_close(ConnectionId(2), &answer(true)).is_err(), "only an asked client answers");
    assert!(!waiting.is_finished());
    w.views.answer_close(ConnectionId(1), &answer(true)).unwrap();
    assert!(waiting.await.unwrap().is_ok(), "the person said close");
    assert!(w.views.answer_close(ConnectionId(1), &answer(true)).is_err(), "answered once");

    // Kept open: refused, reason dirty.
    let waiting = tokio::spawn(w.views.ask_close(placement, deadline));
    settle().await;
    let ask = u32::try_from(*asked(&one).last().unwrap()).unwrap();
    w.views
        .answer_close(ConnectionId(1), &agentloft_protocol::ViewAnswerCloseParams { placement, ask, close: false })
        .unwrap();
    let e = waiting.await.unwrap().unwrap_err();
    assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("dirty")));
}

/// A close question's end reaches the windows asked, however it ends: answered (by any of them), timed out or
/// cancelled. Nobody else hears it.
#[tokio::test(start_paused = true)]
async fn a_close_questions_end_reaches_the_windows_asked() {
    let (w, placement, [one, two, three], _) = dirty_world();
    let ended = |o: &crate::outbox::Outbox| -> Vec<u64> {
        o.queued_text()
            .iter()
            .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap())
            .filter(|e| e["topic"] == "view.askEnded")
            .map(|e| {
                assert_eq!(e["data"]["placement"], serde_json::json!(placement));
                e["data"]["ask"].as_u64().unwrap()
            })
            .collect()
    };
    let soon = || std::time::Instant::now() + std::time::Duration::from_secs(30);
    // Answered.
    let waiting = tokio::spawn(w.views.ask_close(placement, soon()));
    settle().await;
    let ask = u32::try_from(*asked(&one).last().unwrap()).unwrap();
    w.views
        .answer_close(ConnectionId(1), &agentloft_protocol::ViewAnswerCloseParams { placement, ask, close: false })
        .unwrap();
    let _ = waiting.await;
    assert_eq!(ended(&one), vec![u64::from(ask)]);
    // Cancelled.
    let waiting = w.views.ask_close(placement, soon());
    let cancelled = u32::try_from(*asked(&one).last().unwrap()).unwrap();
    drop(waiting);
    assert_eq!(ended(&one), vec![u64::from(ask), u64::from(cancelled)]);
    // Timed out.
    let e = w.views.ask_close(placement, std::time::Instant::now() + std::time::Duration::from_secs(1)).await;
    assert!(e.is_err());
    assert_eq!(ended(&one).len(), 3);
    assert!(ended(&two).is_empty() && ended(&three).is_empty(), "only the windows asked");
}

/// Row 31: a close question ends when nothing it asked about is left: the asked page saved (went clean), or it was
/// detached, or its window disconnected. The close goes on, and the window asked hears the question end.
#[tokio::test(start_paused = true)]
async fn a_close_question_ends_when_its_unsaved_pages_are_gone() {
    for how in ["clean", "detach", "disconnect"] {
        let (w, placement, [one, ..], [first, ..]) = dirty_world();
        let soon = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let waiting = tokio::spawn(w.views.ask_close(placement, soon));
        settle().await;
        let ask = asked(&one)[0];
        match how {
            "clean" => {
                w.views.dirty(ConnectionId(1), &ViewDirtyParams { placement, instance: first, dirty: false }).unwrap();
            }
            "detach" => w.views.detach(ConnectionId(1), placement, first).unwrap(),
            _ => w.views.disconnected(ConnectionId(1)),
        }
        settle().await;
        assert!(waiting.is_finished(), "{how}: the question ended");
        assert!(waiting.await.unwrap().is_ok(), "{how}: the close goes on");
        let ended: Vec<u64> = one
            .queued_text()
            .iter()
            .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap())
            .filter(|e| e["topic"] == "view.askEnded")
            .map(|e| e["data"]["ask"].as_u64().unwrap())
            .collect();
        assert_eq!(ended, vec![ask], "{how}: the window asked hears it end");
    }
}

/// A close question whose call ended (cancelled, or its connection gone) is dropped with it: nobody answers it.
#[tokio::test(start_paused = true)]
async fn a_cancelled_close_drops_its_question() {
    let (w, placement, [one, ..], _) = dirty_world();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let waiting = w.views.ask_close(placement, deadline);
    let ask = u32::try_from(asked(&one)[0]).unwrap();
    drop(waiting);
    let answer = agentloft_protocol::ViewAnswerCloseParams { placement, ask, close: true };
    assert!(w.views.answer_close(ConnectionId(1), &answer).is_err(), "no such question any more");
}

#[tokio::test(start_paused = true)]
async fn a_dirty_close_waits_for_the_person() {
    let (w, placement, _, [first, ..]) = dirty_world();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    // Nobody answers: past the deadline it is refused, and the placement stays.
    let e = w.views.ask_close(placement, deadline).await.unwrap_err();
    assert_eq!(e.reason.as_deref(), Some("dirty"));
    assert!(w.d.placement(placement).is_some());
    // Nothing unsaved in an owner's client: it may close at once.
    w.views.dirty(ConnectionId(1), &ViewDirtyParams { placement, instance: first, dirty: false }).unwrap();
    assert!(w.views.ask_close(placement, deadline).await.is_ok(), "a guest's mark holds nothing");
}

/// Plugin `a` guest-aware, and marked visible to the project's guests when `on`.
fn mark(w: &World, on: bool) {
    let mut r = (*w.d.plugin(&PluginId("a".into())).unwrap()).clone();
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["guests"] = serde_json::json!({ "aware": true });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    if on {
        r.guests.insert(w.p.clone());
    } else {
        r.guests.clear();
    }
    w.d.set_plugin(Arc::new(r));
}

/// A guest invited to every tab of the project, who sees plugin `a`.
fn guest_of_all_tabs(w: &World) -> Identity {
    use crate::ports::{AccessStore, NewInvite};
    mark(w, true);
    let invite = NewInvite {
        project: w.p.clone(),
        name: "Ann".into(),
        scope: crate::access::Scope::All,
        hash: [1; 32],
        expires: Time(i64::MAX),
        by: Identity::LocalShell,
    };
    w.d.create_invite(invite).unwrap();
    Identity::Guest { id: w.d.redeem_invite(&[1; 32], Time(1_000_000), [2; 32]).unwrap().id }
}

/// §10: "A shrink closes a guest's views before the next post": the guest's instance ends (its backend hears the
/// disconnect) before a message moves either way.
#[tokio::test]
async fn a_shrink_ends_the_instance_before_the_next_post() {
    let w = world();
    let ann = guest_of_all_tabs(&w);
    let mark = |on: bool| mark(&w, on);
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let guest_id = ann.clone();
    let guest = w.views.attach(Attacher { identity: ann.clone(), ..attacher(2, true) }, placement).unwrap();
    settle().await;
    let page = crate::outbox::Outbox::new(ann.clone(), Arc::new(Over(w.d.clone())), Default::default());
    w.fanout.add_connection(ConnectionId(2), ann, page.clone());
    let back = |data| agentloft_protocol::HostViewsPostParams {
        placement,
        instance: guest.instance,
        data,
        re: None,
        error: None,
    };
    w.views.deliver(&key(), back(serde_json::json!(1))).unwrap();
    assert_eq!(page.queued_text().iter().filter(|t| t.contains("view.message")).count(), 1, "seen while marked");
    let disconnects = || {
        w.hosts
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| crate::plugins::fake::kind_of(&c.what) == "view.disconnect")
            .count()
    };
    assert_eq!(disconnects(), 0);
    mark(false);
    assert!(w.views.deliver(&key(), back(serde_json::json!(2))).is_err(), "the page is gone");
    assert_eq!(disconnects(), 1, "its backend heard the end before the post was answered");
    assert_eq!(page.queued_text().iter().filter(|t| t.contains("view.message")).count(), 1);
    // The same from the page's side: its own next post finds it ended.
    mark(true);
    let again = w.views.attach(Attacher { identity: guest_id.clone(), ..attacher(2, true) }, placement).unwrap();
    settle().await;
    mark(false);
    assert!(post(&w, 2, again.instance, placement, serde_json::json!(3)).is_err(), "not from the page");
    assert_eq!(disconnects(), 2);
}

/// A shrink ends a guest's instance at once, not only before the next post: the backend no longer holds or lists
/// a page its guest may not see.
#[tokio::test]
async fn a_shrink_ends_a_guests_instance_at_once() {
    let w = world();
    let ann = guest_of_all_tabs(&w);
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let guest = w.views.attach(Attacher { identity: ann, ..attacher(2, true) }, placement).unwrap();
    let owner = w.views.attach(attacher(1, false), placement).unwrap();
    settle().await;
    w.views.follow_moves(crate::ports::Model::closure_moves(&*w.d));
    mark(&w, false);
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    let left: Vec<_> = w.views.instances(&PluginId("a".into()), None, None).into_iter().map(|i| i.instance).collect();
    assert_eq!(left, vec![owner.instance], "the guest's instance ended; the owner's stays");
    assert!(calls(&w).contains(&CallPayload::ViewDisconnect { instance: guest.instance }));
}

/// S23: a ticket dies when its holder may no longer see the plugin: a guest's on a shrink, everyone's when the
/// plugin is off everywhere. Access that comes back gets a fresh ticket, never the old one.
#[tokio::test]
async fn a_ticket_dies_with_the_right_to_see_its_plugin() {
    let w = world();
    let ann = guest_of_all_tabs(&w);
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let ticket_of = |url: &str| url.split('/').nth(2).unwrap().to_string();
    let guest = w.views.attach(Attacher { identity: ann, ..attacher(2, true) }, placement).unwrap();
    let mine = Attacher { identity: Identity::LocalShell, ..attacher(1, false) };
    let owner = w.views.attach(mine.clone(), placement).unwrap();
    let (theirs, ours) = (ticket_of(&guest.url), ticket_of(&owner.url));
    settle().await;
    w.views.follow_moves(crate::ports::Model::closure_moves(&*w.d));
    mark(&w, false);
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    assert!(w.views.holder(&theirs).is_none(), "the guest's, on the shrink");
    assert!(w.views.holder(&ours).is_some(), "the owner's stays");
    record(&w.d, &[]);
    w.views.removed(&a());
    assert!(w.views.holder(&ours).is_none(), "off everywhere");
    record(&w.d, &[&w.p]);
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let again = w.views.attach(mine, placement).unwrap();
    assert_ne!(ticket_of(&again.url), ours, "a fresh one");
}

/// D9: a guest hears a view's removal only when it could see the view, a main-area tab of a plugin in its closure.
/// A hidden plugin's closes and a seen plugin's panel views say nothing to guests; the owner hears every one.
#[tokio::test]
async fn a_guest_hears_only_the_removal_of_a_view_it_saw() {
    let w = world();
    let ann = guest_of_all_tabs(&w);
    let outbox = |who: Identity| crate::outbox::Outbox::new(who, Arc::new(Over(w.d.clone())), Default::default());
    let (guest, owner) = (outbox(ann.clone()), outbox(Identity::LocalShell));
    w.fanout.add_connection(ConnectionId(1), Identity::LocalShell, owner.clone());
    w.fanout.add_connection(ConnectionId(2), ann, guest.clone());
    let removed = |o: &crate::outbox::Outbox| -> Vec<u64> {
        o.queued_text()
            .iter()
            .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap())
            .filter(|e| e["topic"] == "view.removed")
            .map(|e| e["data"]["placement"].as_u64().unwrap())
            .collect()
    };
    let tab = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let zone = w.views.open(&key(), open(&w, ViewHost::Zone, None)).unwrap().placement;
    w.views.close(zone, "person").unwrap();
    w.views.close(tab, "person").unwrap();
    mark(&w, false);
    let hidden = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    w.views.close(hidden, "person").unwrap();
    assert_eq!(removed(&guest), vec![u64::from(tab.0)], "only the tab it saw");
    assert_eq!(removed(&owner), vec![u64::from(zone.0), u64::from(tab.0), u64::from(hidden.0)]);
}

/// A project removed: its placements close while its layout is there, its backend hears `closed { how: "project" }`,
/// and another project's stay.
#[test]
fn a_removed_projects_views_close() {
    let w = world();
    let folder = w.root.path().join("b");
    std::fs::create_dir_all(&folder).unwrap();
    let q = w.d.add(folder).unwrap().id;
    record(&w.d, &[&w.p, &q]);
    let here = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap();
    let mut there = open(&w, ViewHost::Tab, None);
    there.project = Some(q.clone());
    let there = w.views.open(&key(), there).unwrap();
    w.views.project_removed(&w.p);
    let left: BTreeSet<_> = w.views.list(&key(), None, None).into_iter().map(|i| i.placement).collect();
    assert_eq!(left, BTreeSet::from([there.placement]));
    assert!(
        calls(&w)
            .iter()
            .any(|c| matches!(c, CallPayload::Signal { sub, data } if *sub == here.sub && data == &closed("project")))
    );
}

/// D87: a backend sees its views' instances (which page, who, in sight), and hears each change.
#[tokio::test]
async fn a_backend_watches_its_instances() {
    let w = world();
    let mut rx = w.views.instance_changes();
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    assert!(w.views.instances(&PluginId("a".into()), None, None).is_empty());
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    assert!(rx.has_changed().unwrap(), "an attach ticks");
    rx.mark_unchanged();
    let seen = w.views.instances(&PluginId("a".into()), None, None);
    assert_eq!(
        seen,
        vec![agentloft_protocol::ViewInstanceInfo {
            placement,
            instance: mine.instance,
            view: "v".into(),
            from: attacher(1, false).from,
            shown: false,
        }]
    );
    let shown = |on| agentloft_protocol::ViewShownParams { placement, instance: mine.instance, shown: on };
    w.views.shown(ConnectionId(1), &shown(true)).unwrap();
    assert!(rx.has_changed().unwrap(), "shown ticks");
    rx.mark_unchanged();
    assert!(w.views.instances(&PluginId("a".into()), None, None)[0].shown);
    w.views.shown(ConnectionId(1), &shown(true)).unwrap();
    assert!(!rx.has_changed().unwrap(), "no change, no tick");
    assert!(w.views.instances(&PluginId("a".into()), Some("s"), None).is_empty(), "another view");
    assert_eq!(w.views.instances(&PluginId("a".into()), Some("v"), Some(&w.p)).len(), 1);
    let elsewhere = ProjectId("elsewhere".into());
    assert!(w.views.instances(&PluginId("a".into()), None, Some(&elsewhere)).is_empty(), "another project");
    assert!(w.views.instances(&PluginId("b".into()), None, None).is_empty(), "another plugin's");
    w.views.detach(ConnectionId(1), placement, mine.instance).unwrap();
    assert!(rx.has_changed().unwrap(), "an end ticks");
    rx.mark_unchanged();
    assert!(w.views.instances(&PluginId("a".into()), None, None).is_empty());
    let again = w.views.attach(attacher(2, false), placement).unwrap();
    rx.mark_unchanged();
    w.views.disconnected(ConnectionId(2));
    assert!(rx.has_changed().unwrap(), "a closed connection ticks");
    rx.mark_unchanged();
    let _ = again;
    w.views.attach(attacher(3, false), placement).unwrap();
    rx.mark_unchanged();
    w.views.close(placement, "plugin").unwrap();
    assert!(rx.has_changed().unwrap(), "a closed placement ticks");
    assert!(w.views.instances(&PluginId("a".into()), None, None).is_empty());
}

/// A backend's restart reaches every window as `view.changed` for each of its placements: `restarting` while it
/// starts again, `up` once it is ready (the page's onReconnect). Read from the change itself, so a quick restart still
/// shows both.
#[tokio::test]
async fn a_restart_reaches_the_windows_as_view_changed() {
    use agentloft_protocol::{HostChangedData, HostState, HostStatus};
    let w = world();
    let one = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let two = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let window = crate::outbox::Outbox::new(Identity::LocalShell, Arc::new(Over(w.d.clone())), Default::default());
    w.fanout.add_connection(ConnectionId(1), Identity::LocalShell, window.clone());
    let (tx, rx) = tokio::sync::broadcast::channel(8);
    w.views.follow_hosts(rx);
    let status = |state, restarts| HostStatus {
        project: None,
        state,
        pid: None,
        since: String::new(),
        restarts,
        holds: vec![],
        last_exit: None,
    };
    let changed = || -> Vec<(u64, String)> {
        window
            .queued_text()
            .iter()
            .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap())
            .filter(|e| e["topic"] == "view.changed")
            .map(|e| {
                (
                    e["data"]["view"]["placement"].as_u64().unwrap(),
                    e["data"]["view"]["backend"].as_str().unwrap().into(),
                )
            })
            .collect()
    };
    let theirs = HostChangedData { plugin: PluginId("b".into()), host: status(HostState::Starting, 1) };
    tx.send(theirs).unwrap();
    // Plugin `a` runs one app backend: a project's backend of it is not the one its views talk to.
    let other_host = HostStatus { project: Some(w.p.clone()), ..status(HostState::Starting, 1) };
    tx.send(HostChangedData { plugin: PluginId("a".into()), host: other_host }).unwrap();
    // Both states are sent before the views read either: each is told as it was.
    tx.send(HostChangedData { plugin: PluginId("a".into()), host: status(HostState::Starting, 1) }).unwrap();
    tx.send(HostChangedData { plugin: PluginId("a".into()), host: status(HostState::Ready, 1) }).unwrap();
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    let (a, b) = (u64::from(one.0), u64::from(two.0));
    assert_eq!(
        changed(),
        vec![(a, "restarting".into()), (b, "restarting".into()), (a, "up".into()), (b, "up".into())],
        "never for another backend"
    );
}

/// Design §3: "View instances are the daemon's and stay mounted: the page hears backend down, then up, with the same
/// instance ids, no reload." A restarted backend is told each page again (`view.connect` with its `From`, then
/// `view.shown`), and the page's next post reaches it on the same instance. While it waits out its backoff after a
/// crash, the windows read `restarting`.
#[tokio::test]
async fn instances_stay_mounted_across_a_restart() {
    use agentloft_protocol::{HostChangedData, HostState, HostStatus};
    let w = world();
    w.hosts.reply("view.message", Ok(serde_json::Value::Null));
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let window = crate::outbox::Outbox::new(Identity::LocalShell, Arc::new(Over(w.d.clone())), Default::default());
    w.fanout.add_connection(ConnectionId(1), Identity::LocalShell, window.clone());
    let (tx, rx) = tokio::sync::broadcast::channel(16);
    w.views.follow_hosts(rx);
    let status = |state, restarts| HostStatus {
        project: None,
        state,
        pid: None,
        since: String::new(),
        restarts,
        holds: vec![],
        last_exit: None,
    };
    let tell = |state, restarts| {
        tx.send(HostChangedData { plugin: PluginId("a".into()), host: status(state, restarts) }).unwrap();
    };
    tell(HostState::Starting, 0);
    let mine = w.views.attach(attacher(1, false), placement).unwrap();
    tell(HostState::Ready, 0);
    settle().await;
    w.views
        .shown(
            ConnectionId(1),
            &agentloft_protocol::ViewShownParams { placement, instance: mine.instance, shown: true },
        )
        .unwrap();
    let connects = |w: &World| {
        w.hosts
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| matches!(c.what, CallPayload::ViewConnect { .. }))
            .map(|c| (c.what.clone(), c.from.clone()))
            .collect::<Vec<_>>()
    };
    assert_eq!(connects(&w).len(), 1);
    let backend = || -> Vec<String> {
        window
            .queued_text()
            .iter()
            .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap())
            .filter(|e| e["topic"] == "view.changed")
            .map(|e| e["data"]["view"]["backend"].as_str().unwrap().to_string())
            .collect()
    };
    let told = backend().len();
    // A crash: the backend is gone, waiting out its backoff.
    tell(HostState::Absent, 0);
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    assert_eq!(backend()[told..], ["restarting"], "a crashed backend in its backoff");
    assert_eq!(w.views.infos()[0].backend, agentloft_protocol::Backend::Restarting, "and as a window reads it later");
    tell(HostState::Starting, 1);
    tell(HostState::Ready, 1);
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    let seen = connects(&w);
    assert_eq!(seen.len(), 2, "told the page again: {seen:?}");
    let mut first = seen[0].clone();
    if let CallPayload::ViewConnect { shown, .. } = &mut first.0 {
        *shown = true;
    }
    assert_eq!(seen[1], first, "the same instance, placement and From; in sight now");
    assert_eq!(backend().last().map(String::as_str), Some("up"));
    post(&w, 1, mine.instance, placement, serde_json::json!("again")).unwrap();
    assert!(
        calls(&w).iter().any(|c| matches!(c, CallPayload::ViewMessage { instance, .. } if *instance == mine.instance))
    );
    // A stop on purpose, and a backend never started, read as before.
    tell(HostState::Stopping, 1);
    tell(HostState::Absent, 1);
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    let all = backend();
    // A stop on purpose is not a crash, even after an earlier crash's restart (`restarts` 1): up both times.
    assert_eq!(all[all.len() - 2..], ["up", "up"], "stopping and stopped on purpose: not a crash");
    assert_eq!(w.views.infos()[0].backend, agentloft_protocol::Backend::Up);
}

/// When the closure grows, a connected guest is told each view it gains (its projection), so it can draw it.
/// An owner, who had it all along, hears nothing new.
#[tokio::test]
async fn a_growth_tells_a_connected_guest_its_new_views() {
    let w = world();
    let ann = guest_of_all_tabs(&w);
    mark(&w, false);
    let placement = w.views.open(&key(), open(&w, ViewHost::Tab, None)).unwrap().placement;
    let outbox = |who: Identity| crate::outbox::Outbox::new(who, Arc::new(Over(w.d.clone())), Default::default());
    let (guest, owner) = (outbox(ann.clone()), outbox(Identity::LocalShell));
    w.fanout.add_connection(ConnectionId(1), Identity::LocalShell, owner.clone());
    w.fanout.add_connection(ConnectionId(2), ann, guest.clone());
    w.views.follow_moves(crate::ports::Model::closure_moves(&*w.d));
    let changed = |o: &crate::outbox::Outbox| -> Vec<serde_json::Value> {
        o.queued_text()
            .iter()
            .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap())
            .filter(|e| e["topic"] == "view.changed")
            .collect()
    };
    assert!(changed(&guest).is_empty());
    mark(&w, true);
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    let seen = changed(&guest);
    assert_eq!(seen.len(), 1, "{seen:?}");
    assert_eq!(seen[0]["data"]["view"]["placement"], placement.0);
    assert!(changed(&owner).is_empty(), "the owner had it all along");
}
