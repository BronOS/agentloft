//! A view's instances: one per client connection and placement, each with the nonce its frame's first message must
//! carry, whether it is shown there, whether that client marks it changed, and the hold that keeps the backend up.
//! A connection that attaches again gets a new instance (a new nonce): the old one ends.

use std::collections::BTreeMap;

use agentloft_protocol::{InstanceId, PlacementId};

use super::ports::HoldGuard;
use crate::router::ConnectionId;

#[cfg(test)]
mod tests;

/// One client's copy of a placement.
pub struct Instance {
    pub id: InstanceId,
    pub placement: PlacementId,
    pub connection: ConnectionId,
    pub nonce: String,
    pub shown: bool,
    pub dirty: bool,
    /// Keeps the backend from its idle stop while the instance lives; released when the instance is dropped.
    pub hold: Option<HoldGuard>,
    /// Its `From` (the person, the client): what its page's messages carry to the backend.
    pub from: Option<agentloft_protocol::CallFrom>,
    /// Whether its backend's current run knows it.
    pub link: Link,
}

/// An instance's `view.connect`: not told to the current run, on its way (the attempt's number), or answered.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Link {
    #[default]
    None,
    Connecting(u64),
    Connected,
}

/// Every instance, by id.
#[derive(Default)]
pub struct Instances {
    last: u32,
    live: BTreeMap<InstanceId, Instance>,
}

impl Instances {
    /// A new instance of `placement` for `connection`, and the one it replaces there. `None` when the ids ran out.
    pub fn attach(
        &mut self,
        connection: ConnectionId,
        placement: PlacementId,
        nonce: String,
    ) -> Option<(InstanceId, Option<Instance>)> {
        let id = InstanceId(self.last.checked_add(1)?);
        self.last = id.0;
        let old = self.find(connection, placement).and_then(|old| self.live.remove(&old));
        self.live.insert(
            id,
            Instance {
                id,
                placement,
                connection,
                nonce,
                shown: false,
                dirty: false,
                hold: None,
                from: None,
                link: Link::None,
            },
        );
        Some((id, old))
    }

    fn find(&self, connection: ConnectionId, placement: PlacementId) -> Option<InstanceId> {
        self.live.values().find(|i| i.connection == connection && i.placement == placement).map(|i| i.id)
    }

    /// The instance, when it is `connection`'s copy of `placement`: a client names only its own.
    pub fn mine(&mut self, connection: ConnectionId, placement: PlacementId, id: InstanceId) -> Option<&mut Instance> {
        self.live.get_mut(&id).filter(|i| i.connection == connection && i.placement == placement)
    }

    pub fn get(&self, id: InstanceId) -> Option<&Instance> {
        self.live.get(&id)
    }

    /// An instance by id alone: the daemon's own use, never a client's.
    pub fn by_id(&mut self, id: InstanceId) -> Option<&mut Instance> {
        self.live.get_mut(&id)
    }

    /// Every instance.
    pub fn of_all(&self) -> impl Iterator<Item = &Instance> {
        self.live.values()
    }

    /// Ends one of `connection`'s instances; `None` when it is not its own.
    pub fn detach(&mut self, connection: ConnectionId, placement: PlacementId, id: InstanceId) -> Option<Instance> {
        self.mine(connection, placement, id)?;
        self.live.remove(&id)
    }

    /// The connection closed: its instances end.
    pub fn closed_connection(&mut self, connection: ConnectionId) -> Vec<Instance> {
        self.end_where(|i| i.connection == connection)
    }

    /// The placement closed: every client's instance of it ends.
    pub fn closed_placement(&mut self, placement: PlacementId) -> Vec<Instance> {
        self.end_where(|i| i.placement == placement)
    }

    fn end_where(&mut self, ends: impl Fn(&Instance) -> bool) -> Vec<Instance> {
        let ids: Vec<InstanceId> = self.live.values().filter(|i| ends(i)).map(|i| i.id).collect();
        ids.iter().filter_map(|id| self.live.remove(id)).collect()
    }

    /// The instances of a placement, oldest first.
    pub fn of(&self, placement: PlacementId) -> impl Iterator<Item = &Instance> {
        self.live.values().filter(move |i| i.placement == placement)
    }

    /// The connections that mark a placement changed.
    pub fn dirty(&self, placement: PlacementId) -> Vec<ConnectionId> {
        self.of(placement).filter(|i| i.dirty).map(|i| i.connection).collect()
    }
}
