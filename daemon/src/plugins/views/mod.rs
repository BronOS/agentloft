//! View placements: one of a plugin's views placed in a project's layout (a tab, a zone, a slot, an overlay) or on
//! its settings page. The rules here are pure: which host a place is, whether a view may be there, how opening
//! one changes the layout, and the plugin's overlay rate.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

use agentloft_protocol::{
    Docked, Layout, LayoutItem, LayoutRefusal, MoveTo, Opener, Overlay, PlacementId, PluginId, ViewHost, Zone,
};

use super::hub::Deps;
use super::ports::Views;
use crate::layout::{self, Place};
use crate::ports::Time;

pub mod live;
pub mod typed;

#[cfg(test)]
mod tests;

/// Overlays one plugin may open in a minute, in every project together.
pub const OVERLAYS_PER_MINUTE: usize = 10;
/// Tabs, zones or slots (each counted alone) one plugin may keep open in one project.
pub const PLACEMENTS_PER_HOST: usize = 16;
/// Tabs, zones and slots one plugin may open in a minute, in every project together.
pub const PLACEMENTS_PER_MINUTE: usize = 30;
const MINUTE_MS: i64 = 60_000;

/// The views runtime over the domain's placements and these backends.
pub fn build(
    deps: &Deps,
    registry: &Arc<dyn super::ports::Registry>,
    hosts: Arc<dyn super::ports::Hosts>,
    effects: Arc<dyn super::ports::Effects>,
) -> Arc<dyn Views> {
    let changes = hosts.changes();
    let live = live::Live::new(
        deps.placements.clone(),
        deps.records.clone(),
        hosts,
        deps.model.clone(),
        deps.fanout.clone(),
        deps.clock.clone(),
    )
    .with_effects(effects);
    // A backend's restart reaches the windows (the page's onReconnect).
    live.follow_hosts(changes);
    // A file's view goes when its plugin no longer has that opener with it.
    live.follow_plugins(registry.changes());
    // A view the guests' closure gains reaches the connected guests (ADR 0031).
    live.follow_moves(deps.model.closure_moves());
    Arc::new(live)
}

/// The host a place in the layout is, for a view; none for a leaf with no place.
pub fn host_at(place: Place) -> Option<ViewHost> {
    match place {
        Place::Main => Some(ViewHost::Tab),
        Place::Panel => Some(ViewHost::Zone),
        Place::Overlay => Some(ViewHost::Overlay),
        Place::Slot => Some(ViewHost::Slot),
        Place::Nowhere => None,
    }
}

/// Where opening a view puts it in its project's layout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Spot {
    /// The last tab of the main area.
    Tab,
    /// The end of a panel.
    Zone(Zone),
    /// The last of the window's slots.
    Slot,
    /// The top of the stack of overlays, opened by the plugin.
    Overlay { size: Option<u8>, by: PluginId },
}

impl Spot {
    pub fn host(&self) -> ViewHost {
        match self {
            Spot::Tab => ViewHost::Tab,
            Spot::Zone(_) => ViewHost::Zone,
            Spot::Slot => ViewHost::Slot,
            Spot::Overlay { .. } => ViewHost::Overlay,
        }
    }
}

/// The layout with a new placement at `spot`, or the refusal that leaves it unchanged: a host its manifest does not
/// list is `noHost`, and the layout's caps hold (an overlay past the plugin's 3, or past the 6 agents and plugins
/// share, is `full`).
pub fn open_in(
    l: &Layout,
    placement: PlacementId,
    hosts: &[ViewHost],
    spot: Spot,
    mint: layout::Mint,
) -> Result<Layout, LayoutRefusal> {
    if !hosts.contains(&spot.host()) {
        return Err(LayoutRefusal::NoHost);
    }
    let view = Docked::View { placement };
    match spot {
        Spot::Tab => layout::insert(l, view, &MoveTo::Tab { before: None }, mint),
        Spot::Zone(zone) => layout::insert(l, view, &MoveTo::Dock { zone, before: None }, mint),
        Spot::Slot => layout::put_slot(l, placement, None),
        Spot::Overlay { size, by } => {
            layout::push_overlay(l, Overlay { shows: view, size, opener: Opener::Plugin { plugin: by } })
        }
    }
}

/// A move in the layout, refused `noHost` when it would put a view in a host its manifest does not list.
/// `hosts` gives a placement's listed hosts; one it does not know may not move at all.
pub fn move_in(
    l: &Layout,
    item: &LayoutItem,
    to: &MoveTo,
    hosts: &dyn Fn(PlacementId) -> Option<Vec<ViewHost>>,
    mint: layout::Mint,
) -> Result<Layout, LayoutRefusal> {
    let out = layout::move_item(l, item, to, mint)?;
    for placement in layout::placements(&out) {
        let now = layout::place_of(&out, placement).and_then(host_at);
        if now == layout::place_of(l, placement).and_then(host_at) {
            continue;
        }
        let listed = hosts(placement).unwrap_or_default();
        if !now.is_some_and(|h| listed.contains(&h)) {
            return Err(LayoutRefusal::NoHost);
        }
    }
    Ok(out)
}

/// The placements of one kind (overlays; tabs, zones and slots) each plugin opened in the last minute.
#[derive(Debug, Default)]
pub struct OpenRate {
    opened: HashMap<PluginId, VecDeque<Time>>,
}

impl OpenRate {
    /// Counts a placement `plugin` opens at `now`, at most `per_minute`, or answers the milliseconds until it may
    /// open one.
    pub fn take(&mut self, plugin: &PluginId, now: Time, per_minute: usize) -> Result<(), u32> {
        let times = self.opened.entry(plugin.clone()).or_default();
        while times.front().is_some_and(|t| now.0 - t.0 >= MINUTE_MS) {
            times.pop_front();
        }
        if times.len() >= per_minute {
            let oldest = times.front().map_or(now.0, |t| t.0);
            return Err((MINUTE_MS - (now.0 - oldest)).clamp(1, MINUTE_MS) as u32);
        }
        times.push_back(now);
        Ok(())
    }

    /// Takes back the last one counted (the open was refused after it was counted).
    pub fn give_back(&mut self, plugin: &PluginId) {
        if let Some(times) = self.opened.get_mut(plugin) {
            times.pop_back();
        }
    }
}

/// A backend as last told: its state, when it got there, and its process.
pub(crate) struct Seen {
    pub(crate) state: agentloft_protocol::HostState,
    since: String,
    pid: Option<u32>,
}

impl Seen {
    pub(crate) fn of(status: &agentloft_protocol::HostStatus) -> Seen {
        Seen { state: status.state, since: status.since.clone(), pid: status.pid }
    }

    pub(crate) fn running(&self) -> bool {
        matches!(self.state, agentloft_protocol::HostState::Starting | agentloft_protocol::HostState::Ready)
    }

    /// Whether `now`, running, is another run than this one, also running: its end and start were missed (a follower
    /// that lagged over a whole restart, row 24). A run's pid holds while it lives, and its `since` holds within a
    /// state; a ready run never starts again.
    pub(crate) fn ended_unseen(&self, now: &Seen) -> bool {
        self.running()
            && now.running()
            && ((self.pid.is_some() && now.pid.is_some() && self.pid != now.pid)
                || (self.state == now.state && self.since != now.since)
                || (self.state == agentloft_protocol::HostState::Ready
                    && now.state == agentloft_protocol::HostState::Starting))
    }
}
