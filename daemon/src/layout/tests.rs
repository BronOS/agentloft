use std::collections::BTreeSet;

use agentloft_protocol::{
    Axis, Docked, EntryId, FileId, Group, Item, Layout, LayoutItem, LayoutRefusal, Leaf, MoveTo, NodeId, Opener,
    Overlay, PageId, PlacementId, PluginId, Side, Split, TerminalId, Top, Zone,
};
use proptest::prelude::*;

use super::*;

fn t(n: u32) -> TerminalId {
    TerminalId(n)
}

fn term(n: u32) -> LayoutItem {
    LayoutItem::Terminal { terminal: t(n) }
}

fn v(n: u32) -> PlacementId {
    PlacementId(n)
}

fn vleaf(n: u32) -> Leaf {
    Leaf::View { view: v(n) }
}

fn view(n: u32) -> LayoutItem {
    LayoutItem::View { placement: v(n) }
}

fn vpane(n: u32) -> Item {
    Item::View { placement: v(n) }
}

fn vtop(n: u32) -> Top {
    Top::View { placement: v(n) }
}

fn vdocked(n: u32) -> Docked {
    Docked::View { placement: v(n) }
}

fn plugin(name: &str) -> Opener {
    Opener::Plugin { plugin: PluginId(name.into()) }
}

fn voverlay(n: u32, opener: Opener) -> Overlay {
    Overlay { shows: vdocked(n), size: None, opener }
}

/// No placement exists.
fn no_views() -> BTreeSet<PlacementId> {
    BTreeSet::new()
}

fn node(id: &str) -> LayoutItem {
    LayoutItem::Node { node: NodeId(id.into()) }
}

fn pane(n: u32) -> Item {
    Item::Pane { terminal: t(n) }
}

fn top(n: u32) -> Top {
    Top::Pane { terminal: t(n) }
}

fn split(id: &str, axis: Axis, children: Vec<Item>) -> Split {
    Split { id: NodeId(id.into()), name: None, axis, children }
}

fn group(id: &str, members: Vec<Item>) -> Top {
    Top::Group(Group { id: NodeId(id.into()), name: None, members })
}

fn tab() -> MoveTo {
    MoveTo::Tab { before: None }
}

fn into(target: LayoutItem) -> MoveTo {
    MoveTo::Into { target, before: None }
}

fn beside(n: u32, side: Side) -> MoveTo {
    MoveTo::Beside { pane: t(n).into(), side }
}

fn dock(zone: Zone) -> MoveTo {
    MoveTo::Dock { zone, before: None }
}

fn docked(n: u32) -> Docked {
    Docked::terminal(t(n))
}

fn overlay(n: u32, opener: Opener) -> Overlay {
    Overlay { shows: docked(n), size: None, opener }
}

/// A mint that counts: "m1", "m2", …
fn counter() -> impl FnMut() -> NodeId {
    let mut n = 0;
    move || {
        n += 1;
        NodeId(format!("m{n}"))
    }
}

fn mv(l: &Layout, item: &LayoutItem, to: &MoveTo) -> Result<Layout, LayoutRefusal> {
    move_item(l, item, to, &mut counter())
}

/// Everything that makes a layout valid, for the live terminals `live` and the placements that exist `views` (each
/// view placed at most once, none foreign). `Err` says what is wrong.
fn valid(l: &Layout, live: &BTreeSet<TerminalId>, views: &BTreeSet<PlacementId>) -> Result<(), String> {
    let all = leaves(l);
    if all.iter().collect::<BTreeSet<_>>().len() != all.len() {
        return Err(format!("a leaf placed twice: {all:?}"));
    }
    let set: BTreeSet<TerminalId> = terminals(l).into_iter().collect();
    if &set != live {
        return Err(format!("placed {set:?}, live {live:?}"));
    }
    let placed: BTreeSet<PlacementId> = placements(l).into_iter().collect();
    if !placed.is_subset(views) {
        return Err(format!("views {placed:?}, existing {views:?}"));
    }
    if normalize(l.clone()) != *l {
        return Err("not normalized".into());
    }
    let mut ids = BTreeSet::new();
    fn item(i: &Item, parent: Option<Axis>, ids: &mut BTreeSet<NodeId>) -> Result<(), String> {
        if let Item::Split(s) = i {
            if s.children.len() < 2 {
                return Err(format!("split {:?} with {} children", s.id, s.children.len()));
            }
            if parent == Some(s.axis) {
                return Err(format!("split {:?} inside a split of its axis", s.id));
            }
            if !ids.insert(s.id.clone()) {
                return Err(format!("node id {:?} twice", s.id));
            }
            for c in &s.children {
                item(c, Some(s.axis), ids)?;
            }
        }
        Ok(())
    }
    for top in &l.main {
        match top {
            Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {}
            Top::Split(s) => item(&Item::Split(s.clone()), None, &mut ids)?,
            Top::Group(g) => {
                if g.members.len() < 2 {
                    return Err(format!("group {:?} with {} members", g.id, g.members.len()));
                }
                if !ids.insert(g.id.clone()) {
                    return Err(format!("node id {:?} twice", g.id));
                }
                for m in &g.members {
                    item(m, None, &mut ids)?;
                }
            }
        }
        if let Some(over) = top_over(top) {
            return Err(format!("a tab past a cap: {over:?}"));
        }
    }
    if let Some(over) = stack_over(&l.overlays) {
        return Err(format!("the stack past a cap: {over:?}"));
    }
    if let Some(o) = l.overlays.iter().find(|o| o.size.is_some_and(|s| !(40..=100).contains(&s))) {
        return Err(format!("an overlay size out of bounds: {o:?}"));
    }
    Ok(())
}

fn placed_rooms(l: &Layout) -> BTreeSet<RoomId> {
    let room = |leaf| match leaf {
        Leaf::Room { room } => Some(room),
        _ => None,
    };
    leaves(l).into_iter().filter_map(room).collect()
}

fn placed_files(l: &Layout) -> BTreeSet<FileId> {
    let file = |leaf| match leaf {
        Leaf::File { file } => Some(file),
        _ => None,
    };
    leaves(l).into_iter().filter_map(file).collect()
}

fn placed_pages(l: &Layout) -> BTreeSet<PageId> {
    let page = |leaf| match leaf {
        Leaf::Page { page } => Some(page),
        _ => None,
    };
    leaves(l).into_iter().filter_map(page).collect()
}

// ── Random intents ─────────────────────────────────────────────────────────────────────────────────────────────────

/// One random intent, as bytes the applier reads against the layout of the moment, so most name what is there.
type Raw = (u8, u8, u8, u8, u8);

fn raw_intents(max: usize) -> impl Strategy<Value = Vec<Raw>> {
    proptest::collection::vec(any::<Raw>(), 0..max)
}

/// A world the intents run in: the layout, its live terminals, the ids minted so far and every node id ever seen.
struct World {
    l: Layout,
    live: BTreeSet<TerminalId>,
    views: BTreeSet<PlacementId>,
    pages: BTreeSet<PageId>,
    rooms: BTreeSet<RoomId>,
    files: BTreeSet<FileId>,
    next_terminal: u32,
    next_view: u32,
    next_page: u32,
    minted: u32,
    ever: BTreeSet<NodeId>,
    refused: u32,
}

impl World {
    fn new() -> World {
        World {
            l: Layout::default(),
            live: BTreeSet::new(),
            views: BTreeSet::new(),
            pages: BTreeSet::new(),
            rooms: BTreeSet::new(),
            files: BTreeSet::new(),
            next_terminal: 1,
            next_view: 1,
            next_page: 1,
            minted: 0,
            ever: BTreeSet::new(),
            refused: 0,
        }
    }

    /// A terminal or a view of the layout, or one that is not there.
    fn pick_leaf(&self, k: u8) -> Leaf {
        let all = leaves(&self.l);
        if k == 255 || all.is_empty() {
            Leaf::Terminal(t(9999))
        } else if k == 253 {
            vleaf(9999)
        } else {
            all[k as usize % all.len()]
        }
    }

    fn pick_item(&self, k: u8) -> LayoutItem {
        let nodes: Vec<NodeId> = node_ids(&self.l).into_iter().collect();
        if k.is_multiple_of(3) && !nodes.is_empty() {
            LayoutItem::Node { node: nodes[k as usize / 3 % nodes.len()].clone() }
        } else if k == 254 {
            node("never")
        } else {
            LayoutItem::from(self.pick_leaf(k))
        }
    }

    fn pick_to(&self, kind: u8, a: u8, b: u8) -> MoveTo {
        let side = [Side::Left, Side::Right, Side::Up, Side::Down][b as usize % 4];
        let maybe = |k: u8| (k % 2 == 1).then(|| self.pick_item(k / 2));
        match kind % 4 {
            0 => MoveTo::Tab { before: maybe(a) },
            1 => MoveTo::Beside { pane: self.pick_leaf(a), side },
            2 => MoveTo::Into { target: self.pick_item(a), before: maybe(b) },
            _ => MoveTo::Dock {
                zone: [Zone::Left, Zone::Right, Zone::Bottom][b as usize % 3],
                before: (a % 2 == 1).then(|| self.pick_leaf(a / 2)),
            },
        }
    }

    /// Applies one intent; checks the invariants of what it answers; returns the old layout and the answer.
    fn apply(&mut self, (op, a, b, c, d): Raw) -> (Layout, Result<Layout, LayoutRefusal>) {
        let old = self.l.clone();
        let mut minted_now = BTreeSet::new();
        let mut count = self.minted;
        let mut mint = || {
            count += 1;
            let id = NodeId(format!("m{count}"));
            minted_now.insert(id.clone());
            id
        };
        let mut live = self.live.clone();
        let mut views = self.views.clone();
        let mut pages = self.pages.clone();
        let mut rooms = self.rooms.clone();
        let mut files = self.files.clone();
        let result = match op % 12 {
            0 | 1 => {
                let new = t(self.next_terminal);
                self.next_terminal += 1;
                live.insert(new);
                let entry = (d % 2 == 1).then(|| EntryId(format!("e{}", d % 4)));
                insert(&self.l, Docked::Terminal { terminal: new, entry }, &self.pick_to(b, c, d), &mut mint)
            }
            11 => {
                let new = PageId(self.next_page);
                self.next_page += 1;
                // A page, a room or a file, by the same count of ids.
                let shows = match a % 3 {
                    0 => {
                        pages.insert(new);
                        Docked::Page { page: new }
                    }
                    1 => {
                        rooms.insert(RoomId(new.0));
                        Docked::Room { room: RoomId(new.0) }
                    }
                    _ => {
                        files.insert(FileId(new.0));
                        Docked::File { file: FileId(new.0) }
                    }
                };
                if a % 7 == 6 {
                    push_overlay(&self.l, Overlay { shows, size: None, opener: Opener::Shell })
                } else {
                    insert(&self.l, shows, &self.pick_to(b, c, d), &mut mint)
                }
            }
            9 => {
                let new = v(self.next_view);
                self.next_view += 1;
                views.insert(new);
                insert(&self.l, Docked::View { placement: new }, &self.pick_to(b, c, d), &mut mint)
            }
            10 => {
                let new = v(self.next_view);
                self.next_view += 1;
                views.insert(new);
                if a % 2 == 0 {
                    let before = match self.pick_leaf(b) {
                        Leaf::View { view } if c % 2 == 1 => Some(view),
                        _ => None,
                    };
                    put_slot(&self.l, new, before)
                } else {
                    let opener = match b % 3 {
                        0 => Opener::Client { connection: u32::from(c) },
                        _ => plugin(["p", "q", "r"][usize::from(c % 3)]),
                    };
                    push_overlay(&self.l, Overlay { shows: Docked::View { placement: new }, size: None, opener })
                }
            }
            2 => {
                let new = t(self.next_terminal);
                self.next_terminal += 1;
                live.insert(new);
                let opener = match a % 4 {
                    0 => Opener::Shell,
                    1 => Opener::Client { connection: u32::from(b) },
                    2 => plugin(["p", "q", "r"][usize::from(b % 3)]),
                    _ => Opener::Agent { terminal: self.pick_leaf(b).terminal().unwrap_or(t(9999)) },
                };
                let size = (c % 2 == 1).then_some(40 + d % 61);
                push_overlay(&self.l, Overlay { shows: docked(new.0), size, opener })
            }
            3 | 4 => move_item(&self.l, &self.pick_item(a), &self.pick_to(b, c, d), &mut mint),
            5 => match self.pick_item(a) {
                LayoutItem::Node { node } => rename(
                    &self.l,
                    &node,
                    (b % 3 != 0).then(|| format!("name {c}\n\u{202E}{}", "x".repeat(d as usize))),
                ),
                LayoutItem::Terminal { .. }
                | LayoutItem::View { .. }
                | LayoutItem::Page { .. }
                | LayoutItem::Room { .. }
                | LayoutItem::File { .. } => rename(&self.l, &NodeId("never".into()), None),
            },
            6 => match self.pick_item(a) {
                LayoutItem::Node { node } => dissolve(&self.l, &node),
                LayoutItem::Terminal { .. }
                | LayoutItem::View { .. }
                | LayoutItem::Page { .. }
                | LayoutItem::Room { .. }
                | LayoutItem::File { .. } => dissolve(&self.l, &NodeId("never".into())),
            },
            7 => raise(&self.l, self.pick_leaf(a)),
            _ => {
                let gone = self.pick_leaf(a);
                match gone {
                    Leaf::Terminal(t) => live.remove(&t),
                    Leaf::View { view } => views.remove(&view),
                    Leaf::Page { page } => pages.remove(&page),
                    Leaf::Room { room } => rooms.remove(&room),
                    Leaf::File { file } => files.remove(&file),
                };
                Ok(remove(&self.l, gone))
            }
        };
        self.minted = count;
        match &result {
            Ok(new) => {
                if let Err(why) = valid(new, &live, &views) {
                    panic!("{why}\nintent {:?}\nbefore {old:#?}\nafter {new:#?}", (op, a, b, c, d));
                }
                let placed: BTreeSet<PlacementId> = placements(new).into_iter().collect();
                assert_eq!(placed, views, "every view placed");
                assert_eq!(placed_pages(new), pages, "every page placed");
                assert_eq!(placed_rooms(new), rooms, "every room placed");
                assert_eq!(placed_files(new), files, "every file placed");
                let before = node_ids(&old);
                for id in node_ids(new) {
                    if !before.contains(&id) {
                        assert!(minted_now.contains(&id), "{id:?} came from nowhere");
                        assert!(!self.ever.contains(&id), "{id:?} reused");
                    }
                }
                self.ever.extend(node_ids(new));
                self.l = new.clone();
                self.live = live;
                self.views = views;
                self.pages = pages;
                self.rooms = rooms;
                self.files = files;
            }
            Err(_) => self.refused += 1,
        }
        (old, result)
    }
}

/// A layout made by random intents, valid by construction.
fn built(raw: &[Raw]) -> World {
    let mut w = World::new();
    for &r in raw {
        let _ = w.apply(r);
    }
    w
}

/// The random intents are not idle: over a fixed stream they make groups, splits in groups, panels, overlays and
/// refusals of every kind, so the properties above are about real layouts.
#[test]
fn random_intents_reach_every_shape() {
    let mut seed: u64 = 0x2545_f491_4f6c_dd1d;
    let mut byte = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed >> 24) as u8
    };
    let (mut groups, mut split_members, mut docked, mut left, mut overlays, mut depth) = (0, 0, 0, 0, 0, 0);
    let (mut main_views, mut docked_views, mut overlay_views, mut slots, mut plugin_overlays) = (0, 0, 0, 0, 0);
    let (mut main_files, mut docked_files, mut overlay_files) = (0, 0, 0);
    let mut refusals = BTreeSet::new();
    for _ in 0..40 {
        let mut w = World::new();
        for _ in 0..200 {
            let raw = (byte(), byte(), byte(), byte(), byte());
            if let (_, Err(why)) = w.apply(raw) {
                refusals.insert(format!("{why:?}").split([' ', '{']).next().unwrap_or("").to_string());
            }
            for top in &w.l.main {
                depth = depth.max(top_depth(top));
                if let Top::Group(g) = top {
                    groups += 1;
                    split_members += g.members.iter().filter(|m| matches!(m, Item::Split(_))).count();
                }
            }
            docked += w.l.right.len() + w.l.bottom.len();
            left += w.l.left.len();
            overlays += w.l.overlays.len();
            let mut main = Vec::new();
            w.l.main.iter().for_each(|t| top_leaves(t, &mut main));
            main_views += main.iter().filter(|l| matches!(l, Leaf::View { .. })).count();
            docked_views +=
                w.l.left
                    .iter()
                    .chain(&w.l.right)
                    .chain(&w.l.bottom)
                    .filter(|d| d.entry().is_none() && matches!(d, Docked::View { .. }))
                    .count();
            overlay_views += w.l.overlays.iter().filter(|o| matches!(o.shows, Docked::View { .. })).count();
            plugin_overlays += w.l.overlays.iter().filter(|o| matches!(o.opener, Opener::Plugin { .. })).count();
            slots += w.l.slots.len();
            main_files += main.iter().filter(|l| matches!(l, Leaf::File { .. })).count();
            docked_files += panels(&w.l).filter(|d| matches!(d, Docked::File { .. })).count();
            overlay_files += w.l.overlays.iter().filter(|o| matches!(o.shows, Docked::File { .. })).count();
        }
    }
    assert!(
        groups > 0 && split_members > 0 && docked > 0 && left > 0 && overlays > 0,
        "{groups} {split_members} {docked} {left} {overlays}"
    );
    assert!(
        main_views > 0 && docked_views > 0 && overlay_views > 0 && slots > 0 && plugin_overlays > 0,
        "{main_views} {docked_views} {overlay_views} {slots} {plugin_overlays}"
    );
    assert!(main_files > 0 && docked_files > 0 && overlay_files > 0, "{main_files} {docked_files} {overlay_files}");
    assert!(depth >= 3, "deepest {depth}");
    for kind in ["Gone", "Full", "Nested", "NoHost"] {
        assert!(refusals.contains(kind), "no {kind} in {refusals:?}");
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 96, ..ProptestConfig::default() })]

    /// Each live terminal sits in exactly one place after any 200 random intents; no one-member node; no split in a
    /// split of its axis; ids never reused (checked after every intent).
    #[test]
    fn random_intents_keep_the_invariants(raw in raw_intents(200)) {
        let w = built(&raw);
        prop_assert!(valid(&w.l, &w.live, &w.views).is_ok());
    }

    /// A refused intent changes nothing, and the same intent on the same layout is refused the same way.
    #[test]
    fn a_refusal_leaves_the_layout_as_it_was(raw in raw_intents(120)) {
        let mut w = World::new();
        for r in raw {
            let before = w.l.clone();
            let live = w.live.clone();
            let (old, result) = w.apply(r);
            if let Err(why) = result {
                prop_assert_eq!(&w.l, &before);
                prop_assert_eq!(&w.live, &live);
                let views = w.views.clone();
                let new_view = u32::from(matches!(r.0 % 12, 9 | 10));
                let new_page = u32::from(r.0 % 12 == 11);
                let mut again = World { l: old, live, views, pages: w.pages.clone(), rooms: w.rooms.clone(), files: w.files.clone(), next_terminal: w.next_terminal - u32::from(r.0 % 12 <= 2), next_view: w.next_view - new_view, next_page: w.next_page - new_page, minted: w.minted, ever: w.ever.clone(), refused: 0 };
                let (_, second) = again.apply(r);
                prop_assert_eq!(second, Err(why));
            }
        }
    }

    /// The stored document reads back as the same layout, with nothing repaired.
    #[test]
    fn a_layout_survives_its_document(raw in raw_intents(150)) {
        let w = built(&raw);
        let live = terminals(&w.l);
        let (back, moved) = repair(&doc(&w.l), &live, &w.views, &w.pages, &w.rooms, &w.files, &mut counter());
        prop_assert_eq!(back, w.l);
        prop_assert!(moved.is_empty());
    }

    /// `only` keeps exactly the main area's leaves that pass, in order, normalized; nothing of the panels, the stack
    /// or the slots.
    #[test]
    fn only_keeps_nothing_hidden(raw in raw_intents(150), keep in proptest::collection::btree_set(1u32..60, 0..30)) {
        let w = built(&raw);
        let pass = |leaf: Leaf| match leaf {
            Leaf::Terminal(t) => keep.contains(&t.0),
            Leaf::View { view } => keep.contains(&(view.0 + 1)),
            Leaf::Page { page } => keep.contains(&(page.0 + 2)),
            Leaf::Room { room } => keep.contains(&(room.0 + 3)),
            Leaf::File { file } => keep.contains(&(file.0 + 4)),
        };
        let seen = only(&w.l, &pass);
        let mut main = Vec::new();
        for top in &w.l.main {
            top_leaves(top, &mut main);
        }
        let expected: Vec<Leaf> = main.into_iter().filter(|l| pass(*l)).collect();
        prop_assert_eq!(leaves(&seen), expected.clone());
        let terms: BTreeSet<TerminalId> = expected.iter().filter_map(|l| l.terminal()).collect();
        prop_assert!(valid(&seen, &terms, &w.views).is_ok(), "{:?}", valid(&seen, &terms, &w.views));
    }

    /// Any bytes give a valid layout: nothing twice, nothing foreign, every live terminal somewhere, within caps.
    #[test]
    fn any_bytes_repair_to_a_valid_layout(bytes in ".{0,300}", live in proptest::collection::btree_set(0u32..12, 0..12)) {
        let live: BTreeSet<TerminalId> = live.into_iter().map(TerminalId).collect();
        let order: Vec<TerminalId> = live.iter().copied().collect();
        let (l, moved) = repair(&bytes, &order, &no_views(), &Default::default(), &Default::default(), &Default::default(), &mut counter());
        prop_assert!(valid(&l, &live, &no_views()).is_ok(), "{:?}", valid(&l, &live, &no_views()));
        prop_assert!(moved.iter().all(|t| l.bottom.iter().any(|d| d.leaf() == Leaf::Terminal(*t))));
    }

    /// The same for any document that parses but breaks the rules: foreign and repeated terminals and ids, one-member
    /// and nested nodes, deep and full tabs, the left panel, wild sizes, too many overlays.
    #[test]
    fn any_document_repairs_to_a_valid_layout(
        l in any_layout(),
        live in proptest::collection::btree_set(0u32..12, 0..12),
        views in proptest::collection::btree_set(0u32..6, 0..6),
        files in proptest::collection::btree_set(0u32..6, 0..6),
    ) {
        let live: BTreeSet<TerminalId> = live.into_iter().map(TerminalId).collect();
        let views: BTreeSet<PlacementId> = views.into_iter().map(PlacementId).collect();
        let order: Vec<TerminalId> = live.iter().copied().collect();
        let files: BTreeSet<FileId> = files.into_iter().map(FileId).collect();
        let (out, moved) = repair(&doc(&l), &order, &views, &Default::default(), &Default::default(), &files, &mut counter());
        prop_assert!(placed_files(&out).is_subset(&files), "a file with no row in {out:#?}");
        // One in the main area or a panel is never lost: only an overlay past the caps is.
        let under = Layout { overlays: Vec::new(), ..l.clone() };
        let kept: BTreeSet<FileId> = placed_files(&under).intersection(&files).copied().collect();
        prop_assert!(kept.is_subset(&placed_files(&out)), "{kept:?} not all in {out:#?}");
        prop_assert!(valid(&out, &live, &views).is_ok(), "{:?}\nfrom {:#?}\nto {:#?}", valid(&out, &live, &views), l, out);
        let placed: BTreeSet<TerminalId> = terminals(&l).into_iter().filter(|t| live.contains(t)).collect();
        for t in &live {
            if !placed.contains(t) {
                prop_assert!(moved.contains(t), "{t:?} had no place and was not reported");
            }
        }
    }
}

fn any_item() -> impl Strategy<Value = Item> {
    let leaf = prop_oneof![
        3 => (0u32..14).prop_map(|n| Item::Pane { terminal: TerminalId(n) }),
        1 => (0u32..6).prop_map(|n| Item::View { placement: PlacementId(n) }),
        1 => (0u32..6).prop_map(|n| Item::File { file: FileId(n) }),
    ];
    leaf.prop_recursive(6, 40, 5, |inner| {
        (
            prop_oneof![Just("a"), Just("b"), Just("c"), Just("")],
            any::<bool>(),
            proptest::collection::vec(inner, 0..5),
            proptest::option::of(".{0,140}"),
        )
            .prop_map(|(id, row, children, name)| {
                Item::Split(Split {
                    id: NodeId(id.into()),
                    name,
                    axis: if row { Axis::Row } else { Axis::Column },
                    children,
                })
            })
    })
}

fn any_top() -> impl Strategy<Value = Top> {
    prop_oneof![
        any_item().prop_map(Top::from),
        (
            prop_oneof![Just("a"), Just("g"), Just("")],
            proptest::collection::vec(any_item(), 0..20),
            proptest::option::of(".{0,10}")
        )
            .prop_map(|(id, members, name)| Top::Group(Group { id: NodeId(id.into()), name, members })),
    ]
}

fn any_docked() -> impl Strategy<Value = Docked> {
    prop_oneof![
        3 => (0u32..14, proptest::option::of("[a-c]"))
            .prop_map(|(n, e)| Docked::Terminal { terminal: TerminalId(n), entry: e.map(EntryId) }),
        1 => (0u32..6).prop_map(|n| Docked::View { placement: PlacementId(n) }),
        1 => (0u32..6).prop_map(|n| Docked::File { file: FileId(n) }),
    ]
}

fn any_layout() -> impl Strategy<Value = Layout> {
    let overlay = (any_docked(), any::<Option<u8>>(), 0u8..4, 0u32..4).prop_map(|(shows, size, who, by)| Overlay {
        shows,
        size,
        opener: match who {
            0 => Opener::Shell,
            1 => Opener::Client { connection: by },
            2 => Opener::Plugin { plugin: PluginId(format!("p{by}")) },
            _ => Opener::Agent { terminal: TerminalId(by) },
        },
    });
    (
        proptest::collection::vec(any_top(), 0..8),
        proptest::collection::vec(any_docked(), 0..4),
        proptest::collection::vec(any_docked(), 0..4),
        proptest::collection::vec(any_docked(), 0..4),
        proptest::collection::vec(overlay, 0..12),
        proptest::collection::vec((0u32..6).prop_map(PlacementId), 0..4),
    )
        .prop_map(|(main, left, right, bottom, overlays, slots)| Layout {
            main,
            left,
            right,
            bottom,
            overlays,
            slots,
        })
}

// ── Named cases ────────────────────────────────────────────────────────────────────────────────────────────────────

#[test]
fn normalize_collapses_and_merges() {
    let l = Layout {
        main: vec![
            group("g", vec![pane(1)]),
            Top::Split(split(
                "s",
                Axis::Row,
                vec![pane(2), Item::Split(split("inner", Axis::Row, vec![pane(3), pane(4)]))],
            )),
            group("empty", vec![]),
            Top::Split(split("one", Axis::Column, vec![Item::Split(split("deep", Axis::Row, vec![pane(5)]))])),
        ],
        ..Layout::default()
    };
    let n = normalize(l);
    assert_eq!(
        n.main,
        vec![top(1), Top::Split(split("s", Axis::Row, vec![pane(2), pane(3), pane(4)])), top(5)],
        "a one-member node is its member, an empty one goes, the outer split keeps its id"
    );
    assert_eq!(normalize(n.clone()), n);
}

#[test]
fn every_cap_refuses_with_its_number() {
    let full = |cap| Err(LayoutRefusal::Full { cap });
    // A group of 16, and one more.
    let sixteen = group("g", (1..=16).map(pane).collect());
    let l = Layout { main: vec![sixteen, top(17)], ..Layout::default() };
    assert_eq!(mv(&l, &term(17), &into(node("g"))), full(MAX_GROUP));
    // A split member's panes count toward its group.
    let l = Layout {
        main: vec![
            group(
                "g",
                (1..=14).map(pane).chain([Item::Split(split("s", Axis::Row, vec![pane(15), pane(16)]))]).collect(),
            ),
            top(17),
        ],
        ..Layout::default()
    };
    assert_eq!(mv(&l, &term(17), &beside(15, Side::Right)), full(MAX_GROUP));
    // A split of 8, and one more beside it on its axis.
    let l = Layout {
        main: vec![Top::Split(split("s", Axis::Row, (1..=8).map(pane).collect())), top(9)],
        ..Layout::default()
    };
    assert_eq!(mv(&l, &term(9), &beside(8, Side::Right)), full(MAX_SPLIT));
    // A group, then three splits: one more level is too deep.
    let deep = group(
        "g",
        vec![
            pane(1),
            Item::Split(split(
                "s1",
                Axis::Row,
                vec![
                    pane(2),
                    Item::Split(split(
                        "s2",
                        Axis::Column,
                        vec![pane(3), Item::Split(split("s3", Axis::Row, vec![pane(4), pane(5)]))],
                    )),
                ],
            )),
        ],
    );
    let l = Layout { main: vec![deep, top(6)], ..Layout::default() };
    assert_eq!(mv(&l, &term(6), &beside(5, Side::Down)), full(MAX_DEPTH));
    assert!(mv(&l, &term(6), &beside(5, Side::Right)).is_ok(), "the same depth on the same axis fits");
    // Eight overlays in a project, two per agent's terminal.
    let l = Layout { overlays: (1..=8).map(|n| overlay(n, Opener::Shell)).collect(), ..Layout::default() };
    assert_eq!(push_overlay(&l, overlay(9, Opener::Shell)), full(MAX_OVERLAYS));
    let agent = || Opener::Agent { terminal: t(1) };
    let l =
        Layout { main: vec![top(1)], overlays: vec![overlay(2, agent()), overlay(3, agent())], ..Layout::default() };
    assert_eq!(push_overlay(&l, overlay(4, agent())), full(MAX_AGENT_OVERLAYS));
    assert!(push_overlay(&l, overlay(4, Opener::Agent { terminal: t(9) })).is_ok(), "another agent's count is its own");
    // Agents together fill at most six places: the last two are kept for people.
    let by = |a: u32| Opener::Agent { terminal: t(a) };
    let l = Layout { overlays: (1..=6).map(|n| overlay(n, by(10 + n.div_ceil(2)))).collect(), ..Layout::default() };
    assert_eq!(push_overlay(&l, overlay(7, by(20))), full(MAX_AGENTS_OVERLAYS), "a new agent's first");
    let l = push_overlay(&l, overlay(7, Opener::Shell)).expect("a person's, past the agents' six");
    assert!(push_overlay(&l, overlay(8, Opener::Client { connection: 1 })).is_ok());
    // A name of 128 characters, and one more.
    let l = Layout { main: vec![group("g", vec![pane(1), pane(2)])], ..Layout::default() };
    assert!(rename(&l, &NodeId("g".into()), Some("я".repeat(128))).is_ok());
    assert_eq!(rename(&l, &NodeId("g".into()), Some("я".repeat(129))), full(MAX_NAME));
    // The menu's cap is the settings' check; its number lives here with the others.
    assert_eq!(MAX_ENTRIES, 64);
}

#[test]
fn no_group_sits_inside_a_split_or_a_group() {
    let l = Layout { main: vec![group("g", vec![pane(1), pane(2)]), top(3)], ..Layout::default() };
    assert_eq!(mv(&l, &node("g"), &beside(3, Side::Right)), Err(LayoutRefusal::Nested), "a group into a split");
    // Into a group, a group gives its members: never a group as a member.
    let l = Layout {
        main: vec![group("g", vec![pane(1), pane(2)]), group("h", vec![pane(3), pane(4)])],
        ..Layout::default()
    };
    let out = mv(&l, &node("g"), &into(node("h"))).unwrap();
    assert_eq!(out.main, vec![group("h", vec![pane(3), pane(4), pane(1), pane(2)])]);
}

#[test]
fn a_group_into_a_group_brings_its_members() {
    let l = Layout {
        main: vec![
            group("g", vec![pane(1), Item::Split(split("s", Axis::Row, vec![pane(2), pane(3)]))]),
            group("h", vec![pane(4), pane(5)]),
        ],
        ..Layout::default()
    };
    let out = mv(&l, &node("g"), &MoveTo::Into { target: node("h"), before: Some(term(5)) }).unwrap();
    assert_eq!(
        out.main,
        vec![group("h", vec![pane(4), pane(1), Item::Split(split("s", Axis::Row, vec![pane(2), pane(3)])), pane(5)])]
    );
    // A group dropped on a plain tab keeps its id and name, the tab first.
    let named =
        Top::Group(Group { id: NodeId("g".into()), name: Some("Lead".into()), members: vec![pane(1), pane(2)] });
    let l = Layout { main: vec![named, top(3)], ..Layout::default() };
    let out = mv(&l, &node("g"), &into(term(3))).unwrap();
    assert_eq!(
        out.main,
        vec![Top::Group(Group {
            id: NodeId("g".into()),
            name: Some("Lead".into()),
            members: vec![pane(3), pane(1), pane(2)]
        })]
    );
}

#[test]
fn the_left_panel_docks_like_the_right() {
    let l = flat(&[t(1), t(2), t(3)]);
    let out = mv(&l, &term(1), &dock(Zone::Left)).unwrap();
    assert_eq!((&out.main, &out.left), (&vec![top(2), top(3)], &vec![docked(1)]));
    // Before a tab of the panel, and an opened terminal straight into it.
    let out = mv(&out, &term(2), &MoveTo::Dock { zone: Zone::Left, before: Some(t(1).into()) }).unwrap();
    assert_eq!(out.left, vec![docked(2), docked(1)]);
    let out = insert(&out, docked(4), &dock(Zone::Left), &mut counter()).unwrap();
    assert_eq!(out.left, vec![docked(2), docked(1), docked(4)]);
    // Out again: to the tab row, and to another panel.
    let out = mv(&out, &term(1), &MoveTo::Tab { before: None }).unwrap();
    let out = mv(&out, &term(2), &dock(Zone::Right)).unwrap();
    assert_eq!((out.main, out.left, out.right), (vec![top(3), top(1)], vec![docked(4)], vec![docked(2)]));
    // A split or a group is nested there, as in any panel; a panel's tab is no anchor for the main area.
    let l = Layout { main: vec![group("g", vec![pane(1), pane(2)])], left: vec![docked(3)], ..Layout::default() };
    assert_eq!(mv(&l, &node("g"), &dock(Zone::Left)), Err(LayoutRefusal::Nested));
    assert_eq!(mv(&l, &term(1), &into(term(3))), Err(LayoutRefusal::NoHost));
    assert_eq!(mv(&l, &term(1), &beside(3, Side::Right)), Err(LayoutRefusal::NoHost));
}

#[test]
fn a_stored_left_panel_is_restored_in_place() {
    let l = Layout {
        main: vec![top(1)],
        left: vec![Docked::Terminal { terminal: t(2), entry: Some(EntryId("files".into())) }, docked(3)],
        right: vec![docked(4)],
        ..Layout::default()
    };
    let (out, moved) = repair(
        &doc(&l),
        &[t(1), t(2), t(3), t(4)],
        &no_views(),
        &Default::default(),
        &Default::default(),
        &Default::default(),
        &mut counter(),
    );
    assert_eq!((out, moved), (l, vec![]));
}

#[test]
fn the_open_cases_are_decided() {
    let base = Layout {
        main: vec![
            Top::Split(split(
                "s",
                Axis::Row,
                vec![pane(1), Item::Split(split("c", Axis::Column, vec![pane(2), pane(3)]))],
            )),
            group("g", vec![pane(4), Item::Split(split("gs", Axis::Row, vec![pane(5), pane(6)]))]),
            top(7),
        ],
        bottom: vec![docked(8)],
        overlays: vec![overlay(9, Opener::Shell)],
        ..Layout::default()
    };
    // An item moved into itself, or into, beside or before something inside it, is nested.
    assert_eq!(mv(&base, &node("s"), &into(term(2))), Err(LayoutRefusal::Nested));
    assert_eq!(mv(&base, &node("g"), &into(node("g"))), Err(LayoutRefusal::Nested));
    assert_eq!(mv(&base, &node("c"), &beside(3, Side::Left)), Err(LayoutRefusal::Nested));
    assert_eq!(mv(&base, &term(7), &beside(7, Side::Left)), Err(LayoutRefusal::Nested));
    assert_eq!(mv(&base, &node("s"), &MoveTo::Tab { before: Some(term(1)) }), Err(LayoutRefusal::Nested));
    // A split or a group sent to a panel is nested: a panel holds one pane per tab.
    assert_eq!(mv(&base, &node("c"), &dock(Zone::Bottom)), Err(LayoutRefusal::Nested));
    assert_eq!(mv(&base, &node("g"), &dock(Zone::Right)), Err(LayoutRefusal::Nested));
    // Beside or into a docked or overlay pane: no host.
    assert_eq!(mv(&base, &term(7), &beside(8, Side::Right)), Err(LayoutRefusal::NoHost));
    assert_eq!(mv(&base, &term(7), &beside(9, Side::Right)), Err(LayoutRefusal::NoHost));
    assert_eq!(mv(&base, &term(7), &into(term(8))), Err(LayoutRefusal::NoHost));
    assert_eq!(mv(&base, &term(7), &into(term(9))), Err(LayoutRefusal::NoHost));
    // Into a pane inside a split or a group means the top tab that holds it.
    let out = mv(&base, &term(7), &into(term(3))).unwrap();
    assert_eq!(
        out.main[0],
        Top::Group(Group {
            id: NodeId("m1".into()),
            name: None,
            members: vec![
                Item::Split(split(
                    "s",
                    Axis::Row,
                    vec![pane(1), Item::Split(split("c", Axis::Column, vec![pane(2), pane(3)]))]
                )),
                pane(7)
            ],
        }),
        "a new group with the split, the target first"
    );
    let out = mv(&base, &term(7), &into(term(6))).unwrap();
    assert_eq!(
        out.main[1],
        group("g", vec![pane(4), Item::Split(split("gs", Axis::Row, vec![pane(5), pane(6)])), pane(7)])
    );
    // Dissolving a split that is not at the top puts its panes in its place.
    let out = dissolve(&base, &NodeId("gs".into())).unwrap();
    assert_eq!(out.main[1], group("g", vec![pane(4), pane(5), pane(6)]), "members of its group");
    let out = dissolve(&base, &NodeId("c".into())).unwrap();
    assert_eq!(
        out.main[0],
        Top::Split(split("s", Axis::Row, vec![pane(1), pane(2), pane(3)])),
        "children of its split"
    );
    let out = dissolve(&base, &NodeId("s".into())).unwrap();
    assert_eq!(out.main[..3], [top(1), top(2), top(3)], "tabs at the top");
    let out = dissolve(&base, &NodeId("g".into())).unwrap();
    assert_eq!(
        out.main[1..3],
        [top(4), Top::Split(split("gs", Axis::Row, vec![pane(5), pane(6)]))],
        "a split member stays a split"
    );
    // An intent that changes nothing answers a layout equal to the old one.
    assert_eq!(mv(&base, &term(7), &tab()).unwrap(), base);
    assert_eq!(mv(&base, &term(2), &beside(3, Side::Up)).unwrap(), base, "already there");
    assert_eq!(
        mv(&base, &term(5), &into(node("g"))).unwrap().main[1],
        group("g", vec![pane(4), pane(6), pane(5)]),
        "a reorder"
    );
    assert_eq!(mv(&base, &term(8), &dock(Zone::Bottom)).unwrap(), base);
    assert_eq!(rename(&base, &NodeId("g".into()), None).unwrap(), base);
}

#[test]
fn the_stack_only_lets_go() {
    let l = Layout {
        main: vec![top(1)],
        overlays: vec![overlay(2, Opener::Shell), overlay(3, Opener::Shell)],
        ..Layout::default()
    };
    // Out to a tab, a split or a panel.
    let out = mv(&l, &term(2), &tab()).unwrap();
    assert_eq!((out.main.len(), out.overlays.len()), (2, 1));
    let out = mv(&l, &term(3), &beside(1, Side::Right)).unwrap();
    assert_eq!(out.overlays, vec![overlay(2, Opener::Shell)]);
    let out = mv(&l, &term(2), &dock(Zone::Bottom)).unwrap();
    assert_eq!(out.bottom, vec![docked(2)]);
    // Nothing names a place in the stack: `MoveTo` has none, and an overlay is no anchor.
    assert_eq!(mv(&l, &term(1), &beside(2, Side::Right)), Err(LayoutRefusal::NoHost));
    assert_eq!(mv(&l, &term(1), &into(term(3))), Err(LayoutRefusal::NoHost));
    // Raise brings one to the top; it is the only way an overlay moves within the stack.
    let out = raise(&l, t(2)).unwrap();
    assert_eq!(out.overlays, vec![overlay(3, Opener::Shell), overlay(2, Opener::Shell)]);
    assert_eq!(raise(&l, t(1)), Err(LayoutRefusal::Gone), "a tab is not in the stack");
}

#[test]
fn a_gone_anchor_refuses_a_move_and_appends_an_open() {
    let l = Layout { main: vec![top(1), top(2)], bottom: vec![docked(3)], ..Layout::default() };
    for to in [
        beside(9, Side::Right),
        into(term(9)),
        into(node("nope")),
        MoveTo::Tab { before: Some(term(9)) },
        MoveTo::Dock { zone: Zone::Bottom, before: Some(t(9).into()) },
    ] {
        assert_eq!(mv(&l, &term(1), &to), Err(LayoutRefusal::Gone), "{to:?}");
        let out = insert(&l, docked(4), &to, &mut counter()).unwrap();
        match to {
            MoveTo::Dock { .. } => assert_eq!(out.bottom, vec![docked(3), docked(4)], "the end of the panel it named"),
            _ => assert_eq!(out.main, vec![top(1), top(2), top(4)], "{to:?}: a plain last tab"),
        }
    }
    assert_eq!(mv(&l, &term(9), &tab()), Err(LayoutRefusal::Gone), "the item itself");
    assert_eq!(mv(&l, &node("nope"), &tab()), Err(LayoutRefusal::Gone));
    assert_eq!(rename(&l, &NodeId("nope".into()), None), Err(LayoutRefusal::Gone));
    assert_eq!(dissolve(&l, &NodeId("nope".into())), Err(LayoutRefusal::Gone));
    assert_eq!(remove(&l, t(9)), l, "removing what is not there changes nothing");
}

#[test]
fn an_entry_lives_only_in_a_panel_or_the_stack() {
    let e = EntryId("logs".into());
    let l = insert(
        &Layout::default(),
        Docked::Terminal { terminal: t(1), entry: Some(e.clone()) },
        &dock(Zone::Bottom),
        &mut counter(),
    )
    .unwrap();
    assert_eq!(running_entry(&l, &e), Some(t(1)));
    let moved = mv(&l, &term(1), &dock(Zone::Right)).unwrap();
    assert_eq!(running_entry(&moved, &e), Some(t(1)), "kept from one panel to another");
    let out = mv(&l, &term(1), &tab()).unwrap();
    assert_eq!(running_entry(&out, &e), None, "a tab is an ordinary tab");
    let back = mv(&out, &term(1), &dock(Zone::Bottom)).unwrap();
    assert_eq!(running_entry(&back, &e), None, "and stays one");
    let tab_open =
        insert(&Layout::default(), Docked::Terminal { terminal: t(2), entry: Some(e.clone()) }, &tab(), &mut counter())
            .unwrap();
    assert_eq!(running_entry(&tab_open, &e), None);
    let mut with_overlay = Layout::default();
    with_overlay.overlays.push(Overlay {
        shows: Docked::Terminal { terminal: t(3), entry: Some(e.clone()) },
        size: Some(80),
        opener: Opener::Shell,
    });
    assert_eq!(running_entry(&with_overlay, &e), Some(t(3)));
}

#[test]
fn places_and_order() {
    let l = Layout {
        main: vec![group("g", vec![pane(2), pane(1)]), top(3)],
        right: vec![docked(5)],
        bottom: vec![docked(4)],
        overlays: vec![overlay(7, Opener::Shell), overlay(6, Opener::Shell)],
        ..Layout::default()
    };
    assert_eq!(terminals(&l), [2, 1, 3, 5, 4, 7, 6].map(TerminalId).to_vec());
    assert_eq!(place_of(&l, t(1)), Some(Place::Main));
    assert_eq!(place_of(&l, t(4)), Some(Place::Panel));
    assert_eq!(place_of(&l, t(6)), Some(Place::Overlay));
    assert_eq!(place_of(&l, t(9)), None);
    let rest = remove(&l, t(2));
    assert_eq!(rest.main, vec![top(1), top(3)], "a group left with one member is that member");
}

#[test]
fn a_broken_document_puts_every_terminal_in_the_bottom_panel() {
    for bytes in ["", "not json", r#"{"v":2,"layout":{"main":[],"left":[],"right":[],"bottom":[],"overlays":[]}}"#] {
        let (l, moved) = repair(
            bytes,
            &[t(2), t(1)],
            &no_views(),
            &Default::default(),
            &Default::default(),
            &Default::default(),
            &mut counter(),
        );
        assert_eq!(l.bottom, vec![docked(2), docked(1)], "{bytes:?}");
        assert_eq!(moved, vec![t(2), t(1)]);
    }
    // A pane of a terminal that is gone is dropped; one with no place is moved and named.
    let stored = Layout { main: vec![group("g", vec![pane(1), pane(9)]), top(2)], ..Layout::default() };
    let (l, moved) = repair(
        &doc(&stored),
        &[t(1), t(2), t(3)],
        &no_views(),
        &Default::default(),
        &Default::default(),
        &Default::default(),
        &mut counter(),
    );
    assert_eq!(l.main, vec![top(1), top(2)]);
    assert_eq!((l.bottom, moved), (vec![docked(3)], vec![t(3)]));
}

/// A document stored before views (every kind of place, an entry, a size and each opener) reads unchanged and is
/// written back byte for byte: the leaf is untagged and `slots` defaults to empty, so the version stays 1.
#[test]
fn a_3_2_document_still_parses() {
    let stored = r#"{"layout":{"bottom":[{"terminal":5}],"left":[{"entry":"files","terminal":3}],"main":[{"kind":"pane","terminal":1},{"id":"g","kind":"group","members":[{"kind":"pane","terminal":2},{"axis":"row","children":[{"kind":"pane","terminal":6},{"kind":"pane","terminal":7}],"id":"s","kind":"split","name":"Pair"}]}],"overlays":[{"entry":"logs","opener":{"kind":"shell"},"size":80,"terminal":8},{"opener":{"kind":"agent","terminal":1},"terminal":9},{"opener":{"connection":4,"kind":"client"},"terminal":10}],"right":[{"terminal":4}]},"v":1}"#;
    let live: Vec<TerminalId> = (1..=10).map(t).collect();
    let (l, moved) = repair(
        stored,
        &live,
        &no_views(),
        &Default::default(),
        &Default::default(),
        &Default::default(),
        &mut counter(),
    );
    assert!(moved.is_empty(), "{moved:?}");
    assert_eq!(l.left, vec![Docked::Terminal { terminal: t(3), entry: Some(EntryId("files".into())) }]);
    assert_eq!(
        l.overlays[0],
        Overlay {
            shows: Docked::Terminal { terminal: t(8), entry: Some(EntryId("logs".into())) },
            size: Some(80),
            opener: Opener::Shell
        }
    );
    assert!(l.slots.is_empty());
    let back: serde_json::Value = serde_json::from_str(&doc(&l)).unwrap();
    let mut want: serde_json::Value = serde_json::from_str(stored).unwrap();
    want["layout"]["slots"] = serde_json::json!([]);
    assert_eq!(back, want, "the same document, with an empty slots list");
}

/// A view leaf whose placement is gone is dropped wherever it was, and is never reported as moved: its placement
/// decides where a view goes, not the repair.
#[test]
fn repair_drops_orphan_views() {
    let stored = Layout {
        main: vec![
            group("g", vec![vpane(1), pane(1)]),
            vtop(2),
            Top::Split(split("s", Axis::Row, vec![vpane(3), pane(2)])),
        ],
        left: vec![vdocked(4)],
        bottom: vec![vdocked(5)],
        overlays: vec![voverlay(6, plugin("p")), voverlay(7, Opener::Shell)],
        slots: vec![v(8), v(9), v(8)],
        ..Layout::default()
    };
    let views: BTreeSet<PlacementId> = [2, 4, 7, 8].map(v).into();
    let (l, moved) = repair(
        &doc(&stored),
        &[t(1), t(2)],
        &views,
        &Default::default(),
        &Default::default(),
        &Default::default(),
        &mut counter(),
    );
    assert!(moved.is_empty());
    assert_eq!(l.main, vec![top(1), vtop(2), top(2)]);
    assert_eq!((l.left, l.bottom), (vec![vdocked(4)], vec![]));
    assert_eq!(l.overlays, vec![voverlay(7, Opener::Shell)]);
    assert_eq!(l.slots, vec![v(8)], "once, and only what exists");
    // No placement at all: every view goes, the terminals stay.
    let (l, _) = repair(
        &doc(&stored),
        &[t(1), t(2)],
        &no_views(),
        &Default::default(),
        &Default::default(),
        &Default::default(),
        &mut counter(),
    );
    assert_eq!(placements(&l), vec![]);
    assert_eq!(terminals(&l), vec![t(1), t(2)]);
}

/// A view sits in every place a terminal does, moves between them as one, and the slots hold views only.
#[test]
fn a_view_is_a_leaf_like_a_pane() {
    let l = Layout { main: vec![top(1), vtop(1)], ..Layout::default() };
    let out = mv(&l, &view(1), &beside(1, Side::Right)).unwrap();
    assert_eq!(out.main, vec![Top::Split(split("m1", Axis::Row, vec![pane(1), vpane(1)]))]);
    let out = mv(&out, &term(1), &MoveTo::Beside { pane: vleaf(1), side: Side::Down }).unwrap();
    assert_eq!(out.main, vec![Top::Split(split("m1", Axis::Column, vec![vpane(1), pane(1)]))], "beside a view");
    let out = mv(&out, &view(1), &dock(Zone::Left)).unwrap();
    assert_eq!((out.main.clone(), out.left.clone()), (vec![top(1)], vec![vdocked(1)]));
    assert_eq!(place_of(&out, vleaf(1)), Some(Place::Panel));
    let out = put_slot(&out, v(1), None).unwrap();
    assert_eq!((out.left.clone(), out.slots.clone()), (vec![], vec![v(1)]));
    assert_eq!(place_of(&out, vleaf(1)), Some(Place::Slot));
    let out = put_slot(&out, v(2), Some(v(1))).unwrap();
    assert_eq!(out.slots, vec![v(2), v(1)]);
    // A slot is no anchor for the main area; out of a slot to a tab.
    assert_eq!(mv(&out, &term(1), &MoveTo::Beside { pane: vleaf(2), side: Side::Left }), Err(LayoutRefusal::NoHost));
    let out = mv(&out, &view(2), &tab()).unwrap();
    assert_eq!((out.main, out.slots), (vec![top(1), vtop(2)], vec![v(1)]));
    // Into the stack, raised and removed like a terminal.
    let l = push_overlay(&Layout::default(), voverlay(1, plugin("p"))).unwrap();
    let l = push_overlay(&l, overlay(2, Opener::Shell)).unwrap();
    assert_eq!(raise(&l, vleaf(1)).unwrap().overlays, vec![overlay(2, Opener::Shell), voverlay(1, plugin("p"))]);
    assert_eq!(remove(&l, vleaf(1)).overlays, vec![overlay(2, Opener::Shell)]);
    // A view never runs a menu entry, wherever it is.
    assert_eq!(Docked::of(vleaf(1), Some(EntryId("e".into()))), vdocked(1));
}

/// One plugin opens at most three overlays at once; plugins count toward the six places agents have, so the person
/// always keeps two of the eight.
#[test]
fn plugins_and_agents_share_six() {
    let full = |cap| Err(LayoutRefusal::Full { cap });
    let l = Layout { overlays: (1..=3).map(|n| voverlay(n, plugin("p"))).collect(), ..Layout::default() };
    assert_eq!(push_overlay(&l, voverlay(4, plugin("p"))), full(MAX_PLUGIN_OVERLAYS));
    let l = push_overlay(&l, voverlay(4, plugin("q"))).expect("another plugin's count is its own");
    let agent = || Opener::Agent { terminal: t(1) };
    let l = push_overlay(&l, overlay(5, agent())).unwrap();
    let l = push_overlay(&l, overlay(6, agent())).unwrap();
    assert_eq!(
        push_overlay(&l, voverlay(7, plugin("r"))),
        full(MAX_AGENTS_OVERLAYS),
        "six taken by plugins and agents"
    );
    assert_eq!(push_overlay(&l, overlay(7, Opener::Agent { terminal: t(2) })), full(MAX_AGENTS_OVERLAYS));
    let l = push_overlay(&l, overlay(7, Opener::Shell)).expect("a person's, past the six");
    assert!(push_overlay(&l, voverlay(8, Opener::Client { connection: 1 })).is_ok(), "a view a person opened");
}

#[test]
fn a_view_split_beside_a_pane_comes_back_as_a_tab() {
    let l = Layout { main: vec![top(1), vtop(2)], ..Layout::default() };
    let out = mv(&l, &view(2), &beside(1, Side::Right)).unwrap();
    assert_eq!(out.main.len(), 1, "{:?}", out.main);
    let out = mv(&out, &view(2), &tab()).unwrap();
    assert_eq!(out.main, vec![top(1), vtop(2)]);
}

#[test]
fn a_docked_view_split_beside_a_pane_comes_back_as_a_tab() {
    let l = Layout { main: vec![top(1)], right: vec![vdocked(2)], ..Layout::default() };
    let out = mv(&l, &view(2), &beside(1, Side::Right)).unwrap();
    assert!(out.right.is_empty());
    assert_eq!(out.main.len(), 1, "{:?}", out.main);
    let out = mv(&out, &view(2), &tab()).unwrap();
    assert_eq!(out.main, vec![top(1), vtop(2)]);
}

/// An agent opened into a room joins the members that share a tab, else the first one, and is never refused a start
/// for want of space.
#[test]
fn a_room_s_new_member_goes_to_the_others() {
    use agentloft_protocol::RoomMemberPlace as P;
    let l = flat(&[t(1), t(2), t(3)]);
    assert_eq!(for_member(&l, &[t(2), t(3)], P::Group), into(term(2)), "nobody shares a tab: the first member");
    assert_eq!(for_member(&l, &[t(2)], P::Split), beside(2, Side::Right));
    assert_eq!(for_member(&l, &[t(2)], P::Tab), tab());
    assert_eq!(for_member(&l, &[], P::Group), tab(), "a room with nobody in it");
    // The first member moved out to a tab of its own: the new one goes to the two that are together.
    let together = Layout { main: vec![top(1), group("g", vec![pane(2), pane(3)])], ..Layout::default() };
    assert_eq!(for_member(&together, &[t(1), t(2), t(3)], P::Group), into(term(3)));
    let split_up =
        Layout { main: vec![top(1), Top::Split(split("s", Axis::Row, vec![pane(2), pane(3)]))], ..Layout::default() };
    assert_eq!(for_member(&split_up, &[t(1), t(2), t(3)], P::Split), beside(3, Side::Down));
    // In a panel only, or no space left: a tab of its own.
    let docked_one = Layout { right: vec![docked(1)], ..Layout::default() };
    assert_eq!(for_member(&docked_one, &[t(1)], P::Group), tab());
    let full = Layout { main: vec![group("g", (1..=MAX_GROUP).map(pane).collect())], ..Layout::default() };
    assert_eq!(for_member(&full, &[t(1), t(2)], P::Group), tab());
    let full = Layout {
        main: vec![Top::Split(split("s", Axis::Row, (1..=MAX_SPLIT).map(pane).collect()))],
        ..Layout::default()
    };
    assert_eq!(for_member(&full, &[t(1), t(2)], P::Split), tab());
    assert_eq!((group_of(&together, t(3)), group_of(&together, t(1))), (Some(NodeId("g".into())), None));
}
