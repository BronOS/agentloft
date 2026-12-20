//! Actions: buttons a plugin adds to core's places. Core draws them; a press goes to the backend, never to a page.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{ActionOnly, ActionPlace, PlacementId, PluginId, SubId, project_target};
use crate::capability::Target;
use crate::methods::{CoreIcon, Empty, ProjectId, TerminalId};

/// A typed overlay: its type (a core type, a service's, or `<pluginId>/<name>`) and its data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct OverlayData {
    #[serde(rename = "type")]
    #[ts(rename = "type")]
    pub kind: String,
    pub data: serde_json::Value,
}

/// What an action acts on.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ActionTarget {
    Terminal(TerminalId),
    View(PlacementId),
    Overlay(OverlayData),
    Project(ProjectId),
}

/// An action's state on one target (or on every target, with none named).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ActionState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub disabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pressed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub busy: Option<bool>,
    /// Replaces the manifest's label (plain text, capped).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub badge: Option<String>,
}

/// One target an action shows on, with its state there.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ActionTargetState {
    pub target: ActionTarget,
    /// The project the target is in: a typed overlay's data can be the same in two projects, with its own state in
    /// each.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    #[serde(flatten)]
    pub state: ActionState,
}

/// An action as core draws it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ActionInfo {
    pub plugin: PluginId,
    pub action: String,
    pub place: ActionPlace,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<CoreIcon>,
    pub targets: Vec<ActionTargetState>,
    /// The manifest's `only`: the client shows the action only on the targets it names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub only: Option<ActionOnly>,
}

// ---- owner side --------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ActionPressParams {
    pub project: ProjectId,
    pub plugin: PluginId,
    pub action: String,
    pub target: ActionTarget,
}

method!(
    ActionPress,
    "action.press",
    "Press a plugin's action on a target; accepted only for a button the daemon shows this client.",
    ActionUse,
    ActionPressParams => Empty,
    |p| Target::Project(p.project.clone())
);

event!(
    ActionChanged,
    "action.changed",
    "A plugin's action, its targets or its state changed.",
    PluginRead,
    ActionInfo,
    |_d| Target::None
);

// ---- backend side ------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostActionsUpdateParams {
    pub action: String,
    /// Absent: the state on every target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target: Option<ActionTarget>,
    pub state: ActionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

method!(
    HostActionsUpdate,
    "host.actions.update",
    "Set one of the plugin's actions' state, on one target or every one.",
    PluginSelf,
    HostActionsUpdateParams => Empty,
    |p| project_target(&p.project)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostActionsWatchParams {
    pub action: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SubResult {
    pub sub: SubId,
}

method!(
    HostActionsWatch,
    "host.actions.watch",
    "Watch the targets where one of the plugin's actions shows; the first signal is the snapshot.",
    PluginSelf,
    HostActionsWatchParams => SubResult,
    |_p| Target::None
);
