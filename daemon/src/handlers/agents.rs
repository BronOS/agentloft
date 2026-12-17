//! `agents.list`: the coding agents an entry can start, from the dated table in `table`, behind the real grant check.

use agentloft_protocol::{AgentsList, AgentsListResult};

use crate::router::Router;
use crate::state::State;

pub(crate) mod table;

pub fn register(r: &mut Router<State>) {
    r.add::<AgentsList>(|_: &State, _, _| Ok(AgentsListResult { agents: table::list() }));
}
