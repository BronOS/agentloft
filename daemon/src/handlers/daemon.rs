//! `daemon.stop`: "Stop agentloft and all sessions". Not built yet: answers `failed`, behind the real grant check.

use agentloft_protocol::DaemonStop;

use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<DaemonStop>(|_: &State, _, _| Err(HandlerError::failed("not built")));
}
