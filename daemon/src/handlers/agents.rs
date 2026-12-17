//! `agents.list`: the coding agents an entry can start. Not built yet: answers `failed`, behind the real grant
//! check.

use agentloft_protocol::AgentsList;

use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<AgentsList>(|_: &State, _, _| Err(HandlerError::failed("not built")));
}
