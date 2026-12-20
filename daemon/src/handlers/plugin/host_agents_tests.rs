//! A backend's view of the agents: only where it is on, never a session, a guest's act seeing a guest's projection;
//! an open is refused for a guest's act and where the plugin is not on.

use agentloft_protocol::{CallFrom, CallId, ErrorCode, FromPrincipal, GuestAccess, PluginId, ProjectId, ProtocolRight};
use serde_json::json;

use crate::access::{Identity, Rights};
use crate::agents::AgentOrigin;
use crate::agents::start::tests::{ADAPTER, kept_row, kept_tab, rig};
use crate::handlers::plugin::files::tests::rig_full;
use crate::plugins::ports::HostKey;
use crate::ports::Projects;

fn guest_cause(project: &ProjectId) -> CallFrom {
    CallFrom {
        principal: FromPrincipal::Guest { access: GuestAccess::Read },
        client: Some(3),
        project: Some(project.clone()),
        chain: Vec::new(),
        guest: None,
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
