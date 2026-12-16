//! `client.*`: what a client tells the daemon about itself.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::Empty;
use crate::capability::{Capability, Target};
use crate::method::Method;

/// This client's terminal colours, `#rrggbb`. The daemon answers a program's colour queries (OSC 10, 11 and 12)
/// from the size owner's report, so a program draws for the background the person actually sees.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ClientAppearanceParams {
    pub term_fg: String,
    pub term_bg: String,
    pub cursor: String,
}

pub struct ClientAppearance;

impl Method for ClientAppearance {
    const NAME: &'static str = "client.appearance";
    const DOC: &'static str = "Report this client's terminal colours, on connect and whenever they change.";
    const CAPABILITY: Capability = Capability::Connected;
    type Params = ClientAppearanceParams;
    type Result = Empty;
    fn target(_: &ClientAppearanceParams) -> Target {
        Target::None
    }
}
