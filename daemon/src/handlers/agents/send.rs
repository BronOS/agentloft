//! The send gate's methods: the person's own sends (`agents.*`) and a plugin's (`host.agents.send`, `cancel`).

use agentloft_protocol::{
    AgentsCancel, AgentsClear, AgentsQueue, AgentsSend, AgentsSendText, HostAgentsCancel, HostAgentsSend,
};

use crate::handlers::plugin::stub;
use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    stub::<AgentsSendText>(r);
    stub::<AgentsSend>(r);
    stub::<AgentsCancel>(r);
    stub::<AgentsClear>(r);
    stub::<AgentsQueue>(r);
    stub::<HostAgentsSend>(r);
    stub::<HostAgentsCancel>(r);
}
