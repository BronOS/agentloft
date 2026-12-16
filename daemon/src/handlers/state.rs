//! `state.sync`: the caller's snapshot and where its event stream stands (ADR 0019).

use agentloft_protocol::{ErrorCode, StateSync, TabsChanged, TabsChangedData, WireError};

use crate::access::{Grant, principal_kind, view_snapshot};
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
        // A guest's tab list as of the snapshot, so a list that has not changed for it is not sent again.
        if let Grant::Guest { project, .. } = &grant {
            let tabs = full.tabs.iter().filter(|t| &t.project == project).cloned().collect();
            caller.outbox.seed::<TabsChanged>(full.seq, &TabsChangedData { project: project.clone(), tabs });
        }
        let mut seen = view_snapshot(&grant, &full);
        seen.me = principal_kind(&caller.identity, &grant);
        Ok(seen)
    });
}

#[cfg(test)]
mod tests {
    use agentloft_protocol::{TabsChanged, TabsChangedData};
    use serde_json::json;

    use crate::state::{fake, guest, owner};
    use crate::terminal::fake::FakeScript;
    use crate::viewers::testing::Conn;

    /// After `state.sync`, a guest is not sent its tab list again until that list changes for it: the snapshot
    /// counts as the last list sent.
    #[tokio::test]
    async fn a_guest_s_synced_tab_list_is_not_restated_unchanged() {
        let f = fake(&["p1"], FakeScript::default());
        let r = crate::router();
        let o = Conn::new(&f.state, owner(), 1);
        o.call(
            &r,
            &f.state,
            "terminal.open",
            json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24}),
        )
        .unwrap();
        let g = Conn::new(&f.state, guest(1), 2);
        g.call(&r, &f.state, "state.sync", json!({})).unwrap();
        let live = f.state.live_status();
        let tabs = f.state.model.snapshot(live.as_ref(), &mut || 0).tabs;
        let mut list = TabsChangedData { project: agentloft_protocol::ProjectId("p1".into()), tabs };
        assert!(!g.caller.outbox.send_event::<TabsChanged>(&list), "the list it synced");
        list.tabs.clear();
        assert!(g.caller.outbox.send_event::<TabsChanged>(&list), "its tab went away: a change");
    }
}
