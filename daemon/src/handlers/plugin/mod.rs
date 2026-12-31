//! The plugin methods, one file per area; [`register`] adds every area's.

use agentloft_protocol::{ErrorCode, Method, WireError, reason};

use std::sync::Arc;

use crate::auth::Links;
use crate::router::{HandlerError, Router};
use crate::state::State;

pub mod action;
pub mod blobs;
pub mod commands;
pub mod files;
pub mod host_actions;
pub mod host_agents;
pub mod host_core;
pub mod host_rooms;
pub mod host_terminals;
pub mod host_views;
pub mod hosts;
pub mod links;
pub mod manage;
pub mod net;
pub mod notify;
pub mod oauth;
pub mod pictures;
pub mod processes;
pub mod projects;
pub mod secrets;
pub mod services;
pub mod settings;
pub mod storage;
pub mod timers;
pub mod transfers;
pub mod view;

/// Every area's methods, for tests: the desktop approvals in a `Links` of their own.
#[cfg(test)]
pub fn register(r: &mut Router<State>) {
    register_with(r, Arc::new(Links::on(crate::DEFAULT_PORT)));
}

/// Every area's methods; `links` holds the desktop approvals a widening call spends.
pub fn register_with(r: &mut Router<State>, links: Arc<Links>) {
    host_core::register(r);
    host_agents::register(r);
    host_rooms::register(r);
    hosts::register(r);
    commands::register(r);
    services::register(r);
    processes::register(r);
    timers::register(r);
    projects::register(r);
    manage::register(r, links.clone());
    storage::register(r);
    settings::register(r, links);
    secrets::register(r);
    notify::register(r);
    transfers::register(r);
    files::register(r);
    net::register(r);
    oauth::register(r);
    blobs::register(r);
    pictures::register(r);
    view::register(r);
    action::register(r);
    host_views::register(r);
    host_actions::register(r);
    host_terminals::register(r);
    links::register(r);
}

/// The answer of a method whose area is not built yet: `unavailable`, reason `notBuilt`. Never a success.
pub fn not_built<M: Method>() -> HandlerError {
    HandlerError(
        WireError::new(ErrorCode::Unavailable, format!("{} is not built yet", M::NAME)).because(reason::NOT_BUILT),
    )
}

/// Registers `M` as not built yet: past the grant check, answered by [`not_built`].
pub fn stub<M: Method + 'static>(r: &mut Router<State>) {
    #[cfg(test)]
    tests::STUBS.lock().expect("stubs").insert(M::NAME);
    r.add::<M>(|_, _, _| Err(not_built::<M>()));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The methods [`stub`] registered, by any test's router.
    pub(super) static STUBS: std::sync::Mutex<std::collections::BTreeSet<&'static str>> =
        std::sync::Mutex::new(std::collections::BTreeSet::new());

    /// The methods agents add: each must be a stub until it is built, and in both tests below.
    fn agent_methods() -> Vec<&'static str> {
        agentloft_protocol::all_methods()
            .into_iter()
            .map(|m| m.name)
            .filter(|n| n.starts_with("agents.") || n.starts_with("agent.") || n.starts_with("host.agents."))
            .collect()
    }

    /// A router with every handler, a backend `a` with every right in `p1`, and a terminal there for an agent.
    struct Rig {
        r: Router<State>,
        f: crate::state::Fake,
        agent: crate::access::Identity,
    }

    async fn rig() -> Rig {
        use agentloft_protocol::{PluginScope, ProtocolRight};
        let r = crate::router();
        let rights = crate::access::Rights {
            protocol: [
                ProtocolRight::Notify,
                ProtocolRight::TerminalsOpen,
                ProtocolRight::TerminalsRead,
                ProtocolRight::LinksOpen,
                ProtocolRight::TransfersOffer,
                ProtocolRight::AgentsRead,
                ProtocolRight::AgentsOpen,
                ProtocolRight::AgentsSend,
            ]
            .into(),
            run: true,
            files_read: true,
            files_write: true,
            net_public: true,
            net_server: true,
            oauth: true,
        };
        let record = crate::plugins::record::test_record("a", PluginScope::App, &["p1"], rights);
        let hosts = std::sync::Arc::new(crate::plugins::fake::RecordingHosts::default());
        let f = crate::state::fake_with_plugins(&["p1"], vec![record], hosts);
        let owner = caller(&f.state, crate::state::owner());
        let open = serde_json::json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        let opened = r.dispatch(&f.state, &owner, "terminal.open", open).expect("a tab");
        let terminal = agentloft_protocol::TerminalId(opened["terminal"].as_u64().expect("its id") as u32);
        Rig { r, f, agent: crate::access::Identity::Agent { terminal } }
    }

    fn caller(s: &std::sync::Arc<State>, who: crate::access::Identity) -> crate::router::Caller {
        let outbox = crate::outbox::Outbox::new(who.clone(), s.clone(), crate::outbox::Limits::default());
        crate::router::Caller::new(who, crate::router::ConnectionId(1), outbox)
    }

    /// Who passes a method's grant check: an agent for its hook, a backend with every right for a host method, the
    /// owner for the rest.
    fn who_calls(rig: &Rig, name: &str) -> crate::access::Identity {
        if name == "agent.hook" {
            rig.agent.clone()
        } else if name.starts_with("host.") {
            crate::state::plugin("a", None)
        } else {
            crate::state::owner()
        }
    }

    /// Params a method's handler reads: the plugin examples for host methods, the router's samples for the rest.
    fn params(name: &str, terminal: agentloft_protocol::TerminalId) -> serde_json::Value {
        let mut p = agentloft_protocol::plugin::examples::example_params(name)
            .or_else(|| core_params(name))
            .unwrap_or_else(|| panic!("no params for {name}"));
        if let Some(t) = p.get_mut("terminal") {
            *t = serde_json::json!(terminal.0);
        }
        p
    }

    /// Params for the core methods agents add.
    fn core_params(name: &str) -> Option<serde_json::Value> {
        use serde_json::json;
        Some(match name {
            "agents.check" | "agents.notNow" => json!({}),
            "agents.install" => json!({"project": "p1", "agents": ["claude"], "cols": 80, "rows": 24}),
            "agents.sendText" | "agents.itemText" => json!({"placement": 1}),
            "agents.send" => json!({"terminal": 1, "text": "x"}),
            "agents.cancel" => json!({"send": "s1"}),
            "agents.clear" | "agents.queue" => json!({"terminal": 1}),
            "agent.hook" => json!({"event": "Stop"}),
            _ => return None,
        })
    }

    /// Every stub, called by a caller that passes its grant check, answers `unavailable`/`notBuilt`, never success.
    #[tokio::test]
    async fn a_stub_never_succeeds() {
        let rig = rig().await;
        let crate::access::Identity::Agent { terminal } = rig.agent else { unreachable!() };
        let stubs = STUBS.lock().expect("stubs").clone();
        let registered: Vec<_> = agentloft_protocol::all_methods().into_iter().map(|m| m.name).collect();
        for name in &stubs {
            assert!(registered.contains(name), "{name} is a protocol method");
            let c = caller(&rig.f.state, who_calls(&rig, name));
            let err = rig.r.dispatch(&rig.f.state, &c, name, params(name, terminal)).unwrap_err();
            assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Unavailable, Some(reason::NOT_BUILT)), "{name}");
        }
    }

    /// An area whose port is not built answers `notBuilt` too: the owner, past every grant check, gets
    /// `unavailable` from the registry's methods; and every method agents add, called by whoever passes its check.
    #[tokio::test]
    async fn a_method_over_a_port_not_built_never_succeeds() {
        let mut r: Router<State> = Router::default();
        register(&mut r);
        let (s, _) = crate::state::fake_state(&["p1"], crate::terminal::fake::FakeScript::default());
        let c = caller(&s, crate::state::owner());
        for (name, params) in
            [("plugin.list", serde_json::json!({})), ("plugin.staged", serde_json::json!({"stage": "s1"}))]
        {
            let err = r.dispatch(&s, &c, name, params).unwrap_err();
            assert_eq!(err.code, ErrorCode::Unavailable, "{name}");
            assert_eq!(err.reason.as_deref(), Some(reason::NOT_BUILT), "{name}");
        }
        let rig = rig().await;
        let crate::access::Identity::Agent { terminal } = rig.agent else { unreachable!() };
        let stubs = STUBS.lock().expect("stubs").clone();
        for name in agent_methods().into_iter().filter(|n| stubs.contains(n)) {
            let c = caller(&rig.f.state, who_calls(&rig, name));
            let err = rig.r.dispatch(&rig.f.state, &c, name, params(name, terminal)).unwrap_err();
            assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Unavailable, Some(reason::NOT_BUILT)), "{name}");
        }
    }

    /// Every method agents add is in both tests above: each has params here or in the plugin examples, and a caller
    /// that passes its grant check. A new name without them fails here, built or still a stub.
    #[tokio::test]
    async fn every_agent_method_is_in_a_stub_test() {
        let rig = rig().await;
        let names = agent_methods();
        assert!(names.len() >= 15, "the agent methods are found by name");
        for name in names {
            let has_params = agentloft_protocol::plugin::examples::example_params(name).or_else(|| core_params(name));
            assert!(has_params.is_some() || name == "agents.list", "{name} has no params in the stub tests");
            let c = caller(&rig.f.state, who_calls(&rig, name));
            let params = has_params.unwrap_or_else(|| serde_json::json!({}));
            if let Err(e) = rig.r.dispatch(&rig.f.state, &c, name, params) {
                assert_ne!(e.code, ErrorCode::Refused, "{name}: the stub tests' caller is refused: {e:?}");
                assert_ne!(e.code, ErrorCode::BadParams, "{name}: the stub tests' params do not parse: {e:?}");
            }
        }
    }
}
