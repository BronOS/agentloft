//! `layout.*`: a project's layout, owned by the daemon (foundations §3): the main area's tabs, each a pane, a split
//! or a group, the panels' docked programs, and the stack of overlays. Clients change it with small intents that name
//! ids, and get the whole document back in `layout.changed`. What a client shows of it (the selected tab, a group's
//! shown member, focus, sizes) is the client's own and never sent.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{ProjectId, TabInfo, TerminalId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;
use crate::plugin::{FileId, Leaf, PageId, PlacementId, PluginId, RoomId};

/// A split's or a group's id, minted by the daemon. It lives as long as its node and is never reused.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct NodeId(pub String);

/// A New tab menu entry's id.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct EntryId(pub String);

/// Which way a split lays out its children: side by side (`row`) or one above the other (`column`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Axis {
    Row,
    Column,
}

/// Panes side by side or one above the other. Its children are panes or splits of the other axis.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Split {
    pub id: NodeId,
    /// A person's name for it; without one the client joins its members' titles.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    pub axis: Axis,
    pub children: Vec<Item>,
}

/// Tabs that share one place in the tab row, one shown at a time (which one is each client's own).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Group {
    pub id: NodeId,
    /// A person's name for it; without one the client shows its first member's title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    pub members: Vec<Item>,
}

/// What a split or a group holds: a terminal's pane, a plugin view's placement, a page, a room, a file, or a
/// split. A pane's identity is its terminal; a view's, its placement.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Item {
    Pane { terminal: TerminalId },
    View { placement: PlacementId },
    Page { page: PageId },
    Room { room: RoomId },
    File { file: FileId },
    Split(Split),
}

impl Item {
    /// The leaf it is, if it is one.
    pub fn leaf(&self) -> Option<Leaf> {
        match self {
            Item::Pane { terminal } => Some(Leaf::Terminal(*terminal)),
            Item::View { placement } => Some(Leaf::View { view: *placement }),
            Item::Page { page } => Some(Leaf::Page { page: *page }),
            Item::Room { room } => Some(Leaf::Room { room: *room }),
            Item::File { file } => Some(Leaf::File { file: *file }),
            Item::Split(_) => None,
        }
    }
}

impl From<Leaf> for Item {
    fn from(leaf: Leaf) -> Item {
        match leaf {
            Leaf::Terminal(terminal) => Item::Pane { terminal },
            Leaf::View { view } => Item::View { placement: view },
            Leaf::Page { page } => Item::Page { page },
            Leaf::Room { room } => Item::Room { room },
            Leaf::File { file } => Item::File { file },
        }
    }
}

/// One tab of the main area: a pane, a split, or a group. No group sits inside a split or a group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Top {
    Pane { terminal: TerminalId },
    View { placement: PlacementId },
    Page { page: PageId },
    Room { room: RoomId },
    File { file: FileId },
    Split(Split),
    Group(Group),
}

impl Top {
    /// The leaf it is, if it is one.
    pub fn leaf(&self) -> Option<Leaf> {
        match self {
            Top::Pane { terminal } => Some(Leaf::Terminal(*terminal)),
            Top::View { placement } => Some(Leaf::View { view: *placement }),
            Top::Page { page } => Some(Leaf::Page { page: *page }),
            Top::Room { room } => Some(Leaf::Room { room: *room }),
            Top::File { file } => Some(Leaf::File { file: *file }),
            Top::Split(_) | Top::Group(_) => None,
        }
    }
}

impl From<Item> for Top {
    fn from(item: Item) -> Top {
        match item {
            Item::Pane { terminal } => Top::Pane { terminal },
            Item::View { placement } => Top::View { placement },
            Item::Page { page } => Top::Page { page },
            Item::Room { room } => Top::Room { room },
            Item::File { file } => Top::File { file },
            Item::Split(split) => Top::Split(split),
        }
    }
}

impl From<Leaf> for Top {
    fn from(leaf: Leaf) -> Top {
        Top::from(Item::from(leaf))
    }
}

/// A panel's tab, or what an overlay shows: a program, or a plugin view's placement. A program's `entry` names the New
/// tab menu entry it was opened from, while it stays in a panel or the stack: a second press of that entry shows this
/// one instead of starting another. Untagged, so a document stored before views reads unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum Docked {
    Terminal {
        terminal: TerminalId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        entry: Option<EntryId>,
    },
    View {
        placement: PlacementId,
    },
    Page {
        page: PageId,
    },
    Room {
        room: RoomId,
    },
    File {
        file: FileId,
    },
}

impl Docked {
    /// A program with no menu entry.
    pub fn terminal(terminal: TerminalId) -> Docked {
        Docked::Terminal { terminal, entry: None }
    }

    pub fn leaf(&self) -> Leaf {
        match self {
            Docked::Terminal { terminal, .. } => Leaf::Terminal(*terminal),
            Docked::View { placement } => Leaf::View { view: *placement },
            Docked::Page { page } => Leaf::Page { page: *page },
            Docked::Room { room } => Leaf::Room { room: *room },
            Docked::File { file } => Leaf::File { file: *file },
        }
    }

    /// The program's menu entry; a view has none.
    pub fn entry(&self) -> Option<&EntryId> {
        match self {
            Docked::Terminal { entry, .. } => entry.as_ref(),
            Docked::View { .. } | Docked::Page { .. } | Docked::Room { .. } | Docked::File { .. } => None,
        }
    }

    /// The leaf, with a program's menu entry kept.
    pub fn of(leaf: Leaf, entry: Option<EntryId>) -> Docked {
        match leaf {
            Leaf::Terminal(terminal) => Docked::Terminal { terminal, entry },
            Leaf::View { view } => Docked::View { placement: view },
            Leaf::Page { page } => Docked::Page { page },
            Leaf::Room { room } => Docked::Room { room },
            Leaf::File { file } => Docked::File { file },
        }
    }
}

/// Who opened an overlay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Opener {
    /// A person's act in a client: that connection.
    Client { connection: u32 },
    /// `aloft` at a shell prompt on this machine.
    Shell,
    /// `aloft` inside a terminal: that terminal.
    Agent { terminal: TerminalId },
    /// A plugin's backend.
    Plugin { plugin: PluginId },
}

/// A program or a plugin view over the window, in the stack of overlays.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Overlay {
    /// What it shows: `{ terminal, entry? }` or `{ placement }`, beside the fields below.
    #[serde(flatten)]
    #[ts(flatten)]
    pub shows: Docked,
    /// Percent of the window's width and height, 40 to 100; without it the `overlaySize` setting applies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub size: Option<u8>,
    pub opener: Opener,
}

/// One project's layout. Every live terminal of the project sits in exactly one place.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Layout {
    /// The tab row, in order.
    pub main: Vec<Top>,
    /// The left, right and bottom panels: a tab each, in order.
    pub left: Vec<Docked>,
    pub right: Vec<Docked>,
    pub bottom: Vec<Docked>,
    /// In the order they opened: the last one is on top, and the only one shown.
    pub overlays: Vec<Overlay>,
    /// Plugin views in the window's small slots, in order.
    #[serde(default)]
    pub slots: Vec<PlacementId>,
}

/// A project's layout as `state.sync` gives it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProjectLayout {
    pub project: ProjectId,
    /// Counts the project's layout changes; an intent answers the `rev` that holds it. A guest's is always 0.
    pub rev: u32,
    pub layout: Layout,
    /// The terminals the daemon put in the bottom panel at its start because they had no place, so a client can say
    /// so. A guest's is always empty.
    pub repaired: Vec<TerminalId>,
}

/// What an intent moves: a terminal's pane, a view's placement, or a split or group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LayoutItem {
    Terminal { terminal: TerminalId },
    View { placement: PlacementId },
    Page { page: PageId },
    Room { room: RoomId },
    File { file: FileId },
    Node { node: NodeId },
}

impl LayoutItem {
    /// The leaf it names, if it names one.
    pub fn leaf(&self) -> Option<Leaf> {
        match self {
            LayoutItem::Terminal { terminal } => Some(Leaf::Terminal(*terminal)),
            LayoutItem::View { placement } => Some(Leaf::View { view: *placement }),
            LayoutItem::Page { page } => Some(Leaf::Page { page: *page }),
            LayoutItem::Room { room } => Some(Leaf::Room { room: *room }),
            LayoutItem::File { file } => Some(Leaf::File { file: *file }),
            LayoutItem::Node { .. } => None,
        }
    }
}

impl From<Leaf> for LayoutItem {
    fn from(leaf: Leaf) -> LayoutItem {
        match leaf {
            Leaf::Terminal(terminal) => LayoutItem::Terminal { terminal },
            Leaf::View { view } => LayoutItem::View { placement: view },
            Leaf::Page { page } => LayoutItem::Page { page },
            Leaf::Room { room } => LayoutItem::Room { room },
            Leaf::File { file } => LayoutItem::File { file },
        }
    }
}

/// Which side of a pane a split puts the moved item on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Left,
    Right,
    Up,
    Down,
}

/// A panel a terminal can dock in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Zone {
    Left,
    Right,
    Bottom,
}

/// Where an intent puts its item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MoveTo {
    /// A tab of its own in the tab row, before `before` (else last). Takes a pane out of its split or group.
    Tab {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        before: Option<LayoutItem>,
    },
    /// Beside a pane or a view: a split with it.
    Beside { pane: Leaf, side: Side },
    /// Into a tab: a group with it, or into its group.
    Into {
        target: LayoutItem,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        before: Option<LayoutItem>,
    },
    /// Docked in a panel, before `before` (else last).
    Dock {
        #[serde(rename = "where")]
        #[ts(rename = "where")]
        zone: Zone,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        before: Option<Leaf>,
    },
}

/// Why an intent changed nothing, so a client can say so.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LayoutRefusal {
    /// A terminal or node it names went meanwhile.
    Gone,
    /// It would pass a cap; `cap` is the number.
    Full { cap: u32 },
    /// It would put a group inside a split or a group.
    Nested,
    /// Nothing can show it there: a panel's or the stack's item named as an anchor, or a view in a host its manifest
    /// does not list.
    NoHost,
}

impl MoveTo {
    /// The terminals and nodes it names, for the target: each must be in the project's layout.
    pub fn items(&self) -> Vec<LayoutItem> {
        match self {
            MoveTo::Tab { before } => before.iter().cloned().collect(),
            MoveTo::Beside { pane, .. } => vec![LayoutItem::from(*pane)],
            MoveTo::Into { target, before } => std::iter::once(target.clone()).chain(before.iter().cloned()).collect(),
            MoveTo::Dock { before, .. } => before.iter().map(|&leaf| LayoutItem::from(leaf)).collect(),
        }
    }
}

// ---- layout.move, layout.rename, layout.dissolve ----------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct LayoutMoveParams {
    pub project: ProjectId,
    pub item: LayoutItem,
    pub to: MoveTo,
}

/// What a layout change answers: the `rev` that holds it (the current one when it changed nothing).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct LayoutResult {
    pub rev: u32,
}

pub struct LayoutMove;

impl Method for LayoutMove {
    const NAME: &'static str = "layout.move";
    const DOC: &'static str =
        "Move a pane, split or group: reorder, split beside a pane, group into a tab, take out as a tab, or dock.";
    const CAPABILITY: Capability = Capability::LayoutEdit;
    type Params = LayoutMoveParams;
    type Result = LayoutResult;
    fn target(params: &LayoutMoveParams) -> Target {
        let mut items = vec![params.item.clone()];
        items.extend(params.to.items());
        Target::Layout { project: params.project.clone(), items }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct LayoutRenameParams {
    pub project: ProjectId,
    pub node: NodeId,
    /// The person's name for the split or group; an empty one clears it.
    pub name: String,
}

pub struct LayoutRename;

impl Method for LayoutRename {
    const NAME: &'static str = "layout.rename";
    const DOC: &'static str = "Name a split or a group; an empty name clears it.";
    const CAPABILITY: Capability = Capability::LayoutEdit;
    type Params = LayoutRenameParams;
    type Result = LayoutResult;
    fn target(params: &LayoutRenameParams) -> Target {
        Target::Layout { project: params.project.clone(), items: vec![LayoutItem::Node { node: params.node.clone() }] }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct LayoutDissolveParams {
    pub project: ProjectId,
    pub node: NodeId,
}

pub struct LayoutDissolve;

impl Method for LayoutDissolve {
    const NAME: &'static str = "layout.dissolve";
    const DOC: &'static str =
        "\"Ungroup all\": a split's panes or a group's members become tabs (a split in a group stays a split).";
    const CAPABILITY: Capability = Capability::LayoutEdit;
    type Params = LayoutDissolveParams;
    type Result = LayoutResult;
    fn target(params: &LayoutDissolveParams) -> Target {
        Target::Layout { project: params.project.clone(), items: vec![LayoutItem::Node { node: params.node.clone() }] }
    }
}

// ---- events ---------------------------------------------------------------------------------------------------

/// `layout.changed`'s data: a project's whole layout, and its tabs, in one event so no client sees a place without its
/// terminal or the reverse.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LayoutChangedData {
    pub project: ProjectId,
    pub rev: u32,
    pub layout: Layout,
    /// Every terminal of the project the receiver may see.
    pub tabs: Vec<TabInfo>,
}

pub struct LayoutChanged;

impl Event for LayoutChanged {
    const TOPIC: &'static str = "layout.changed";
    const DOC: &'static str = "A project's layout or its list of terminals changed: opened, closed, moved, renamed.";
    const CAPABILITY: Capability = Capability::ProjectRead;
    type Data = LayoutChangedData;
    fn target(data: &LayoutChangedData) -> Target {
        Target::Project(data.project.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The shapes as a client writes them: tags, optional fields absent (never null), `where` for a dock.
    #[test]
    fn the_wire_shapes_read_and_write_as_documented() {
        let layout = Layout {
            main: vec![
                Top::Pane { terminal: TerminalId(1) },
                Top::Group(Group {
                    id: NodeId("n1".into()),
                    name: None,
                    members: vec![
                        Item::Pane { terminal: TerminalId(2) },
                        Item::Split(Split {
                            id: NodeId("n2".into()),
                            name: Some("work".into()),
                            axis: Axis::Row,
                            children: vec![
                                Item::Pane { terminal: TerminalId(3) },
                                Item::Pane { terminal: TerminalId(4) },
                            ],
                        }),
                    ],
                }),
            ],
            bottom: vec![Docked::Terminal { terminal: TerminalId(5), entry: Some(EntryId("logs".into())) }],
            overlays: vec![Overlay { shows: Docked::terminal(TerminalId(6)), size: Some(80), opener: Opener::Shell }],
            ..Layout::default()
        };
        let wire = json!({
            "main": [
                {"kind": "pane", "terminal": 1},
                {"kind": "group", "id": "n1", "members": [
                    {"kind": "pane", "terminal": 2},
                    {"kind": "split", "id": "n2", "name": "work", "axis": "row", "children": [
                        {"kind": "pane", "terminal": 3}, {"kind": "pane", "terminal": 4}
                    ]}
                ]}
            ],
            "left": [],
            "right": [],
            "bottom": [{"terminal": 5, "entry": "logs"}],
            "overlays": [{"terminal": 6, "size": 80, "opener": {"kind": "shell"}}]
        });
        // Read as it was written before views; written with the slots.
        assert_eq!(serde_json::from_value::<Layout>(wire.clone()).unwrap(), layout);
        let mut with_slots = wire;
        with_slots["slots"] = json!([]);
        assert_eq!(serde_json::to_value(&layout).unwrap(), with_slots);

        // A view in each place a terminal goes, and in a slot.
        let views = Layout {
            main: vec![Top::View { placement: PlacementId(1) }],
            right: vec![Docked::View { placement: PlacementId(2) }],
            overlays: vec![Overlay {
                shows: Docked::View { placement: PlacementId(3) },
                size: None,
                opener: Opener::Plugin { plugin: PluginId("acme.notes".into()) },
            }],
            slots: vec![PlacementId(4)],
            ..Layout::default()
        };
        let wire = json!({
            "main": [{"kind": "view", "placement": 1}],
            "left": [],
            "right": [{"placement": 2}],
            "bottom": [],
            "overlays": [{"placement": 3, "opener": {"kind": "plugin", "plugin": "acme.notes"}}],
            "slots": [4]
        });
        assert_eq!(serde_json::to_value(&views).unwrap(), wire);
        assert_eq!(serde_json::from_value::<Layout>(wire).unwrap(), views);
        let beside = MoveTo::Beside { pane: Leaf::View { view: PlacementId(1) }, side: Side::Left };
        assert_eq!(
            serde_json::to_value(&beside).unwrap(),
            json!({"kind": "beside", "pane": {"view": 1}, "side": "left"})
        );
        let beside = MoveTo::Beside { pane: Leaf::Terminal(TerminalId(2)), side: Side::Left };
        assert_eq!(serde_json::to_value(&beside).unwrap(), json!({"kind": "beside", "pane": 2, "side": "left"}));

        // An open file, in each place it goes.
        let files = Layout {
            main: vec![Top::File { file: FileId(1) }],
            right: vec![Docked::File { file: FileId(2) }],
            overlays: vec![Overlay { shows: Docked::File { file: FileId(3) }, size: None, opener: Opener::Shell }],
            ..Layout::default()
        };
        let wire = json!({
            "main": [{"kind": "file", "file": 1}],
            "left": [],
            "right": [{"file": 2}],
            "bottom": [],
            "overlays": [{"file": 3, "opener": {"kind": "shell"}}],
            "slots": []
        });
        assert_eq!(serde_json::to_value(&files).unwrap(), wire);
        assert_eq!(serde_json::from_value::<Layout>(wire).unwrap(), files);
        let beside = MoveTo::Beside { pane: Leaf::File { file: FileId(1) }, side: Side::Left };
        let wire = json!({"kind": "beside", "pane": {"file": 1}, "side": "left"});
        assert_eq!(serde_json::from_value::<MoveTo>(wire.clone()).unwrap(), beside);
        assert_eq!(serde_json::to_value(&beside).unwrap(), wire);

        let dock = MoveTo::Dock { zone: Zone::Bottom, before: None };
        assert_eq!(serde_json::to_value(&dock).unwrap(), json!({"kind": "dock", "where": "bottom"}));
        let refusal = serde_json::to_value(LayoutRefusal::NoHost).unwrap();
        assert_eq!(refusal, json!({"kind": "noHost"}));
        let into: MoveTo =
            serde_json::from_value(json!({"kind": "into", "target": {"kind": "node", "node": "n1"}})).unwrap();
        assert_eq!(into, MoveTo::Into { target: LayoutItem::Node { node: NodeId("n1".into()) }, before: None });
    }

    /// A group is never an `Item`: a split's children and a group's members cannot hold one.
    #[test]
    fn a_group_does_not_read_as_an_item() {
        let group = json!({"kind": "group", "id": "n1", "members": []});
        assert!(serde_json::from_value::<Item>(group.clone()).is_err());
        assert!(serde_json::from_value::<Top>(group).is_ok());
    }
}
