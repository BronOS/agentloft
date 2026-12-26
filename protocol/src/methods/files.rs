//! `files.*`: the files a project has open (ADR 0055). A file is a leaf of the layout, moved with `layout.move`; its
//! content changes in place under one id. The daemon keeps which file a pane shows and what opens it; the bytes go
//! another way.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{ProjectId, TerminalId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::plugin::{FileId, PluginId};

/// Where a file opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FilePlace {
    Tab,
    Overlay,
}

/// What shows a file in its pane, below core's bar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FileOpener {
    /// Core's own card: the file's name and size.
    Card,
    /// One of a plugin's openers, by its id in the manifest.
    Plugin { plugin: PluginId, opener: String },
}

/// An open file as the owner's windows see it. A guest gets no path, opener, line or anything else of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub id: FileId,
    pub project: ProjectId,
    /// Relative to the project when the file is in it, else absolute.
    pub path: String,
    pub opener: FileOpener,
    /// The line it was opened at, from 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line: Option<u32>,
    /// The project's one preview: the next file looked at takes its place.
    pub preview: bool,
    /// The agent's terminal that opened it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub opened_by: Option<TerminalId>,
    /// Grows each time the pane shows another file or opener. What was meant for an earlier one is refused.
    pub generation: u32,
}

// ---- events ------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilePaneData {
    pub file: FileInfo,
}

/// The pane's record changed. A file changed on disk is another matter, and not told here.
pub struct FilePaneChanged;

impl Event for FilePaneChanged {
    const TOPIC: &'static str = "files.pane";
    const DOC: &'static str = "A file opened, or its pane shows another file, opener or line, or is kept.";
    const CAPABILITY: Capability = Capability::ProjectRead;
    type Data = FilePaneData;
    fn target(data: &FilePaneData) -> Target {
        Target::Project(data.file.project.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileClosedData {
    pub project: ProjectId,
    pub file: FileId,
}

pub struct FileClosed;

impl Event for FileClosed {
    const TOPIC: &'static str = "files.closed";
    const DOC: &'static str = "A file's pane closed.";
    const CAPABILITY: Capability = Capability::ProjectRead;
    type Data = FileClosedData;
    fn target(data: &FileClosedData) -> Target {
        Target::Project(data.project.clone())
    }
}
