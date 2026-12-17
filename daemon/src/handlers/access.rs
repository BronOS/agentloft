//! `access.*`: invites, pairing links, and removing guests, devices and invites. A secret is minted here, travels
//! once in a link's fragment, and only its hash is kept (pairing secrets in memory, invites through the store). Every
//! change to who may connect is written to `access.log`; no line holds a secret or a link.

use std::collections::BTreeSet;
use std::sync::Arc;

use agentloft_protocol::{
    AccessApprove, AccessInvite, AccessInviteResult, AccessPairLink, AccessPairLinkResult, AccessRemoveDevice,
    AccessRemoveGuest, AccessRevokeInvite, AccessWindowTicket, DeviceId, Empty, InviteExpiry, ScopeKind,
};

use crate::access::{Identity, Scope};
use crate::auth::{Links, Secret};
use crate::ports::{Ending, NewInvite, Time};
use crate::router::{HandlerError, Router};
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

pub fn register(r: &mut Router<State>, links: Arc<Links>) {
    // A desktop window's ticket and the system dialog's approval: not built yet.
    r.add::<AccessWindowTicket>(|_, _, _| Err(HandlerError::failed("not built")));
    r.add::<AccessApprove>(|_, _, _| Err(HandlerError::failed("not built")));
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
    r.add::<AccessPairLink>(move |s, caller, _| {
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
