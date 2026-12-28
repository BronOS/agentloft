//! The ids plugins and their views are named by. Every number is a `u32` (no 64-bit integer on the wire); every id is
//! minted by the daemon, except a [`StreamId`] (minted by the side that sends the bytes) and a [`CallId`] in
//! `host.cancel` (the host's own request id).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::methods::TerminalId;

/// A plugin's id: reverse-DNS, `[a-z0-9-]+(\.[a-z0-9-]+)+`, at most 64 characters. It keys storage, secrets and
/// grants for the plugin's life. `agentloft.*` is reserved for plugins bundled with the daemon.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub struct PluginId(pub String);

/// A view's place in a project (a tab, a zone, a slot, an overlay) or a plugin's standing settings view: minted from a
/// stored counter, stable across daemon restarts, never reused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct PlacementId(pub u32);

/// One client connection's live copy of a placement (its page in that window). Minted at `view.attach`; it survives a
/// restart of the plugin's backend, not a reconnect of the client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct InstanceId(pub u32);

/// A call the daemon makes to a plugin's backend (`plugin.call`), answered by `host.reply`. Also the `for` a
/// backend's own request names: the call it acts for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct CallId(pub u32);

/// A subscription a backend holds (a watch, a handle's outcome); its changes arrive as `signal` calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct SubId(pub u32);

/// A byte stream on a backend's link. Minted by the side that sends the bytes: the daemon's are even, the host's odd.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct StreamId(pub u32);

/// A program a plugin started (`host.processes.spawn`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct ChildId(pub u32);

/// An explicit hold that keeps a plugin's backend running (`host.hold`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct HoldId(pub u32);

/// A staged install, update or link, waiting for the person's approval. In memory only, for a few minutes.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct StageId(pub String);

/// An opaque OAuth grant the daemon keeps (its refresh token never leaves the daemon).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct GrantId(pub String);

/// A blob the daemon holds for a while (big bytes between pages, backends and services).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
pub struct BlobRef {
    /// 128 random bits, hex.
    pub id: String,
    /// Bytes; at most 64 MiB.
    pub size: u32,
    /// `type/subtype`, served as the blob's Content-Type.
    #[serde(rename = "type")]
    #[ts(rename = "type")]
    pub kind: String,
}

/// A Browser page's id, minted by the daemon and never reused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct PageId(pub u32);

/// A room's id, minted by the daemon and never reused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct RoomId(pub u32);

/// An open file's pane's id, minted by the daemon and never reused. The file in the pane may change under it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct FileId(pub u32);

/// A leaf of a project's layout: a terminal's pane, a view's placement, a Browser page, a room, or an open file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum Leaf {
    Terminal(TerminalId),
    View { view: PlacementId },
    Page { page: PageId },
    Room { room: RoomId },
    File { file: FileId },
}

impl From<TerminalId> for Leaf {
    fn from(terminal: TerminalId) -> Leaf {
        Leaf::Terminal(terminal)
    }
}

impl From<PlacementId> for Leaf {
    fn from(view: PlacementId) -> Leaf {
        Leaf::View { view }
    }
}

impl From<PageId> for Leaf {
    fn from(page: PageId) -> Leaf {
        Leaf::Page { page }
    }
}

impl From<RoomId> for Leaf {
    fn from(room: RoomId) -> Leaf {
        Leaf::Room { room }
    }
}

impl From<FileId> for Leaf {
    fn from(file: FileId) -> Leaf {
        Leaf::File { file }
    }
}

impl Leaf {
    pub fn terminal(self) -> Option<TerminalId> {
        match self {
            Leaf::Terminal(t) => Some(t),
            Leaf::View { .. } | Leaf::Page { .. } | Leaf::Room { .. } | Leaf::File { .. } => None,
        }
    }
}
