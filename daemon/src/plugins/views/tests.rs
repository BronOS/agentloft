use agentloft_protocol::{
    Docked, Layout, LayoutItem, LayoutRefusal, MoveTo, NodeId, PlacementId, PluginId, Side, TerminalId, Top, ViewHost,
    Zone,
};

use super::{OVERLAYS_PER_MINUTE, OpenRate, Spot, move_in, open_in};
use crate::layout::{self, Place};
use crate::ports::Time;

fn counter() -> impl FnMut() -> NodeId {
    let mut n = 0;
    move || {
        n += 1;
        NodeId(format!("m{n}"))
    }
}

fn v(n: u32) -> PlacementId {
    PlacementId(n)
}

fn plugin(name: &str) -> PluginId {
    PluginId(name.to_string())
}

/// A tab with terminal 1 and a tab with view 7.
fn base() -> Layout {
    Layout { main: vec![Top::Pane { terminal: TerminalId(1) }, Top::View { placement: v(7) }], ..Layout::default() }
}

fn dock(zone: Zone) -> MoveTo {
    MoveTo::Dock { zone, before: None }
}

fn view_item(n: u32) -> LayoutItem {
    LayoutItem::View { placement: v(n) }
}

#[test]
fn a_view_moves_only_between_its_hosts() {
    let tab_only = |_: PlacementId| Some(vec![ViewHost::Tab]);
    let tab_and_zone = |_: PlacementId| Some(vec![ViewHost::Tab, ViewHost::Zone]);
    let unknown = |_: PlacementId| None;
    let l = base();
    // To a panel: only when the manifest lists zones.
    assert_eq!(move_in(&l, &view_item(7), &dock(Zone::Left), &tab_only, &mut counter()), Err(LayoutRefusal::NoHost));
    let docked = move_in(&l, &view_item(7), &dock(Zone::Left), &tab_and_zone, &mut counter()).unwrap();
    assert_eq!(layout::place_of(&docked, v(7)), Some(Place::Panel));
    // Within the main area the host stays a tab.
    let beside = MoveTo::Beside { pane: TerminalId(1).into(), side: Side::Right };
    let split = move_in(&l, &view_item(7), &beside, &tab_only, &mut counter()).unwrap();
    assert_eq!(layout::place_of(&split, v(7)), Some(Place::Main));
    // A placement nobody knows may not change host; a terminal's move asks nothing.
    assert_eq!(move_in(&l, &view_item(7), &dock(Zone::Left), &unknown, &mut counter()), Err(LayoutRefusal::NoHost));
    let term = LayoutItem::Terminal { terminal: TerminalId(1) };
    assert!(move_in(&l, &term, &dock(Zone::Bottom), &unknown, &mut counter()).is_ok());
}

#[test]
fn a_view_opens_only_in_a_listed_host() {
    let l = Layout::default();
    assert_eq!(open_in(&l, v(1), &[ViewHost::Tab], Spot::Slot, &mut counter()), Err(LayoutRefusal::NoHost));
    let hosts = [ViewHost::Tab, ViewHost::Zone, ViewHost::Slot, ViewHost::Overlay];
    let spots = [
        (Spot::Tab, Place::Main),
        (Spot::Zone(Zone::Right), Place::Panel),
        (Spot::Slot, Place::Slot),
        (Spot::Overlay { size: None, by: plugin("a") }, Place::Overlay),
    ];
    for (spot, place) in spots {
        let out = open_in(&l, v(1), &hosts, spot, &mut counter()).unwrap();
        assert_eq!(layout::place_of(&out, v(1)), Some(place));
        assert_eq!(layout::placements(&out), vec![v(1)]);
    }
}

#[test]
fn view_overlay_caps() {
    // 3 open per plugin: the 4th is full, another plugin's is not.
    let mut l = Layout::default();
    for n in 1..=3 {
        l = open_in(&l, v(n), &[ViewHost::Overlay], Spot::Overlay { size: None, by: plugin("a") }, &mut counter())
            .unwrap();
    }
    let fourth = open_in(&l, v(4), &[ViewHost::Overlay], Spot::Overlay { size: None, by: plugin("a") }, &mut counter());
    assert_eq!(fourth, Err(LayoutRefusal::Full { cap: 3 }));
    assert!(
        open_in(&l, v(4), &[ViewHost::Overlay], Spot::Overlay { size: None, by: plugin("b") }, &mut counter()).is_ok()
    );

    // 10 opened a minute per plugin, wherever they open.
    let mut rate = OpenRate::default();
    for ms in 0..OVERLAYS_PER_MINUTE as i64 {
        assert_eq!(rate.take(&plugin("a"), Time(1_000 + ms), OVERLAYS_PER_MINUTE), Ok(()));
    }
    assert_eq!(rate.take(&plugin("a"), Time(1_009), OVERLAYS_PER_MINUTE), Err(59_991));
    assert_eq!(rate.take(&plugin("b"), Time(1_009), OVERLAYS_PER_MINUTE), Ok(()));
    // A minute after the first, one more.
    assert_eq!(rate.take(&plugin("a"), Time(61_000), OVERLAYS_PER_MINUTE), Ok(()));
    assert_eq!(rate.take(&plugin("a"), Time(61_000), OVERLAYS_PER_MINUTE), Err(1));
    // One refused by the layout after it was counted is given back.
    rate.give_back(&plugin("a"));
    assert_eq!(rate.take(&plugin("a"), Time(61_000), OVERLAYS_PER_MINUTE), Ok(()));
}

#[test]
fn a_docked_view_is_a_view_leaf() {
    let out = open_in(&base(), v(2), &[ViewHost::Zone], Spot::Zone(Zone::Bottom), &mut counter()).unwrap();
    assert_eq!(out.bottom, vec![Docked::View { placement: v(2) }]);
}
