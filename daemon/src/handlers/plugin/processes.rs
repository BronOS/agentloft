//! Programs a backend starts from its run list. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{HostProcessesExec, HostProcessesKill, HostProcessesSpawn, HostProcessesWhich};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostProcessesSpawn>(r);
    super::stub::<HostProcessesExec>(r);
    super::stub::<HostProcessesKill>(r);
    super::stub::<HostProcessesWhich>(r);
}
