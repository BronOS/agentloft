//! The projects a plugin is on in, as it sees them. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{HostProjectsList, HostProjectsWatch};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostProjectsList>(r);
    super::stub::<HostProjectsWatch>(r);
}
