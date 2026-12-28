//! `state.sync`: everything the caller may see, at once, and where its event stream stands (ADR 0019). A client
//! applies only events whose `seq` is greater than the snapshot's, for the topics the snapshot covers, and calls
//! `state.sync` again on a gap or a reconnect.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{AccessInfo, ProjectInfo, ProjectLayout, Settings, TabInfo};
use crate::capability::{Capability, Target};
use crate::envelope::PrincipalKind;
use crate::method::Method;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct StateSnapshot {
    /// This connection's event `seq` when the snapshot was taken: events at or below it are already in it.
    pub seq: u32,
    pub me: PrincipalKind,
    pub projects: Vec<ProjectInfo>,
    /// Every visible terminal, each project's in its layout's order.
    pub tabs: Vec<TabInfo>,
    /// Each visible project's layout.
    pub layouts: Vec<ProjectLayout>,
    /// `null` for a caller who may not read settings.
    pub settings: Option<Settings>,
    /// `null` for a caller who may not read access.
    pub access: Option<AccessInfo>,
    /// The owner's recently opened folders, newest first, at most 10; `null` for a guest. No event carries it.
    pub recent: Option<Vec<String>>,
    /// The installed plugins; `null` for a caller who may not read them.
    #[serde(default)]
    pub plugins: Option<Vec<crate::plugin::PluginInfo>>,
    /// The view placements the caller may see (never their params).
    #[serde(default)]
    pub views: Vec<crate::plugin::ViewInfo>,
    /// The Browser's pages; a guest's without address, title or state.
    #[serde(default)]
    pub pages: Vec<super::PageInfo>,
    /// The projects' rooms, ended ones included; none for a guest.
    #[serde(default)]
    pub rooms: Vec<super::RoomInfo>,
    /// The open files; a guest's say only that one is open.
    #[serde(default)]
    pub files: Vec<super::FileInfo>,
    /// Plugins' actions; `null` for a caller who gets none.
    #[serde(default)]
    pub actions: Option<Vec<crate::plugin::ActionInfo>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct StateSyncParams {}

pub struct StateSync;

impl Method for StateSync {
    const NAME: &'static str = "state.sync";
    const DOC: &'static str = "Everything the caller may see, plus this connection's event seq at that moment.";
    const CAPABILITY: Capability = Capability::Connected;
    type Params = StateSyncParams;
    type Result = StateSnapshot;
    fn target(_: &StateSyncParams) -> Target {
        Target::None
    }
}
