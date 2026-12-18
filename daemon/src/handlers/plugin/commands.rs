//! Plugin commands: `aloft <name>`, their abort and the list. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{CommandAbort, CommandList, CommandRun};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<CommandRun>(r);
    super::stub::<CommandAbort>(r);
    super::stub::<CommandList>(r);
}
