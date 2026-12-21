//! `project.*`: the projects a person works in. A project is a folder on the daemon's machine; a guest sees its one
//! project's name and colour, never the folder.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{AskBeforeClose, Empty, ProjectAskBeforeClose, ProjectId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;

/// A project's colour, from the design system's `--al-project-<name>` set.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProjectColor {
    Red,
    Orange,
    Yellow,
    Green,
    Teal,
    Blue,
    Purple,
    Grey,
}

impl ProjectColor {
    /// Every colour, in the order a new project takes the next unused one.
    pub const ALL: [ProjectColor; 8] = [
        ProjectColor::Blue,
        ProjectColor::Green,
        ProjectColor::Purple,
        ProjectColor::Orange,
        ProjectColor::Teal,
        ProjectColor::Red,
        ProjectColor::Yellow,
        ProjectColor::Grey,
    ];
}

/// A project as a client sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProjectInfo {
    pub id: ProjectId,
    pub name: String,
    pub color: ProjectColor,
    /// Shown in the rail and the dropdown; a closed project's sessions keep running.
    pub open: bool,
    /// The folder on the daemon's machine; `null` for a guest, who never learns host paths.
    pub folder: Option<String>,
    /// This project's own value for the `askBeforeClose` setting; absent, the setting's. Absent for a guest.
    #[serde(default, rename = "askBeforeClose", skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ask_before_close: Option<AskBeforeClose>,
}

// ---- project.add ----------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectAddParams {
    /// A folder on the daemon's machine; `~` is expanded by the daemon.
    pub folder: String,
}

pub struct ProjectAdd;

impl Method for ProjectAdd {
    const NAME: &'static str = "project.add";
    const DOC: &'static str = "Add a folder as a project; a folder already added is answered with its project, opened.";
    const CAPABILITY: Capability = Capability::ProjectManage;
    type Params = ProjectAddParams;
    type Result = ProjectInfo;
    fn target(_: &ProjectAddParams) -> Target {
        Target::None
    }
}

// ---- project.update -------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectUpdateParams {
    pub project: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub color: Option<ProjectColor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub open: Option<bool>,
    /// Sets this project's own value for the `askBeforeClose` setting; `global` drops it.
    #[serde(default, rename = "askBeforeClose", skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ask_before_close: Option<ProjectAskBeforeClose>,
}

pub struct ProjectUpdate;

impl Method for ProjectUpdate {
    const NAME: &'static str = "project.update";
    const DOC: &'static str = "Rename a project, change its colour, open or close it (its sessions keep running), or set when closing one of its tabs asks first.";
    const CAPABILITY: Capability = Capability::ProjectEdit;
    type Params = ProjectUpdateParams;
    type Result = ProjectInfo;
    fn target(params: &ProjectUpdateParams) -> Target {
        Target::Project(params.project.clone())
    }
}

// ---- project.remove -------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectRemoveParams {
    pub project: ProjectId,
}

pub struct ProjectRemove;

impl Method for ProjectRemove {
    const NAME: &'static str = "project.remove";
    const DOC: &'static str =
        "Remove a project: its guests are ended, its terminals killed and its records deleted; the folder stays.";
    const CAPABILITY: Capability = Capability::ProjectManage;
    type Params = ProjectRemoveParams;
    type Result = Empty;
    fn target(params: &ProjectRemoveParams) -> Target {
        Target::Project(params.project.clone())
    }
}

// ---- events ---------------------------------------------------------------------------------------------

pub struct ProjectChanged;

impl Event for ProjectChanged {
    const TOPIC: &'static str = "project.changed";
    const DOC: &'static str = "A project was added or changed.";
    const CAPABILITY: Capability = Capability::ProjectRead;
    type Data = ProjectInfo;
    fn target(data: &ProjectInfo) -> Target {
        Target::Project(data.id.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProjectRemovedData {
    pub project: ProjectId,
}

pub struct ProjectRemoved;

impl Event for ProjectRemoved {
    const TOPIC: &'static str = "project.removed";
    const DOC: &'static str = "A project was removed.";
    const CAPABILITY: Capability = Capability::ProjectManage;
    type Data = ProjectRemovedData;
    fn target(_: &ProjectRemovedData) -> Target {
        Target::None
    }
}
