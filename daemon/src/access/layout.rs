//! The one projection of a project's layout for a guest: the main area's terminals in its scope, and for a guest of
//! every tab the main area's views it may see (its grant's), in their tabs, splits and groups. Nothing of the panels or
//! the stack, nor of a terminal that is private (a program for a file, an installer, a sign-in); no entry, size or opener, no revision and no repairs. A
//! guest of some tabs sees no node's name: a name dropped while a hidden tab is in its node, and shown again when it
//! leaves, would tell when it joined. A guest of all tabs sees every name, whatever hidden thing is in the node.

use std::collections::BTreeSet;

use agentloft_protocol::{Item, Layout, Leaf, PlacementId, ProjectLayout, TabInfo, TerminalId, Top};

use super::{Scope, guest_sees_terminal};

/// `full` as a guest of `scope` sees it. Its `rev` is always 0 and `repaired` empty: the outbox compares the whole
/// text, so a counted revision would tell of changes the guest cannot see. `tabs` say what each terminal is; one
/// that is not among them is hidden.
pub fn guest_layout(
    full: &ProjectLayout,
    tabs: &[TabInfo],
    scope: &Scope,
    views: &BTreeSet<PlacementId>,
) -> ProjectLayout {
    let terminals: BTreeSet<TerminalId> = tabs
        .iter()
        .filter(|t| t.project == full.project && guest_sees_terminal(scope, t.terminal, t.private()))
        .map(|t| t.terminal)
        .collect();
    // A view only for a guest of every tab (ADR 0031): one hidden tab's place would show where a view moved next to it.
    let keep = |leaf: Leaf| match leaf {
        Leaf::Terminal(terminal) => terminals.contains(&terminal),
        Leaf::View { view } => *scope == Scope::All && views.contains(&view),
        // That a page is open, never what it shows (`guest_page`).
        Leaf::Page { .. } => *scope == Scope::All,
        // Nothing about a room, not even that there is one.
        Leaf::Room { .. } => false,
        // That a file is open, never which one or what shows it (`guest_file`).
        Leaf::File { .. } => *scope == Scope::All,
    };
    let mut layout = crate::layout::only(&full.layout, &keep);
    if matches!(scope, Scope::Only(_)) {
        layout.main.iter_mut().for_each(unname_top);
    }
    ProjectLayout {
        project: full.project.clone(),
        rev: 0,
        layout: Layout { main: layout.main, ..Layout::default() },
        repaired: Vec::new(),
    }
}

fn unname_top(top: &mut Top) {
    match top {
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {}
        Top::Split(s) => {
            s.name = None;
            s.children.iter_mut().for_each(unname_item);
        }
        Top::Group(g) => {
            g.name = None;
            g.members.iter_mut().for_each(unname_item);
        }
    }
}

fn unname_item(item: &mut Item) {
    if let Item::Split(s) = item {
        s.name = None;
        s.children.iter_mut().for_each(unname_item);
    }
}
