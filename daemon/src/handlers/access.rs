//! `access.*`: invites, pairing links, and removing guests, devices and invites. A secret is minted here, travels
//! once in a link's fragment, and only its hash is kept (pairing secrets in memory, invites through the store). Every
//! change to who may connect is written to `access.log`; no line holds a secret or a link.

use std::collections::BTreeSet;
use std::sync::Arc;

use agentloft_protocol::{
    AccessApprove, AccessApproveResult, AccessInvite, AccessInviteResult, AccessPairLink, AccessPairLinkResult,
    AccessRemoveDevice, AccessRemoveGuest, AccessRevokeInvite, AccessWindowTicket, AccessWindowTicketResult, Approve,
    DeviceId, Empty, InviteExpiry, Method, ScopeKind, Target,
};

use crate::access::{Identity, Resolve, Scope};
use crate::auth::{Links, Secret};
use crate::ports::{Ending, NewInvite, Time};
use crate::router::{Caller, HandlerError, Router};
use crate::state::State;

/// The longest guest name kept, in characters.
pub const MAX_NAME: usize = 64;

const HOUR_MS: i64 = 60 * 60 * 1000;

fn lifetime_ms(expires: InviteExpiry) -> i64 {
    match expires {
        InviteExpiry::Hour => HOUR_MS,
        InviteExpiry::Day => 24 * HOUR_MS,
        InviteExpiry::Week => 7 * 24 * HOUR_MS,
    }
}

fn mint() -> Result<Secret, HandlerError> {
    Secret::mint().map_err(|e| HandlerError::failed(e.to_string()))
}

fn origin(links: &Links) -> Result<String, HandlerError> {
    links.origin().ok_or_else(|| HandlerError::failed("the daemon is not listening yet"))
}

/// Only the local socket without a token (`aloft`, the desktop app's own connection) mints tickets and approvals:
/// a window's page, the token file over TCP and a paired browser are all refused, as the grant refuses.
fn local_shell<M: Method>(caller: &Caller) -> Result<(), HandlerError> {
    match caller.identity {
        Identity::LocalShell => Ok(()),
        _ => Err(HandlerError::refused::<M>()),
    }
}

/// A widening call from a window signed in by a ticket spends the approval the person gave for exactly `what`. A
/// missing, used, late or other-purpose approval gets the grant's refusal. Any other connection widens as before,
/// and its `approval` is ignored.
fn approved<M: Method>(
    links: &Links,
    s: &State,
    caller: &Caller,
    what: Approve,
    approval: Option<&str>,
) -> Result<(), HandlerError> {
    if !caller.is_by_ticket() {
        return Ok(());
    }
    if approval.is_some_and(|a| links.approvals.spend(what, a, s.clock.now().0)) {
        crate::audit::approval_spent(&caller.identity, M::NAME);
        Ok(())
    } else {
        // Audited by the router, as every refusal.
        Err(HandlerError::refused::<M>())
    }
}

pub fn register(r: &mut Router<State>, links: Arc<Links>) {
    let l = links.clone();
    r.add::<AccessWindowTicket>(move |s, caller, _| {
        local_shell::<AccessWindowTicket>(caller)?;
        let (secret, expires) = l.tickets.mint(s.clock.now().0).map_err(|e| HandlerError::failed(e.to_string()))?;
        crate::audit::window_ticket(&caller.identity);
        Ok(AccessWindowTicketResult { ticket: secret.text().to_string(), expires_at: Time(expires).rfc3339() })
    });
    let l = links.clone();
    r.add::<AccessApprove>(move |s, caller, p| {
        local_shell::<AccessApprove>(caller)?;
        // The method names no target, so the project an invite is approved for is looked up here: an unknown one is
        // refused, even for the local shell.
        if let Approve::Invite { project } = &p.what
            && s.resolve(&Target::Project(project.clone())).is_none()
        {
            return Err(HandlerError::refused::<AccessApprove>());
        }
        let (secret, expires) =
            l.approvals.mint(p.what.clone(), s.clock.now().0).map_err(|e| HandlerError::failed(e.to_string()))?;
        crate::audit::approved(&caller.identity, &p.what);
        Ok(AccessApproveResult { approval: secret.text().to_string(), expires_at: Time(expires).rfc3339() })
    });
    let l = links.clone();
    r.add::<AccessInvite>(move |s, caller, p| {
        let name = p.name.trim();
        if name.is_empty() || name.chars().count() > MAX_NAME {
            return Err(HandlerError::bad_params(format!("the name must be 1 to {MAX_NAME} characters")));
        }
        let scope = match p.scope {
            ScopeKind::All if p.tabs.is_empty() => Scope::All,
            ScopeKind::All => return Err(HandlerError::bad_params("tabs must be empty for scope all")),
            ScopeKind::Only if p.tabs.is_empty() => {
                return Err(HandlerError::bad_params("scope only needs at least one tab"));
            }
            ScopeKind::Only => Scope::Only(p.tabs.iter().copied().collect::<BTreeSet<_>>()),
        };
        let origin = origin(&l)?;
        // Spent last, once the call is known to be good: a bad name or scope does not use the person's approval up.
        let what = Approve::Invite { project: p.project.clone() };
        approved::<AccessInvite>(&l, s, caller, what, p.approval.as_deref())?;
        let secret = mint()?;
        let expires = s.clock.now().plus_ms(lifetime_ms(p.expires));
        let invite = s.access.create_invite(NewInvite {
            project: p.project.clone(),
            name: name.to_string(),
            scope,
            hash: secret.hash(),
            expires,
            by: caller.identity.clone(),
        })?;
        crate::audit::invited(&caller.identity, &invite.id, &invite.project, &invite.name);
        Ok(AccessInviteResult {
            invite: invite.id,
            link: format!("{origin}/join#{}", secret.text()),
            expires_at: invite.expires.rfc3339(),
        })
    });
    r.add::<AccessRevokeInvite>(|s, caller, p| {
        s.revoke.end(Ending::Invite(p.invite.clone()))?;
        crate::audit::ended(&caller.identity, &format!("invite {}", p.invite.0));
        Ok(Empty {})
    });
    r.add::<AccessRemoveGuest>(|s, caller, p| {
        s.revoke.end(Ending::Guest(p.guest.clone()))?;
        crate::audit::ended(&caller.identity, &format!("guest {}", p.guest.0));
        Ok(Empty {})
    });
    r.add::<AccessRemoveDevice>(|s, caller, p| {
        if p.device == DeviceId::local() {
            return Err(HandlerError::bad_params("this Mac cannot be removed"));
        }
        let ended = s.revoke.end(Ending::Device(p.device.clone()))?;
        crate::audit::ended(&caller.identity, &format!("device {}", p.device.0));
        // What went with it gets its own line each, as a removed guest or a revoked invite does.
        for who in &ended.identities {
            if let Identity::Guest { id } = who {
                crate::audit::ended(&caller.identity, &format!("guest {} (with device {})", id.0, p.device.0));
            }
        }
        for invite in &ended.invites {
            crate::audit::ended(&caller.identity, &format!("invite {} (with device {})", invite.0, p.device.0));
        }
        Ok(Empty {})
    });
    r.add::<AccessPairLink>(move |s, caller, p| {
        approved::<AccessPairLink>(&links, s, caller, Approve::Pair, p.approval.as_deref())?;
        let origin = origin(&links)?;
        let (secret, expires) =
            links.pairings.mint(s.clock.now().0, &caller.identity).map_err(|e| HandlerError::failed(e.to_string()))?;
        crate::audit::pair_link(&caller.identity);
        Ok(AccessPairLinkResult {
            link: format!("{origin}/open#{}", secret.text()),
            expires_at: Time(expires).rfc3339(),
        })
    });
}
