//! `frame.set` and `frame.press`: a terminal's header, its title and buttons. Not built yet: each answers `failed`,
//! behind the real grant check.

use agentloft_protocol::{FramePress, FrameSet};

use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<FrameSet>(|_: &State, _, _| Err(HandlerError::failed("not built")));
    r.add::<FramePress>(|_: &State, _, _| Err(HandlerError::failed("not built")));
}
