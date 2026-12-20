//! `agent.hook`: an agent's CLI reports a hook through `aloft hook`, for its own terminal.

use agentloft_protocol::AgentHook;

use crate::handlers::plugin::stub;
use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    stub::<AgentHook>(r);
}
