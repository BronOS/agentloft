//! The methods. To add one: its params and result types, a [`Method`] impl, and a line in [`registry!`]
//! below (which feeds both the generated TS and the capability table). The daemon then refuses to start
//! without a handler for it (`Router::check_complete`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::capability::{Capability, Target};
use crate::event::{Event, EventInfo};
use crate::method::{Method, MethodInfo};

/// A project's id, minted by the daemon.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
pub struct ProjectId(pub String);

/// A terminal's id, minted by the daemon and never reused within a daemon's life.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct TerminalId(pub u32);

/// The result of a method that answers nothing but success.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct Empty {}

// ---- system.ping ----------------------------------------------------------------------------------------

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

// ---- project.rename -------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectRenameParams {
    pub project: ProjectId,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectRenameResult {
    pub project: ProjectId,
    pub name: String,
}

pub struct ProjectRename;

impl Method for ProjectRename {
    const NAME: &'static str = "project.rename";
    const DOC: &'static str = "Rename a project.";
    const CAPABILITY: Capability = Capability::ProjectEdit;
    type Params = ProjectRenameParams;
    type Result = ProjectRenameResult;
    fn target(params: &ProjectRenameParams) -> Target {
        Target::Project(params.project.clone())
    }
}

// ---- terminal.* ----------------------------------------------------------------------------------------
//
// A terminal is a pty in the daemon with a terminal grid (foundations §4). Clients attach to watch it: the daemon
// sends a snapshot frame, then numbered output frames (`crate::frames`). One connection owns the size: the last
// one that typed or pressed "fit"; a reported viewport never takes it.

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TerminalOpenParams {
    pub project: ProjectId,
    /// The program and its arguments, run without a shell; `null` runs the login shell.
    pub argv: Option<Vec<String>>,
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
    const DOC: &'static str = "Open a terminal in a project's folder; the caller is not attached by it.";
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
    const DOC: &'static str = "Close a terminal: its process group is killed.";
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

// ---- events -----------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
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

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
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

// ---- the registry ---------------------------------------------------------------------------------------

/// Lists every method and event once. `methods` feeds the generated `Methods` map and the capability table,
/// `events` the `Events` map and the table's event section; `types` lists every type the TS file declares (a
/// method's params or result, or an event's data, missing here fails the `every_method_type_is_declared` or
/// `every_event_type_is_declared` test, so the list cannot fall behind).
macro_rules! registry {
    (methods: [$($m:ty),* $(,)?], events: [$($e:ty),* $(,)?], types: [$($t:ty),* $(,)?] $(,)?) => {
        /// Every method, in registry order.
        pub fn all_methods() -> Vec<MethodInfo> {
            vec![$(MethodInfo::of::<$m>()),*]
        }

        /// Every event, in registry order.
        pub fn all_events() -> Vec<EventInfo> {
            vec![$(EventInfo::of::<$e>()),*]
        }

        /// The TS declaration of every protocol type, in registry order.
        pub(crate) fn ts_declarations(cfg: &ts_rs::Config) -> Vec<(String, String)> {
            vec![$((<$t as TS>::name(cfg), <$t as TS>::decl(cfg))),*]
        }
    };
}

registry! {
    methods: [
        Ping,
        ProjectRename,
        TerminalOpen,
        TerminalClose,
        TerminalAttach,
        TerminalDetach,
        TerminalViewport,
        TerminalInput,
        TerminalFit,
    ],
    events: [TerminalSize, TerminalExit],
    types: [
        serde_json::Value,
        ProjectId,
        TerminalId,
        Empty,
        PingParams,
        PingResult,
        ProjectRenameParams,
        ProjectRenameResult,
        TerminalOpenParams,
        TerminalOpenResult,
        TerminalCloseParams,
        TerminalAttachParams,
        TerminalAttachResult,
        TerminalDetachParams,
        TerminalViewportParams,
        TerminalInputParams,
        TerminalFitParams,
        TerminalFitResult,
        TerminalSizeData,
        TerminalExitData,
        crate::envelope::PrincipalKind,
        crate::envelope::ErrorCode,
        crate::envelope::WireError,
        crate::envelope::ClientMessage,
        crate::envelope::ServerMessage,
    ],
}
