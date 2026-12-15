//! The frames around every call (foundations §6, "Wire"). A connection's first frame is `hello`; the daemon
//! answers `welcome` or closes. Every `request` gets exactly one `response` or `error`, a refusal included. Events
//! arrive as `event` frames; terminal bytes arrive as binary frames (`crate::frames`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// From a client to the daemon.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ClientMessage {
    /// The first frame. `token` is the credential; the daemon decides the principal from it, never from
    /// anything a later frame says.
    Hello {
        token: String,
        protocol: u32,
    },
    Request {
        id: u32,
        method: String,
        params: serde_json::Value,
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

/// The kind of principal a connection was authenticated as (foundations §2). Only the kinds the skeleton
/// authenticates exist so far; plugins, agents and the local shell arrive with their transports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PrincipalKind {
    Owner,
    Guest { write: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    /// A frame before `hello`, or a second `hello`.
    NotHello,
    /// The `hello` was refused: unknown token or another protocol version.
    Unauthenticated,
    /// Not a frame this protocol knows.
    BadMessage,
    UnknownMethod,
    /// The params did not parse as the method's params type.
    BadParams,
    /// The caller lacks the method's capability for that target.
    Refused,
    /// The method ran and failed.
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct WireError {
    pub code: ErrorCode,
    pub message: String,
}
