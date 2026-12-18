//! A backend's fetches of public addresses. Not built yet: every method answers `unavailable`.

use agentloft_protocol::HostNetFetchPublic;

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostNetFetchPublic>(r);
}
