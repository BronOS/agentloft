//! Which projects are shown now: where an owner connection watches a terminal (the state's presence feed) or an
//! owner client shows a plugin's view. What `ProjectSummary.shown` says to a backend.

use std::collections::BTreeSet;

use agentloft_protocol::ProjectId;

use crate::state::State;

pub fn shown(s: &State) -> BTreeSet<ProjectId> {
    let mut shown = s.presence().borrow().clone();
    shown.extend(s.plugins.views.shown_projects());
    shown
}
