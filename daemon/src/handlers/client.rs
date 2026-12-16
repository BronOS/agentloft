//! `client.*`: what a client reports about itself (its terminal colours, for answering programs' colour queries).

use agentloft_protocol::ClientAppearance;

use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<ClientAppearance>(|_, _, _| Err(HandlerError::failed("not built yet")));
}
