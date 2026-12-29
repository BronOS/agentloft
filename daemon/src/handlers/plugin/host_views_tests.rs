//! A backend's views through the router: `watch` sends the instances first, then again after each change.

use std::sync::{Arc, Mutex};

use agentloft_protocol::{
    CallFrom, FromPrincipal, InstanceId, PlacementId, PluginId, PluginSource, ProjectId, SubId, ViewInstanceInfo,
};
use serde_json::{Value, json};

use crate::handlers::plugin::storage::tests::{Rig, rig_full, write_manifest};
use crate::plugins::registry::{Install, read_manifest};

type Asked = (PluginId, Option<String>, Option<ProjectId>);

/// Views whose instances a test sets, and that say what they were asked.
#[derive(Default)]
struct Watched {
    now: Mutex<Vec<ViewInstanceInfo>>,
    asked: Mutex<Vec<Asked>>,
    changes: Arc<tokio::sync::watch::Sender<u64>>,
}

impl Watched {
    fn set(&self, now: Vec<ViewInstanceInfo>) {
        *self.now.lock().unwrap() = now;
        self.changes.send_modify(|n| *n += 1);
    }
}

mod views {
    use std::collections::BTreeSet;

    use agentloft_protocol::*;

    use crate::plugins::fake::NotBuilt;
    use crate::plugins::ports::*;
    use crate::router::ConnectionId;

    impl Views for super::Watched {
        fn instances(
            &self,
            plugin: &PluginId,
            view: Option<&str>,
            project: Option<&ProjectId>,
        ) -> Vec<ViewInstanceInfo> {
            self.asked.lock().unwrap().push((plugin.clone(), view.map(String::from), project.cloned()));
            self.now.lock().unwrap().clone()
        }
        fn instance_changes(&self) -> tokio::sync::watch::Receiver<u64> {
            self.changes.subscribe()
        }
        fn shown_projects(&self) -> BTreeSet<ProjectId> {
            Views::shown_projects(&NotBuilt)
        }
        fn removed(&self, p: &PluginId) {
            Views::removed(&NotBuilt, p)
        }
        /// Every open places placement 9.
        fn open(&self, _: &HostKey, _: HostViewsOpenParams) -> Result<HostViewsOpenResult, WireError> {
            Ok(HostViewsOpenResult { placement: PlacementId(9), sub: SubId(1) })
        }
        fn close(&self, at: PlacementId, how: &str) -> Result<(), WireError> {
            Views::close(&NotBuilt, at, how)
        }
        fn raise(&self, at: PlacementId) -> Result<(), WireError> {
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

fn instance(n: u32, shown: bool) -> ViewInstanceInfo {
    let from = CallFrom {
        principal: FromPrincipal::Owner,
        client: Some(n),
        project: None,
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    };
    ViewInstanceInfo { placement: PlacementId(1), instance: InstanceId(n), view: "v".into(), from, shown }
}

/// A project plugin `dev.t.<id>` on in both projects.
fn install(r: &Rig, id: &str) -> tempfile::TempDir {
    let pkg = tempfile::tempdir().unwrap();
    let id = format!("dev.t.{id}");
    write_manifest(
        pkg.path(),
        &json!({ "api": 2, "id": id, "name": "T", "version": "1.0.0", "sdk": "^1.0", "scope": "project", "main": "main.ts" }),
    );
    let (m, hash) = read_manifest(pkg.path(), false).unwrap();
    let source = PluginSource::Linked { path: pkg.path().to_str().unwrap().into() };
    let install =
        Install { manifest: m, hash, source, package: None, enable_in: None, delete_old_data: false, open_types: true };
    r.plugins.install(install).unwrap();
    r.plugins.enable(&PluginId(id), None, true).unwrap();
    pkg
}

async fn wait_for(r: &Rig, sub: SubId, n: usize) -> Vec<Value> {
    for _ in 0..400 {
        let seen = r.hosts.signals(sub);
        if seen.len() >= n {
            return seen;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    r.hosts.signals(sub)
}

#[tokio::test]
async fn a_watch_sends_the_instances_then_each_change() {
    let views = Arc::new(Watched::default());
    views.set(vec![instance(1, false)]);
    let r = rig_full(&[], false, None, Some(views.clone()));
    let _pkg = install(&r, "w");
    let host = r.host("w", &r.p1);
    let sub = r.call(&host, "host.views.watch", json!({ "view": "v" })).await.unwrap();
    let sub = SubId(u32::try_from(sub["sub"].as_u64().unwrap()).unwrap());
    let seen = wait_for(&r, sub, 1).await;
    assert_eq!(seen[0], json!({ "snapshot": [serde_json::to_value(instance(1, false)).unwrap()] }));
    assert_eq!(
        views.asked.lock().unwrap()[0],
        (PluginId("dev.t.w".into()), Some("v".into()), Some(r.p1.clone())),
        "its own plugin's, of that view, in its own project"
    );
    // A tick that changes nothing sends nothing; a change sends the whole list again.
    views.set(vec![instance(1, false)]);
    for _ in 0..400 {
        if views.asked.lock().unwrap().len() >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(views.asked.lock().unwrap().len(), 2, "the watch looked again");
    views.set(vec![instance(1, true), instance(2, false)]);
    let seen = wait_for(&r, sub, 2).await;
    assert_eq!(seen.len(), 2, "{seen:?}");
    let want: Vec<Value> = [instance(1, true), instance(2, false)].map(|i| serde_json::to_value(i).unwrap()).into();
    assert_eq!(seen[1], json!({ "snapshot": want }));
}

// ---- focus on open ---------------------------------------------------------------------------------------------

/// The effects sent, in order.
#[derive(Default)]
struct Sent(Mutex<Vec<(u32, agentloft_protocol::Effect)>>);

impl crate::plugins::ports::Effects for Sent {
    fn send(
        &self,
        connection: crate::router::ConnectionId,
        effect: agentloft_protocol::Effect,
        _: &PluginId,
    ) -> Result<bool, agentloft_protocol::WireError> {
        self.0.lock().unwrap().push((connection.0, effect));
        Ok(true)
    }
}

/// §8: "it never focuses except in answer to a gesture": `focus: take` reveals the view in the client of the owner's
/// act behind the call, through the effects (which ask first when that act is older than 2 s); else it only opens.
#[tokio::test]
async fn an_open_without_a_gesture_does_not_focus() {
    use agentloft_protocol::{CallId, Effect, GuestAccess, RevealTarget};
    let sent = Arc::new(Sent::default());
    let (s2, v2) = (sent.clone(), Arc::new(Watched::default()));
    let r = crate::handlers::plugin::files::tests::rig_full(Default::default(), Default::default(), move |hub| {
        hub.effects = s2;
        hub.views = v2;
    });
    let from = |principal, client| CallFrom {
        principal,
        client: Some(client),
        project: Some(ProjectId("p1".into())),
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    };
    r.hosts.inner.pend(r.key(), CallId(5), from(FromPrincipal::Owner, 3));
    r.hosts.inner.pend(r.key(), CallId(6), from(FromPrincipal::Guest { access: GuestAccess::Write }, 4));
    let open = |focus: &str, client: Option<u32>| {
        let mut p = json!({ "view": "v", "host": "tab", "focus": focus });
        if let Some(c) = client {
            p["client"] = json!(c);
        }
        p
    };
    for (params, cause, why) in [
        (open("take", None), None, "on its own"),
        (open("take", None), Some(6), "a guest's act"),
        (open("mark", None), Some(5), "only marked"),
        (open("take", Some(4)), Some(5), "another client than the act's"),
    ] {
        let opened = r.call_for("host.views.open", params, cause).await.unwrap();
        assert_eq!(opened["placement"], 9, "{why}: it opens all the same");
        assert!(sent.0.lock().unwrap().is_empty(), "{why}: no focus");
    }
    r.call_for("host.views.open", open("take", Some(3)), Some(5)).await.unwrap();
    r.call_for("host.views.open", open("take", None), Some(5)).await.unwrap();
    let reveal = (3, Effect::Reveal { target: RevealTarget::Placement(PlacementId(9)) });
    assert_eq!(*sent.0.lock().unwrap(), vec![reveal.clone(), reveal]);
}

/// A click handed on by another plugin brings this plugin's own view to the front, by `focus: take` or by `reveal`, once and
/// in the window of the click; a terminal it never does.
#[tokio::test]
async fn a_handed_click_brings_its_own_view_to_the_front_once() {
    use agentloft_protocol::{CallId, ErrorCode, ProtocolRight};

    use crate::handlers::plugin::files::tests::{rig_full, rights};
    use crate::outbox::{Limits, Outbox};
    use crate::plugins::click::Click;
    use crate::plugins::ports::Hosts as _;
    use crate::ports::Time;
    use crate::ports::fake::{FixedClock, RecordingFanout};
    use crate::router::ConnectionId;

    let fanout = Arc::new(RecordingFanout::default());
    let clock = Arc::new(FixedClock(Mutex::new(Time(1_000_000))));
    let effects = Arc::new(crate::plugins::effects::Limiter::new(fanout.clone(), clock));
    let mut may = rights();
    may.protocol.extend([ProtocolRight::TerminalsRead, ProtocolRight::TerminalsOpen]);
    let r = rig_full(Default::default(), may, move |hub| {
        hub.effects = effects;
        hub.views = Arc::new(Watched::default());
    });
    let who = crate::state::owner();
    let window = Outbox::new(who.clone(), r.state.clone(), Limits::default());
    fanout.add_connection(ConnectionId(3), who, window.clone());
    let shown = || {
        let all = window.queued_text().into_iter().map(|t| serde_json::from_str::<Value>(&t).unwrap());
        all.filter(|m| m["topic"] == "client.effect").map(|m| m["data"].clone()).collect::<Vec<_>>()
    };
    let hand = |id: u32| {
        let from = CallFrom {
            principal: FromPrincipal::Plugin { plugin: PluginId("dev.example.inbox".into()) },
            client: None,
            project: Some(ProjectId("p1".into())),
            chain: Vec::new(),
            guest: None,
            handed: Some(3),
            agent: None,
        };
        let there = Arc::new(Click::new(Time(1_000_000))).hand_on(Time(1_000_000)).unwrap();
        there.arrived();
        r.hosts.inner.pend(r.key(), CallId(id), from);
        r.hosts.inner.clicks.lock().unwrap().insert(CallId(id), there);
    };
    let open = |focus: &str, client: Option<u32>| json!({"view": "v", "host": "tab", "focus": focus, "client": client});
    // As `host.views.reveal` does, past the router's check that the placement is the backend's own (this rig has none).
    let reveal = |client: u32, call: u32| {
        let cause = r.hosts.inner.pending(&r.key(), CallId(call));
        let target = agentloft_protocol::RevealTarget::Placement(PlacementId(9));
        let who = r.caller().identity;
        crate::handlers::plugin::links::reveal_for(&r.state, &who, cause.as_ref(), Some(CallId(call)), client, target)
            .map_err(|e| e.0)
    };

    hand(5);
    r.call_for("host.views.open", open("mark", None), Some(5)).await.unwrap();
    r.call_for("host.views.open", open("take", Some(4)), Some(5)).await.unwrap();
    let e = reveal(4, 5).unwrap_err();
    assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("noClient")), "another window");
    let t = r.state.records.create_terminal(crate::ports::NewTerminal::tab(
        &ProjectId("p1".into()),
        agentloft_protocol::Launch::Shell,
        None,
        &crate::access::Identity::LocalShell,
    ));
    let t = t.unwrap().record().unwrap().id.0;
    let e = r.call_for("host.terminals.reveal", json!({"terminal": t, "client": 3}), Some(5)).await.unwrap_err();
    assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("noClient")), "never a terminal");
    assert!(shown().is_empty());

    r.call_for("host.views.open", open("take", None), Some(5)).await.unwrap();
    let front = json!({"kind": "reveal", "target": {"placement": 9}});
    assert_eq!(shown().len(), 1);
    assert_eq!(
        (&shown()[0]["effect"], &shown()[0]["click"], &shown()[0]["handed"]),
        (&front, &json!(true), &json!(true))
    );
    // Used: it opens and stays where it is, with no notice that asks the person.
    r.call_for("host.views.open", open("take", None), Some(5)).await.unwrap();
    let e = reveal(3, 5).unwrap_err();
    assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("noClick")));
    assert_eq!(shown().len(), 1);

    hand(6);
    reveal(3, 6).unwrap();
    assert_eq!((shown().len(), &shown()[1]["effect"]), (2, &front));
}

/// A send default is checked when it is set: the plugin holds `agents.send`; a tab must be an agent tab in the view's
/// project; a new tab's agent must be offered there, its ids within bounds.
#[test]
fn a_send_default_names_only_what_its_plugin_may_send_to() {
    use agentloft_protocol::{ErrorCode, SendTo, TerminalId};

    use super::check_send_to;
    let p1 = ProjectId("p1".into());
    let agent_tab = |t: TerminalId| match t.0 {
        1 => Some(ProjectId("p1".into())),
        2 => Some(ProjectId("p2".into())),
        _ => None,
    };
    let offered = |a: &str| a == "qa";
    let listed = |_: &str, m: &str| m == "qa-model-b" || m == "default";
    let tab = |n| SendTo::terminal(TerminalId(n));
    let new = |a: &str, m: Option<&str>| SendTo::new_tab(a, m.map(String::from));
    let check = |to: &SendTo, may: bool| check_send_to(to, false, may, &p1, agent_tab, offered, listed);
    let typed = |to: SendTo, line: &str| SendTo { typed: Some(line.into()), ..to };
    let line = "These are my notes on the reply above; please address each one.";
    for ok in [
        tab(1),
        new("qa", None),
        new("qa", Some("qa-model-b")),
        new("qa", Some("default")),
        typed(tab(1), line),
        typed(new("qa", None), line),
        typed(tab(1), &"x".repeat(100)),
    ] {
        assert!(check(&ok, true).is_ok(), "{ok:?}");
    }
    let long = "q".repeat(129);
    let refused = [
        (tab(1), false, "agents.send"),
        (new("qa", None), false, "agents.send"),
        (tab(2), true, "not an agent tab"),
        (tab(3), true, "not an agent tab"),
        (new("other", None), true, "no adapter"),
        (new("", None), true, "1 to 128"),
        (new(&long, None), true, "1 to 128"),
        (new("qa", Some("")), true, "1 to 128"),
        (new("qa", Some(&long)), true, "1 to 128"),
        (new("qa", Some("qa-model-z")), true, "does not list the model"),
        (typed(tab(1), ""), true, "typed line is empty"),
        (typed(tab(1), "/compact"), true, "typed line starts with"),
        (typed(new("qa", None), "see @x"), true, "typed line holds an @"),
        (typed(tab(1), "two\nlines"), true, "typed line holds a control"),
        (typed(tab(1), &"x".repeat(201)), true, "typed line is over 200"),
        (typed(tab(1), &"x".repeat(101)), true, "line is over 100"),
        (typed(new("qa", None), &"é".repeat(101)), true, "line is over 100"),
    ];
    for (to, may, why) in refused {
        let e = check(&to, may).expect_err(why);
        assert_eq!(e.code, ErrorCode::BadParams, "{to:?}");
        assert!(e.message.contains(why), "{to:?}: {}", e.message);
    }

    // A view with `notes`: core sends, with a line of its own. A new tab needs no right then, another tab still does, and
    // no line is the view's, right or not.
    let notes = |to: &SendTo, may: bool| check_send_to(to, true, may, &p1, agent_tab, offered, listed);
    for (to, may) in [(new("qa", None), false), (new("qa", Some("qa-model-b")), false), (tab(1), true)] {
        assert!(notes(&to, may).is_ok(), "{to:?}");
    }
    for (to, may, why) in [
        (tab(1), false, "agents.send"),
        (typed(new("qa", None), line), false, "declares no line"),
        (typed(new("qa", None), line), true, "declares no line"),
        (typed(tab(1), line), true, "declares no line"),
        (new("other", None), false, "no adapter"),
        (new("qa", Some("qa-model-z")), false, "does not list the model"),
    ] {
        let e = notes(&to, may).expect_err(why);
        assert!(e.code == ErrorCode::BadParams && e.message.contains(why), "{to:?}: {}", e.message);
    }
}

/// Through the router, a send default is refused before the view opens: without the right, naming a tab that is no
/// agent's, or an agent nobody offers.
#[tokio::test]
async fn host_views_open_checks_the_send_default_first() {
    use agentloft_protocol::{ErrorCode, ProtocolRight};

    use crate::handlers::plugin::files::tests::{rig_with, rights};
    let open = |send_to: Value| json!({"view": "panel", "host": "tab", "sendTo": send_to});
    let plain = rig_with(Default::default(), rights());
    let e = plain.call("host.views.open", open(json!({"newTab": {"agent": "qa"}}))).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::BadParams);
    assert!(e.message.contains("agents.send"), "{}", e.message);

    let mut may = rights();
    may.protocol.insert(ProtocolRight::AgentsSend);
    let r = rig_with(Default::default(), may);
    for (to, why) in [(json!({"terminal": 99}), "not an agent tab"), (json!({"newTab": {"agent": "qa"}}), "no adapter")]
    {
        let e = r.call("host.views.open", open(to.clone())).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::BadParams, "{to}");
        assert!(e.message.contains(why), "{to}: {}", e.message);
    }
    // Without a default, nothing is checked here: the open goes on to the views (not built in this rig).
    let e = r.call("host.views.open", json!({"view": "panel", "host": "tab"})).await.unwrap_err();
    assert_ne!(e.code, ErrorCode::BadParams, "{e:?}");
}
