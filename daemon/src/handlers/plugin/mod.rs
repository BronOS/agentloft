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
    r.add::<M>(|_, _, _| Err(not_built::<M>()));
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every plugin method has a handler, and a stub never answers success: the owner, who passes every grant
    /// check of the owner's methods, gets `unavailable` from each.
    #[tokio::test]
    async fn a_stub_never_succeeds() {
        let mut r: Router<State> = Router::default();
        register(&mut r);
        let (s, _) = crate::state::fake_state(&["p1"], crate::terminal::fake::FakeScript::default());
        let c = crate::router::Caller::new(
            crate::state::owner(),
            crate::router::ConnectionId(1),
            crate::outbox::Outbox::new(crate::state::owner(), s.clone(), crate::outbox::Limits::default()),
        );
        for (name, params) in [
            ("plugin.list", serde_json::json!({})),
            ("plugin.staged", serde_json::json!({"stage": "s1"})),
            ("plugin.link", serde_json::json!({"path": "/x"})),
            ("plugin.index.list", serde_json::json!({})),
            ("command.list", serde_json::json!({})),
        ] {
            let err = r.dispatch(&s, &c, name, params).unwrap_err();
            assert_eq!(err.code, ErrorCode::Unavailable, "{name}");
            assert_eq!(err.reason.as_deref(), Some(reason::NOT_BUILT), "{name}");
        }
    }
}
