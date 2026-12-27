//! `access.*`: invites, pairing links, and removing guests, devices and invites. A secret is minted here, travels
//! once in a link's fragment, and only its hash is kept (pairing secrets in memory, invites through the store). Every
//! change to who may connect is written to `access.log`; no line holds a secret or a link.

use std::collections::BTreeSet;
use std::sync::Arc;

use agentloft_protocol::{
    AccessApprove, AccessApproveResult, AccessDeviceSeen, AccessInvite, AccessInviteResult, AccessPairLink,
    AccessPairLinkResult, AccessRemoveDevice, AccessRemoveGuest, AccessRevokeInvite, AccessWindowTicket,
    AccessWindowTicketResult, Approve, DeviceId, Empty, InviteExpiry, Method, ProjectId, ScopeKind, Target, TerminalId,
};

use crate::access::{Identity, Resolve, Resolved, Scope};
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

/// A guest's scope from a call's kind and tabs. An invite and its approval refuse the same bad ones.
fn scope_of(kind: ScopeKind, tabs: &[TerminalId]) -> Result<Scope, HandlerError> {
    match kind {
        ScopeKind::All if tabs.is_empty() => Ok(Scope::All),
        ScopeKind::All => Err(HandlerError::bad_params("tabs must be empty for scope all")),
        ScopeKind::Only if tabs.is_empty() => Err(HandlerError::bad_params("scope only needs at least one tab")),
        ScopeKind::Only => Ok(Scope::Only(tabs.iter().copied().collect::<BTreeSet<_>>())),
    }
}

/// What a person approves for an invite, with its tabs sorted and each once: an approval and the call it is for are
/// compared whole, so the order or a repeat of a tab changes nothing.
fn invite_approval(project: &ProjectId, scope: ScopeKind, tabs: &[TerminalId], expires: InviteExpiry) -> Approve {
    let tabs = tabs.iter().copied().collect::<BTreeSet<_>>().into_iter().collect();
    Approve::Invite { project: project.clone(), scope, tabs, expires }
}

fn mint() -> Result<Secret, HandlerError> {
    Secret::mint().map_err(|e| HandlerError::failed(e.to_string()))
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
pub(super) fn approved<M: Method>(
    links: &Links,
    s: &State,
    caller: &Caller,
    what: Approve,
    approval: Option<&str>,
) -> Result<(), HandlerError> {
    approved_as::<M>(links, s, &caller.identity, caller.is_by_ticket(), what, approval)
}

/// [`approved`], for a deferred call: who calls, and whether by a window ticket.
pub(super) fn approved_as<M: Method>(
    links: &Links,
    s: &State,
    who: &Identity,
    by_ticket: bool,
    what: Approve,
    approval: Option<&str>,
) -> Result<(), HandlerError> {
    if !by_ticket {
        return Ok(());
    }
    if approval.is_some_and(|a| links.approvals.spend(what, a, s.clock.now().0)) {
        crate::audit::approval_spent(who, M::NAME);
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
        // The method names no target, so what an invite is approved for is looked up here: an unknown project, or a
        // tab that is not one of its own, is refused, even for the local shell.
        let what = match p.what {
            Approve::Pair => Approve::Pair,
            Approve::Invite { project, scope, tabs, expires } => {
                scope_of(scope, &tabs)?;
                let known = s.resolve(&Target::Project(project.clone())).is_some();
                let its_own = |t: &TerminalId| {
                    matches!(s.resolve(&Target::Terminal(*t)), Some(Resolved::Terminal { project: of, .. }) if of == project)
                };
                if !known || !tabs.iter().all(its_own) {
                    return Err(HandlerError::refused::<AccessApprove>());
                }
                invite_approval(&project, scope, &tabs, expires)
            }
            // What a plugin approval names must exist now; the method it is spent on compares the rest.
            Approve::Install { stage, manifest_hash, old_data, enable_in, open_types } => {
                if enable_in.as_ref().is_some_and(|p| s.resolve(&Target::Project(p.clone())).is_none()) {
                    return Err(HandlerError::refused::<AccessApprove>());
                }
                Approve::Install { stage, manifest_hash, old_data, enable_in, open_types }
            }
            Approve::SettingsGrant { plugin, project, key, value } => {
                let known = s.resolve(&Target::Plugin(plugin.clone())).is_some()
                    && project.as_ref().is_none_or(|p| s.resolve(&Target::Project(p.clone())).is_some());
                if !known {
                    return Err(HandlerError::refused::<AccessApprove>());
                }
                Approve::SettingsGrant { plugin, project, key, value }
            }
            Approve::Folder { project, folder, change } => {
                if s.resolve(&Target::Project(project.clone())).is_none() {
                    return Err(HandlerError::refused::<AccessApprove>());
                }
                Approve::Folder { project, folder, change }
            }
            // Compared in the form they are kept in; settings that could not be saved are not approved.
            Approve::Network { was, settings } => {
                let checked = crate::network::check(&settings, None)
                    .map_err(|p| HandlerError::bad_params(p[0].message.clone()))?;
                Approve::Network { was, settings: checked.settings }
            }
            Approve::Visibility { plugin, project } => {
                let known = s.resolve(&Target::Plugin(plugin.clone())).is_some()
                    && s.resolve(&Target::Project(project.clone())).is_some();
                if !known {
                    return Err(HandlerError::refused::<AccessApprove>());
                }
                Approve::Visibility { plugin, project }
            }
        };
        let (secret, expires) =
            l.approvals.mint(what.clone(), s.clock.now().0).map_err(|e| HandlerError::failed(e.to_string()))?;
        crate::audit::approved(&caller.identity, &what);
        Ok(AccessApproveResult { approval: secret.text().to_string(), expires_at: Time(expires).rfc3339() })
    });
    let l = links.clone();
    r.add::<AccessInvite>(move |s, caller, p| {
        let name = p.name.trim();
        if name.is_empty() || name.chars().count() > MAX_NAME {
            return Err(HandlerError::bad_params(format!("the name must be 1 to {MAX_NAME} characters")));
        }
        let scope = scope_of(p.scope, &p.tabs)?;
        let origin = l.start().ok_or_else(|| HandlerError::failed("the daemon is not listening yet"))?;
        // Spent last, once the call is known to be good: a bad name or scope does not use the person's approval up.
        let what = invite_approval(&p.project, p.scope, &p.tabs, p.expires);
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
    r.add::<AccessDeviceSeen>(|s, caller, p| {
        // A client let in by somebody else would silence its own announcement.
        if matches!(&caller.identity, Identity::Owner { device } if *device == p.device) {
            return Err(HandlerError::refused::<AccessDeviceSeen>());
        }
        s.access.seen_device(&p.device)?;
        Ok(Empty {})
    });
    r.add::<AccessPairLink>(move |s, caller, p| {
        approved::<AccessPairLink>(&links, s, caller, Approve::Pair, p.approval.as_deref())?;
        let client = p.client == Some(true);
        let start = if client { links.start() } else { links.origin() };
        let start = start.ok_or_else(|| HandlerError::failed("the daemon is not listening yet"))?;
        let (secret, expires) = links
            .pairings
            .mint(s.clock.now().0, &caller.identity, client)
            .map_err(|e| HandlerError::failed(e.to_string()))?;
        crate::audit::pair_link(&caller.identity);
        let link = format!("{start}/open#{}", secret.text());
        let qr = client.then(|| crate::network::qr(&link)).flatten();
        Ok(AccessPairLinkResult { link, qr, expires_at: Time(expires).rfc3339() })
    });
}
