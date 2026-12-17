//! `layout.*`: moving, renaming and dissolving a project's tabs, splits and groups. Each is one intent over
//! `Layouts::change`, which answers the `rev` that holds it; a refusal says which (`gone`, `full`, `nested`,
//! `noHost`).

use agentloft_protocol::{LayoutDissolve, LayoutMove, LayoutRename, LayoutResult, ProjectId};

use crate::ports::LayoutChange;
use crate::router::{HandlerError, Router};
use crate::state::State;

fn change(s: &State, project: &ProjectId, change: LayoutChange) -> Result<LayoutResult, HandlerError> {
    Ok(LayoutResult { rev: s.layouts.change(project, change)? })
}

pub fn register(r: &mut Router<State>) {
    r.add::<LayoutMove>(|s: &State, _, p| change(s, &p.project, LayoutChange::Move { item: p.item, to: p.to }));
    r.add::<LayoutRename>(|s: &State, _, p| change(s, &p.project, LayoutChange::Rename { node: p.node, name: p.name }));
    r.add::<LayoutDissolve>(|s: &State, _, p| change(s, &p.project, LayoutChange::Dissolve { node: p.node }));
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::state::{fake, owner};
    use crate::terminal::fake::FakeScript;
    use crate::viewers::testing::Conn;

    #[tokio::test]
    async fn a_move_answers_its_rev_and_a_refusal_says_which() {
        let f = fake(&["p1"], FakeScript::default());
        let r = crate::router();
        let o = Conn::new(&f.state, owner(), 1);
        let open = || {
            let opened = o
                .call(
                    &r,
                    &f.state,
                    "terminal.open",
                    json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24}),
                )
                .unwrap();
            opened["terminal"].as_u64().unwrap()
        };
        let (one, two) = (open(), open());
        let to_front = json!({"kind": "tab", "before": {"kind": "terminal", "terminal": one}});
        let moved = o
            .call(
                &r,
                &f.state,
                "layout.move",
                json!({"project": "p1", "item": {"kind": "terminal", "terminal": two}, "to": to_front}),
            )
            .unwrap();
        assert_eq!(moved, json!({"rev": 3}));
        let beside_itself = json!({"kind": "beside", "pane": one, "side": "right"});
        let refused = o
            .call(
                &r,
                &f.state,
                "layout.move",
                json!({"project": "p1", "item": {"kind": "terminal", "terminal": one}, "to": beside_itself}),
            )
            .unwrap_err();
        assert_eq!(refused.refusal, Some(agentloft_protocol::LayoutRefusal::Nested), "{refused:?}");
    }
}
