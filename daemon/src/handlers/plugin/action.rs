//! Pressing a plugin's action: an owner's client presses a button the daemon shows it; the press goes to the backend
//! with `From` (the person, this client) and counts as a gesture there.

use agentloft_protocol::{ActionPress, CallFrom, Empty, ErrorCode, FromPrincipal, WireError};
use futures_util::FutureExt;

use crate::access::Identity;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add_later::<ActionPress>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let principal = match &call.identity {
                Identity::Owner { .. } => FromPrincipal::Owner,
                Identity::LocalShell => FromPrincipal::LocalShell,
                _ => return Err(HandlerError(WireError::new(ErrorCode::Refused, "only the owner presses an action"))),
            };
            let from = CallFrom {
                principal,
                client: Some(call.connection.0),
                project: Some(p.project.clone()),
                chain: Vec::new(),
                guest: None,
                handed: None,
                agent: None,
            };
            let deadline =
                std::time::Instant::now() + call.deadline.saturating_duration_since(tokio::time::Instant::now());
            s.plugins.actions.press(call.connection, from, p, deadline).await.map_err(HandlerError)?;
            Ok(Empty {})
        }
        .boxed()
    });
}
