//! The errors a plugin sees. The codes are closed per major SDK version; a `reason` says more in a word a program can
//! match. Caps refuse, they never cut.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The codes a backend and a page see.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PluginErrorCode {
    Refused,
    BadParams,
    Limited,
    Failed,
    Timeout,
    Cancelled,
    Unavailable,
}

/// A plugin's error, as a backend answers a call with it (`host.reply`) or a page receives it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentloftError {
    pub code: PluginErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
    /// With `limited`: milliseconds until the call may succeed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub retry_ms: Option<u32>,
}

/// The `reason` words the daemon sends, in one place.
pub mod reason {
    /// A part of the runtime this daemon does not have yet.
    pub const NOT_BUILT: &str = "notBuilt";
    /// The secret store is locked.
    pub const LOCKED: &str = "locked";
    /// The plugin's backend is not running.
    pub const BACKEND_DOWN: &str = "backendDown";
    /// The act needs a person's gesture, and there was none (or it was dismissed).
    pub const NO_GESTURE: &str = "noGesture";
    /// A view some client marks changed was not closed: nobody answered the question.
    pub const DIRTY: &str = "dirty";
    /// The call needs a client connection, and names none it may use.
    pub const NO_CLIENT: &str = "noClient";
    /// A call that hands on the person's click has none that is still good: none behind it, one over 2 s old, one used
    /// already or itself handed on.
    pub const NO_CLICK: &str = "noClick";
    /// It works only in a window on the computer agentloft runs on.
    pub const ELSEWHERE: &str = "elsewhere";
    /// The system lacks what the call needs (a kernel feature).
    pub const PLATFORM: &str = "platform";
    /// A message above the 1 MiB cap.
    pub const TOO_BIG: &str = "tooBig";
    /// The button is shown but its backend made it not pressable (disabled or busy).
    pub const DISABLED: &str = "disabled";
    /// With `refused`: the thing named is not there (a stage gone or never made), so the access log says not found,
    /// not that the grant said no.
    pub const NOT_FOUND: &str = "notFound";
    /// A direct press of a view's send button named a line other than the one the view declares now: it changed
    /// after the window showed it, so nothing is sent.
    pub const CHANGED: &str = "changed";
}

/// Why a sign-in (`host.oauth.authorize`, `refresh`) failed: the error's `reason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum OAuthReason {
    /// The person or the provider said no.
    Denied,
    /// The provider no longer honours the grant: sign in again.
    InvalidGrant,
    /// The provider does not know the client ID, or its secret is wrong.
    InvalidClient,
    Timeout,
    Cancelled,
    /// The secret store is locked.
    Locked,
    /// The provider's answer could not be read.
    BadResponse,
    /// No client connection to open the sign-in page in, or no gesture.
    NoClient,
    /// The click that was handed on to the plugin ran out, or was used.
    NoClick,
    /// The window is on another computer than agentloft: the sign-in ends on agentloft's own, so it is started there.
    Elsewhere,
    /// An endpoint outside the plugin's `net` or `capabilities.oauth`, or not `https`.
    NotAllowed,
    /// One sign-in is already pending for this plugin.
    Busy,
    /// No such grant here.
    NotFound,
}
