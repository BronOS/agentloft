//! A backend's kept timers. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{HostTimersCancel, HostTimersEvery};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostTimersEvery>(r);
    super::stub::<HostTimersCancel>(r);
}
