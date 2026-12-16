//! `state.sync`: the caller's snapshot and where its event stream stands (ADR 0019).

use agentloft_protocol::{ErrorCode, StateSync, WireError};

use crate::access::{principal_kind, view_snapshot};
use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<StateSync>(|state: &State, caller, _| {
        // The router found a grant a moment ago; none now means it ended in between: refuse as the router would.
        let refused = || HandlerError(WireError::new(ErrorCode::Refused, "state.sync requires connected"));
        let grant = state.model.grant(&caller.identity).ok_or_else(refused)?;
        let live = state.live_status();
        // Under the model's emit mutex: no event is both in the snapshot and after its seq.
        let full = state.model.snapshot(live.as_ref(), &mut || caller.outbox.seq());
        let mut seen = view_snapshot(&grant, &full);
        seen.me = principal_kind(&caller.identity, &grant);
        Ok(seen)
    });
}
