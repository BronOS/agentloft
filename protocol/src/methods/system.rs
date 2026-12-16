//! `system.*`: liveness.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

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
