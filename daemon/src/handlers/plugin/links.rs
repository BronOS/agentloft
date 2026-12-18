//! `host.links.open`: a backend opens an address in the person's browser, on the client of the owner's act behind the
//! call (S78), never for a guest's; through the one limiter of links (`plugins::effects`: http(s) only, 3 per 10 s,
//! at once only after a gesture there).

use agentloft_protocol::{CallFrom, Effect, Empty, ErrorCode, FromPrincipal, HostLinksOpen, WireError, reason};

use super::files::host_of;
use crate::router::{ConnectionId, HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<HostLinksOpen>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let client = cause_client(caller.cause().as_ref(), p.client).map_err(HandlerError)?;
        s.plugins.effects.send(ConnectionId(client), Effect::Open { url: p.url }, &key.plugin).map_err(HandlerError)?;
        Ok(Empty {})
    });
}

/// Brings a terminal or a placement to the front in the owner's client behind the call, through the effects'
/// gesture rule (at once after a gesture there, else the one-click notice). Never for a guest's act (ADR 0031).
pub fn reveal(
    s: &State,
    caller: &crate::router::Caller,
    client: u32,
    target: agentloft_protocol::RevealTarget,
) -> Result<Empty, HandlerError> {
    let key = host_of(&caller.identity).map_err(HandlerError)?;
    let client = cause_client(caller.cause().as_ref(), client).map_err(HandlerError)?;
    s.plugins.effects.send(ConnectionId(client), Effect::Reveal { target }, &key.plugin).map_err(HandlerError)?;
    Ok(Empty {})
}

/// The client a link may open in: the one named, when it is the owner's client behind the call.
pub fn cause_client(cause: Option<&CallFrom>, asked: u32) -> Result<u32, WireError> {
    match cause {
        Some(CallFrom { principal: FromPrincipal::Owner, client: Some(c), .. }) if *c == asked => Ok(asked),
        Some(CallFrom { principal: FromPrincipal::Guest { .. }, .. }) => {
            Err(WireError::new(ErrorCode::Refused, "never for a guest").because(reason::NO_CLIENT))
        }
        _ => Err(WireError::new(ErrorCode::Refused, "the client of the owner's act behind this call")
            .because(reason::NO_CLIENT)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agentloft_protocol::{GuestAccess, ProjectId};

    fn from(principal: FromPrincipal, client: Option<u32>) -> CallFrom {
        CallFrom { principal, client, project: Some(ProjectId("p1".into())), chain: Vec::new(), guest: None }
    }

    #[test]
    fn a_link_opens_only_on_the_causing_owners_client() {
        assert_eq!(cause_client(Some(&from(FromPrincipal::Owner, Some(3))), 3).ok(), Some(3));
        let other = cause_client(Some(&from(FromPrincipal::Owner, Some(3))), 4).unwrap_err();
        assert_eq!((other.code, other.reason.as_deref()), (ErrorCode::Refused, Some("noClient")), "another client");
        let guest = from(FromPrincipal::Guest { access: GuestAccess::Read }, Some(3));
        assert_eq!(cause_client(Some(&guest), 3).unwrap_err().message, "never for a guest");
        assert!(cause_client(Some(&from(FromPrincipal::LocalShell, Some(3))), 3).is_err(), "a shell has no browser");
        assert!(cause_client(Some(&from(FromPrincipal::Owner, None)), 3).is_err(), "no client behind it");
        assert!(cause_client(None, 3).is_err(), "the plugin on its own");
    }
}
