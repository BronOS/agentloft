//! Project methods: liveness, and adding, changing and removing projects through the project store.

use agentloft_protocol::{PROTOCOL_VERSION, Ping, PingResult, ProjectAdd, ProjectInfo, ProjectRemove, ProjectUpdate};

use crate::ports::ProjectChange;
use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<Ping>(|_, _, _| Ok(PingResult { protocol: PROTOCOL_VERSION }));
    r.add::<ProjectAdd>(|_, _, _| Err(HandlerError::failed("not built yet")));
    r.add::<ProjectUpdate>(|state: &State, _, p| {
        let change = ProjectChange { name: p.name, color: p.color, open: p.open };
        let record = state.project_store.update(&p.project, change)?;
        Ok::<ProjectInfo, HandlerError>(record.info())
    });
    r.add::<ProjectRemove>(|_, _, _| Err(HandlerError::failed("not built yet")));
}
