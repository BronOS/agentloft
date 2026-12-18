//! A backend offering a download. Not built yet: every method answers `unavailable`.

use agentloft_protocol::HostTransfersOffer;

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostTransfersOffer>(r);
}
