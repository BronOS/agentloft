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
pub mod host_core;
pub mod host_terminals;
pub mod host_views;
pub mod hosts;
pub mod links;
pub mod manage;
pub mod net;
pub mod notify;
pub mod oauth;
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

    /// Every stub, called by a caller that passes its grant check (the owner for an owner's method, a backend with
    /// every right on for a host method), answers `unavailable`/`notBuilt`, never success.
    #[tokio::test]
    async fn a_stub_never_succeeds() {
        use agentloft_protocol::{PluginScope, ProtocolRight};
        let mut r: Router<State> = Router::default();
        register(&mut r);
        let rights = crate::access::Rights {
            protocol: [
                ProtocolRight::Notify,
                ProtocolRight::TerminalsOpen,
                ProtocolRight::TerminalsRead,
                ProtocolRight::LinksOpen,
                ProtocolRight::TransfersOffer,
            ]
            .into(),
            run: true,
            files_read: true,
            files_write: true,
            net_public: true,
            oauth: true,
        };
        let record = crate::plugins::record::test_record("a", PluginScope::App, &["p1"], rights);
        let hosts = std::sync::Arc::new(crate::plugins::fake::RecordingHosts::default());
        let f = crate::state::fake_with_plugins(&["p1"], vec![record], hosts);
        let caller = |who: crate::access::Identity| {
            let outbox = crate::outbox::Outbox::new(who.clone(), f.state.clone(), crate::outbox::Limits::default());
            crate::router::Caller::new(who, crate::router::ConnectionId(1), outbox)
        };
        let (owner, backend) = (caller(crate::state::owner()), caller(crate::state::plugin("a", None)));
        let stubs = STUBS.lock().expect("stubs").clone();
        let registered: Vec<_> = agentloft_protocol::all_methods().into_iter().map(|m| m.name).collect();
        for name in &stubs {
            assert!(registered.contains(name), "{name} is a protocol method");
            let c = if name.starts_with("host.") { &backend } else { &owner };
            let params = agentloft_protocol::plugin::examples::example_params(name).expect("an example");
            let err = r.dispatch(&f.state, c, name, params).unwrap_err();
            assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Unavailable, Some(reason::NOT_BUILT)), "{name}");
        }
    }

    /// An area whose port is not built answers `notBuilt` too: the owner, past every grant check, gets
    /// `unavailable` from the registry's methods.
    #[tokio::test]
    async fn a_method_over_a_port_not_built_never_succeeds() {
        let mut r: Router<State> = Router::default();
        register(&mut r);
        let (s, _) = crate::state::fake_state(&["p1"], crate::terminal::fake::FakeScript::default());
        let c = crate::router::Caller::new(
            crate::state::owner(),
            crate::router::ConnectionId(1),
            crate::outbox::Outbox::new(crate::state::owner(), s.clone(), crate::outbox::Limits::default()),
        );
        for (name, params) in
            [("plugin.list", serde_json::json!({})), ("plugin.staged", serde_json::json!({"stage": "s1"}))]
        {
            let err = r.dispatch(&s, &c, name, params).unwrap_err();
            assert_eq!(err.code, ErrorCode::Unavailable, "{name}");
            assert_eq!(err.reason.as_deref(), Some(reason::NOT_BUILT), "{name}");
        }
    }
}
