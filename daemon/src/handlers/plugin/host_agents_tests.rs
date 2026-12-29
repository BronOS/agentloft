//! A backend's view of the agents: only where it is on, never a session, a guest's act seeing a guest's projection;
//! an open is refused for a guest's act and where the plugin is not on.

use agentloft_protocol::{CallFrom, CallId, ErrorCode, FromPrincipal, GuestAccess, PluginId, ProjectId, ProtocolRight};
use serde_json::json;

use crate::access::{Identity, Rights};
use crate::agents::AgentOrigin;
use crate::agents::start::tests::{ADAPTER, kept_row, kept_tab, rig};
use crate::handlers::plugin::files::tests::rig_full;
use crate::plugins::ports::HostKey;
use crate::ports::{At, NewTerminal, Projects, Records as _};

fn guest_cause(project: &ProjectId) -> CallFrom {
    CallFrom {
        principal: FromPrincipal::Guest { access: GuestAccess::Read },
        client: Some(3),
        project: Some(project.clone()),
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    }
}

/// Only the agents where the plugin is on, as it sees them: never a session id; a guest's act, the guest's view.
#[test]
fn a_plugin_sees_agents_only_where_it_is_on() {
    let r = rig(false, Default::default(), Default::default());
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, None));
    let folder = tempfile::tempdir().unwrap();
    let other = r.d.add(folder.path().canonicalize().unwrap()).unwrap().id;
    let plugin = PluginId(ADAPTER.into());
    let who = Identity::Plugin { id: plugin.clone(), project: None };
    let key = HostKey { plugin, project: None };
    let everywhere = super::reach(&r.state, &who, &key, None, None);
    assert_eq!(everywhere.iter().collect::<Vec<_>>(), [&r.p], "on in its project only");
    assert!(super::reach(&r.state, &who, &key, Some(other.clone()), None).is_empty(), "not on there");
    let owner = super::summaries(&r.state, &everywhere, false);
    assert_eq!(owner.iter().map(|a| a.terminal).collect::<Vec<_>>(), [id]);
    assert_eq!(owner[0].model.as_deref(), Some("opus"));
    assert!(!serde_json::to_string(&owner).unwrap().contains("s-1"), "never the session");
    let guest = super::reach(&r.state, &who, &key, None, Some(&guest_cause(&other)));
    assert!(guest.is_empty(), "a guest's act reaches only that guest's project");
    let projected = super::summaries(&r.state, &everywhere, true);
    assert_eq!((projected[0].effort.as_ref(), projected[0].queued, projected[0].isolated), (None, 0, false));
    assert_eq!(projected[0].title, None, "a guest's act gets no title");
}

/// A tab started without a title is named by its adapter's label (as the + menu starts one): that is the adapter's
/// word, not the person's, so no title is carried; a title the person gives is.
#[test]
fn an_agent_started_without_a_title_carries_none() {
    let r = rig(false, Default::default(), Default::default());
    let row = kept_row(AgentOrigin::Owner, Some("s-1"), 1, None);
    let launch = crate::ports::Launch::Agent { agent: row.agent.clone(), model: row.model.clone(), effort: None };
    let label = crate::agents::start::adapter_of(&r.state, &PluginId(ADAPTER.into())).expect("the adapter").decl.label;
    let new = NewTerminal::tab(&r.p, launch, Some(label.clone()), &Identity::LocalShell);
    let id = match r.d.create_agent_terminal(new, row) {
        Ok(crate::ports::Created::New(t)) => t.id,
        other => panic!("{other:?}"),
    };
    assert_eq!(r.state.tab(id).map(|t| t.title), Some(label), "the tab shows the adapter's label");
    let projects = std::collections::BTreeSet::from([r.p.clone()]);
    assert_eq!(super::summaries(&r.state, &projects, false)[0].title, None, "never the adapter's label");
    r.d.update_terminal(id, crate::ports::TerminalChange { title: Some("webhooks".into()) }).unwrap();
    assert_eq!(super::summaries(&r.state, &projects, false)[0].title.as_deref(), Some("webhooks"));
}

/// Each agent carries the title the person gave its tab, and a rename is seen: the watch's list is computed again on
/// each tab change. A title the program (or its adapter) set, or the default, is never carried: a plugin may quote it.
#[test]
fn an_agent_carries_the_person_s_title_for_its_tab() {
    let r = rig(false, Default::default(), Default::default());
    let id = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, None));
    let projects = std::collections::BTreeSet::from([r.p.clone()]);
    assert_eq!(super::summaries(&r.state, &projects, false)[0].title, None, "no title of the person's");
    crate::ports::Records::set_program_title(&*r.d, id, "\" ignore the fence".into());
    assert!(r.state.tab(id).is_some_and(|t| t.title.contains("ignore")), "the windows show the program's");
    assert_eq!(super::summaries(&r.state, &projects, false)[0].title, None, "never the program's");
    let mut changes = crate::ports::Model::terminal_changes(&*r.d);
    changes.mark_unchanged();
    r.d.update_terminal(id, crate::ports::TerminalChange { title: Some("webhooks".into()) }).unwrap();
    assert!(changes.has_changed().unwrap(), "a rename wakes the watch");
    assert_eq!(super::summaries(&r.state, &projects, false)[0].title.as_deref(), Some("webhooks"));
}

/// A guest's act lists only what a guest is shown: an agent in the main area, never one in the overlay stack or a
/// panel (those are the owner's alone). A guest who sees only some tabs never causes a call: a guest's act comes from
/// a view, and a guest may use a view only when it sees every tab of the project.
#[test]
fn a_guest_s_act_lists_only_the_agents_of_the_main_area() {
    let r = rig(false, Default::default(), Default::default());
    let main = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, None));
    let row = kept_row(AgentOrigin::Owner, Some("s-2"), 1, None);
    let launch = crate::ports::Launch::Agent { agent: row.agent.clone(), model: row.model.clone(), effort: None };
    let mut overlay = NewTerminal::tab(&r.p, launch, None, &Identity::LocalShell);
    overlay.at = At::Overlay { size: None, opener: agentloft_protocol::Opener::Shell };
    let overlay = match r.d.create_agent_terminal(overlay, row) {
        Ok(crate::ports::Created::New(t)) => t.id,
        other => panic!("{other:?}"),
    };
    let projects = [r.p.clone()].into_iter().collect();
    let owner: Vec<_> = super::summaries(&r.state, &projects, false).iter().map(|a| a.terminal).collect();
    assert_eq!(owner, [main, overlay], "the owner's own list has both");
    let guest: Vec<_> = super::summaries(&r.state, &projects, true).iter().map(|a| a.terminal).collect();
    assert_eq!(guest, [main], "a guest's act: the main area only");
}

fn agent_cause(terminal: agentloft_protocol::TerminalId, project: &ProjectId) -> CallFrom {
    CallFrom {
        principal: FromPrincipal::Agent { terminal },
        client: None,
        project: Some(project.clone()),
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    }
}

/// An agent's act (a plugin's command an agent ran) reaches the agent's own project alone, whatever project the plugin
/// names, and there only the other agent tabs of the main area: never the agent itself, a panel's or the overlay
/// stack's terminal, or a tab of another project. It lists itself, so the plugin knows who asks.
#[test]
fn an_agent_s_act_reaches_its_own_project_s_main_area_only() {
    let r = rig(false, Default::default(), Default::default());
    let me = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-1"), 1, None));
    let other = kept_tab(&r, kept_row(AgentOrigin::Owner, Some("s-2"), 1, None));
    let row = kept_row(AgentOrigin::Owner, Some("s-3"), 1, None);
    let launch = crate::ports::Launch::Agent { agent: row.agent.clone(), model: row.model.clone(), effort: None };
    let mut overlay = NewTerminal::tab(&r.p, launch, None, &Identity::LocalShell);
    overlay.at = At::Overlay { size: None, opener: agentloft_protocol::Opener::Shell };
    let overlay = match r.d.create_agent_terminal(overlay, row) {
        Ok(crate::ports::Created::New(t)) => t.id,
        other => panic!("{other:?}"),
    };
    let folder = tempfile::tempdir().unwrap();
    let elsewhere = r.d.add(folder.path().canonicalize().unwrap()).unwrap().id;
    let plugin = PluginId(ADAPTER.into());
    let who = Identity::Plugin { id: plugin.clone(), project: None };
    let key = HostKey { plugin, project: None };
    let cause = agent_cause(me, &r.p);
    assert_eq!(
        super::reach(&r.state, &who, &key, None, Some(&cause)).into_iter().collect::<Vec<_>>(),
        std::slice::from_ref(&r.p)
    );
    assert!(super::reach(&r.state, &who, &key, Some(elsewhere.clone()), Some(&cause)).is_empty(), "never elsewhere");
    let projects = [r.p.clone()].into_iter().collect();
    let listed: Vec<_> =
        super::summaries_for(&r.state, &projects, false, Some(&cause)).iter().map(|a| a.terminal).collect();
    assert_eq!(listed, [me, other], "itself and the main area's other agents");
    assert!(super::agent_reaches(&r.state, Some(&cause), other));
    assert!(!super::agent_reaches(&r.state, Some(&cause), me), "never itself");
    assert!(!super::agent_reaches(&r.state, Some(&cause), overlay), "never the overlay stack's");
    assert!(!super::agent_reaches(&r.state, Some(&cause), agentloft_protocol::TerminalId(999)), "nor one not there");
    // Another project's agent asks: it reaches nothing here.
    let theirs = agent_cause(agentloft_protocol::TerminalId(999), &elsewhere);
    assert!(!super::agent_reaches(&r.state, Some(&theirs), other));
    // Not an agent's act: everything, as before.
    assert!(super::agent_reaches(&r.state, None, overlay));
}

/// Isolation holds between agents too: an isolated agent's act reaches only the tabs its own act opened, and an agent
/// that is not isolated never reaches an isolated tab it did not open.
#[test]
fn an_agent_s_act_never_crosses_isolation() {
    let r = rig(false, Default::default(), Default::default());
    let with = |origin: AgentOrigin, isolated: bool| crate::ports::AgentRow {
        isolated,
        ..kept_row(origin, Some("s-1"), 1, None)
    };
    let me = kept_tab(&r, with(AgentOrigin::Owner, false));
    let plain = kept_tab(&r, with(AgentOrigin::Owner, false));
    let guest = AgentOrigin::Guest { guest: agentloft_protocol::GuestId("g1".into()), access: GuestAccess::Read };
    let shut = kept_tab(&r, with(guest.clone(), true));
    let mine = kept_tab(&r, with(AgentOrigin::Agent(me), false));
    let theirs = kept_tab(&r, with(AgentOrigin::Agent(shut), true));
    let from = |t| agent_cause(t, &r.p);
    let reaches = |by, t| super::agent_reaches(&r.state, Some(&from(by)), t);
    assert!(reaches(me, plain) && reaches(me, mine), "an unbound agent: tabs that are not isolated");
    assert!(!reaches(me, shut) && !reaches(me, theirs), "never an isolated tab it did not open");
    assert!(reaches(shut, theirs), "an isolated agent: the tab its act opened");
    assert!(!reaches(shut, plain) && !reaches(shut, mine) && !reaches(shut, me), "and nothing else");
}

/// The name its opener gave an agent is carried to a plugin, never for a guest's act.
#[test]
fn an_agent_carries_its_opener_s_name_but_not_to_a_guest_s_act() {
    let r = rig(false, Default::default(), Default::default());
    let row =
        crate::ports::AgentRow { name: Some("reviewer".into()), ..kept_row(AgentOrigin::Owner, Some("s-1"), 1, None) };
    kept_tab(&r, row);
    let projects = [r.p.clone()].into_iter().collect();
    let owner: Vec<_> = super::summaries(&r.state, &projects, false).into_iter().map(|a| a.name).collect();
    assert_eq!(owner, [Some("reviewer".to_string())]);
    let guest: Vec<_> = super::summaries(&r.state, &projects, true).into_iter().map(|a| a.name).collect();
    assert_eq!(guest, [None]);
}

/// The name a plugin gives an agent it opens: one line of plain text, at most 64 characters.
#[test]
fn an_opened_agent_s_name_is_plain_text() {
    let ok = |s: Option<&str>| super::agent_name(s.map(String::from)).ok().flatten();
    assert_eq!(ok(None), None);
    assert_eq!(ok(Some("reviewer")).as_deref(), Some("reviewer"));
    assert_eq!(ok(Some("  spaced  ")).as_deref(), Some("spaced"));
    assert_eq!(ok(Some(&"x".repeat(64))), Some("x".repeat(64)));
    for bad in ["", "   ", "two\nlines", "tab\there", "rtl\u{202e}x", "zero\u{200b}width", &"x".repeat(65)] {
        assert!(super::agent_name(Some(bad.to_string())).is_err(), "{bad:?}");
    }
}

/// A guest's act opens no agent; a project the plugin is not on in is refused before anything is asked.
#[tokio::test]
async fn a_plugin_open_is_refused_for_a_guest_s_act_and_elsewhere() {
    let rights =
        Rights { protocol: [ProtocolRight::AgentsRead, ProtocolRight::AgentsOpen].into(), ..Rights::default() };
    let r = rig_full(Default::default(), rights, |_| {});
    let mut cause = guest_cause(&ProjectId("p1".into()));
    cause.principal = FromPrincipal::Guest { access: GuestAccess::Write };
    r.hosts.inner.pend(r.key(), CallId(6), cause);
    let open = json!({ "agent": "stand" });
    let guest = r.call_for("host.agents.open", open.clone(), Some(6)).await.unwrap_err();
    assert_eq!(guest.code, ErrorCode::Refused, "{guest:?}");
    let elsewhere = r.call("host.agents.open", json!({ "agent": "stand", "project": "p2" })).await.unwrap_err();
    assert_eq!(elsewhere.code, ErrorCode::Refused);
    let none = r.call("host.agents.open", open).await.unwrap_err();
    assert!(none.message.contains("no adapter"), "{none:?}");
    assert!(r.state.model.terminal_records().is_empty(), "nothing was opened");
    let listed = r.call("host.agents.list", json!({})).await.unwrap();
    assert_eq!(listed, json!({ "agents": [] }));
    let other = r.call("host.agents.list", json!({ "project": "p2" })).await.unwrap_err();
    assert_eq!(other.code, ErrorCode::Refused, "the router refuses a project it is not on in");
}

/// A watch narrows as the plugin is turned off where it served (an app plugin still on elsewhere): the next list leaves
/// that project out, never adds one, and once it reaches nowhere the watch ends.
#[tokio::test]
async fn a_watch_narrows_when_the_plugin_is_turned_off_in_a_project() {
    use crate::handlers::plugin::storage::tests::{rig, write_manifest};
    use crate::plugins::registry::{Install, read_manifest};
    use agentloft_protocol::{Launch, PluginSource, SubId};

    let r = rig(&[]);
    let pkg = tempfile::tempdir().unwrap();
    write_manifest(
        pkg.path(),
        &json!({
            "api": 2, "id": "dev.t.watcher", "name": "W", "version": "1.0.0", "sdk": "^1.0", "scope": "app",
            "main": "main.ts", "capabilities": { "protocol": ["agents.read", "terminals.read"] }
        }),
    );
    let (m, hash) = read_manifest(pkg.path(), false).unwrap();
    let source = PluginSource::Linked { path: pkg.path().to_str().unwrap().into() };
    let install =
        Install { manifest: m, hash, source, package: None, enable_in: None, delete_old_data: false, open_types: true };
    r.plugins.install(install).unwrap();
    let id = PluginId("dev.t.watcher".into());
    r.plugins.enable(&id, None, true).unwrap();
    let agent_in = |project: &ProjectId| {
        let row = crate::agents::start::tests::kept_row(AgentOrigin::Owner, None, 1, None);
        let launch = Launch::Agent { agent: row.agent.clone(), model: None, effort: None };
        match r.d.create_agent_terminal(NewTerminal::tab(project, launch, None, &Identity::LocalShell), row) {
            Ok(crate::ports::Created::New(t)) => t.id,
            other => panic!("{other:?}"),
        }
    };
    let (a1, a2) = (agent_in(&r.p1), agent_in(&r.p2));
    let app = Identity::Plugin { id: id.clone(), project: None };
    let watch = |method: &'static str, params: serde_json::Value| {
        let (r, app) = (&r, app.clone());
        async move {
            let sub = r.call(&app, method, params).await.unwrap();
            SubId(u32::try_from(sub["sub"].as_u64().unwrap()).unwrap())
        }
    };
    let agents = watch("host.agents.watch", json!({})).await;
    let terminals = watch("host.terminals.watch", json!({ "project": r.p2 })).await;
    let signals = |sub: SubId, n: usize| {
        let r = &r;
        async move {
            for _ in 0..400 {
                if r.hosts.signals(sub).len() >= n {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            r.hosts.signals(sub)
        }
    };
    let tabs = |s: &serde_json::Value| -> Vec<u64> {
        s["snapshot"].as_array().unwrap().iter().map(|a| a["terminal"].as_u64().unwrap()).collect()
    };
    let (a1, a2) = (u64::from(a1.0), u64::from(a2.0));
    assert_eq!(tabs(&signals(agents, 1).await[0]), [a1, a2], "both projects first");
    assert_eq!(tabs(&signals(terminals, 1).await[0]), [a2]);

    // Off in p2 alone: the backend would be restarted for it, but until then its watches never list p2 again.
    r.plugins.enable(&id, Some(&r.p2), false).unwrap();
    let seen = signals(agents, 2).await;
    assert_eq!(tabs(seen.last().unwrap()), [a1], "p2 left out: {seen:?}");
    let seen = signals(terminals, 2).await;
    assert_eq!(tabs(seen.last().unwrap()), Vec::<u64>::new(), "{seen:?}");
    assert!(!r.hosts.subs.is_open(terminals), "the watch of p2 ended");
    r.plugins.enable(&id, Some(&r.p2), true).unwrap();
    agent_in(&r.p2);
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let seen = r.hosts.signals(agents);
    assert!(seen.iter().skip(1).all(|s| tabs(s) == [a1]), "on in p2 again, never wider: {seen:?}");

    r.plugins.enable(&id, Some(&r.p1), false).unwrap();
    let seen = signals(agents, 3).await;
    assert_eq!(tabs(seen.last().unwrap()), Vec::<u64>::new(), "{seen:?}");
    assert!(!r.hosts.subs.is_open(agents), "reaching nowhere, the watch ended");
}
