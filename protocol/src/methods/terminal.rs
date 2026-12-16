//! `terminal.*`: a pty in the daemon with a terminal grid (foundations §4), shown as a tab. Clients attach to watch
//! it: the daemon sends a snapshot frame, then numbered output frames (`crate::frames`). One connection owns the size:
//! the last one that typed or pressed "fit"; a reported viewport never takes it.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Empty, ProjectId, TerminalId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Launch {
    Shell,
    Command { argv: Vec<String> },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalOpenParams {
    pub project: ProjectId,
    pub launch: Launch,
    /// A person's title for the tab; without one the program's own title or a default is shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalOpenResult {
    pub terminal: TerminalId,
}

pub struct TerminalOpen;

impl Method for TerminalOpen {
    const NAME: &'static str = "terminal.open";
    const DOC: &'static str = "Open a terminal in a new tab of a project; the caller is not attached by it.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalOpenParams;
    type Result = TerminalOpenResult;
    fn target(params: &TerminalOpenParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalCloseParams {
    pub terminal: TerminalId,
}

pub struct TerminalClose;

impl Method for TerminalClose {
    const NAME: &'static str = "terminal.close";
    const DOC: &'static str = "Close a terminal and its tab: its process group is killed.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalCloseParams;
    type Result = Empty;
    fn target(params: &TerminalCloseParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalAttachParams {
    pub terminal: TerminalId,
    /// This client's viewport. Reporting it never takes the size.
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalAttachResult {
    /// The terminal's current size.
    pub cols: u16,
    pub rows: u16,
    /// The chunk number of the snapshot frame that follows this response; output frames continue from `chunk + 1`.
    pub chunk: u32,
    /// The connection that owns the size, or `null` when nobody does.
    pub owner: Option<u32>,
}

pub struct TerminalAttach;

impl Method for TerminalAttach {
    const NAME: &'static str = "terminal.attach";
    const DOC: &'static str =
        "Watch a terminal: a snapshot frame, then its output frames and events. Attaching again resyncs.";
    const CAPABILITY: Capability = Capability::TerminalRead;
    type Params = TerminalAttachParams;
    type Result = TerminalAttachResult;
    fn target(params: &TerminalAttachParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalDetachParams {
    pub terminal: TerminalId,
}

pub struct TerminalDetach;

impl Method for TerminalDetach {
    const NAME: &'static str = "terminal.detach";
    const DOC: &'static str = "Stop watching a terminal.";
    const CAPABILITY: Capability = Capability::TerminalRead;
    type Params = TerminalDetachParams;
    type Result = Empty;
    fn target(params: &TerminalDetachParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalViewportParams {
    pub terminal: TerminalId,
    pub cols: u16,
    pub rows: u16,
}

pub struct TerminalViewport;

impl Method for TerminalViewport {
    const NAME: &'static str = "terminal.viewport";
    const DOC: &'static str =
        "Report this client's viewport; resizes the terminal only if this connection owns the size.";
    const CAPABILITY: Capability = Capability::TerminalRead;
    type Params = TerminalViewportParams;
    type Result = Empty;
    fn target(params: &TerminalViewportParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalInputParams {
    pub terminal: TerminalId,
    /// The person's keys, as the terminal encodes them.
    pub data: String,
}

pub struct TerminalInput;

impl Method for TerminalInput {
    const NAME: &'static str = "terminal.input";
    const DOC: &'static str = "A person's keys: written to the terminal; this connection takes the size.";
    const CAPABILITY: Capability = Capability::TerminalWrite;
    type Params = TerminalInputParams;
    type Result = Empty;
    fn target(params: &TerminalInputParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalFitParams {
    pub terminal: TerminalId,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalFitResult {
    pub cols: u16,
    pub rows: u16,
}

pub struct TerminalFit;

impl Method for TerminalFit {
    const NAME: &'static str = "terminal.fit";
    const DOC: &'static str =
        "\"Fit to this screen\": this connection takes the size; the terminal takes its viewport.";
    const CAPABILITY: Capability = Capability::TerminalWrite;
    type Params = TerminalFitParams;
    type Result = TerminalFitResult;
    fn target(params: &TerminalFitParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

// ---- terminal.restart, terminal.rename -------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalRestartParams {
    pub terminal: TerminalId,
}

pub struct TerminalRestart;

impl Method for TerminalRestart {
    const NAME: &'static str = "terminal.restart";
    const DOC: &'static str = "\"Run again\": start an exited or stopped terminal's program again in the same tab.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalRestartParams;
    type Result = TabInfo;
    fn target(params: &TerminalRestartParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalRenameParams {
    pub terminal: TerminalId,
    /// The person's title; an empty one goes back to the program's title or the default.
    pub title: String,
}

pub struct TerminalRename;

impl Method for TerminalRename {
    const NAME: &'static str = "terminal.rename";
    const DOC: &'static str = "Give a tab a person's title.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalRenameParams;
    type Result = TabInfo;
    fn target(params: &TerminalRenameParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

// ---- tabs -------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum TabKind {
    Shell,
    Command,
}

/// What a tab's terminal is doing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TabState {
    Running,
    /// The program ended; `code` is `null` when it was killed by a signal or its status is unknown.
    Exited {
        code: Option<i32>,
    },
    /// Not started since the daemon started: a command waits for "Run again".
    Stopped,
    /// The project's folder is gone, so nothing can start here.
    FolderMissing,
}

/// A tab as a client sees it. A tab is a terminal's place in its project's order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TabInfo {
    pub terminal: TerminalId,
    pub project: ProjectId,
    /// A person's title, else the program's latest title, else a default.
    pub title: String,
    pub kind: TabKind,
    /// The command's program and arguments; `null` for a shell and for a guest.
    pub argv: Option<Vec<String>>,
    /// Counts the processes this tab has run; a new number means a new process.
    pub run: u32,
    pub state: TabState,
    /// The title a guest is shown: the person's, else the default, never one a program set (a shell's title is
    /// often `user@host: ~/path`). Only the daemon's, never on the wire: the daemon puts it in `title` for a guest.
    #[serde(skip)]
    #[ts(skip)]
    pub guest_title: String,
}

// ---- events ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TerminalSizeData {
    pub terminal: TerminalId,
    pub cols: u16,
    pub rows: u16,
    /// The connection that owns the size, or `null` when nobody does.
    pub owner: Option<u32>,
}

pub struct TerminalSize;

impl Event for TerminalSize {
    const TOPIC: &'static str = "terminal.size";
    const DOC: &'static str = "A terminal's size or size owner changed; in order with its output frames.";
    const CAPABILITY: Capability = Capability::TerminalRead;
    type Data = TerminalSizeData;
    fn target(data: &TerminalSizeData) -> Target {
        Target::Terminal(data.terminal)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TerminalExitData {
    pub terminal: TerminalId,
    /// The exit code, or `null` when the process was killed by a signal or its status is unknown.
    pub code: Option<i32>,
}

pub struct TerminalExit;

impl Event for TerminalExit {
    const TOPIC: &'static str = "terminal.exit";
    const DOC: &'static str = "A terminal's program exited.";
    const CAPABILITY: Capability = Capability::TerminalRead;
    type Data = TerminalExitData;
    fn target(data: &TerminalExitData) -> Target {
        Target::Terminal(data.terminal)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TabsChangedData {
    pub project: ProjectId,
    /// Every tab of the project the receiver may see, in order.
    pub tabs: Vec<TabInfo>,
}

pub struct TabsChanged;

impl Event for TabsChanged {
    const TOPIC: &'static str = "tabs.changed";
    const DOC: &'static str = "A project's tab list changed: a tab opened, closed or moved.";
    const CAPABILITY: Capability = Capability::ProjectRead;
    type Data = TabsChangedData;
    fn target(data: &TabsChangedData) -> Target {
        Target::Project(data.project.clone())
    }
}

pub struct TerminalChanged;

impl Event for TerminalChanged {
    const TOPIC: &'static str = "terminal.changed";
    const DOC: &'static str = "A tab's title, state or run changed.";
    const CAPABILITY: Capability = Capability::TerminalRead;
    type Data = TabInfo;
    fn target(data: &TabInfo) -> Target {
        Target::Terminal(data.terminal)
    }
}
