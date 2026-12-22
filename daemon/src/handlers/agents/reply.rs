//! `host.agents.latestReply`: an agent's latest reply, from its adapter. A plugin acting for a guest is refused: a
//! reply is the person's work.

use agentloft_protocol::{HostAgentsLatestReply, HostAgentsLatestReplyResult};
use futures_util::FutureExt;

use crate::access::Cause;
use crate::handlers::plugin::not_built;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add_later::<HostAgentsLatestReply>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            if call.cause.as_ref().is_some_and(|c| Cause::of(c) == Cause::Guest) {
                return Err(HandlerError::refused::<HostAgentsLatestReply>());
            }
            if !s.agents.is_wired() {
                return Err(not_built::<HostAgentsLatestReply>());
            }
            // An agent's act reads only the agents it reaches; another tab is answered as one with no reply.
            if !crate::handlers::plugin::host_agents::agent_reaches(&s, call.cause.as_ref(), p.terminal) {
                return Ok(HostAgentsLatestReplyResult { reply: None });
            }
            let reply = s.agents.latest_reply(p.terminal).await.map_err(HandlerError)?;
            Ok(HostAgentsLatestReplyResult { reply })
        }
        .boxed()
    });
}
