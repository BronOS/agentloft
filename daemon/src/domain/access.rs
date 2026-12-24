//! Access: owner devices, guests and their invites. Credentials are kept only as SHA-256 hashes, and looked up in
//! memory. An invite is redeemed by one conditional update, so two racing redeems make one guest. Ending a device or
//! a guest closes its connections first (the caller's closer), then commits the ending.

use std::collections::BTreeSet;

use agentloft_protocol::{DeviceId, GuestId, InviteId, ProjectId, TerminalId};
use rusqlite::{OptionalExtension, params};

use super::{Mem, SqlDomains, identity_json, name_ok, new_id, scope_name};
use crate::access::{Identity, Scope};
use crate::ports::{
    AccessStore, DeviceRecord, DomainError, Ended, Ending, GUESTS_END_WITH_THEIR_DEVICE, GuestRecord, InviteRecord,
    NewInvite, Redeem, Time,
};

/// A device's `last_seen` is written at most this often.
const LAST_SEEN_EVERY_MS: i64 = 60_000;

fn tabs_of(scope: &Scope) -> Vec<TerminalId> {
    match scope {
        Scope::All => Vec::new(),
        Scope::Only(ids) => ids.iter().copied().collect(),
    }
}

impl AccessStore for SqlDomains {
    fn device_by_hash(&self, hash: &[u8; 32]) -> Option<DeviceRecord> {
        let m = self.read();
        m.device_hashes.get(hash).and_then(|id| m.devices.get(id)).cloned()
    }

    fn guest_by_hash(&self, hash: &[u8; 32]) -> Option<GuestRecord> {
        let m = self.read();
        m.guest_hashes.get(hash).and_then(|id| m.guests.get(id)).cloned()
    }

    fn add_device(
        &self,
        name: &str,
        hash: [u8; 32],
        trusted: bool,
        announced: bool,
    ) -> Result<DeviceRecord, DomainError> {
        let name = name_ok(name)?;
        let now = self.now();
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            if m.device_hashes.contains_key(&hash) {
                return Err(DomainError::Invalid("this credential is in use".into()));
            }
            let record =
                DeviceRecord { id: DeviceId(new_id("d_")), name, trusted, created: now, last_seen: None, announced };
            self.store.transact(|tx| {
                tx.execute(
                    "INSERT INTO devices (id, name, token_hash, trusted, created_at, announced)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![record.id.0, record.name, &hash[..], trusted, now.0, announced],
                )?;
                Ok::<_, DomainError>(())
            })?;
            m.devices.insert(record.id.clone(), record.clone());
            m.device_hashes.insert(hash, record.id.clone());
            record
        };
        self.send_access();
        Ok(record)
    }

    fn seen_device(&self, device: &DeviceId) -> Result<(), DomainError> {
        let _emit = self.emitting();
        {
            let mut m = self.write();
            let d = m.devices.get_mut(device).ok_or(DomainError::NotFound)?;
            self.store.transact(|tx| {
                tx.execute("UPDATE devices SET announced = 0 WHERE id = ?1", params![device.0])?;
                Ok::<_, DomainError>(())
            })?;
            d.announced = false;
        }
        self.send_access();
        Ok(())
    }

    fn create_invite(&self, invite: NewInvite) -> Result<InviteRecord, DomainError> {
        let name = name_ok(&invite.name)?;
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            if m.project(&invite.project).is_none() {
                return Err(DomainError::NotFound);
            }
            // Checked under the write lock its removal takes: an invite never outlives the device that made it.
            if let Identity::Owner { device } = &invite.by
                && !m.devices.contains_key(device)
            {
                return Err(DomainError::Invalid("the device making this invite was removed".into()));
            }
            if let Scope::Only(ids) = &invite.scope
                && ids.iter().any(|id| m.terminal(*id).is_none_or(|t| t.project != invite.project))
            {
                return Err(DomainError::Invalid("a tab is not in the project".into()));
            }
            let record = InviteRecord {
                id: InviteId(new_id("i_")),
                project: invite.project,
                name,
                scope: invite.scope,
                expires: invite.expires,
                by: Some(invite.by),
            };
            let by = record.by.as_ref().map(identity_json);
            let tabs = serde_json::to_string(&tabs_of(&record.scope)).map_err(|e| DomainError::Store(e.to_string()))?;
            self.store.transact(|tx| {
                tx.execute(
                    "INSERT INTO invites (id, project_id, name, scope, tabs_json, token_hash, expires_at, created_by)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        record.id.0,
                        record.project.0,
                        record.name,
                        scope_name(&record.scope),
                        tabs,
                        &invite.hash[..],
                        record.expires.0,
                        by
                    ],
                )?;
                Ok::<_, DomainError>(())
            })?;
            let Mem { invites, invite_hashes, .. } = &mut *m;
            invite_hashes.retain(|_, id| invites.contains_key(id));
            invite_hashes.insert(invite.hash, record.id.clone());
            invites.insert(record.id.clone(), record.clone());
            record
        };
        self.send_access();
        Ok(record)
    }

    fn invite_open(&self, hash: &[u8; 32], now: Time) -> bool {
        let m = self.read();
        m.invite_hashes.get(hash).and_then(|id| m.invites.get(id)).is_some_and(|i| i.expires > now)
    }

    fn redeem_invite(&self, hash: &[u8; 32], now: Time, guest_hash: [u8; 32]) -> Result<GuestRecord, Redeem> {
        let _emit = self.emitting();
        let guest = {
            let mut m = self.write();
            if m.guest_hashes.contains_key(&guest_hash) {
                return Err(Redeem::Unknown);
            }
            let id = GuestId(new_id("g_"));
            let redeemed = self.store.transact(|tx| {
                // The one guard: an invite is taken once, while open and unexpired, however many race for it.
                let taken = tx
                    .query_row(
                        "UPDATE invites SET used_at = ?1
                         WHERE token_hash = ?2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?1
                         RETURNING id, project_id, name, scope, tabs_json",
                        params![now.0, &hash[..]],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                ProjectId(r.get(1)?),
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, String>(4)?,
                            ))
                        },
                    )
                    .optional()?;
                // Not taken, or the project is being removed: nothing is committed (an error rolls back).
                let Some((invite, project, name, scope, tabs)) = taken else { return Err(DomainError::NotFound) };
                if m.project(&project).is_none() {
                    return Err(DomainError::NotFound);
                }
                // The guest was made by whoever made the invite.
                let by = m.invites.get(&InviteId(invite.clone())).and_then(|i| i.by.clone());
                // Tabs closed since the invite was made are dropped.
                let scope = if scope == "all" {
                    Scope::All
                } else {
                    let ids: BTreeSet<TerminalId> = serde_json::from_str(&tabs).unwrap_or_default();
                    Scope::Only(
                        ids.into_iter().filter(|t| m.terminal(*t).is_some_and(|r| r.project == project)).collect(),
                    )
                };
                tx.execute(
                    "INSERT INTO guests (id, project_id, name, scope, token_hash, invite_id, created_at, created_by)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        id.0,
                        project.0,
                        name,
                        scope_name(&scope),
                        &guest_hash[..],
                        invite,
                        now.0,
                        by.as_ref().map(identity_json)
                    ],
                )?;
                for t in tabs_of(&scope) {
                    tx.execute("INSERT INTO guest_tabs (guest_id, terminal_id) VALUES (?1, ?2)", params![id.0, t.0])?;
                }
                let guest = GuestRecord { id: id.clone(), project, name, scope, since: now, by };
                Ok::<_, DomainError>((InviteId(invite), guest))
            });
            let (invite, guest) = match redeemed {
                Ok(found) => found,
                Err(DomainError::NotFound) => return Err(Redeem::Unknown),
                Err(e) => {
                    eprintln!("domain: redeem failed: {e:?}");
                    return Err(Redeem::Unknown);
                }
            };
            m.invites.remove(&invite);
            m.guests.insert(guest.id.clone(), guest.clone());
            m.guest_hashes.insert(guest_hash, guest.id.clone());
            guest
        };
        self.send_access();
        Ok(guest)
    }

    fn end(&self, what: &Ending, close_first: &mut dyn FnMut(&[Identity])) -> Result<Ended, DomainError> {
        let now = self.now();
        let _emit = self.emitting();
        let ended = {
            let mut m = self.write();
            let ids: Vec<Identity> = match what {
                Ending::Guest(id) => {
                    m.guests.get(id).ok_or(DomainError::NotFound)?;
                    vec![Identity::Guest { id: id.clone() }]
                }
                Ending::Device(id) => {
                    m.devices.get(id).ok_or(DomainError::NotFound)?;
                    if id == &DeviceId::local() {
                        return Err(DomainError::Invalid("this Mac cannot be removed".into()));
                    }
                    let device = Identity::Owner { device: id.clone() };
                    let mut ids = vec![device.clone()];
                    if GUESTS_END_WITH_THEIR_DEVICE {
                        let made = m.guests.values().filter(|g| g.by.as_ref() == Some(&device));
                        ids.extend(made.map(|g| Identity::Guest { id: g.id.clone() }));
                    }
                    ids
                }
                Ending::Invite(id) => {
                    m.invites.get(id).ok_or(DomainError::NotFound)?;
                    Vec::new()
                }
                Ending::ProjectGuests(p) => m
                    .guests
                    .values()
                    .filter(|g| &g.project == p)
                    .map(|g| Identity::Guest { id: g.id.clone() })
                    .collect(),
            };
            // A removed device's pending invites are revoked with it.
            let pending_of_device: Vec<InviteId> = match what {
                Ending::Device(id) => {
                    let device = Some(Identity::Owner { device: id.clone() });
                    m.invites.values().filter(|i| i.by == device).map(|i| i.id.clone()).collect()
                }
                _ => Vec::new(),
            };
            // Out first: a closed connection sends nothing more, and a request in flight waits on this lock, then
            // finds no grant.
            close_first(&ids);
            self.store.transact(|tx| {
                for who in &ids {
                    match who {
                        Identity::Guest { id } => {
                            tx.execute("UPDATE guests SET ended_at = ?1 WHERE id = ?2", params![now.0, id.0])?;
                        }
                        Identity::Owner { device } => {
                            tx.execute("UPDATE devices SET ended_at = ?1 WHERE id = ?2", params![now.0, device.0])?;
                        }
                        Identity::LocalShell
                        | Identity::Agent { .. }
                        | Identity::Plugin { .. }
                        | Identity::PluginChild { .. } => {}
                    }
                }
                match what {
                    Ending::Invite(id) => {
                        tx.execute("UPDATE invites SET revoked_at = ?1 WHERE id = ?2", params![now.0, id.0])?;
                    }
                    Ending::ProjectGuests(p) => {
                        tx.execute(
                            "UPDATE invites SET revoked_at = ?1 WHERE project_id = ?2 AND used_at IS NULL AND revoked_at IS NULL",
                            params![now.0, p.0],
                        )?;
                    }
                    Ending::Device(_) => {
                        for invite in &pending_of_device {
                            tx.execute("UPDATE invites SET revoked_at = ?1 WHERE id = ?2", params![now.0, invite.0])?;
                        }
                    }
                    Ending::Guest(_) => {}
                }
                Ok::<_, DomainError>(())
            })?;
            match what {
                Ending::Invite(id) => {
                    m.invites.remove(id);
                }
                Ending::ProjectGuests(p) => m.invites.retain(|_, i| &i.project != p),
                Ending::Device(_) => m.invites.retain(|id, _| !pending_of_device.contains(id)),
                Ending::Guest(_) => {}
            }
            for who in &ids {
                match who {
                    Identity::Guest { id } => {
                        m.guests.remove(id);
                        m.guest_hashes.retain(|_, g| g != id);
                    }
                    Identity::Owner { device } => {
                        m.devices.remove(device);
                        m.device_hashes.retain(|_, d| d != device);
                    }
                    Identity::LocalShell
                    | Identity::Agent { .. }
                    | Identity::Plugin { .. }
                    | Identity::PluginChild { .. } => {}
                }
                m.online.remove(who);
            }
            Ended { identities: ids, invites: pending_of_device }
        };
        self.send_access();
        Ok(ended)
    }

    fn presence(&self, who: &Identity, online: bool, now: Time) {
        let _emit = self.emitting();
        let flipped = {
            let mut m = self.write();
            let known = match who {
                Identity::Owner { device } => m.devices.contains_key(device),
                Identity::Guest { id } => m.guests.contains_key(id),
                Identity::LocalShell
                | Identity::Agent { .. }
                | Identity::Plugin { .. }
                | Identity::PluginChild { .. } => false,
            };
            if !known {
                return;
            }
            if let Identity::Owner { device } = who
                && let Some(d) = m.devices.get(device)
                && d.last_seen.is_none_or(|t| now.0 - t.0 >= LAST_SEEN_EVERY_MS)
            {
                let written = self.store.transact(|tx| {
                    tx.execute("UPDATE devices SET last_seen = ?1 WHERE id = ?2", params![now.0, device.0])?;
                    Ok::<_, DomainError>(())
                });
                match written {
                    Ok(()) => {
                        if let Some(d) = m.devices.get_mut(device) {
                            d.last_seen = Some(now);
                        }
                    }
                    Err(e) => eprintln!("domain: last_seen of {}: {e:?}", device.0),
                }
            }
            if online { m.online.insert(who.clone()) } else { m.online.remove(who) }
        };
        if flipped {
            self.send_access();
        }
    }
}

/// The guest a redeem made, for tests: its scope as stored.
#[cfg(test)]
fn stored_tabs(d: &SqlDomains, guest: &GuestId) -> BTreeSet<u32> {
    d.store()
        .read(|c| {
            let mut stmt = c.prepare("SELECT terminal_id FROM guest_tabs WHERE guest_id = ?1")?;
            stmt.query_map([&guest.0], |r| r.get(0))?.collect()
        })
        .unwrap()
}

#[cfg(test)]
mod tests;
