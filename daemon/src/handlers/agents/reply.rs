//! `host.agents.latestReply`: an agent's latest reply, from its adapter.

use agentloft_protocol::HostAgentsLatestReply;

use crate::handlers::plugin::stub;
use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    stub::<HostAgentsLatestReply>(r);
}
