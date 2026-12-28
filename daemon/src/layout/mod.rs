//! A project's layout as pure functions: no store, no locks, no I/O. The daemon keeps one document per project and
//! changes it only through these. Every function takes the old layout and answers a new one, or a refusal that says
//! why and leaves nothing changed.
//!
//! The invariants, kept by [`normalize`] after every change: every terminal sits in at most one place; a split or a
//! group left with one member becomes that member, and with none goes; a split directly inside a split of the same axis
//! is merged into it (the outer one keeps its id); no group sits inside a split or a group (the types say so). Node ids
//! come from the caller's `mint`, live as long as their node, and are never reused. The caps refuse, never truncate.

use std::collections::{BTreeMap, BTreeSet};

use agentloft_protocol::{
    Axis, Docked, EntryId, FileId, Group, Item, Layout, LayoutItem, LayoutRefusal, Leaf, MoveTo, NodeId, Opener,
    Overlay, PageId, PlacementId, PluginId, RoomId, RoomMemberPlace, Side, Split, TerminalId, Top, Zone,
};

/// Tabs in one group, every pane of a split member counted.
pub const MAX_GROUP: u32 = 16;
/// Panes in one split, those of the splits inside it counted.
pub const MAX_SPLIT: u32 = 8;
/// Containers from a top tab down to a pane, the group counted: a group, then three splits.
pub const MAX_DEPTH: u32 = 4;
/// Entries of the New tab menu (the settings check it).
pub const MAX_ENTRIES: u32 = 64;
/// Overlays open in one project.
pub const MAX_OVERLAYS: u32 = 8;
/// Overlays open at once by one agent's terminal.
pub const MAX_AGENT_OVERLAYS: u32 = 2;
/// Overlays open in one project by agents and plugins, all of them together: the stack's last two places are kept for
/// people, so a chain of agents or plugins opening overlays never leaves a person's key `full`.
pub const MAX_AGENTS_OVERLAYS: u32 = MAX_OVERLAYS - 2;
/// Overlays open at once by one plugin.
pub const MAX_PLUGIN_OVERLAYS: u32 = 3;
/// Characters in a split's or a group's name.
pub const MAX_NAME: u32 = 128;

/// The version written into a layout document.
const DOC_VERSION: u32 = 1;

/// Mints a node id never used before.
pub type Mint<'a> = &'a mut dyn FnMut() -> NodeId;

type R = Result<Layout, LayoutRefusal>;

/// Where a terminal sits in its project's layout, for the grant rule: guests see only `Main`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Place {
    /// The tab row: a tab, a split's pane or a group's member.
    Main,
    /// The left, right or bottom panel.
    Panel,
    /// The stack of overlays.
    Overlay,
    /// A small slot of the window (views only).
    Slot,
    /// A terminal record with no place in its layout. Never expected; refused to guests if it happens.
    Nowhere,
}

/// Every terminal as a plain tab of the main area, in the order given; nothing docked, no overlay.
pub fn flat(ids: &[TerminalId]) -> Layout {
    Layout { main: ids.iter().map(|&terminal| Top::Pane { terminal }).collect(), ..Layout::default() }
}

// ── Normalize ──────────────────────────────────────────────────────────────────────────────────────────────────────

/// The layout with every node left with one member replaced by it, empty ones gone, and every split directly inside a
/// split of the same axis merged into it. Panels and the stack are as they are. Normalizing twice changes nothing.
pub fn normalize(l: Layout) -> Layout {
    Layout { main: l.main.into_iter().filter_map(norm_top).collect(), ..l }
}

fn norm_top(top: Top) -> Option<Top> {
    match top {
        leaf @ (Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. }) => {
            Some(leaf)
        }
        Top::Split(s) => norm_split(s).map(Top::from),
        Top::Group(g) => {
            let members: Vec<Item> = g.members.into_iter().filter_map(norm_item).collect();
            match members.len() {
                0 => None,
                1 => members.into_iter().next().map(Top::from),
                _ => Some(Top::Group(Group { members, ..g })),
            }
        }
    }
}

fn norm_item(item: Item) -> Option<Item> {
    match item {
        leaf @ (Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. }) => {
            Some(leaf)
        }
        Item::Split(s) => norm_split(s),
    }
}

fn norm_split(s: Split) -> Option<Item> {
    let mut children = Vec::with_capacity(s.children.len());
    for child in s.children {
        match norm_item(child) {
            None => {}
            Some(Item::Split(inner)) if inner.axis == s.axis => children.extend(inner.children),
            Some(other) => children.push(other),
        }
    }
    match children.len() {
        0 => None,
        1 => children.into_iter().next(),
        _ => Some(Item::Split(Split { children, ..s })),
    }
}

// ── Reading ────────────────────────────────────────────────────────────────────────────────────────────────────────

/// Where a terminal or a view sits; `None` when it is not in this layout.
pub fn place_of(l: &Layout, what: impl Into<Leaf>) -> Option<Place> {
    let leaf = what.into();
    if l.main.iter().any(|t| top_has(t, leaf)) {
        Some(Place::Main)
    } else if panels(l).any(|d| d.leaf() == leaf) {
        Some(Place::Panel)
    } else if l.overlays.iter().any(|o| o.shows.leaf() == leaf) {
        Some(Place::Overlay)
    } else if matches!(leaf, Leaf::View { view } if l.slots.contains(&view)) {
        Some(Place::Slot)
    } else {
        None
    }
}

/// The terminal running `entry` in a panel or the stack, where an entry keeps one program.
pub fn running_entry(l: &Layout, entry: &EntryId) -> Option<TerminalId> {
    panels(l)
        .chain(l.overlays.iter().map(|o| &o.shows))
        .filter(|d| d.entry() == Some(entry))
        .find_map(|d| d.leaf().terminal())
}

/// Every terminal in the layout: the main area's panes in order, then the left, right and bottom panels, then the stack
/// from the bottom up.
pub fn terminals(l: &Layout) -> Vec<TerminalId> {
    leaves(l).into_iter().filter_map(Leaf::terminal).collect()
}

/// Every view placement in the layout, in the order of [`leaves`].
pub fn placements(l: &Layout) -> Vec<PlacementId> {
    leaves(l)
        .into_iter()
        .filter_map(|leaf| match leaf {
            Leaf::View { view } => Some(view),
            Leaf::Terminal(_) | Leaf::Page { .. } | Leaf::Room { .. } | Leaf::File { .. } => None,
        })
        .collect()
}

/// Every leaf: the main area's in order, then the left, right and bottom panels, the stack from the bottom up, then
/// the slots.
pub fn leaves(l: &Layout) -> Vec<Leaf> {
    let mut out = Vec::new();
    for t in &l.main {
        top_leaves(t, &mut out);
    }
    out.extend(panels(l).map(Docked::leaf));
    out.extend(l.overlays.iter().map(|o| o.shows.leaf()));
    out.extend(l.slots.iter().map(|&view| Leaf::View { view }));
    out
}

/// The main area with only the leaves `keep` passes, normalized; nothing docked, no overlay, no slot. For a guest's
/// view: a node left with one member becomes it, so a guest never sees a group or split that only hid something.
pub fn only(l: &Layout, keep: &dyn Fn(Leaf) -> bool) -> Layout {
    fn item(i: &Item, keep: &dyn Fn(Leaf) -> bool) -> Option<Item> {
        match i {
            Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => {
                i.leaf().filter(|leaf| keep(*leaf)).map(Item::from)
            }
            Item::Split(s) => Some(Item::Split(Split {
                children: s.children.iter().filter_map(|c| item(c, keep)).collect(),
                ..s.clone()
            })),
        }
    }
    let main = l
        .main
        .iter()
        .filter_map(|t| match t {
            Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {
                t.leaf().filter(|leaf| keep(*leaf)).map(Top::from)
            }
            Top::Split(s) => item(&Item::Split(s.clone()), keep).map(Top::from),
            Top::Group(g) => Some(Top::Group(Group {
                members: g.members.iter().filter_map(|m| item(m, keep)).collect(),
                ..g.clone()
            })),
        })
        .collect();
    normalize(Layout { main, ..Layout::default() })
}

fn panels(l: &Layout) -> impl Iterator<Item = &Docked> {
    l.left.iter().chain(&l.right).chain(&l.bottom)
}

fn top_leaves(t: &Top, out: &mut Vec<Leaf>) {
    match t {
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {
            out.extend(t.leaf())
        }
        Top::Split(s) => s.children.iter().for_each(|c| item_leaves(c, out)),
        Top::Group(g) => g.members.iter().for_each(|m| item_leaves(m, out)),
    }
}

fn item_leaves(i: &Item, out: &mut Vec<Leaf>) {
    match i {
        Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => {
            out.extend(i.leaf())
        }
        Item::Split(s) => s.children.iter().for_each(|c| item_leaves(c, out)),
    }
}

fn top_has(t: &Top, leaf: Leaf) -> bool {
    let mut leaves = Vec::new();
    top_leaves(t, &mut leaves);
    leaves.contains(&leaf)
}

/// Whether `what` is this item or inside it.
fn item_holds(i: &Item, what: &LayoutItem) -> bool {
    match (i, what) {
        (Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. }, _) => {
            i.leaf().is_some() && i.leaf() == what.leaf()
        }
        (Item::Split(s), LayoutItem::Node { node }) if &s.id == node => true,
        (Item::Split(s), _) => s.children.iter().any(|c| item_holds(c, what)),
    }
}

/// Whether `what` is this top tab or inside it.
fn top_holds(t: &Top, what: &LayoutItem) -> bool {
    match t {
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {
            t.leaf().is_some() && t.leaf() == what.leaf()
        }
        Top::Split(s) => item_holds(&Item::Split(s.clone()), what),
        Top::Group(g) => {
            matches!(what, LayoutItem::Node { node } if node == &g.id) || g.members.iter().any(|m| item_holds(m, what))
        }
    }
}

/// The index of the top tab that is or holds `what`.
fn top_index(l: &Layout, what: &LayoutItem) -> Option<usize> {
    l.main.iter().position(|t| top_holds(t, what))
}

/// Whether `what` names a terminal or a view in a panel, the stack or a slot.
fn off_main(l: &Layout, what: &LayoutItem) -> bool {
    what.leaf().is_some_and(|leaf| matches!(place_of(l, leaf), Some(Place::Panel | Place::Overlay | Place::Slot)))
}

/// Whether `what` is `item` or inside it, in `l`.
pub(crate) fn inside(l: &Layout, item: &LayoutItem, what: &LayoutItem) -> bool {
    if item == what {
        return true;
    }
    let LayoutItem::Node { node } = item else { return false };
    l.main.iter().any(|t| match t {
        Top::Group(g) if &g.id == node => top_holds(t, what),
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => false,
        Top::Split(s) => find_split(&Item::Split(s.clone()), node).is_some_and(|s| item_holds(&Item::Split(s), what)),
        Top::Group(g) => {
            g.members.iter().any(|m| find_split(m, node).is_some_and(|s| item_holds(&Item::Split(s), what)))
        }
    })
}

fn find_split(i: &Item, node: &NodeId) -> Option<Split> {
    match i {
        Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => None,
        Item::Split(s) if &s.id == node => Some(s.clone()),
        Item::Split(s) => s.children.iter().find_map(|c| find_split(c, node)),
    }
}

// ── Caps ───────────────────────────────────────────────────────────────────────────────────────────────────────────

fn item_depth(i: &Item) -> u32 {
    match i {
        Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => 0,
        Item::Split(s) => 1 + s.children.iter().map(item_depth).max().unwrap_or(0),
    }
}

fn top_depth(t: &Top) -> u32 {
    match t {
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => 0,
        Top::Split(s) => item_depth(&Item::Split(s.clone())),
        Top::Group(g) => 1 + g.members.iter().map(item_depth).max().unwrap_or(0),
    }
}

fn item_count(i: &Item) -> u32 {
    let mut leaves = Vec::new();
    item_leaves(i, &mut leaves);
    leaves.len() as u32
}

/// Whether every split in `i` holds at most [`MAX_SPLIT`] panes.
fn splits_fit(i: &Item) -> bool {
    match i {
        Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => true,
        Item::Split(s) => item_count(i) <= MAX_SPLIT && s.children.iter().all(splits_fit),
    }
}

/// The first cap a top tab passes, as the refusal that names it.
fn top_over(t: &Top) -> Option<LayoutRefusal> {
    let full = |cap| Some(LayoutRefusal::Full { cap });
    let (fits, group) = match t {
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => (true, 0),
        Top::Split(s) => (splits_fit(&Item::Split(s.clone())), 0),
        Top::Group(g) => (g.members.iter().all(splits_fit), g.members.iter().map(item_count).sum::<u32>()),
    };
    if group > MAX_GROUP {
        full(MAX_GROUP)
    } else if !fits {
        full(MAX_SPLIT)
    } else if top_depth(t) > MAX_DEPTH {
        full(MAX_DEPTH)
    } else {
        None
    }
}

/// The first cap the stack passes.
fn stack_over(overlays: &[Overlay]) -> Option<LayoutRefusal> {
    if overlays.len() as u32 > MAX_OVERLAYS {
        return Some(LayoutRefusal::Full { cap: MAX_OVERLAYS });
    }
    let mut by_agent: BTreeMap<TerminalId, u32> = BTreeMap::new();
    let mut by_plugin: BTreeMap<&PluginId, u32> = BTreeMap::new();
    for o in overlays {
        match &o.opener {
            Opener::Agent { terminal } => *by_agent.entry(*terminal).or_default() += 1,
            Opener::Plugin { plugin } => *by_plugin.entry(plugin).or_default() += 1,
            Opener::Client { .. } | Opener::Shell => {}
        }
    }
    if by_agent.values().any(|n| *n > MAX_AGENT_OVERLAYS) {
        return Some(LayoutRefusal::Full { cap: MAX_AGENT_OVERLAYS });
    }
    if by_plugin.values().any(|n| *n > MAX_PLUGIN_OVERLAYS) {
        return Some(LayoutRefusal::Full { cap: MAX_PLUGIN_OVERLAYS });
    }
    // Agents and plugins share the places people do not keep.
    let shared = by_agent.values().sum::<u32>() + by_plugin.values().sum::<u32>();
    (shared > MAX_AGENTS_OVERLAYS).then_some(LayoutRefusal::Full { cap: MAX_AGENTS_OVERLAYS })
}

/// The new layout, normalized, or the first cap it passes.
fn checked(l: Layout) -> R {
    let l = normalize(l);
    match l.main.iter().find_map(top_over).or_else(|| stack_over(&l.overlays)) {
        Some(refusal) => Err(refusal),
        None => Ok(l),
    }
}

// ── Taking out ─────────────────────────────────────────────────────────────────────────────────────────────────────

/// What was taken out of the layout to be put elsewhere.
enum Taken {
    /// A terminal's pane or a view, with a program's menu entry when it came from a panel or the stack.
    Pane {
        leaf: Leaf,
        entry: Option<EntryId>,
    },
    Split(Split),
    Group(Group),
}

impl Taken {
    /// As members of a group or a split's children: a group gives its members.
    fn items(self) -> Vec<Item> {
        match self {
            Taken::Pane { leaf, .. } => vec![Item::from(leaf)],
            Taken::Split(s) => vec![Item::Split(s)],
            Taken::Group(g) => g.members,
        }
    }
}

/// Takes `what` out of `l`, leaving the nodes it was in as they are (normalized at the end of the intent), so
/// every other id still finds its node meanwhile.
fn take(l: &mut Layout, what: &LayoutItem) -> Option<Taken> {
    match what {
        LayoutItem::Terminal { .. }
        | LayoutItem::View { .. }
        | LayoutItem::Page { .. }
        | LayoutItem::Room { .. }
        | LayoutItem::File { .. } => {
            let leaf = what.leaf()?;
            if let Some(i) = l.main.iter().position(|x| x.leaf() == Some(leaf)) {
                l.main.remove(i);
                return Some(Taken::Pane { leaf, entry: None });
            }
            for top in &mut l.main {
                let items = match top {
                    Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {
                        continue;
                    }
                    Top::Split(s) => &mut s.children,
                    Top::Group(g) => &mut g.members,
                };
                if take_pane(items, leaf) {
                    return Some(Taken::Pane { leaf, entry: None });
                }
            }
            for zone in [&mut l.left, &mut l.right, &mut l.bottom] {
                if let Some(i) = zone.iter().position(|d| d.leaf() == leaf) {
                    let d = zone.remove(i);
                    return Some(Taken::Pane { leaf, entry: d.entry().cloned() });
                }
            }
            if let Some(i) = l.overlays.iter().position(|o| o.shows.leaf() == leaf) {
                let o = l.overlays.remove(i);
                return Some(Taken::Pane { leaf, entry: o.shows.entry().cloned() });
            }
            let Leaf::View { view } = leaf else { return None };
            let i = l.slots.iter().position(|s| *s == view)?;
            l.slots.remove(i);
            Some(Taken::Pane { leaf, entry: None })
        }
        LayoutItem::Node { node } => {
            if let Some(i) = l.main.iter().position(|x| match x {
                Top::Split(s) => &s.id == node,
                Top::Group(g) => &g.id == node,
                Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => false,
            }) {
                return match l.main.remove(i) {
                    Top::Split(s) => Some(Taken::Split(s)),
                    Top::Group(g) => Some(Taken::Group(g)),
                    Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {
                        None
                    }
                };
            }
            for top in &mut l.main {
                let items = match top {
                    Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {
                        continue;
                    }
                    Top::Split(s) => &mut s.children,
                    Top::Group(g) => &mut g.members,
                };
                if let Some(s) = take_split(items, node) {
                    return Some(Taken::Split(s));
                }
            }
            None
        }
    }
}

fn take_pane(items: &mut Vec<Item>, leaf: Leaf) -> bool {
    if let Some(i) = items.iter().position(|x| x.leaf() == Some(leaf)) {
        items.remove(i);
        return true;
    }
    items.iter_mut().any(|x| match x {
        Item::Split(s) => take_pane(&mut s.children, leaf),
        Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => false,
    })
}

fn take_split(items: &mut Vec<Item>, node: &NodeId) -> Option<Split> {
    if let Some(i) = items.iter().position(|x| matches!(x, Item::Split(s) if &s.id == node)) {
        return match items.remove(i) {
            Item::Split(s) => Some(s),
            Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => None,
        };
    }
    items.iter_mut().find_map(|x| match x {
        Item::Split(s) => take_split(&mut s.children, node),
        Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => None,
    })
}

// ── Putting ────────────────────────────────────────────────────────────────────────────────────────────────────────

/// What to do with an anchor that is not in the layout: refuse (a move: it went meanwhile), or fall back to a plain
/// last tab (an open: its terminal exists, only its place was named).
#[derive(Clone, Copy, PartialEq)]
enum Missing {
    Refuse,
    LastTab,
}

fn axis_of(side: Side) -> (Axis, bool) {
    match side {
        Side::Left => (Axis::Row, true),
        Side::Right => (Axis::Row, false),
        Side::Up => (Axis::Column, true),
        Side::Down => (Axis::Column, false),
    }
}

/// Puts `taken` where `to` says, in `l` (which no longer holds it).
fn put(mut l: Layout, taken: Taken, to: &MoveTo, missing: Missing, mint: Mint) -> R {
    match to {
        MoveTo::Tab { before } => {
            let at = match before {
                None => l.main.len(),
                Some(b) if off_main(&l, b) => return Err(LayoutRefusal::NoHost),
                Some(b) => match top_index(&l, b) {
                    Some(i) => i,
                    None if missing == Missing::LastTab => l.main.len(),
                    None => return Err(LayoutRefusal::Gone),
                },
            };
            let top = match taken {
                Taken::Pane { leaf, .. } => Top::from(leaf),
                Taken::Split(s) => Top::Split(s),
                Taken::Group(g) => Top::Group(g),
            };
            l.main.insert(at, top);
            checked(l)
        }
        MoveTo::Beside { pane, side } => {
            let anchor = LayoutItem::from(*pane);
            if off_main(&l, &anchor) {
                return Err(LayoutRefusal::NoHost);
            }
            if top_index(&l, &anchor).is_none() {
                return fallback(l, taken, missing, mint);
            }
            let item = match taken {
                Taken::Group(_) => return Err(LayoutRefusal::Nested),
                Taken::Pane { leaf, .. } => Item::from(leaf),
                Taken::Split(s) => Item::Split(s),
            };
            let (axis, first) = axis_of(*side);
            let id = mint();
            let mut item = Some(item);
            let mut wrap = |p: Item| {
                let moved = item.take().expect("one pane is wrapped");
                let children = if first { vec![moved, p] } else { vec![p, moved] };
                Item::Split(Split { id: id.clone(), name: None, axis, children })
            };
            replace_pane(&mut l, *pane, &mut wrap);
            checked(l)
        }
        MoveTo::Into { target, before } => {
            if off_main(&l, target) || before.as_ref().is_some_and(|b| off_main(&l, b)) {
                return Err(LayoutRefusal::NoHost);
            }
            let Some(at) = top_index(&l, target) else { return fallback(l, taken, missing, mint) };
            let target_top = l.main.remove(at);
            let (id, name, mut members) = match (target_top, &taken) {
                (Top::Group(g), _) => (g.id, g.name, g.members),
                // A group dropped on a tab keeps its id and name, the tab first among its members.
                (other, Taken::Group(g)) => (g.id.clone(), g.name.clone(), vec![item_of(other)]),
                (other, _) => (mint(), None, vec![item_of(other)]),
            };
            let at_member = match before {
                None => members.len(),
                Some(b) => match members.iter().position(|m| item_holds(m, b)) {
                    Some(i) => i,
                    None if missing == Missing::LastTab => members.len(),
                    None => return Err(LayoutRefusal::Gone),
                },
            };
            let incoming = taken.items();
            members.splice(at_member..at_member, incoming);
            l.main.insert(at, Top::Group(Group { id, name, members }));
            checked(l)
        }
        MoveTo::Dock { zone, before } => {
            let (leaf, entry) = match taken {
                Taken::Pane { leaf, entry } => (leaf, entry),
                Taken::Split(_) | Taken::Group(_) => return Err(LayoutRefusal::Nested),
            };
            let list = match zone {
                Zone::Left => &mut l.left,
                Zone::Right => &mut l.right,
                Zone::Bottom => &mut l.bottom,
            };
            let at = match before {
                None => list.len(),
                Some(b) => match list.iter().position(|d| d.leaf() == *b) {
                    Some(i) => i,
                    None if missing == Missing::LastTab => list.len(),
                    None => return Err(LayoutRefusal::Gone),
                },
            };
            list.insert(at, Docked::of(leaf, entry));
            checked(l)
        }
    }
}

/// An anchor that is not in the layout: refused for a move, a plain last tab for an open.
fn fallback(l: Layout, taken: Taken, missing: Missing, mint: Mint) -> R {
    match missing {
        Missing::Refuse => Err(LayoutRefusal::Gone),
        Missing::LastTab => put(l, taken, &MoveTo::Tab { before: None }, Missing::Refuse, mint),
    }
}

/// A top tab as a group member: a group never is one, so a group target is handled before this.
fn item_of(t: Top) -> Item {
    match t {
        Top::Pane { terminal } => Item::Pane { terminal },
        Top::View { placement } => Item::View { placement },
        Top::Page { page } => Item::Page { page },
        Top::Room { room } => Item::Room { room },
        Top::File { file } => Item::File { file },
        Top::Split(s) => Item::Split(s),
        Top::Group(_) => unreachable!("a group target keeps its own members"),
    }
}

/// Replaces the leaf `t` in the main area with what `f` makes of it.
fn replace_pane(l: &mut Layout, t: Leaf, f: &mut dyn FnMut(Item) -> Item) {
    fn items(list: &mut [Item], t: Leaf, f: &mut dyn FnMut(Item) -> Item) -> bool {
        for i in list.iter_mut() {
            if i.leaf() == Some(t) {
                *i = f(Item::from(t));
                return true;
            }
            if let Item::Split(s) = i
                && items(&mut s.children, t, f)
            {
                return true;
            }
        }
        false
    }
    for top in l.main.iter_mut() {
        if top.leaf() == Some(t) {
            *top = Top::from(f(Item::from(t)));
            return;
        }
        let done = match top {
            Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => false,
            Top::Split(s) => items(&mut s.children, t, f),
            Top::Group(g) => items(&mut g.members, t, f),
        };
        if done {
            return;
        }
    }
}

// ── The intents ────────────────────────────────────────────────────────────────────────────────────────────────────

/// Moves a terminal (wherever it is) or a split or group of the main area. Reorder, split, group, ungroup and docking
/// are all this one intent:
/// - `tab`: a tab of its own, before the top tab that is or holds `before`, else last;
/// - `beside`: a split with that pane, on that side; a group cannot go in a split (`nested`);
/// - `into`: the top tab that is or holds the target becomes a group with the item, the target first; a group joins
///   its members; a group moved there brings its members;
/// - `dock`: a terminal into the left, right or bottom panel.
///
/// Nothing moves into the stack. An item moved into, beside or before itself or something inside it is `nested`; a
/// panel's or the stack's terminal named as an anchor is `noHost`; an item or anchor not in the layout is `gone`.
pub fn move_item(l: &Layout, item: &LayoutItem, to: &MoveTo, mint: Mint) -> R {
    if !exists(l, item) {
        return Err(LayoutRefusal::Gone);
    }
    let anchors = to.items();
    if anchors.iter().any(|a| inside(l, item, a)) {
        return Err(LayoutRefusal::Nested);
    }
    // `into` names a top tab by anything in it: the item cannot be that tab.
    if let MoveTo::Into { target, .. } = to
        && top_index(l, target).is_some_and(|i| top_holds(&l.main[i], item) && is_top(&l.main[i], item))
    {
        return Err(LayoutRefusal::Nested);
    }
    let mut out = l.clone();
    let taken = take(&mut out, item).ok_or(LayoutRefusal::Gone)?;
    put(out, taken, to, Missing::Refuse, mint)
}

/// Whether `item` is this top tab itself.
fn is_top(t: &Top, item: &LayoutItem) -> bool {
    match (t, item) {
        (Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. }, _) => {
            t.leaf().is_some() && t.leaf() == item.leaf()
        }
        (Top::Split(s), LayoutItem::Node { node }) => &s.id == node,
        (Top::Group(g), LayoutItem::Node { node }) => &g.id == node,
        _ => false,
    }
}

fn exists(l: &Layout, item: &LayoutItem) -> bool {
    match item.leaf() {
        Some(leaf) => place_of(l, leaf).is_some(),
        None => matches!(item, LayoutItem::Node { node } if node_ids(l).contains(node)),
    }
}

/// Every split's and group's id.
fn node_ids(l: &Layout) -> BTreeSet<NodeId> {
    fn item(i: &Item, out: &mut BTreeSet<NodeId>) {
        if let Item::Split(s) = i {
            out.insert(s.id.clone());
            s.children.iter().for_each(|c| item(c, out));
        }
    }
    let mut out = BTreeSet::new();
    for t in &l.main {
        match t {
            Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {}
            Top::Split(s) => item(&Item::Split(s.clone()), &mut out),
            Top::Group(g) => {
                out.insert(g.id.clone());
                g.members.iter().for_each(|m| item(m, &mut out));
            }
        }
    }
    out
}

/// Names a split or group: the name cleaned as a label; empty (after cleaning) or `None` clears it; longer than
/// [`MAX_NAME`] characters is refused.
pub fn rename(l: &Layout, node: &NodeId, name: Option<String>) -> R {
    let name = name.map(|n| crate::label::clean(&n)).filter(|n| !n.is_empty());
    if name.as_ref().is_some_and(|n| n.chars().count() as u32 > MAX_NAME) {
        return Err(LayoutRefusal::Full { cap: MAX_NAME });
    }
    fn item(i: &mut Item, node: &NodeId, name: &Option<String>) -> bool {
        match i {
            Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => false,
            Item::Split(s) if &s.id == node => {
                s.name = name.clone();
                true
            }
            Item::Split(s) => s.children.iter_mut().any(|c| item(c, node, name)),
        }
    }
    let mut out = l.clone();
    let found = out.main.iter_mut().any(|t| match t {
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => false,
        Top::Split(s) if &s.id == node => {
            s.name = name.clone();
            true
        }
        Top::Split(s) => s.children.iter_mut().any(|c| item(c, node, &name)),
        Top::Group(g) if &g.id == node => {
            g.name = name.clone();
            true
        }
        Top::Group(g) => g.members.iter_mut().any(|m| item(m, node, &name)),
    });
    if found { checked(out) } else { Err(LayoutRefusal::Gone) }
}

/// "Ungroup all": a group's members become tabs in its place (a split member stays a split); a split's panes take its
/// place: tabs at the top, members of its group, or children of the split it is in.
pub fn dissolve(l: &Layout, node: &NodeId) -> R {
    fn panes(s: &Split) -> Vec<Item> {
        let mut leaves = Vec::new();
        item_leaves(&Item::Split(s.clone()), &mut leaves);
        leaves.into_iter().map(Item::from).collect()
    }
    fn items(list: &mut Vec<Item>, node: &NodeId) -> bool {
        if let Some(i) = list.iter().position(|x| matches!(x, Item::Split(s) if &s.id == node)) {
            let Item::Split(s) = list.remove(i) else { return false };
            let flat = panes(&s);
            list.splice(i..i, flat);
            return true;
        }
        list.iter_mut().any(|x| match x {
            Item::Split(s) => items(&mut s.children, node),
            Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => false,
        })
    }
    let mut out = l.clone();
    if let Some(i) = out.main.iter().position(|t| match t {
        Top::Split(s) => &s.id == node,
        Top::Group(g) => &g.id == node,
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => false,
    }) {
        let tops: Vec<Top> = match out.main.remove(i) {
            Top::Split(s) => panes(&s).into_iter().map(Top::from).collect(),
            Top::Group(g) => g.members.into_iter().map(Top::from).collect(),
            Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => Vec::new(),
        };
        out.main.splice(i..i, tops);
        return checked(out);
    }
    let found = out.main.iter_mut().any(|t| match t {
        Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => false,
        Top::Split(s) => items(&mut s.children, node),
        Top::Group(g) => items(&mut g.members, node),
    });
    if found { checked(out) } else { Err(LayoutRefusal::Gone) }
}

/// Places a new terminal or view. An anchor not in `l` (closed meanwhile) gives a plain last tab, or the end of the
/// panel it named; a panel's or the stack's item as an anchor is still `noHost`. `entry` is kept only in a panel.
pub fn insert(l: &Layout, pane: Docked, to: &MoveTo, mint: Mint) -> R {
    let mut out = l.clone();
    let leaf = pane.leaf();
    // A leaf already placed is moved rather than placed twice.
    let _ = take(&mut out, &LayoutItem::from(leaf));
    put(out, Taken::Pane { leaf, entry: pane.entry().cloned() }, to, Missing::LastTab, mint)
}

/// Where an agent opened into a room goes, by the person's setting; `members` are the room's, in the order they joined.
/// It goes to those that share a tab already, else to the first one: into its group, or beside it (the first on the
/// right, the next ones below the last, so columns do not get narrower each time). A tab of its own when no member is
/// in the main area, or when a cap leaves no place there.
pub fn for_member(l: &Layout, members: &[TerminalId], how: RoomMemberPlace) -> MoveTo {
    let tab = MoveTo::Tab { before: None };
    let main: Vec<(usize, TerminalId)> =
        members.iter().filter_map(|t| Some((top_index(l, &LayoutItem::Terminal { terminal: *t })?, *t))).collect();
    let shares = |(top, t): &&(usize, TerminalId)| main.iter().any(|(i, other)| i == top && other != t);
    let (anchor, shared) = match (main.iter().rev().find(shares), main.first()) {
        (Some((_, t)), _) => (*t, true),
        (None, Some((_, t))) => (*t, false),
        (None, None) => return tab,
    };
    let to = match how {
        RoomMemberPlace::Tab => return tab,
        RoomMemberPlace::Group => MoveTo::Into { target: LayoutItem::Terminal { terminal: anchor }, before: None },
        RoomMemberPlace::Split => {
            MoveTo::Beside { pane: anchor.into(), side: if shared { Side::Down } else { Side::Right } }
        }
    };
    let mut n = 0;
    let mut mint = || {
        n += 1;
        NodeId(format!("try-{n}"))
    };
    // Tried first: a full group or split must not cost the agent its start.
    match insert(l, Docked::terminal(TerminalId(u32::MAX)), &to, &mut mint) {
        Ok(_) => to,
        Err(_) => tab,
    }
}

/// The group a terminal is in.
pub fn group_of(l: &Layout, terminal: TerminalId) -> Option<NodeId> {
    match l.main.get(top_index(l, &LayoutItem::Terminal { terminal })?)? {
        Top::Group(g) => Some(g.id.clone()),
        _ => None,
    }
}

/// Puts a view in the window's slots, after `before` (else last).
pub fn put_slot(l: &Layout, view: PlacementId, before: Option<PlacementId>) -> R {
    let mut out = l.clone();
    let _ = take(&mut out, &LayoutItem::View { placement: view });
    let at = before.and_then(|b| out.slots.iter().position(|s| *s == b)).unwrap_or(out.slots.len());
    out.slots.insert(at, view);
    checked(out)
}

/// Puts an overlay on top of the stack. Past [`MAX_OVERLAYS`] in the project, [`MAX_AGENT_OVERLAYS`] opened by one agent's
/// terminal, or [`MAX_AGENTS_OVERLAYS`] opened by agents together: refused with that cap.
pub fn push_overlay(l: &Layout, overlay: Overlay) -> R {
    let mut out = l.clone();
    let _ = take(&mut out, &LayoutItem::from(overlay.shows.leaf()));
    out.overlays.push(overlay);
    checked(out)
}

/// Brings an overlay to the top of the stack; a terminal or view that is not an overlay is `gone` from the stack.
pub fn raise(l: &Layout, what: impl Into<Leaf>) -> R {
    let leaf = what.into();
    let mut out = l.clone();
    let i = out.overlays.iter().position(|o| o.shows.leaf() == leaf).ok_or(LayoutRefusal::Gone)?;
    let o = out.overlays.remove(i);
    out.overlays.push(o);
    Ok(out)
}

/// The layout without a terminal or a view, normalized; unchanged if it is not there.
pub fn remove(l: &Layout, what: impl Into<Leaf>) -> Layout {
    let mut out = l.clone();
    match take(&mut out, &LayoutItem::from(what.into())) {
        Some(_) => normalize(out),
        None => l.clone(),
    }
}

// ── The stored document ────────────────────────────────────────────────────────────────────────────────────────────

/// The layout as stored: JSON with the version inside. [`repair`] reads it back.
pub fn doc(l: &Layout) -> String {
    serde_json::json!({ "v": DOC_VERSION, "layout": l }).to_string()
}

/// Reads a stored document against the terminals, view placements, pages, rooms and files that exist, and answers a
/// valid layout whatever the bytes: panes of terminals that are gone, views whose placement is gone, and anything
/// already placed are dropped; a node id seen twice gets a fresh one; names are
/// cleaned (too long: dropped); a top tab past a cap gives its panes back as plain tabs; overlays past their caps go to
/// the bottom panel (anything else past them is dropped).
/// Every live terminal with no place then goes to the bottom panel, and is named in the second value, so the person
/// can be told; a view with no place is not placed here (its placement decides). An unreadable document places every
/// terminal so.
pub fn repair(
    doc: &str,
    live: &[TerminalId],
    views: &BTreeSet<PlacementId>,
    pages: &BTreeSet<PageId>,
    rooms: &BTreeSet<RoomId>,
    files: &BTreeSet<FileId>,
    mint: Mint,
) -> (Layout, Vec<TerminalId>) {
    #[derive(serde::Deserialize)]
    struct Stored {
        v: u32,
        layout: Layout,
    }
    let stored = serde_json::from_str::<Stored>(doc).ok().filter(|s| s.v == DOC_VERSION).map(|s| s.layout);
    let live_set: BTreeSet<TerminalId> = live.iter().copied().collect();
    let mut r =
        Repair { live: &live_set, views, pages, rooms, files, seen: BTreeSet::new(), ids: BTreeSet::new(), mint };
    let mut out = Layout::default();
    let mut moved = Vec::new();
    if let Some(l) = stored {
        for top in l.main {
            let Some(top) = r.top(top).and_then(norm_top) else { continue };
            if top_over(&top).is_some() {
                let mut leaves = Vec::new();
                top_leaves(&top, &mut leaves);
                out.main.extend(leaves.into_iter().map(Top::from));
            } else {
                out.main.push(top);
            }
        }
        for (from, to) in [(l.left, &mut out.left), (l.right, &mut out.right), (l.bottom, &mut out.bottom)] {
            to.extend(from.into_iter().filter(|d| r.claim(d.leaf())));
        }
        for mut o in l.overlays {
            if !r.claim(o.shows.leaf()) {
                continue;
            }
            o.size = o.size.filter(|s| (40..=100).contains(s));
            let mut with = out.overlays.clone();
            with.push(o.clone());
            if stack_over(&with).is_none() {
                out.overlays = with;
            } else if let Docked::Terminal { terminal, entry } = o.shows {
                moved.push(terminal);
                out.bottom.push(Docked::Terminal { terminal, entry });
            }
        }
        out.slots = l.slots.into_iter().filter(|&view| r.claim(Leaf::View { view })).collect();
    }
    for &t in live {
        if r.claim(Leaf::Terminal(t)) {
            moved.push(t);
            out.bottom.push(Docked::terminal(t));
        }
    }
    (normalize(out), moved)
}

struct Repair<'a, 'm> {
    live: &'a BTreeSet<TerminalId>,
    views: &'a BTreeSet<PlacementId>,
    pages: &'a BTreeSet<PageId>,
    rooms: &'a BTreeSet<RoomId>,
    files: &'a BTreeSet<FileId>,
    seen: BTreeSet<Leaf>,
    ids: BTreeSet<NodeId>,
    mint: Mint<'m>,
}

impl Repair<'_, '_> {
    /// Takes a leaf for a place: only a live terminal or a placement that exists, and only once.
    fn claim(&mut self, leaf: Leaf) -> bool {
        let exists = match leaf {
            Leaf::Terminal(t) => self.live.contains(&t),
            Leaf::View { view } => self.views.contains(&view),
            Leaf::Page { page } => self.pages.contains(&page),
            Leaf::Room { room } => self.rooms.contains(&room),
            Leaf::File { file } => self.files.contains(&file),
        };
        exists && self.seen.insert(leaf)
    }

    fn id(&mut self, id: NodeId) -> NodeId {
        if id.0.is_empty() || self.ids.contains(&id) {
            let mut fresh = (self.mint)();
            while self.ids.contains(&fresh) {
                fresh = (self.mint)();
            }
            self.ids.insert(fresh.clone());
            fresh
        } else {
            self.ids.insert(id.clone());
            id
        }
    }

    fn name(name: Option<String>) -> Option<String> {
        name.map(|n| crate::label::clean(&n)).filter(|n| !n.is_empty() && n.chars().count() as u32 <= MAX_NAME)
    }

    fn item(&mut self, i: Item) -> Option<Item> {
        match i {
            Item::Pane { .. } | Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => {
                i.leaf().filter(|&leaf| self.claim(leaf)).map(Item::from)
            }
            Item::Split(s) => {
                let id = self.id(s.id);
                let children = s.children.into_iter().filter_map(|c| self.item(c)).collect();
                Some(Item::Split(Split { id, name: Self::name(s.name), axis: s.axis, children }))
            }
        }
    }

    fn top(&mut self, t: Top) -> Option<Top> {
        match t {
            Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {
                t.leaf().filter(|&leaf| self.claim(leaf)).map(Top::from)
            }
            Top::Split(s) => self.item(Item::Split(s)).map(Top::from),
            Top::Group(g) => {
                let id = self.id(g.id);
                let members = g.members.into_iter().filter_map(|m| self.item(m)).collect();
                Some(Top::Group(Group { id, name: Self::name(g.name), members }))
            }
        }
    }
}

#[cfg(test)]
mod tests;
