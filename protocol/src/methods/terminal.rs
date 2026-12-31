//! `terminal.*`: a pty in the daemon with a terminal grid (foundations §4), shown as a tab. Clients attach to watch
//! it: the daemon sends a snapshot frame, then numbered output frames (`crate::frames`). One connection owns the size:
//! the last one that typed or pressed "fit"; a reported viewport never takes it.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::files::{UploadBegun, UploadFile, is_zero};
use super::{AgentId, Empty, EntryId, Frame, MoveTo, ProjectId, TabAgent, TerminalId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Launch {
    Shell,
    /// A program with its arguments, started as given: no shell reads them.
    Command {
        argv: Vec<String>,
    },
    /// A line as the person would type it at their prompt: their login shell runs it, with their aliases and settings.
    /// The tab is a command's.
    Line {
        line: String,
    },
    /// A coding agent, with a model and an effort from its `agents.list` entry (absent: the agent's own). The daemon
    /// builds the command from listed ids only; the tab then runs it as a command.
    Agent {
        agent: AgentId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        effort: Option<String>,
    },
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
    /// Where it opens; absent, a tab of its own, last. An anchor that is not in the project's layout gives that too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<MoveTo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalOpenResult {
    pub terminal: TerminalId,
}

pub struct TerminalOpen;

impl Method for TerminalOpen {
    const NAME: &'static str = "terminal.open";
    const DOC: &'static str =
        "Open a terminal in a project, as a tab or where `place` says; the caller is not attached by it.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalOpenParams;
    type Result = TerminalOpenResult;
    fn target(params: &TerminalOpenParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalOpenEntryParams {
    pub project: ProjectId,
    /// The New tab menu entry: what it runs and where it opens.
    pub entry: EntryId,
    /// The pane a split entry opens beside; one not in the project's layout gives a tab of its own, last.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub anchor: Option<TerminalId>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalOpenEntryResult {
    pub terminal: TerminalId,
    /// True when a panel or overlay entry was already running: that one is answered (and an overlay raised).
    pub existing: bool,
}

pub struct TerminalOpenEntry;

impl Method for TerminalOpenEntry {
    const NAME: &'static str = "terminal.openEntry";
    const DOC: &'static str =
        "Open a New tab menu entry where it says; a panel or overlay entry already running is answered instead.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalOpenEntryParams;
    type Result = TerminalOpenEntryResult;
    fn target(params: &TerminalOpenEntryParams) -> Target {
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
pub struct TerminalForegroundParams {
    pub terminal: TerminalId,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalForegroundResult {
    /// Whether something the tab's program started is in front: a shell is not at its prompt.
    pub running: bool,
    /// Its name, when the system tells it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub program: Option<String>,
}

pub struct TerminalForeground;

impl Method for TerminalForeground {
    const NAME: &'static str = "terminal.foreground";
    const DOC: &'static str =
        "Whether a program runs in front in this terminal's shell now, and which; asked before its tab closes.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalForegroundParams;
    type Result = TerminalForegroundResult;
    fn target(params: &TerminalForegroundParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

/// The most paths one `terminal.paths` asks about.
pub const PATHS_MAX: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalPathsParams {
    pub terminal: TerminalId,
    /// What may be paths in the text under the person's pointer, at most [`PATHS_MAX`]: absolute, from the home folder
    /// (`~/`), or relative to the folder of the program in front or, where nothing is there, to the project.
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalPathsResult {
    /// For each, in order: the file it names, as `files.open` takes it. `null` where there is none, for a folder, and
    /// for a file that `files.open` would refuse for where it is.
    pub files: Vec<Option<String>>,
}

pub struct TerminalPaths;

impl Method for TerminalPaths {
    const NAME: &'static str = "terminal.paths";
    const DOC: &'static str = "Which of these words from a terminal's text are files, for the person to click. Nothing is opened, and \
                               no folder is asked about.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalPathsParams;
    type Result = TerminalPathsResult;
    fn target(params: &TerminalPathsParams) -> Target {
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
pub struct TerminalDropParams {
    pub terminal: TerminalId,
    pub files: Vec<UploadFile>,
}

pub struct TerminalDrop;

impl Method for TerminalDrop {
    const NAME: &'static str = "terminal.drop";
    const DOC: &'static str = "Begin an upload of files dropped on a terminal, 100 at most, to a private folder of the \
                               daemon's own that is kept for seven days, once all of them are up. They go up as those of \
                               `files.upload`; then `terminal.typeDrop`.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalDropParams;
    type Result = UploadBegun;
    fn target(params: &TerminalDropParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalTypeDropParams {
    pub terminal: TerminalId,
    /// The one `terminal.drop` began, by this connection.
    pub upload: u32,
    /// The person pressed "Paste the path". Without it the paths are typed only if nobody has typed there since the drop
    /// and, for an agent, only while it waits at an empty prompt.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub clicked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TerminalTypeDropResult {
    /// False: nothing was typed, and the person is to be asked.
    pub typed: bool,
}

pub struct TerminalTypeDrop;

impl Method for TerminalTypeDrop {
    const NAME: &'static str = "terminal.typeDrop";
    const DOC: &'static str = "Type the paths of the dropped files that went up, quoted for a shell and without Enter: checked \
                               and typed in one step, as this connection's own keys.";
    const CAPABILITY: Capability = Capability::TerminalManage;
    type Params = TerminalTypeDropParams;
    type Result = TerminalTypeDropResult;
    fn target(params: &TerminalTypeDropParams) -> Target {
        Target::Terminal(params.terminal)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TerminalFitParams {
    pub terminal: TerminalId,
    /// Only while nobody has the size; else nothing changes, and the answer is the size it has.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub if_unowned: bool,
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
    /// An agent's tab: start a new session rather than resume the one it had. Ignored for other tabs.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub fresh: bool,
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
    /// A coding agent its adapter started (`TabInfo.agent` says which).
    Agent,
}

/// What a tab's terminal is doing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TabState {
    Running,
    /// The program ended; `code` is `null` when it was killed by a signal or its status is unknown. `closed`: someone
    /// closed the terminal (its program was ended for it), rather than the program ending by itself.
    Exited {
        code: Option<i32>,
        closed: bool,
    },
    /// Not started since the daemon started: a command waits for "Run again".
    Stopped,
    /// An agent's tab after a restart, while its adapter resumes its session.
    Resuming,
    /// The project's folder is gone, so nothing can start here.
    FolderMissing,
}

/// The file a command runs for: the terminal's title, and what opens it again brings this terminal up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TabFile {
    /// As in `FileInfo`.
    pub path: String,
    /// As in `FileInfo`.
    #[serde(default, skip_serializing_if = "is_zero")]
    #[ts(optional, as = "Option<u32>")]
    pub agent_opens: u32,
    /// As in `FileInfo`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub typed_in: Option<TerminalId>,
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
    /// The header its opener set (title and buttons); absent when nobody set one, and for a guest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub frame: Option<Frame>,
    /// The agent it runs and its status, when it was opened as one (`Launch::Agent`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent: Option<TabAgent>,
    /// The file it was opened for, when it runs the person's command for one; never for a guest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub file: Option<TabFile>,
    /// The agent whose installer runs or ran in it (`agents.install`); never for a guest, who sees nothing of the tab.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub install: Option<AgentId>,
    /// Its agent started signed out, so this run shows a sign-in: no guest sees the tab until it runs again.
    #[serde(default, rename = "signIn", skip_serializing_if = "std::ops::Not::not")]
    #[ts(rename = "signIn", optional, as = "Option<bool>")]
    pub sign_in: bool,
    /// The title a guest is shown: the person's, else the default, never one a program set (a shell's title is
    /// often `user@host: ~/path`). Only the daemon's, never on the wire: the daemon puts it in `title` for a guest.
    #[serde(skip)]
    #[ts(skip)]
    pub guest_title: String,
}

impl TabInfo {
    /// The owner's alone, whatever a guest's scope: a program for a file, an agent's installer, a run with a sign-in.
    pub fn private(&self) -> bool {
        self.file.is_some() || self.install.is_some() || self.sign_in
    }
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

pub struct TerminalChanged;

impl Event for TerminalChanged {
    const TOPIC: &'static str = "terminal.changed";
    const DOC: &'static str =
        "A terminal's title, frame, state or run changed, its end included; sent to every client that may see it.";
    const CAPABILITY: Capability = Capability::TerminalRead;
    type Data = TabInfo;
    fn target(data: &TabInfo) -> Target {
        Target::Terminal(data.terminal)
    }
}
