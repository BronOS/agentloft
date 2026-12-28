//! `folders.*`: the folders outside a project it may show files from, or also change files in (ADR 0060). One list per
//! project, for the Browser's pages and for open files alike; only the person adds to it. (`folders.list`, which
//! completes a path as it is typed, is in `system.rs`.)

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Empty, ProjectId};
use crate::capability::{Capability, Target};
use crate::method::Method;

/// A folder outside a project, as the person allowed it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AllowedFolder {
    /// Absolute, with no link in it.
    pub folder: String,
    /// Files there may be changed too, not only shown.
    pub change: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FoldersAllowedParams {
    pub project: ProjectId,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FoldersAllowedResult {
    pub folders: Vec<AllowedFolder>,
}

pub struct FoldersAllowed;

impl Method for FoldersAllowed {
    const NAME: &'static str = "folders.allowed";
    const DOC: &'static str = "The folders outside a project it may show files from, and which of them it may change.";
    const CAPABILITY: Capability = Capability::FoldersAllow;
    type Params = FoldersAllowedParams;
    type Result = FoldersAllowedResult;
    fn target(params: &FoldersAllowedParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FoldersAllowParams {
    pub project: ProjectId,
    /// The folder that was asked about: `browser.load`'s, a [`FileInfo::asks`](super::FileInfo::asks) or a
    /// [`FilesReadResult::show_only`](super::FilesReadResult::show_only).
    pub folder: String,
    /// Also for changing files, which is asked in its own words. Without it a folder allowed for changing stays so.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub change: bool,
    /// From `access.approve`: what a desktop window sends after the system's dialog.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approval: Option<String>,
}

pub struct FoldersAllow;

impl Method for FoldersAllow {
    const NAME: &'static str = "folders.allow";
    const DOC: &'static str = "The person lets a project show files from a folder outside it, or also change them.";
    const CAPABILITY: Capability = Capability::FoldersAllow;
    type Params = FoldersAllowParams;
    type Result = Empty;
    fn target(params: &FoldersAllowParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FoldersForgetParams {
    pub project: ProjectId,
    pub folder: String,
}

pub struct FoldersForget;

impl Method for FoldersForget {
    const NAME: &'static str = "folders.forget";
    const DOC: &'static str = "Take back a folder outside a project, for showing and for changing.";
    const CAPABILITY: Capability = Capability::FoldersAllow;
    type Params = FoldersForgetParams;
    type Result = Empty;
    fn target(params: &FoldersForgetParams) -> Target {
        Target::Project(params.project.clone())
    }
}
