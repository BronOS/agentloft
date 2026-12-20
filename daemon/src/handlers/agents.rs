//! `agents.*`: the coding agents an entry can start (the adapters that are on, with what each last `detect` said),
//! the send gate's methods (`send`), `agent.hook` (`hook`) and the latest reply (`reply`).

use agentloft_protocol::{AgentsCheck, AgentsList, AgentsListResult, Empty};
use futures_util::FutureExt;

use crate::agents::detect;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

pub mod hook;
pub mod reply;
pub mod send;

pub fn register(r: &mut Router<State>) {
    r.add::<AgentsList>(|state: &State, _, _| Ok(AgentsListResult { agents: detect::list(state) }));
    // Answered once every adapter asked has answered or run out of time; `agents.changed` tells the rest.
    r.add_later::<AgentsCheck>(Limit::taking(detect::DETECT_WAIT.as_secs() + 5), |state, _, p| {
        let state = state.clone();
        async move {
            match p.agent {
                None => detect::refresh_all(&state).await,
                Some(agent) => {
                    let adapter = crate::agents::start::adapters(&state)
                        .into_iter()
                        .find(|a| a.decl.id == agent.0 && !a.record.on.is_empty())
                        .ok_or_else(|| HandlerError::failed(format!("no adapter that is on offers {}", agent.0)))?;
                    detect::refresh(&state, adapter.id()).await;
                }
            }
            Ok(Empty {})
        }
        .boxed()
    });
    send::register(r);
    hook::register(r);
    reply::register(r);
}
