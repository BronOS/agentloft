//! `layout.*`: moving, renaming and dissolving a project's tabs, splits and groups. Not built yet: each answers
//! `failed`, behind the real grant check.

use agentloft_protocol::{LayoutDissolve, LayoutMove, LayoutRename, LayoutResult};

use crate::router::{HandlerError, Router};
use crate::state::State;

fn not_built() -> Result<LayoutResult, HandlerError> {
    Err(HandlerError::failed("not built"))
}

pub fn register(r: &mut Router<State>) {
    r.add::<LayoutMove>(|_: &State, _, _| not_built());
    r.add::<LayoutRename>(|_: &State, _, _| not_built());
    r.add::<LayoutDissolve>(|_: &State, _, _| not_built());
}
