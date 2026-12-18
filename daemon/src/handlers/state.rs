//! `state.sync`: the caller's snapshot and where its event stream stands (ADR 0019).

use agentloft_protocol::{ErrorCode, LayoutChanged, LayoutChangedData, StateSnapshot, StateSync, WireError};

use crate::access::{Grant, principal_kind, view_snapshot};
use crate::outbox::Outbox;
use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<StateSync>(|state: &State, caller, _| {
        // The router found a grant a moment ago; none now means it ended in between: refuse as the router would.
        let refused = || HandlerError(WireError::new(ErrorCode::Refused, "state.sync requires connected"));
        let grant = state.model.grant(&caller.identity).ok_or_else(refused)?;
        let live = state.live_status();
        // Under the model's emit mutex: no event is both in the snapshot and after its seq.
        let mut full = state.model.snapshot(live.as_ref(), &mut || caller.outbox.seq());
        // The placements as clients draw them (a `view.changed` after the seq says the same again).
        full.views = state.plugins.views.infos();
        full.actions = Some(state.plugins.actions.infos());
        // Read after the seq was taken: a plugin.changed in between says the same again. A guest's view drops it.
        full.plugins = Some(crate::handlers::plugin::manage::infos(state));
        seed_tab_list(&grant, &full, &caller.outbox);
        let mut seen = view_snapshot(&grant, &full);
        seen.me = principal_kind(&caller.identity, &grant);
        Ok(seen)
    });
}

/// A guest's layout and tab list as of `full`, taken at the outbox's seq, recorded as already sent (each of its tabs
/// too, through the list): a list or a tab that has not changed for the guest is not sent again. At `hello` and at
/// every `state.sync`, so a client that never syncs learns nothing from a change outside its view either.
pub(crate) fn seed_tab_list(grant: &Grant, full: &StateSnapshot, outbox: &Outbox) {
    if let Grant::Guest { project, .. } = grant {
        let tabs = full.tabs.iter().filter(|t| &t.project == project).cloned().collect();
        let Some(layout) = full.layouts.iter().find(|l| &l.project == project) else { return };
        let data = LayoutChangedData { project: project.clone(), rev: layout.rev, layout: layout.layout.clone(), tabs };
        outbox.seed::<LayoutChanged>(full.seq, &data);
    }
}

#[cfg(test)]
mod tests {
    use agentloft_protocol::{LayoutChanged, LayoutChangedData};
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
        let full = f.state.model.snapshot(live.as_ref(), &mut || 0);
        let (tabs, l) = (full.tabs, full.layouts[0].clone());
        let mut list = LayoutChangedData { project: l.project, rev: l.rev, layout: l.layout, tabs };
        assert!(!g.caller.outbox.send_event::<LayoutChanged>(&list), "the list it synced");
        list.tabs.clear();
        list.layout = Default::default();
        assert!(g.caller.outbox.send_event::<LayoutChanged>(&list), "its tab went away: a change");
    }

    /// The reviewer's case end to end: a guest who sees one tab syncs, then the owner opens another tab; the list the
    /// daemon emits, projected for the guest, equals the one it synced, so nothing is sent.
    #[tokio::test]
    async fn a_guest_of_one_tab_is_sent_nothing_when_another_tab_opens_after_its_sync() {
        let f = fake(&["p1"], FakeScript::default());
        let r = crate::router();
        let o = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        let first = o.call(&r, &f.state, "terminal.open", open.clone()).unwrap();
        let first = agentloft_protocol::TerminalId(first["terminal"].as_u64().unwrap() as u32);
        let only = crate::access::Scope::Only([first].into());
        let id = f.mem.seed_guest(&agentloft_protocol::ProjectId("p1".into()), "One tab", only, [50; 32]);
        let who = crate::access::Identity::Guest { id };
        let mut g = Conn::new(&f.state, who.clone(), 2);
        f.fanout.add(who, g.caller.outbox.clone());
        g.call(&r, &f.state, "state.sync", json!({})).unwrap();
        o.call(&r, &f.state, "terminal.open", open).unwrap();
        assert!(g.within(300).await.is_none(), "an unchanged list is not sent");
    }
}
