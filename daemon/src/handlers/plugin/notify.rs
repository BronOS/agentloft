//! A backend's notices. Not built yet: every method answers `unavailable`.

use agentloft_protocol::HostNotify;

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostNotify>(r);
}
