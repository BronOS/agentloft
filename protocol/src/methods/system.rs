//! `system.*`: liveness, and what the daemon's machine has.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::Empty;
use crate::capability::{Capability, Target};
use crate::method::Method;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PingParams {}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PingResult {
    pub protocol: u32,
}

pub struct Ping;

impl Method for Ping {
    const NAME: &'static str = "system.ping";
    const DOC: &'static str = "Liveness check; answers the daemon's protocol version.";
    const CAPABILITY: Capability = Capability::Connected;
    type Params = PingParams;
    type Result = PingResult;
    fn target(_: &PingParams) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SystemFontsResult {
    /// Family names as CSS `font-family` takes them, sorted, each once.
    pub families: Vec<String>,
}

pub struct SystemFonts;

impl Method for SystemFonts {
    const NAME: &'static str = "system.fonts";
    const DOC: &'static str =
        "The monospace font families installed on the daemon's machine, for the terminal font list. The owner's.";
    const CAPABILITY: Capability = Capability::SettingsRead;
    type Params = Empty;
    type Result = SystemFontsResult;
    fn target(_: &Empty) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FoldersListParams {
    /// The path as the person types it: a full path, or one that starts with `~/` (`~` alone is the home folder).
    /// What follows its last `/` is the start of a folder's name, matched without regard to case. Only folders are
    /// listed (no files; a link to a folder by its own name), and a dot-folder only when that start begins with `.`.
    /// A missing or unreadable folder, a path that is neither full nor `~/`, or one over 4096 bytes answers an empty
    /// list. A huge folder is read only so far, `more` then set.
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FoldersListResult {
    /// The matching folders, each as the path field's next value: the typed path up to its last `/`, then the
    /// folder's name (`~/Pro` gives `~/Projects`). Sorted without regard to case, at most 50.
    pub folders: Vec<String>,
    /// More folders matched than `folders` holds.
    pub more: bool,
}

pub struct FoldersList;

impl Method for FoldersList {
    const NAME: &'static str = "folders.list";
    const DOC: &'static str =
        "The folders under a path as the person types it, to complete a project's folder; never an error. The owner's.";
    const CAPABILITY: Capability = Capability::FoldersRead;
    type Params = FoldersListParams;
    type Result = FoldersListResult;
    fn target(_: &FoldersListParams) -> Target {
        Target::None
    }
}

pub struct DaemonStop;

impl Method for DaemonStop {
    const NAME: &'static str = "daemon.stop";
    const DOC: &'static str =
        "\"Stop agentloft and all sessions\": every program ends and the daemon exits; connections close with 4410.";
    const CAPABILITY: Capability = Capability::DaemonStop;
    type Params = Empty;
    type Result = Empty;
    fn target(_: &Empty) -> Target {
        Target::None
    }
}
