//! View tickets: the capability in a view's URL (`/v/<ticket>/…`) for one plugin's package files and blobs, minted
//! per (owner device or guest, plugin). Not a sign-in secret: it reaches one plugin's pages, never the socket. Never
//! logged. It dies with its holder, on disable and uninstall, and when a guest's closure shrinks (`forget`).

use std::collections::HashMap;
use std::sync::Mutex;

use agentloft_protocol::PluginId;

use crate::access::Identity;

/// The tickets alive, both ways.
#[derive(Default)]
pub struct Tickets {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    by_ticket: HashMap<String, (Identity, PluginId)>,
    by_holder: HashMap<(Identity, PluginId), String>,
}

impl Tickets {
    /// The holder's ticket for a plugin: the same one while it lives, else a new one (128 random bits, hex).
    pub fn mint(&self, holder: &Identity, plugin: &PluginId) -> String {
        let mut t = self.inner.lock().expect("tickets lock");
        let key = (holder.clone(), plugin.clone());
        if let Some(ticket) = t.by_holder.get(&key) {
            return ticket.clone();
        }
        let ticket = format!("{:032x}", rand::random::<u128>());
        t.by_ticket.insert(ticket.clone(), key.clone());
        t.by_holder.insert(key, ticket.clone());
        ticket
    }

    /// Who holds a ticket and for which plugin; `None` for an unknown or dead one.
    pub fn holder(&self, ticket: &str) -> Option<(Identity, PluginId)> {
        self.inner.lock().expect("tickets lock").by_ticket.get(ticket).cloned()
    }

    /// Every ticket's holder and plugin.
    pub fn holders(&self) -> Vec<(Identity, PluginId)> {
        self.inner.lock().expect("tickets lock").by_holder.keys().cloned().collect()
    }

    /// The tickets that match `dead` die.
    pub fn forget(&self, dead: impl Fn(&Identity, &PluginId) -> bool) {
        let mut t = self.inner.lock().expect("tickets lock");
        t.by_holder.retain(|(who, plugin), _| !dead(who, plugin));
        let Inner { by_ticket, by_holder } = &mut *t;
        by_ticket.retain(|_, key| by_holder.contains_key(key));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agentloft_protocol::{DeviceId, GuestId};

    #[test]
    fn a_ticket_is_one_holders_for_one_plugin_until_it_dies() {
        let t = Tickets::default();
        let owner = Identity::Owner { device: DeviceId("d1".into()) };
        let guest = Identity::Guest { id: GuestId("g1".into()) };
        let (a, b) = (PluginId("a".into()), PluginId("b".into()));
        let mine = t.mint(&owner, &a);
        assert_eq!(t.mint(&owner, &a), mine, "the same while it lives");
        assert_ne!(t.mint(&owner, &b), mine, "one per plugin");
        assert_ne!(t.mint(&guest, &a), mine, "one per holder");
        assert_eq!(t.holder(&mine), Some((owner.clone(), a.clone())));
        t.forget(|who, _| who == &owner);
        assert_eq!(t.holder(&mine), None);
        assert!(t.holder(&t.mint(&guest, &a)).is_some(), "another holder's stays");
        assert_ne!(t.mint(&owner, &a), mine, "a new one after it died");
    }
}
