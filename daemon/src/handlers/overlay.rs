//! `overlay.open` and `overlay.close`: programs over a project's windows. Not built yet: each answers `failed`,
//! behind the real grant check.

use agentloft_protocol::{OverlayClose, OverlayOpen};

use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<OverlayOpen>(|_: &State, _, _| Err(HandlerError::failed("not built")));
    r.add::<OverlayClose>(|_: &State, _, _| Err(HandlerError::failed("not built")));
}
