//! `host.agents.{kinds,list,watch,open}`: a plugin's backend sees agents and starts one.

use agentloft_protocol::{HostAgentsKinds, HostAgentsList, HostAgentsOpen, HostAgentsWatch};

use super::stub;
use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    stub::<HostAgentsKinds>(r);
    stub::<HostAgentsList>(r);
    stub::<HostAgentsWatch>(r);
    stub::<HostAgentsOpen>(r);
}
