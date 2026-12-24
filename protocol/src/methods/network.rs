//! `network.*`: where the daemon listens, who may call it and how links start (design 017). Reading, checking and
//! narrowing are the owner's; changing them is the trusted device's or the local shell's. The daemon speaks plain HTTP:
//! what stands in front of it, and how safe that is, is the owner's to decide.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::Empty;
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;

/// The four settings, as text the person can type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSettings {
    /// An IP address of this computer: `127.0.0.1` is this computer only, `0.0.0.0` all of its addresses. One it does
    /// not have now is waited for. `localhost` is always served besides.
    pub listen: String,
    pub port: u16,
    /// The callers let in, comma separated: addresses and ranges (`10.0.0.0/8`). Empty lets in any. This computer
    /// always is.
    pub allow: String,
    /// What links start with, and the name let in: `https://example.com`. Empty is none.
    pub public_url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum NetworkField {
    Listen,
    Port,
    Allow,
    PublicUrl,
}

/// What is wrong with a field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NetworkProblem {
    pub field: NetworkField,
    pub message: String,
}

/// Whether the daemon listens where it is told to. It serves `localhost` in every state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum NetworkState {
    Listening,
    /// This computer does not have the listen address now; the daemon listens there as soon as it does.
    Waiting,
    /// The address could not be opened.
    Failed {
        why: String,
    },
}

/// One of this computer's addresses, for the list under the listen address.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NetworkAddress {
    pub ip: String,
    /// The network interface's name.
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInfo {
    /// Names this installation, the same for its life: how the desktop app knows that a server is still the one it signed
    /// in to.
    pub install_id: String,
    /// This computer's name.
    pub computer: String,
    pub settings: NetworkSettings,
    pub state: NetworkState,
    /// This computer's addresses now, loopback left out.
    pub addresses: Vec<NetworkAddress>,
    /// What links for others start with.
    pub links: String,
    /// The port comes from the daemon's command line, so it cannot be changed here.
    pub port_fixed: bool,
    /// When somebody last came from elsewhere since the daemon started, RFC 3339.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_elsewhere: Option<String>,
}

// ---- network.get ------------------------------------------------------------------------------------------------

pub struct NetworkGet;

impl Method for NetworkGet {
    const NAME: &'static str = "network.get";
    const DOC: &'static str = "The daemon's network settings, and what it listens on now.";
    const CAPABILITY: Capability = Capability::SettingsRead;
    type Params = Empty;
    type Result = NetworkInfo;
    fn target(_: &Empty) -> Target {
        Target::None
    }
}

// ---- network.check ----------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct NetworkCheckParams {
    pub settings: NetworkSettings,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct NetworkCheckResult {
    /// Empty when the settings can be saved.
    pub problems: Vec<NetworkProblem>,
    /// The settings as they would be kept; as sent when there are problems.
    pub settings: NetworkSettings,
    /// The command that makes this change in a terminal on the daemon's computer; `null` when nothing changes or there
    /// are problems.
    pub command: Option<String>,
}

pub struct NetworkCheck;

impl Method for NetworkCheck {
    const NAME: &'static str = "network.check";
    const DOC: &'static str = "Whether network settings can be saved, and the command that saves them.";
    const CAPABILITY: Capability = Capability::SettingsRead;
    type Params = NetworkCheckParams;
    type Result = NetworkCheckResult;
    fn target(_: &NetworkCheckParams) -> Target {
        Target::None
    }
}

// ---- network.set ------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct NetworkSetParams {
    pub settings: NetworkSettings,
    /// From a desktop window signed in by a ticket: the one-time approval for exactly these settings (`access.approve`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approval: Option<String>,
}

pub struct NetworkSet;

impl Method for NetworkSet {
    const NAME: &'static str = "network.set";
    const DOC: &'static str = "Change where the daemon listens, who may call it and how links start, at once.";
    const CAPABILITY: Capability = Capability::AccessWiden;
    type Params = NetworkSetParams;
    type Result = NetworkInfo;
    fn target(_: &NetworkSetParams) -> Target {
        Target::None
    }
}

// ---- network.reset ----------------------------------------------------------------------------------------------

pub struct NetworkReset;

impl Method for NetworkReset {
    const NAME: &'static str = "network.reset";
    const DOC: &'static str =
        "Listen on localhost only and drop the public URL: every connection from elsewhere ends, a caller's own too.";
    const CAPABILITY: Capability = Capability::AccessNarrow;
    type Params = Empty;
    type Result = NetworkInfo;
    fn target(_: &Empty) -> Target {
        Target::None
    }
}

// ---- network.test -----------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum NetworkTestKind {
    Works,
    /// It arrived here with another host name: what stands in front changes it.
    Renamed,
    /// It arrived here without its WebSocket upgrade.
    NoUpgrade,
    /// Something answers there, and it is not this daemon.
    AnotherServer,
    Certificate,
    /// Not a failure by itself: many routers do not let a computer reach its own public address.
    Unreachable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NetworkTestResult {
    pub kind: NetworkTestKind,
    /// What happened, for the person.
    pub message: String,
}

pub struct NetworkTest;

impl Method for NetworkTest {
    const NAME: &'static str = "network.test";
    const DOC: &'static str = "Whether this daemon is reached through its public URL, tried from here.";
    const CAPABILITY: Capability = Capability::SettingsEdit;
    type Params = Empty;
    type Result = NetworkTestResult;
    fn target(_: &Empty) -> Target {
        Target::None
    }
}

pub struct NetworkChanged;

impl Event for NetworkChanged {
    const TOPIC: &'static str = "network.changed";
    const DOC: &'static str = "The network settings, or what the daemon listens on, changed.";
    const CAPABILITY: Capability = Capability::SettingsRead;
    type Data = NetworkInfo;
    fn target(_: &NetworkInfo) -> Target {
        Target::None
    }
}
