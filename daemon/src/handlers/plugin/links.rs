//! A backend opening an address in the person's browser. Not built yet: every method answers `unavailable`.

use agentloft_protocol::HostLinksOpen;

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostLinksOpen>(r);
}
