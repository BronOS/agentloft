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
