//! The actions runtime over a real domain: which targets a button shows on, a backend's state, and a person's press.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol::{
    ActionPressParams, ActionState, ActionTarget, CallFrom, CallPayload, ErrorCode, FromPrincipal,
    HostActionsUpdateParams, Launch, PlacementId, PluginId, PluginScope, ProjectId, TerminalId, ViewHost,
};

use super::Live;
use crate::access::Identity;
use crate::domain::SqlDomains;
use crate::outbox::Outbox;
use crate::plugins::click::Click;
use crate::plugins::fake::RecordingHosts;
use crate::plugins::ports::{Actions, Effects, HostKey, PluginRecords};
use crate::plugins::record::test_record;
use crate::plugins::views::Spot;
use crate::ports::fake::FixedClock;
use crate::ports::{Fanout, NewPlacement, NewTerminal, Placements, Projects, Records, Time};
use crate::router::ConnectionId;

/// Counts the events offered (one `each` per broadcast).
#[derive(Default)]
struct Offered(AtomicU32);

impl Fanout for Offered {
    fn each(&self, _f: &mut dyn FnMut(&Outbox)) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
    fn of(&self, _who: &Identity, _f: &mut dyn FnMut(&Outbox)) {}
}

/// The gestures seen, in order with the backend's calls, and the act of the last.
#[derive(Default)]
struct Gestures(Mutex<Vec<u32>>, Mutex<Option<Arc<Click>>>);

impl Effects for Gestures {
    fn send(
        &self,
        _: ConnectionId,
        _: agentloft_protocol::Effect,
        _: &PluginId,
    ) -> Result<bool, agentloft_protocol::WireError> {
        Ok(true)
    }
    fn gesture(&self, connection: ConnectionId, _: &PluginId, act: Option<&Arc<Click>>) {
        self.0.lock().unwrap().push(connection.0);
        *self.1.lock().unwrap() = act.cloned();
    }
}

struct World {
    d: Arc<SqlDomains>,
    hosts: Arc<RecordingHosts>,
    fanout: Arc<Offered>,
    gestures: Arc<Gestures>,
    actions: Arc<Live>,
    p: ProjectId,
    q: ProjectId,
    _root: tempfile::TempDir,
}

/// An app plugin on in `on`, with the views "v" and "w" and these actions.
fn install(d: &SqlDomains, id: &str, on: &[&ProjectId], actions: serde_json::Value) {
    d.store()
        .write(|tx| {
            tx.execute(
                "INSERT OR IGNORE INTO plugins (id, version, source_json, first_source, manifest_json, manifest_hash,
                     grants_json, state)
                 VALUES (?1, '1.0.0', '{}', '{}', '{}', 'h', '{}', 'ok')",
                [id],
            )
        })
        .unwrap();
    let on: Vec<&str> = on.iter().map(|p| p.0.as_str()).collect();
    let mut r = test_record(id, PluginScope::App, &on, Default::default());
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["contributes"] = serde_json::json!({
        "views": [
            { "id": "v", "page": "views/v/index.html", "hosts": ["tab"], "title": "V" },
            { "id": "w", "page": "views/w/index.html", "hosts": ["tab"], "title": "W" }
        ],
        "actions": actions,
    });
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    d.set_plugin(Arc::new(r));
}

/// An app plugin on in `on`, with these contributions.
fn install_with(d: &SqlDomains, id: &str, on: &[&ProjectId], contributes: serde_json::Value) {
    d.store()
        .write(|tx| {
            tx.execute(
                "INSERT OR IGNORE INTO plugins (id, version, source_json, first_source, manifest_json, manifest_hash,
                     grants_json, state)
                 VALUES (?1, '1.0.0', '{}', '{}', '{}', 'h', '{}', 'ok')",
                [id],
            )
        })
        .unwrap();
    let on: Vec<&str> = on.iter().map(|p| p.0.as_str()).collect();
    let mut r = test_record(id, PluginScope::App, &on, Default::default());
    let mut m = serde_json::to_value(&*r.manifest).unwrap();
    m["contributes"] = contributes;
    r.manifest = Arc::new(serde_json::from_value(m).unwrap());
    d.set_plugin(Arc::new(r));
}

fn world() -> World {
    let root = tempfile::tempdir().unwrap();
    let clock = Arc::new(FixedClock(Mutex::new(Time(1_000_000))));
    let d = Arc::new(SqlDomains::memory(clock).unwrap());
    let mut ids = Vec::new();
    for name in ["a", "b"] {
        let folder = root.path().join(name);
        std::fs::create_dir_all(&folder).unwrap();
        ids.push(d.add(folder).unwrap().id);
    }
    let (p, q) = (ids[0].clone(), ids[1].clone());
    install(
        &d,
        "a",
        &[&p],
        serde_json::json!([
            { "id": "hover", "label": "Hover", "place": "terminalHover" },
            { "id": "frame", "label": "Frame", "place": "viewFrame", "view": "v" },
            { "id": "pal", "label": "Pal", "place": "palette" },
            { "id": "menu", "label": "Menu", "place": "tabMenu", "targets": ["view"] }
        ]),
    );
    install(&d, "b", &[&p, &q], serde_json::json!([]));
    let hosts = Arc::new(RecordingHosts::default());
    hosts.reply("action", Ok(serde_json::Value::Null));
    let fanout = Arc::new(Offered::default());
    let gestures = Arc::new(Gestures::default());
    let clock = Arc::new(crate::ports::SystemClock);
    let actions =
        Arc::new(Live::new(d.clone(), d.clone(), d.clone(), hosts.clone(), fanout.clone(), gestures.clone(), clock));
    World { d, hosts, fanout, gestures, actions, p, q, _root: root }
}

fn plugin(id: &str) -> PluginId {
    PluginId(id.into())
}

fn terminal(w: &World, project: &ProjectId) -> TerminalId {
    let created = w.d.create_terminal(NewTerminal::tab(project, Launch::Shell, None, &Identity::LocalShell)).unwrap();
    let id = created.record().expect("a new tab").id;
    w.d.opened(id);
    id
}

fn placement(w: &World, by: &str, view: &str, project: &ProjectId) -> PlacementId {
    let new = NewPlacement {
        project: project.clone(),
        plugin: plugin(by),
        view: view.into(),
        key: None,
        params: None,
        title: None,
        hosts: vec![ViewHost::Tab],
        spot: Spot::Tab,
        overlay: None,
        send_to: None,
    };
    match w.d.open_placement(new).unwrap() {
        crate::ports::Opened::New(r) | crate::ports::Opened::Existing(r) => r,
    }
}

fn targets(w: &World, action: &str) -> Vec<ActionTarget> {
    w.actions.targets(&HostKey { plugin: plugin("a"), project: None }, action).unwrap()
}

fn owner_from(client: u32, project: &ProjectId) -> CallFrom {
    CallFrom {
        principal: FromPrincipal::Owner,
        client: Some(client),
        project: Some(project.clone()),
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    }
}

fn press(
    w: &World,
    action: &str,
    project: &ProjectId,
    target: ActionTarget,
) -> Result<(), agentloft_protocol::WireError> {
    let p = ActionPressParams { project: project.clone(), plugin: plugin("a"), action: action.into(), target };
    let deadline = Instant::now() + Duration::from_secs(5);
    futures_util::FutureExt::now_or_never(w.actions.press(ConnectionId(7), owner_from(7, project), p, deadline))
        .expect("a scripted backend answers at once")
}

fn update(
    w: &World,
    action: &str,
    target: Option<ActionTarget>,
    state: ActionState,
) -> Result<(), agentloft_protocol::WireError> {
    let p = HostActionsUpdateParams { action: action.into(), target, state, project: None };
    w.actions.update(&HostKey { plugin: plugin("a"), project: None }, p)
}

#[test]
fn targets_follow_the_place() {
    let w = world();
    let (t1, t2) = (terminal(&w, &w.p), terminal(&w, &w.p));
    let _elsewhere = terminal(&w, &w.q);
    let (v, _w) = (placement(&w, "a", "v", &w.p), placement(&w, "a", "w", &w.p));
    let theirs = placement(&w, "b", "v", &w.p);
    assert_eq!(targets(&w, "hover"), vec![ActionTarget::Terminal(t1), ActionTarget::Terminal(t2)], "this project's");
    assert_eq!(targets(&w, "frame"), vec![ActionTarget::View(v)], "its own view, of the declared one");
    assert_eq!(targets(&w, "pal"), vec![ActionTarget::Project(w.p.clone())]);
    let menu = targets(&w, "menu");
    assert!(menu.iter().all(|t| matches!(t, ActionTarget::View(_))), "the manifest narrows the place: {menu:?}");
    assert!(!menu.contains(&ActionTarget::View(theirs)), "never another plugin's view");
    assert!(w.actions.targets(&HostKey { plugin: plugin("a"), project: None }, "nope").is_err());
}

#[test]
fn a_press_of_a_hidden_button_is_refused() {
    let w = world();
    let t = terminal(&w, &w.p);
    let target = ActionTarget::Terminal(t);
    for state in [
        ActionState { hidden: Some(true), ..Default::default() },
        ActionState { disabled: Some(true), ..Default::default() },
        ActionState { busy: Some(true), ..Default::default() },
    ] {
        let unset = ActionState { hidden: Some(false), disabled: Some(false), busy: Some(false), ..Default::default() };
        update(&w, "hover", Some(target.clone()), state.clone()).unwrap();
        let e = press(&w, "hover", &w.p, target.clone()).unwrap_err();
        assert_eq!(e.code, ErrorCode::Refused, "{state:?}");
        update(&w, "hover", Some(target.clone()), unset).unwrap();
    }
    // Hidden everywhere hides it on this target too; the target's own word wins.
    update(&w, "hover", None, ActionState { hidden: Some(true), ..Default::default() }).unwrap();
    assert!(press(&w, "hover", &w.p, target.clone()).is_ok(), "the target's own hidden: false");
    let other = ActionTarget::Terminal(terminal(&w, &w.p));
    w.actions.refresh();
    assert!(press(&w, "hover", &w.p, other).is_err(), "hidden everywhere");
    assert!(w.hosts.calls.lock().unwrap().len() == 1, "only the shown press reached the backend");
    assert_eq!(*w.gestures.0.lock().unwrap(), vec![7], "a refused press is no gesture");
    let click = w.hosts.acts.lock().unwrap().last().cloned().unwrap().expect("its handler has the click");
    let gesture = w.gestures.1.lock().unwrap().clone().expect("the gesture is of an act");
    assert!(Arc::ptr_eq(&gesture, &click), "one act: what uses the click up is known to the gesture");
}

#[test]
fn a_press_on_another_plugins_target_is_refused() {
    let w = world();
    let theirs = placement(&w, "b", "v", &w.p);
    let mine = placement(&w, "a", "v", &w.p);
    assert!(press(&w, "frame", &w.p, ActionTarget::View(theirs)).is_err(), "another plugin's view");
    assert!(press(&w, "frame", &w.p, ActionTarget::View(placement(&w, "a", "w", &w.p))).is_err(), "another view");
    let elsewhere = terminal(&w, &w.q);
    assert!(press(&w, "hover", &w.p, ActionTarget::Terminal(elsewhere)).is_err(), "another project's terminal");
    assert!(press(&w, "hover", &w.q, ActionTarget::Terminal(elsewhere)).is_err(), "a project the plugin is off in");
    assert!(press(&w, "pal", &w.p, ActionTarget::Project(w.q.clone())).is_err(), "another project");
    assert!(press(&w, "nope", &w.p, ActionTarget::Project(w.p.clone())).is_err(), "no such action");
    assert!(w.hosts.calls.lock().unwrap().is_empty());
    press(&w, "frame", &w.p, ActionTarget::View(mine)).unwrap();
    let calls = w.hosts.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].key, HostKey { plugin: plugin("a"), project: None });
    assert_eq!(calls[0].what, CallPayload::Action { action: "frame".into(), target: ActionTarget::View(mine) });
    assert_eq!(calls[0].from, Some(owner_from(7, &w.p)), "with the person's From, to the backend only");
}

#[test]
fn state_applies_everywhere_then_per_target() {
    let w = world();
    let (t1, t2) = (terminal(&w, &w.p), terminal(&w, &w.p));
    update(&w, "hover", None, ActionState { label: Some("All".into()), ..Default::default() }).unwrap();
    update(
        &w,
        "hover",
        Some(ActionTarget::Terminal(t2)),
        ActionState { badge: Some("3".into()), ..Default::default() },
    )
    .unwrap();
    let info = w.actions.infos().into_iter().find(|i| i.action == "hover").unwrap();
    let on = |t| info.targets.iter().find(|x| x.target == ActionTarget::Terminal(t)).unwrap().state.clone();
    assert_eq!((on(t1).label.as_deref(), on(t1).badge.as_deref()), (Some("All"), None));
    assert_eq!((on(t2).label.as_deref(), on(t2).badge.as_deref()), (Some("All"), Some("3")));
    assert_eq!(info.label, "Hover", "the manifest's label stays the button's own");
    let long = ActionState { label: Some("x".repeat(super::LABEL_MAX + 1)), ..Default::default() };
    assert_eq!(update(&w, "hover", None, long).unwrap_err().code, ErrorCode::BadParams);
    let gone = update(&w, "hover", Some(ActionTarget::Terminal(TerminalId(999))), ActionState::default());
    assert_eq!(gone.unwrap_err().code, ErrorCode::Refused, "a target it does not show on");
    let theirs =
        HostActionsUpdateParams { action: "hover".into(), target: None, state: ActionState::default(), project: None };
    assert!(w.actions.update(&HostKey { plugin: plugin("b"), project: None }, theirs).is_err(), "not b's action");
    let there = HostActionsUpdateParams {
        action: "hover".into(),
        target: None,
        state: ActionState::default(),
        project: Some(w.q.clone()),
    };
    let e = w.actions.update(&HostKey { plugin: plugin("a"), project: Some(w.p.clone()) }, there).unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused, "a project backend names only its own project");
}

#[test]
fn each_change_is_one_event_and_a_tick() {
    let w = world();
    let mut ticks = w.actions.changes();
    w.actions.refresh();
    let first = w.fanout.0.load(Ordering::SeqCst);
    assert_eq!(first, 4, "every action once");
    w.actions.refresh();
    assert_eq!(w.fanout.0.load(Ordering::SeqCst), first, "nothing changed, nothing sent");
    assert!(ticks.has_changed().unwrap());
    ticks.mark_unchanged();
    terminal(&w, &w.p);
    w.actions.refresh();
    assert_eq!(w.fanout.0.load(Ordering::SeqCst), first + 1, "the hover action's targets changed");
    assert!(ticks.has_changed().unwrap());
    // A plugin turned off takes its actions: each is sent once more, with no targets.
    w.d.remove_plugin(&plugin("a"));
    w.actions.refresh();
    assert_eq!(w.fanout.0.load(Ordering::SeqCst), first + 1 + 4);
    assert!(w.actions.infos().is_empty());
}

#[tokio::test]
async fn the_targets_follow_the_layout() {
    let w = world();
    let (tx, rx) = tokio::sync::watch::channel(0u64);
    w.actions.follow(rx);
    w.actions.refresh();
    let mut ticks = w.actions.changes();
    ticks.mark_unchanged();
    let t = terminal(&w, &w.p);
    tokio::time::timeout(Duration::from_secs(5), ticks.changed()).await.unwrap().unwrap();
    assert!(targets(&w, "hover").contains(&ActionTarget::Terminal(t)));
    drop(tx);
}

#[test]
fn a_guest_snapshot_has_no_actions() {
    let w = world();
    let mut full = agentloft_protocol::StateSnapshot {
        seq: 0,
        me: agentloft_protocol::PrincipalKind::LocalShell,
        projects: Vec::new(),
        tabs: Vec::new(),
        layouts: Vec::new(),
        settings: None,
        access: None,
        recent: None,
        plugins: None,
        views: Vec::new(),
        pages: Vec::new(),
        rooms: Vec::new(),
        files: Vec::new(),
        actions: None,
    };
    full.actions = Some(w.actions.infos());
    assert!(!full.actions.as_ref().unwrap().is_empty());
    let guest = crate::access::Grant::Guest {
        project: w.p.clone(),
        scope: crate::access::Scope::All,
        plugins: [plugin("a")].into(),
        views: Default::default(),
    };
    assert_eq!(crate::access::view_snapshot(&guest, &full).actions, None);
}

#[test]
fn an_action_sees_the_daemons_opener() {
    let w = world();
    // "ed" shows file overlays; "a" puts Edit on them, and a button on ed's own type, which is not a's to use.
    install_with(
        &w.d,
        "ed",
        &[&w.p],
        serde_json::json!({
            "views": [
                { "id": "file", "page": "f/index.html", "hosts": ["overlay"], "title": "F", "overlayType": "file" },
                { "id": "item", "page": "i/index.html", "hosts": ["overlay"], "title": "I", "overlayType": "ed/item" }
            ],
            "overlayTypes": [{ "name": "item" }]
        }),
    );
    install_with(
        &w.d,
        "a",
        &[&w.p],
        serde_json::json!({ "actions": [
            { "id": "edit", "label": "Edit", "place": "overlayToolbar", "overlayType": "file" },
            { "id": "theirs", "label": "T", "place": "overlayToolbar", "overlayType": "ed/item" },
            { "id": "untyped", "label": "U", "place": "overlayToolbar" }
        ] }),
    );
    let data = agentloft_protocol::OverlayData { kind: "file".into(), data: serde_json::json!({ "path": "src/a.rs" }) };
    let open = |overlay: Option<agentloft_protocol::OverlayData>, project: &ProjectId| NewPlacement {
        project: project.clone(),
        plugin: plugin("ed"),
        view: "file".into(),
        key: None,
        params: None,
        title: None,
        hosts: vec![ViewHost::Overlay],
        spot: Spot::Overlay { size: None, by: plugin("ed") },
        overlay,
        send_to: None,
    };
    w.d.open_placement(open(Some(data.clone()), &w.p)).unwrap();
    w.d.open_placement(open(None, &w.p)).unwrap();
    let own = agentloft_protocol::OverlayData { kind: "ed/item".into(), data: serde_json::json!({ "id": 1 }) };
    w.d.open_placement(NewPlacement { view: "item".into(), ..open(Some(own), &w.p) }).unwrap();
    let typed = ActionTarget::Overlay(data.clone());
    assert_eq!(targets(&w, "edit"), vec![typed.clone()], "the typed one only, with the daemon's data");
    assert!(targets(&w, "theirs").is_empty(), "another plugin's own type");
    assert!(targets(&w, "untyped").is_empty());
    let forged =
        agentloft_protocol::OverlayData { kind: "file".into(), data: serde_json::json!({ "path": "/etc/passwd" }) };
    assert!(press(&w, "edit", &w.p, ActionTarget::Overlay(forged)).is_err(), "data the daemon did not record");
    press(&w, "edit", &w.p, typed.clone()).unwrap();
    let calls = w.hosts.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].what, CallPayload::Action { action: "edit".into(), target: typed });
}

/// Row 34: a typed overlay's target is its data, which two projects can share: the state a backend sets on it is
/// that project's, each target says its project, and stopping one project's backend leaves the other's.
#[test]
fn an_overlays_state_is_its_projects() {
    let w = world();
    let ed = serde_json::json!({ "views": [
        { "id": "file", "page": "f/index.html", "hosts": ["overlay"], "title": "F", "overlayType": "file" }
    ] });
    install_with(&w.d, "ed", &[&w.p, &w.q], ed);
    let edit = serde_json::json!({ "actions": [
        { "id": "edit", "label": "Edit", "place": "overlayToolbar", "overlayType": "file" }
    ] });
    install_with(&w.d, "a", &[&w.p, &w.q], edit);
    let data =
        agentloft_protocol::OverlayData { kind: "file".into(), data: serde_json::json!({ "path": "src/main.rs" }) };
    for project in [&w.p, &w.q] {
        w.d.open_placement(NewPlacement {
            project: project.clone(),
            plugin: plugin("ed"),
            view: "file".into(),
            key: None,
            params: None,
            title: None,
            hosts: vec![ViewHost::Overlay],
            spot: Spot::Overlay { size: None, by: plugin("ed") },
            overlay: Some(data.clone()),
            send_to: None,
        })
        .unwrap();
    }
    w.actions.refresh();
    let target = ActionTarget::Overlay(data);
    let set = |by: &ProjectId, badge: &str| {
        let key = HostKey { plugin: plugin("a"), project: Some(by.clone()) };
        let p = HostActionsUpdateParams {
            action: "edit".into(),
            target: Some(target.clone()),
            state: ActionState { badge: Some(badge.into()), ..Default::default() },
            project: None,
        };
        w.actions.update(&key, p).unwrap();
    };
    let badges = || -> Vec<(Option<ProjectId>, Option<String>)> {
        let info = w.actions.infos().into_iter().find(|i| i.action == "edit").unwrap();
        let mut b: Vec<_> = info.targets.iter().map(|t| (t.project.clone(), t.state.badge.clone())).collect();
        b.sort();
        b
    };
    let mut want = vec![(Some(w.p.clone()), Some("A".to_string())), (Some(w.q.clone()), None)];
    want.sort();
    set(&w.p, "A");
    assert_eq!(badges(), want, "p's backend set p's overlay only");
    set(&w.q, "B");
    w.actions.ended(&HostKey { plugin: plugin("a"), project: Some(w.p.clone()) });
    let mut want = vec![(Some(w.p.clone()), None), (Some(w.q.clone()), Some("B".to_string()))];
    want.sort();
    assert_eq!(badges(), want, "p's stop leaves q's state");
}

/// D83: a backend that stops or crashes takes the state it set with it, back to the manifest's.
#[test]
fn a_stopped_backend_leaves_no_busy_button() {
    let w = world();
    let t1 = terminal(&w, &w.p);
    update(&w, "hover", None, ActionState { busy: Some(true), label: Some("Working".into()), ..Default::default() })
        .unwrap();
    update(
        &w,
        "hover",
        Some(ActionTarget::Terminal(t1)),
        ActionState { badge: Some("3".into()), ..Default::default() },
    )
    .unwrap();
    let before = w.fanout.0.load(Ordering::SeqCst);
    // Another plugin's backend ending changes nothing.
    w.actions.ended(&HostKey { plugin: plugin("b"), project: None });
    assert_eq!(w.fanout.0.load(Ordering::SeqCst), before);
    w.actions.ended(&HostKey { plugin: plugin("a"), project: None });
    assert_eq!(w.fanout.0.load(Ordering::SeqCst), before + 1, "action.changed for the hover button");
    let info = w.actions.infos().into_iter().find(|i| i.action == "hover").unwrap();
    let state = &info.targets.iter().find(|x| x.target == ActionTarget::Terminal(t1)).unwrap().state;
    assert_eq!(state, &ActionState::default());
}

#[test]
fn a_disabled_button_says_so() {
    let w = world();
    let t1 = terminal(&w, &w.p);
    update(&w, "hover", None, ActionState { disabled: Some(true), ..Default::default() }).unwrap();
    let e = press(&w, "hover", &w.p, ActionTarget::Terminal(t1)).unwrap_err();
    assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("disabled")));
    update(&w, "hover", None, ActionState { disabled: Some(false), busy: Some(true), ..Default::default() }).unwrap();
    let e = press(&w, "hover", &w.p, ActionTarget::Terminal(t1)).unwrap_err();
    assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("disabled")), "busy is not pressable either");
}

#[tokio::test]
async fn a_crash_clears_through_the_hosts_changes() {
    let w = world();
    terminal(&w, &w.p);
    update(&w, "hover", None, ActionState { busy: Some(true), ..Default::default() }).unwrap();
    let (tx, rx) = tokio::sync::broadcast::channel(4);
    w.actions.follow_hosts(rx);
    let mut status = agentloft_protocol::HostStatus {
        project: None,
        state: agentloft_protocol::HostState::Ready,
        pid: None,
        since: String::new(),
        restarts: 0,
        holds: vec![],
        last_exit: None,
    };
    let busy = |w: &World| {
        w.actions.infos().into_iter().find(|i| i.action == "hover").unwrap().targets[0].state.busy == Some(true)
    };
    tx.send(agentloft_protocol::HostChangedData { plugin: plugin("a"), host: status.clone() }).unwrap();
    tokio::task::yield_now().await;
    assert!(busy(&w), "a running backend keeps its state");
    status.state = agentloft_protocol::HostState::Failed;
    tx.send(agentloft_protocol::HostChangedData { plugin: plugin("a"), host: status }).unwrap();
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert!(!busy(&w));
}

/// A follower that lagged missed changes: it reads every backend's state instead, so a lost crash still clears.
#[tokio::test]
async fn a_lagging_follower_reads_the_backends_state() {
    let w = world();
    terminal(&w, &w.p);
    update(&w, "hover", None, ActionState { busy: Some(true), ..Default::default() }).unwrap();
    let (tx, rx) = tokio::sync::broadcast::channel(1);
    w.actions.follow_hosts(rx);
    let status = |state| agentloft_protocol::HostStatus {
        project: None,
        state,
        pid: None,
        since: String::new(),
        restarts: 0,
        holds: vec![],
        last_exit: None,
    };
    let failed = status(agentloft_protocol::HostState::Failed);
    w.hosts.statuses.lock().unwrap().insert(plugin("a"), vec![failed.clone()]);
    // The crash is lost behind another plugin's change.
    tx.send(agentloft_protocol::HostChangedData { plugin: plugin("a"), host: failed }).unwrap();
    let ready = status(agentloft_protocol::HostState::Ready);
    tx.send(agentloft_protocol::HostChangedData { plugin: plugin("b"), host: ready }).unwrap();
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert!(
        !w.actions.infos().into_iter().find(|i| i.action == "hover").unwrap().targets[0].state.busy.unwrap_or(false)
    );
}

/// Row 24, the actions half: a lag over a whole crash and restart reads "ready" again, but of another run (its pid
/// and `since`): the state the old run set is cleared, as a crash seen would have.
#[tokio::test]
async fn a_lag_over_a_whole_restart_clears_the_old_runs_state() {
    let w = world();
    terminal(&w, &w.p);
    let (tx, rx) = tokio::sync::broadcast::channel(1);
    w.actions.follow_hosts(rx);
    let run = |since: &str, pid| agentloft_protocol::HostStatus {
        project: None,
        state: agentloft_protocol::HostState::Ready,
        pid: Some(pid),
        since: since.into(),
        restarts: 0,
        holds: vec![],
        last_exit: None,
    };
    let busy = |w: &World| {
        w.actions.infos().into_iter().find(|i| i.action == "hover").unwrap().targets[0].state.busy == Some(true)
    };
    let yield_all = || async {
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
    };
    tx.send(agentloft_protocol::HostChangedData { plugin: plugin("a"), host: run("2026-12-18T10:00:00Z", 10) })
        .unwrap();
    yield_all().await;
    update(&w, "hover", None, ActionState { busy: Some(true), ..Default::default() }).unwrap();
    assert!(busy(&w));
    // It crashed and came back while the follower lagged: all it reads is "ready", of a new run.
    w.hosts.statuses.lock().unwrap().insert(plugin("a"), vec![run("2026-12-18T10:05:00Z", 11)]);
    for _ in 0..3 {
        let other = run("2026-12-18T10:00:00Z", 99);
        tx.send(agentloft_protocol::HostChangedData { plugin: plugin("b"), host: other }).unwrap();
    }
    yield_all().await;
    assert!(!busy(&w), "the old run's state is cleared");
}

#[test]
fn a_project_backend_takes_only_its_own_state() {
    let w = world();
    let t1 = terminal(&w, &w.p);
    let mine = HostKey { plugin: plugin("a"), project: Some(w.p.clone()) };
    let set = |target: Option<ActionTarget>| HostActionsUpdateParams {
        action: "hover".into(),
        target,
        state: ActionState { badge: Some("1".into()), ..Default::default() },
        project: None,
    };
    w.actions.update(&mine, set(Some(ActionTarget::Terminal(t1)))).unwrap();
    let badge = || {
        let info = w.actions.infos().into_iter().find(|i| i.action == "hover").unwrap();
        info.targets.iter().find(|x| x.target == ActionTarget::Terminal(t1)).unwrap().state.badge.clone()
    };
    w.actions.ended(&HostKey { plugin: plugin("a"), project: Some(w.q.clone()) });
    assert_eq!(badge().as_deref(), Some("1"), "another project's backend set nothing here");
    w.actions.ended(&mine);
    assert_eq!(badge(), None);
    w.actions.update(&mine, set(None)).unwrap();
    assert_eq!(badge().as_deref(), Some("1"));
    w.actions.ended(&mine);
    assert_eq!(badge(), None, "its project-wide state too");
}
