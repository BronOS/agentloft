use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use agentloft_protocol::{InstanceId, PlacementId};

use super::Instances;
use crate::plugins::ports::HoldGuard;
use crate::router::ConnectionId;

const ONE: ConnectionId = ConnectionId(1);
const TWO: ConnectionId = ConnectionId(2);
const P: PlacementId = PlacementId(5);

fn attach(all: &mut Instances, c: ConnectionId, p: PlacementId) -> InstanceId {
    all.attach(c, p, format!("nonce-{}-{}", c.0, p.0)).expect("an id").0
}

#[test]
fn one_instance_per_connection() {
    let released = Arc::new(AtomicU32::new(0));
    let hold = || {
        let r = released.clone();
        Some(HoldGuard::new(move || {
            r.fetch_add(1, Ordering::SeqCst);
        }))
    };
    let mut all = Instances::default();
    let a = attach(&mut all, ONE, P);
    all.mine(ONE, P, a).unwrap().hold = hold();
    let b = attach(&mut all, TWO, P);
    all.mine(TWO, P, b).unwrap().hold = hold();
    assert_ne!(a, b, "a second window gets its own");
    assert_eq!(all.of(P).count(), 2);

    // Attaching again replaces this connection's copy only.
    let (c, old) = all.attach(ONE, P, "fresh".into()).unwrap();
    assert_eq!(old.as_ref().map(|i| i.id), Some(a));
    drop(old);
    assert_eq!(released.load(Ordering::SeqCst), 1, "the replaced instance's hold is released");
    assert!(all.get(a).is_none());
    assert_eq!(all.get(c).map(|i| i.nonce.as_str()), Some("fresh"));

    // A disconnect ends its instances and their holds.
    let ended = all.closed_connection(TWO);
    assert_eq!(ended.iter().map(|i| i.id).collect::<Vec<_>>(), vec![b]);
    drop(ended);
    assert_eq!(released.load(Ordering::SeqCst), 2);
    assert_eq!(all.of(P).map(|i| i.id).collect::<Vec<_>>(), vec![c]);
}

#[test]
fn a_client_names_only_its_own_instance() {
    let mut all = Instances::default();
    let a = attach(&mut all, ONE, P);
    assert!(all.mine(TWO, P, a).is_none());
    assert!(all.mine(ONE, PlacementId(6), a).is_none());
    assert!(all.detach(TWO, P, a).is_none());
    assert!(all.get(a).is_some(), "another connection's detach changes nothing");
    assert_eq!(all.detach(ONE, P, a).map(|i| i.id), Some(a));
    assert!(all.detach(ONE, P, a).is_none());
}

#[test]
fn dirty_is_per_client_and_ends_with_the_placement() {
    let mut all = Instances::default();
    let a = attach(&mut all, ONE, P);
    let _b = attach(&mut all, TWO, P);
    let other = attach(&mut all, ONE, PlacementId(6));
    all.mine(ONE, P, a).unwrap().dirty = true;
    assert_eq!(all.dirty(P), vec![ONE]);
    assert!(all.dirty(PlacementId(6)).is_empty());
    assert_eq!(all.closed_placement(P).len(), 2);
    assert!(all.dirty(P).is_empty());
    assert!(all.get(other).is_some());
}

#[test]
fn ids_are_never_reused() {
    let mut all = Instances::default();
    let a = attach(&mut all, ONE, P);
    all.detach(ONE, P, a);
    assert!(attach(&mut all, ONE, P) > a);
    let mut full = Instances { last: u32::MAX, ..Instances::default() };
    assert!(full.attach(ONE, P, String::new()).is_none());
}
