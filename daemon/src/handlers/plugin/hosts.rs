//! A plugin's running backends, as the owner sees them: restart, status and log.
//! Not built yet: every method answers `unavailable`.

use agentloft_protocol::{PluginLog, PluginRestart, PluginStatus};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<PluginRestart>(r);
    super::stub::<PluginStatus>(r);
    super::stub::<PluginLog>(r);
}
