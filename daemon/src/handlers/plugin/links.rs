//! `host.links.open`: a backend opens an address in the person's browser, on the client of the owner's act behind the
//! call (S78), never for a guest's; through the one limiter of links (`plugins::effects`: http(s) only, 3 per 10 s,
//! at once only after a gesture there). A click that another plugin handed on ([`handed`]) opens no link.

use std::sync::Arc;

use agentloft_protocol::{
    CallFrom, CallId, Effect, Empty, ErrorCode, FromPrincipal, HostLinksOpen, RevealTarget, Target, WireError, reason,
};

use super::files::{click_of, host_of};
use crate::access::{Identity, Resolved};
use crate::plugins::click::Click;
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
    target: RevealTarget,
) -> Result<Empty, HandlerError> {
    reveal_for(s, &caller.identity, caller.cause().as_ref(), caller.cause_call(), client, target)
}

/// [`reveal`], for the call `cause`. A click handed on brings the plugin's own view to the front, not a terminal.
pub(super) fn reveal_for(
    s: &State,
    who: &Identity,
    cause: Option<&CallFrom>,
    cause_call: Option<CallId>,
    client: u32,
    target: RevealTarget,
) -> Result<Empty, HandlerError> {
    let key = host_of(who).map_err(HandlerError)?;
    let effects = &s.plugins.effects;
    if matches!(target, RevealTarget::Placement(_))
        && let Some((client, act)) = handed(s, who, cause, cause_call, Some(client))
    {
        effects
            .send_handed(client, Effect::Reveal { target: target.clone() }, &key.plugin, &act)
            .map_err(HandlerError)?;
        to_the_top(s, cause, &target);
        return Ok(Empty {});
    }
    let client = cause_client(cause, client).map_err(HandlerError)?;
    let reveal = Effect::Reveal { target: target.clone() };
    if effects.send(ConnectionId(client), reveal, &key.plugin).map_err(HandlerError)? {
        to_the_top(s, cause, &target);
    }
    Ok(Empty {})
}

/// The person's click `cause` just brought a view to the front in their window. Where it is an overlay with others over it,
/// it comes to the top of its project's stack, whose top one is all a window shows. Only in the project the click was in:
/// another project's stack may be in sight in another window. Never without a click: a plugin's `raise` gives no keys.
pub(super) fn to_the_top(s: &State, cause: Option<&CallFrom>, target: &RevealTarget) {
    let RevealTarget::Placement(id) = target else { return };
    let Some(Resolved::View { project: Some(project), .. }) = s.model.resolve(&Target::View(*id)) else { return };
    if cause.and_then(|c| c.project.as_ref()) == Some(&project) {
        // A tab or a panel's view is not in the stack (`gone`): the window shows it by itself.
        let _ = s.plugins.views.raise(*id);
    }
}

/// The person's click that another plugin handed on to the call `cause` (ADR 0063), and its window: when the plugin names
/// no window, or that one. Whether it is still good is for the effects to say, which use it up.
pub(super) fn handed(
    s: &State,
    who: &Identity,
    cause: Option<&CallFrom>,
    cause_call: Option<CallId>,
    asked: Option<u32>,
) -> Option<(ConnectionId, Arc<Click>)> {
    let client = cause?.handed.filter(|c| asked.is_none_or(|a| a == *c))?;
    Some((ConnectionId(client), click_of(s, who, cause_call)?))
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
        CallFrom {
            principal,
            client,
            project: Some(ProjectId("p1".into())),
            chain: Vec::new(),
            guest: None,
            handed: None,
            agent: None,
        }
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
