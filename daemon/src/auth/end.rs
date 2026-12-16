//! The one revoke path (foundations §2, "Revoke"). Removing a guest or a device, revoking an invite and ending a
//! project's guests all come here. Under the store's write lock, the identities' connections are closed with 4403
//! first, so no frame of theirs can follow; then the records end and the change commits; then, with every lock
//! released, each closed connection is detached from its terminals (which frees any size it owned).

use std::sync::{Arc, OnceLock, Weak};

use agentloft_protocol::close;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use agentloft_protocol::InviteId;

use crate::ports::{AccessStore, DomainError, Ending, Revoke};
use crate::router::ConnectionId;
use crate::server::{Connections, Open};

pub struct Revoker {
    access: Arc<dyn AccessStore>,
    open: Arc<Open>,
    /// The state, set once it exists (it holds this revoker, so it cannot be passed in at construction).
    connections: OnceLock<Weak<dyn Connections + Send + Sync>>,
}

impl Revoker {
    pub fn new(access: Arc<dyn AccessStore>, open: Arc<Open>) -> Revoker {
        Revoker { access, open, connections: OnceLock::new() }
    }

    /// Where closed connections are detached. Call once, right after the state is built.
    pub fn wire(&self, connections: Weak<dyn Connections + Send + Sync>) {
        let _ = self.connections.set(connections);
    }
}

impl Revoke for Revoker {
    fn end(&self, what: Ending) -> Result<Vec<InviteId>, DomainError> {
        let mut closed: Vec<ConnectionId> = Vec::new();
        // Runs under the store's write lock: the open map's lock and each outbox's are below it in the lock order.
        let mut close_first = |who: &[crate::access::Identity]| {
            for identity in who {
                for (id, outbox) in self.open.of_identity(identity) {
                    outbox.close(CloseCode::from(close::ACCESS_REMOVED), "access removed");
                    closed.push(id);
                }
            }
        };
        let result = self.access.end(&what, &mut close_first);
        // Detach even when the commit failed: those connections are closed either way.
        if let Some(connections) = self.connections.get().and_then(Weak::upgrade) {
            for id in closed {
                connections.disconnected(id);
            }
        }
        result.map(|ended| ended.invites)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::Identity;
    use crate::outbox::{Limits, Outbox};
    use crate::ports::Time;
    use crate::ports::fake::MemModel;
    use agentloft_protocol::{DeviceId, ProjectId};
    use std::sync::Mutex;

    /// The model as an outbox's lookup.
    pub(crate) struct AsLookup(pub Arc<MemModel>);
    impl crate::access::Resolve for AsLookup {
        fn resolve(&self, target: &agentloft_protocol::Target) -> Option<crate::access::Resolved> {
            crate::ports::Model::resolve(&*self.0, target)
        }
    }
    impl crate::access::Lookup for AsLookup {
        fn grant(&self, who: &Identity) -> Option<crate::access::Grant> {
            crate::ports::Model::grant(&*self.0, who)
        }
    }

    #[derive(Default)]
    struct Recorded(Mutex<Vec<ConnectionId>>);

    impl Connections for Recorded {
        fn disconnected(&self, connection: ConnectionId) {
            self.0.lock().unwrap().push(connection);
        }
    }

    #[test]
    fn a_removed_guests_connections_are_closed_with_4403_then_detached() {
        let model = Arc::new(MemModel::new(Time(0)));
        model.seed_project("p1", "One", std::path::PathBuf::from("/nowhere"));
        let guest = model.seed_guest(&ProjectId("p1".into()), "Guest", crate::access::Scope::All, [7; 32]);
        let who = Identity::Guest { id: guest.clone() };
        let open = Arc::new(Open::default());
        let lookup: Arc<dyn crate::access::Lookup> = Arc::new(AsLookup(model.clone()));
        let outbox = Outbox::new(who.clone(), lookup.clone(), Limits::default());
        let owner = Identity::Owner { device: DeviceId::local() };
        let owners = Outbox::new(owner.clone(), lookup, Limits::default());
        open.insert_for_test(ConnectionId(1), who.clone(), outbox.clone());
        open.insert_for_test(ConnectionId(2), owner, owners.clone());

        let revoker = Revoker::new(model.clone(), open);
        let recorded = Arc::new(Recorded::default());
        let weak: Weak<dyn Connections + Send + Sync> = Arc::downgrade(&recorded) as _;
        revoker.wire(weak);
        revoker.end(Ending::Guest(guest)).unwrap();

        assert!(outbox.is_closed(), "the guest's connection is closed");
        assert!(!owners.is_closed(), "nobody else's");
        assert_eq!(*recorded.0.lock().unwrap(), vec![ConnectionId(1)]);
        assert!(crate::ports::Model::grant(&*model, &who).is_none(), "and the guest is nobody now");
    }
}
