//! `agents.*`: the coding agents an entry can start (from the dated table in `table`, behind the real grant check),
//! the send gate's methods (`send`), `agent.hook` (`hook`) and the latest reply (`reply`).

use agentloft_protocol::{AgentsCheck, AgentsList, AgentsListResult};

use crate::handlers::plugin::stub;
use crate::router::Router;
use crate::state::State;

pub mod hook;
pub mod reply;
pub mod send;
pub(crate) mod table;

pub fn register(r: &mut Router<State>) {
    r.add::<AgentsList>(|_: &State, _, _| Ok(AgentsListResult { agents: table::list() }));
    stub::<AgentsCheck>(r);
    send::register(r);
    hook::register(r);
    reply::register(r);
}
