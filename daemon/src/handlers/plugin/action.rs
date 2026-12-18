//! Pressing a plugin's action. Not built yet: every method answers `unavailable`.

use agentloft_protocol::ActionPress;

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<ActionPress>(r);
}
