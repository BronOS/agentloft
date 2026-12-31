//! `agents.*`: the coding agents an entry can start (the adapters that are on, with what each last `detect` said),
//! the send gate's methods (`send`), `agent.hook` (`hook`) and the latest reply (`reply`).

use agentloft_protocol::{AgentsCheck, AgentsInstall, AgentsInstallResult, AgentsList, AgentsNotNow, Empty};
use futures_util::FutureExt;

use crate::agents::{detect, install};
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

pub mod hook;
pub mod reply;
pub mod send;

/// How long an install may take to answer, in seconds: another agent may be taking its tab just then.
const INSTALL_CALL: u64 = 40;

pub fn register(r: &mut Router<State>) {
    r.add::<AgentsList>(|state: &State, _, _| Ok(detect::listed(state)));
    // Answered once every adapter asked has answered or run out of time; `agents.changed` tells the rest.
    r.add_later::<AgentsCheck>(Limit::taking(detect::DETECT_WAIT.as_secs() + 5), |state, _, p| {
        let state = state.clone();
        async move {
            install::look(&state).await;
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
    // Whatever runs is the daemon's own fixed command, by the agent's id; it may wait for the one before it to open.
    r.add_later::<AgentsInstall>(Limit::taking(INSTALL_CALL), |state, call, p| {
        let (state, by) = (state.clone(), call.identity.clone());
        let colours = state.appearance(call.connection).unwrap_or_default();
        async move {
            let size = super::terminal::size(p.cols, p.rows)?;
            let ask = install::Ask { project: p.project, agents: p.agents, by, size, colours };
            let (terminal, project) = install::install(&state, ask).await?.unzip();
            Ok(AgentsInstallResult { terminal, project })
        }
        .boxed()
    });
    r.add::<AgentsNotNow>(|state: &State, _, _| {
        install::set_not_now(state, true)?;
        detect::changed(state);
        Ok(Empty {})
    });
    send::register(r);
    hook::register(r);
    reply::register(r);
}
