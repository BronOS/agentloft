//! The frames around every call (foundations §6, "Wire"). A connection's first frame is `hello`; the daemon
//! answers `welcome` or closes. Every `request` gets exactly one `response` or `error`, a refusal included. Events
//! arrive as `event` frames; terminal bytes arrive as binary frames (`crate::frames`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::methods::{DeviceId, GuestId, LayoutRefusal, ProjectId, TerminalId};
use crate::plugin::PluginId;

/// From a client to the daemon.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ClientMessage {
    /// The first frame. `token` is the credential; the daemon decides the principal from it, never from
    /// anything a later frame says.
    Hello { token: String, protocol: u32 },
    Request {
        id: u32,
        method: String,
        params: serde_json::Value,
        /// A plugin's backend only: the pending call this request acts for; the daemon applies that cause's narrower
        /// rights. From any other connection, or naming no call pending to that backend, the request is refused.
        #[serde(default, rename = "for", skip_serializing_if = "Option::is_none")]
        #[ts(optional, rename = "for")]
        cause: Option<u32>,
        /// How long the caller waits for a call that may take time; it only narrows the method's own limit.
        #[serde(default, rename = "timeoutMs", skip_serializing_if = "Option::is_none")]
        #[ts(optional, rename = "timeoutMs")]
        timeout_ms: Option<u32>,
    },
}

/// From the daemon to a client.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ServerMessage {
    /// Answers a good `hello`. `principal` is what the daemon decided, shown so a client can draw the right
    /// UI; it grants nothing (every call is checked again).
    Welcome {
        protocol: u32,
        principal: PrincipalKind,
        /// This connection's id, minted by the daemon, so a client can tell whether it owns a terminal's size.
        connection: u32,
        /// The web client build this daemon serves (a digest of its files); empty when it serves none. A page whose
        /// own build differs, on connect or reconnect, offers a reload: the daemon was updated under it.
        client: String,
        /// The daemon's TCP port, on its local socket only, so the desktop app can find the web client of the daemon it
        /// confirmed. Absent on the WebSocket.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        port: Option<u16>,
        /// The release this daemon is (its folder's `VERSION`: `0.1.0-1a2b3c4d5e6f`), on its local socket only, so the
        /// desktop app sees when an update left an older one running. Absent for a build that is no release.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        release: Option<String>,
    },
    Response {
        id: u32,
        result: serde_json::Value,
    },
    /// A request that failed. `id` is absent only when the frame was too broken to read one.
    Error {
        id: Option<u32>,
        error: WireError,
    },
    /// Something the connection's principal may see happened. `seq` counts this connection's events from 1, with
    /// no gaps; `data` is the topic's type in the generated `Events` map.
    Event {
        topic: String,
        seq: u32,
        data: serde_json::Value,
    },
}

/// Who a connection was authenticated as (foundations §2), shown so a client can draw the right UI. It grants
/// nothing: every call is checked again against the live record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PrincipalKind {
    /// An owner device; `trusted` is read from the device record (only `local`, this computer, is trusted).
    Owner { device: DeviceId, trusted: bool },
    /// A guest who watches one project.
    Guest { guest: GuestId, project: ProjectId },
    /// `aloft` from a shell prompt on this machine, with no token.
    LocalShell,
    /// `aloft` from inside a terminal the daemon started, in that terminal's project.
    Agent { terminal: TerminalId, project: ProjectId },
    /// A plugin's backend, on its own link; a project-scoped one names its project.
    Plugin {
        plugin: PluginId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project: Option<ProjectId>,
    },
    /// `aloft` inside a program a plugin started: it acts as that plugin, for its commands only.
    PluginChild {
        plugin: PluginId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project: Option<ProjectId>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    /// A frame before `hello`, or a second `hello`.
    NotHello,
    /// The `hello` named no live credential. The one answer on which a client forgets its credential.
    Unauthenticated,
    /// The `hello` carried another protocol version; the credential may be fine.
    ProtocolMismatch,
    /// Not a frame this protocol knows.
    BadMessage,
    UnknownMethod,
    /// The params did not parse as the method's params type, or broke one of its rules.
    BadParams,
    /// The caller lacks the method's capability for that target, or the target does not exist (the same answer).
    Refused,
    /// Too many calls of this kind for now; retry after `retryMs`.
    Limited,
    /// The method ran and failed.
    Failed,
    /// The terminal's input queue is full: the keys were not written. The program is not reading its input.
    InputFull,
    /// No answer within the call's deadline.
    Timeout,
    /// The call was given up (by its caller, or because its plugin was turned off).
    Cancelled,
    /// What the call needs is not there now (a plugin's backend down, a part not built, a locked store); `reason`
    /// says which.
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WireError {
    pub code: ErrorCode,
    pub message: String,
    /// Only with `limited`: milliseconds until the call may succeed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub retry_ms: Option<u32>,
    /// Only with `failed` from a layout change: why it changed nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub refusal: Option<LayoutRefusal>,
    /// A word a program can match (`notBuilt`, `locked`, `backendDown`, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
}

impl WireError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> WireError {
        WireError { code, message: message.into(), retry_ms: None, refusal: None, reason: None }
    }

    /// The same error with a `reason`.
    pub fn because(self, reason: impl Into<String>) -> WireError {
        WireError { reason: Some(reason.into()), ..self }
    }

    /// `failed` with the reason a layout change was refused.
    pub fn refused_layout(refusal: LayoutRefusal, message: impl Into<String>) -> WireError {
        WireError { refusal: Some(refusal), ..WireError::new(ErrorCode::Failed, message) }
    }
}
