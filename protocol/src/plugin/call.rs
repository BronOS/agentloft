//! Daemon → backend: the directed event `plugin.call`, to one backend only, answered by `host.reply` (or not answered,
//! for the kinds that say so). The daemon holds each deadline; the first caller is always answered.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{
    ActionTarget, CallFrom, CallId, HookInput, InstanceId, LaunchInput, PlacementId, PluginId, ReplyInput, ResumeInput,
    SendOutcomeData, SubId, ViewHost,
};
use crate::capability::{Capability, Target};
use crate::event::Event;

/// Why a backend is being stopped. Open: a backend treats a word it does not know as a plain stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum StopReason {
    Idle,
    Disabled,
    Update,
    Uninstall,
    Restart,
    DaemonStop,
}

/// What the daemon asks of a backend, with its payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "payload")]
pub enum CallPayload {
    /// A client's copy of a view connected. Answered (10 s).
    #[serde(rename = "view.connect")]
    ViewConnect {
        instance: InstanceId,
        placement: PlacementId,
        view: String,
        host: ViewHost,
        /// Never for a guest's instance.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        params: Option<serde_json::Value>,
        /// Whether the page is in sight as this is sent; `view.shown` and `view.hidden` follow its changes.
        shown: bool,
    },
    /// A page posted. Answered when the handler returns; with `req`, its answer goes back to the page.
    #[serde(rename = "view.message")]
    ViewMessage {
        instance: InstanceId,
        data: serde_json::Value,
        gesture: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        req: Option<u32>,
    },
    /// Unanswered.
    #[serde(rename = "view.disconnect")]
    ViewDisconnect { instance: InstanceId },
    /// Unanswered.
    #[serde(rename = "view.shown")]
    ViewShown { instance: InstanceId },
    /// Unanswered.
    #[serde(rename = "view.hidden")]
    ViewHidden { instance: InstanceId },
    /// A person pressed one of its actions. Answered (10 s).
    #[serde(rename = "action")]
    Action { action: String, target: ActionTarget },
    /// `aloft <name>`. Answered with `{ stdout?, stderr?, code? }` (30 s).
    #[serde(rename = "command")]
    Command {
        run: u32,
        name: String,
        argv: Vec<String>,
        /// Base64.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        stdin: Option<String>,
        cwd: String,
    },
    /// A service call from another plugin. Answered (the caller's deadline).
    #[serde(rename = "service")]
    Service { name: String, method: String, args: serde_json::Value },
    /// A service event from a provider. Answered when the handler returns.
    #[serde(rename = "serviceEvent")]
    ServiceEvent { name: String, event: String, data: serde_json::Value },
    /// A kept timer is due. Answered (60 s).
    #[serde(rename = "timer")]
    Timer { name: String },
    /// A setup step's button. Answered (10 s).
    #[serde(rename = "setup")]
    Setup { step: String },
    /// "It works". Answered with `{ ok, message }` (10 s).
    #[serde(rename = "check")]
    Check {},
    /// The text to send for a view (the send-to-agent popover), under the send id the daemon minted for it. Answered
    /// (10 s).
    #[serde(rename = "sendText")]
    SendText { id: crate::methods::SendId, placement: PlacementId },
    /// The text of the item a view with `notes` shows, for the person's send: `key` names the item, as the backend did
    /// when it opened the view. Answered (10 s).
    #[serde(rename = "itemText")]
    ItemText { placement: PlacementId, view: String, key: String },
    /// What became of a text the plugin sent, or its view's popover sent. Answered (10 s); it starts a backend that
    /// idled out, as a timer does, and reaches it at most once.
    #[serde(rename = "sendOutcome")]
    SendOutcome(SendOutcomeData),
    /// An adapter: is the CLI installed and signed in, and what does it offer. Answered with `Detected` (10 s).
    #[serde(rename = "agent.detect")]
    AgentDetect {},
    /// An adapter: the command line for a new session. Answered with `AdapterLaunch` (10 s).
    #[serde(rename = "agent.launch")]
    AgentLaunch(LaunchInput),
    /// An adapter: the command line that resumes a session. Answered with `AdapterLaunch` (10 s).
    #[serde(rename = "agent.resume")]
    AgentResume(ResumeInput),
    /// An adapter: a hook of an agent it claims. Answered with `HookAnswer` (2 s).
    #[serde(rename = "agent.hook")]
    AgentHook(HookInput),
    /// An adapter: whether the agent's own config trusts a folder, read only. Answered with a boolean (2 s); an error
    /// or the deadline reads as untrusted.
    #[serde(rename = "agent.trusted")]
    AgentTrusted { folder: String },
    /// An adapter with `replies`: a session's latest reply. Answered with `LatestReply` or `null` (5 s).
    #[serde(rename = "agent.reply")]
    AgentReply(ReplyInput),
    /// What a file is that the plugin itself keeps. Answered with `OwnFile` (10 s); refused with `notFound` when it is gone.
    #[serde(rename = "ownFile.stat")]
    OwnFileStat { key: String },
    /// A part of it: `length` bytes from `at`. Answered with `OwnFilePart` (10 s); refused with `stale` when it is not
    /// `revision` any more.
    #[serde(rename = "ownFile.read")]
    OwnFileRead { key: String, revision: String, at: u32, length: u32 },
    /// The person changed it: the whole new content, over `revision` and no other (else `stale`). Answered with `OwnFile`
    /// (10 s), once it is kept.
    #[serde(rename = "ownFile.write")]
    OwnFileWrite {
        key: String,
        revision: String,
        /// Base64.
        bytes: String,
    },
    /// The backend is being stopped. Answered (5 s), then its group is ended.
    #[serde(rename = "stop")]
    Stop { reason: StopReason },
    /// An earlier call was given up (its caller left or its deadline passed). Unanswered.
    #[serde(rename = "abort")]
    Abort { call: CallId },
    /// A watch's change, or a handle's outcome. Unanswered.
    #[serde(rename = "signal")]
    Signal { sub: SubId, data: serde_json::Value },
}

/// The most bytes of one [`CallPayload::OwnFileRead`], and of a file that is changed.
pub const OWN_FILE_PART: u32 = 512 * 1024;

/// A file a plugin keeps itself, as its backend says it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct OwnFile {
    /// Its name with its ending, which the person's rules go by.
    pub name: String,
    /// Where it is, in the plugin's own words, for the person: the record it belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub within: Option<String>,
    /// In bytes, 16 MiB at most.
    pub size: u32,
    /// Any change to the content changes it.
    pub revision: String,
    /// The person may change it.
    pub write: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct OwnFilePart {
    /// Base64.
    pub bytes: String,
}

impl CallPayload {
    /// Whether the backend answers it with `host.reply`. An unanswered call has no pending entry, so no `for` may
    /// name it.
    pub fn answered(&self) -> bool {
        !matches!(
            self,
            CallPayload::ViewDisconnect { .. }
                | CallPayload::ViewShown { .. }
                | CallPayload::ViewHidden { .. }
                | CallPayload::Abort { .. }
                | CallPayload::Signal { .. }
        )
    }
}

/// `plugin.call`'s data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PluginCallData {
    /// The backend's own plugin (the target of the grant check).
    pub plugin: PluginId,
    pub call: CallId,
    /// Who caused it; absent for the daemon's own calls (a timer, a stop, a signal).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub from: Option<CallFrom>,
    /// Milliseconds left to answer; absent for an unanswered kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub deadline: Option<u32>,
    #[serde(flatten)]
    pub what: CallPayload,
}

pub struct PluginCall;

impl Event for PluginCall {
    const TOPIC: &'static str = "plugin.call";
    const DOC: &'static str = "The daemon calls a plugin's backend (directed to that backend only).";
    const CAPABILITY: Capability = Capability::PluginSelf;
    type Data = PluginCallData;
    fn target(data: &PluginCallData) -> Target {
        Target::Plugin(data.plugin.clone())
    }
}
