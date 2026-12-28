//! A project's layout as the domain keeps it: one document per project in the store (`layouts.doc_json`), the same
//! layout in memory with its revision, and the terminals the loader had to place itself. The operations are
//! `crate::layout`'s; this module adds what both models share (placing a new terminal, applying an intent, the
//! order of a project's tabs) and `SqlDomains`' commit.
//!
//! A commit that changes a layout: the emit mutex, the store, then the model's write lock for the swap only, then the
//! guests' viewers of every terminal that left the main area are cut, then `layout.changed`. An intent that changes
//! nothing writes nothing, sends nothing and answers the current revision.

use std::collections::HashMap;

use agentloft_protocol::{
    Docked, EntryId, FileInfo, Item, Layout, LayoutItem, LayoutRefusal, NodeId, Overlay, PlacementId, ProjectId,
    TerminalId, Top, ViewHost,
};
use rusqlite::{Connection, params};

use super::{SqlDomains, files, new_id};
use crate::access::Place;
use crate::layout;
use crate::ports::{At, DomainError, LayoutChange, LayoutError, Layouts, TerminalRecord};

/// A project's layout in memory.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Kept {
    /// One more for each change, from 0 at each daemon start.
    pub rev: u32,
    pub layout: Layout,
    /// The live terminals the loader put in the bottom panel because the stored document had no place for them.
    /// Written back at once, so one run of the daemon tells it.
    pub repaired: Vec<TerminalId>,
}

/// A new split's or group's id: random, so never one used before.
pub(crate) fn new_node() -> NodeId {
    NodeId(new_id("n"))
}

/// `l` with a new terminal placed `at`.
pub(crate) fn place(
    l: &Layout,
    at: &At,
    terminal: TerminalId,
    entry: Option<EntryId>,
) -> Result<Layout, LayoutRefusal> {
    match at {
        At::Main(to) => layout::insert(l, Docked::Terminal { terminal, entry }, to, &mut new_node),
        At::Overlay { size, opener } => layout::push_overlay(
            l,
            Overlay { shows: Docked::Terminal { terminal, entry }, size: *size, opener: opener.clone() },
        ),
    }
}

/// `l` with one intent applied. `hosts` gives a placement's listed hosts: a view moves only between them.
pub(crate) fn apply(
    l: &Layout,
    change: &LayoutChange,
    hosts: &dyn Fn(PlacementId) -> Option<Vec<ViewHost>>,
) -> Result<Layout, LayoutRefusal> {
    match change {
        LayoutChange::Move { item, to } => crate::plugins::views::move_in(l, item, to, hosts, &mut new_node),
        LayoutChange::Rename { node, name } => layout::rename(l, node, Some(name.clone())),
        LayoutChange::Dissolve { node } => layout::dissolve(l, node),
        LayoutChange::Raise { terminal } => layout::raise(l, *terminal),
    }
}

/// The terminals of `before`'s main area that are not in `after`'s: a guest may no longer watch them.
pub(crate) fn left_main(before: &Layout, after: &Layout) -> Vec<TerminalId> {
    layout::terminals(before)
        .into_iter()
        .filter(|&t| {
            layout::place_of(before, t) == Some(Place::Main) && layout::place_of(after, t) != Some(Place::Main)
        })
        .collect()
}

/// Where `terminal` sits in `l`; [`Place::Nowhere`] when it is not there.
pub(crate) fn place_in(l: Option<&Layout>, terminal: TerminalId) -> Place {
    l.and_then(|l| layout::place_of(l, terminal)).unwrap_or(Place::Nowhere)
}

/// Whether `l` has a split or a group with this id.
pub(crate) fn has_node(l: &Layout, node: &NodeId) -> bool {
    fn item(i: &Item, node: &NodeId) -> bool {
        match i {
            Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => false,
            Item::Split(s) => &s.id == node || s.children.iter().any(|c| item(c, node)),
        }
    }
    l.main.iter().any(|t| match t {
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => false,
        Top::Split(s) => &s.id == node || s.children.iter().any(|c| item(c, node)),
        Top::Group(g) => &g.id == node || g.members.iter().any(|m| item(m, node)),
    })
}

/// One project's records in its layout's order; any the layout lacks (none, normally) last, as they came.
pub(crate) fn in_order(records: Vec<TerminalRecord>, l: Option<&Layout>) -> Vec<TerminalRecord> {
    let order = l.map(layout::terminals).unwrap_or_default();
    let rank = |r: &TerminalRecord| order.iter().position(|&t| t == r.id).unwrap_or(usize::MAX);
    let mut records = records;
    records.sort_by_key(rank);
    records
}

/// Writes a project's document.
pub(super) fn save(c: &Connection, project: &ProjectId, l: &Layout) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO layouts (project_id, doc_json) VALUES (?1, ?2)
         ON CONFLICT (project_id) DO UPDATE SET doc_json = excluded.doc_json",
        params![project.0, layout::doc(l)],
    )?;
    Ok(())
}

impl Layouts for SqlDomains {
    fn change(&self, project: &ProjectId, change: LayoutChange) -> Result<u32, LayoutError> {
        let _emit = self.emitting();
        let (rev, before, hosts) = {
            let m = self.read();
            m.project(project).ok_or(DomainError::NotFound)?;
            let kept = m.layouts.get(project).cloned().unwrap_or_default();
            let hosts: HashMap<PlacementId, Vec<ViewHost>> =
                layout::placements(&kept.layout).into_iter().filter_map(|id| Some((id, m.view_hosts(id)?))).collect();
            (kept.rev, kept.layout, hosts)
        };
        let after = apply(&before, &change, &|id| hosts.get(&id).cloned()).map_err(LayoutError::Refused)?;
        if after == before {
            return Ok(rev);
        }
        // The preview, moved by a person, by itself or in its split or group, is a file they keep.
        let kept = match &change {
            LayoutChange::Move { item, .. } => {
                let m = self.read();
                let preview = m.files.values().find(|f| {
                    f.preview
                        && &f.project == project
                        && layout::inside(&before, item, &LayoutItem::File { file: f.id })
                });
                preview.map(|f| FileInfo { preview: false, ..f.clone() })
            }
            _ => None,
        };
        self.store.transact(|tx| {
            if let Some(file) = &kept {
                files::save(tx, file)?;
            }
            save(tx, project, &after).map_err(DomainError::from)
        })?;
        let rev = {
            let mut m = self.write();
            m.layouts.entry(project.clone()).or_default().layout = after.clone();
            if let Some(file) = &kept {
                m.files.insert(file.id, file.clone());
            }
            m.bump(project)
        };
        if let Some(w) = self.wired.get() {
            for id in left_main(&before, &after) {
                w.live.cut_guests(id);
            }
        }
        if let Some(file) = &kept {
            self.send_file(file);
        }
        self.send_layout(project);
        Ok(rev)
    }

    fn layout(&self, project: &ProjectId) -> Option<(u32, Layout)> {
        let m = self.read();
        m.project(project)?;
        let l = m.layout(project);
        Some((l.rev, l.layout))
    }
}
