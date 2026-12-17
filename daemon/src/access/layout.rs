//! The one projection of a project's layout for a guest: the main area's terminals in its scope, in their tabs,
//! splits and groups. Nothing of the panels or the stack, no entry, size or opener, no revision and no repairs; a
//! split or group that lost a member to the projection loses its name too, so the person's label for a set the guest
//! sees only part of is not shown.

use std::collections::BTreeSet;

use agentloft_protocol::{Item, Layout, NodeId, ProjectLayout, Top};

use super::Scope;

/// `full` as a guest of `scope` sees it. Its `rev` is always 0 and `repaired` empty: the outbox compares the whole
/// text, so a counted revision would tell of changes the guest cannot see.
pub fn guest_layout(full: &ProjectLayout, scope: &Scope) -> ProjectLayout {
    let mut layout = crate::layout::only(&full.layout, &|t| scope.contains(t));
    let mut partial = BTreeSet::new();
    for top in &full.layout.main {
        top_partial(top, scope, &mut partial);
    }
    for top in &mut layout.main {
        unname_top(top, &partial);
    }
    ProjectLayout {
        project: full.project.clone(),
        rev: 0,
        layout: Layout { main: layout.main, ..Layout::default() },
        repaired: Vec::new(),
    }
}

/// Collects the ids of the nodes under `top` with a terminal the scope hides; answers whether `top` has one.
fn top_partial(top: &Top, scope: &Scope, out: &mut BTreeSet<NodeId>) -> bool {
    match top {
        Top::Pane { terminal } => !scope.contains(*terminal),
        Top::Split(s) => node_partial(&s.id, &s.children, scope, out),
        Top::Group(g) => node_partial(&g.id, &g.members, scope, out),
    }
}

fn node_partial(id: &NodeId, members: &[Item], scope: &Scope, out: &mut BTreeSet<NodeId>) -> bool {
    // Every member is visited: a node inside may be partial even when another member already made this one so.
    let hidden = members.iter().fold(false, |any, m| item_partial(m, scope, out) | any);
    if hidden {
        out.insert(id.clone());
    }
    hidden
}

fn item_partial(item: &Item, scope: &Scope, out: &mut BTreeSet<NodeId>) -> bool {
    match item {
        Item::Pane { terminal } => !scope.contains(*terminal),
        Item::Split(s) => node_partial(&s.id, &s.children, scope, out),
    }
}

fn unname_top(top: &mut Top, partial: &BTreeSet<NodeId>) {
    match top {
        Top::Pane { .. } => {}
        Top::Split(s) => {
            if partial.contains(&s.id) {
                s.name = None;
            }
            s.children.iter_mut().for_each(|c| unname_item(c, partial));
        }
        Top::Group(g) => {
            if partial.contains(&g.id) {
                g.name = None;
            }
            g.members.iter_mut().for_each(|m| unname_item(m, partial));
        }
    }
}

fn unname_item(item: &mut Item, partial: &BTreeSet<NodeId>) {
    if let Item::Split(s) = item {
        if partial.contains(&s.id) {
            s.name = None;
        }
        s.children.iter_mut().for_each(|c| unname_item(c, partial));
    }
}
