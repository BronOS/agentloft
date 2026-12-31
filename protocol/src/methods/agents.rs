//! `agents.*` and `agent.hook`: the coding agents adapter plugins start, what the + menu lists, a tab's agent and its
//! status, the person's own sends through the send gate, and the hook an agent's CLI reports through `aloft hook`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Empty, ProjectId, TerminalId};
use crate::FileId;
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;
use crate::plugin::{PlacementId, PluginId};

/// An agent's id: its adapter's `contributes.agent.id`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct AgentId(pub String);

/// One choice in a list: what is sent, and what is shown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Choice {
    pub id: String,
    pub label: String,
}

/// One model of an agent; its own efforts, when it lists them, win over the agent's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AgentModel {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<Choice>>")]
    pub efforts: Vec<Choice>,
}

/// Whether an agent can be started now.
/// @open: a reader treats a value it does not know as `failed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AgentState {
    Ready,
    NotInstalled,
    /// Shown, never refused: the agent asks in its tab.
    NotSignedIn,
    /// Its adapter is bundled and was never approved: from the manifest alone, nothing ran.
    NotApproved,
    Failed,
    Checking,
}

/// An agent an entry can start: from its adapter's manifest and its last `detect`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: AgentId,
    /// Its adapter plugin.
    pub plugin: PluginId,
    pub label: String,
    /// One grapheme.
    pub mark: String,
    pub state: AgentState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub version: Option<String>,
    /// The adapter's own words about its state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
    /// When `detect` last answered, RFC 3339.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub checked_at: Option<String>,
    /// The prefixes it refuses beside core's `/ ! # &`.
    pub refuses: Vec<String>,
    /// It has an isolated mode.
    pub isolated: bool,
    /// It answers the latest reply.
    pub replies: bool,
    /// How agentloft installs it on this computer; absent for an agent it has no installer for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub installer: Option<AgentInstaller>,
    /// Whether its program is on this computer, by a look alone (nothing is run); absent until agentloft looked, and
    /// for an agent it has no installer for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub found: Option<bool>,
    /// Its install, from the person's press until the agent opens or its tab is closed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub installing: Option<AgentInstall>,
    /// A line that adds its program's folder to the PATH of the person's shell, for terminals outside agentloft; absent
    /// when that shell finds it. Shown to copy, never run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path_line: Option<String>,
    /// A system package that makes it work better and is missing here, and the command that installs it: shown to copy,
    /// never run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub advice: Option<AgentAdvice>,
    /// Every list starts with "Default" (id `default`), which passes nothing to the agent.
    pub models: Vec<AgentModel>,
    pub efforts: Vec<Choice>,
}

/// An agent's own installer, as agentloft knows it: the daemon's fixed words, never a client's or a plugin's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentInstaller {
    /// Who makes it: "Anthropic".
    pub by: String,
    /// The account it asks for: "You sign in with your Claude account."
    pub account: String,
    /// The maker's command, exactly as it runs.
    pub command: String,
    /// The program's name.
    pub program: String,
    /// Where the program goes, from the home folder: "~/.local/bin/claude".
    pub to: String,
}

/// Where an install is.
/// @open: a reader treats a value it does not know as `running`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum InstallState {
    /// After the one that runs now.
    Next,
    Running,
    /// Its program is there. The agent takes the tab's place, or waits for its plugin (`agents.install` again opens it).
    Installed,
    Failed,
}

/// Why an agent was not installed, as the daemon found it out itself.
/// @open: a reader treats a value it does not know as `other`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum InstallTrouble {
    /// The maker's site does not answer from this computer.
    Unreachable,
    /// It answers, but does not give the installer.
    Declined,
    NoCurl,
    DiskFull,
    /// The system stopped it for the memory it took.
    NoMemory,
    /// The installer ended well, and the program is in no folder agentloft looks in. It goes on looking.
    NotFound,
    /// The program is there and does not start.
    Broken,
    /// The installer's own words say it.
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentInstall {
    pub state: InstallState,
    /// The tab its installer runs in, or ran in; absent while it is next.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub terminal: Option<TerminalId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub trouble: Option<InstallTrouble>,
    /// The site the installer comes from: "claude.ai".
    pub from: String,
    /// It runs for a long time already (ten minutes): it may have stopped, or the way to it is slow. It is never ended.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub slow: bool,
    /// A command that helps with the trouble (it installs curl): shown to copy, never run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub help: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AgentAdvice {
    /// "bubblewrap".
    pub package: String,
    pub command: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentsListResult {
    pub agents: Vec<AgentInfo>,
    /// The person answered "Not now" to the question which agents they want on this computer. An install takes it back.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub not_now: bool,
}

pub struct AgentsList;

impl Method for AgentsList {
    const NAME: &'static str = "agents.list";
    const DOC: &'static str = "The agents an entry can start, each with its models and efforts. The owner's.";
    const CAPABILITY: Capability = Capability::SettingsRead;
    type Params = Empty;
    type Result = AgentsListResult;
    fn target(_: &Empty) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsCheckParams {
    /// One agent; absent, every adapter that is on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent: Option<AgentId>,
}

pub struct AgentsCheck;

impl Method for AgentsCheck {
    const NAME: &'static str = "agents.check";
    const DOC: &'static str =
        "\"Check again\": ask the adapters what is installed and signed in; `agents.changed` follows.";
    const CAPABILITY: Capability = Capability::SettingsEdit;
    type Params = AgentsCheckParams;
    type Result = Empty;
    fn target(_: &AgentsCheckParams) -> Target {
        Target::None
    }
}

// ---- installing an agent ------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsInstallParams {
    /// The project the installers' tabs open in.
    pub project: ProjectId,
    /// Which agents, in order; each must have an `installer`. One is installed at a time on a computer, the others wait.
    pub agents: Vec<AgentId>,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsInstallResult {
    /// The tab of the install that runs now, when it is one of these; absent when they all wait for another.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub terminal: Option<TerminalId>,
    /// That tab's project: another window may have asked for the same install first, in another one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

pub struct AgentsInstall;

impl Method for AgentsInstall {
    const NAME: &'static str = "agents.install";
    const DOC: &'static str = "Run the makers' own installers, the daemon's fixed commands, each in a tab of its own, one after the other. \
         The person's, from a window.";
    const CAPABILITY: Capability = Capability::AgentsInstall;
    type Params = AgentsInstallParams;
    type Result = AgentsInstallResult;
    fn target(p: &AgentsInstallParams) -> Target {
        Target::Project(p.project.clone())
    }
}

pub struct AgentsNotNow;

impl Method for AgentsNotNow {
    const NAME: &'static str = "agents.notNow";
    const DOC: &'static str = "\"Not now\": the question which agents the person wants is not asked again on this computer. An install takes it back.";
    const CAPABILITY: Capability = Capability::AgentsInstall;
    type Params = Empty;
    type Result = Empty;
    fn target(_: &Empty) -> Target {
        Target::None
    }
}

// ---- a tab's agent ----------------------------------------------------------------------------------------------

/// What an agent is doing, as core computes it (one precedence for every window and guest).
/// @open: a reader treats a value it does not know as `unknown`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AgentStatus {
    Starting,
    Busy,
    Waiting,
    /// A permission prompt or another question for the person.
    NeedsYou,
    Exited,
    Unknown,
}

impl AgentStatus {
    /// What an adapter's hook answer may set: `starting`, `exited` and `unknown` are core's alone. Anything else is
    /// `None` (ignored, and the answer's other fields still apply).
    pub fn reported(word: &str) -> Option<AgentStatus> {
        match word {
            "busy" => Some(AgentStatus::Busy),
            "waiting" => Some(AgentStatus::Waiting),
            "needsYou" => Some(AgentStatus::NeedsYou),
            _ => None,
        }
    }
}

/// Why a tab's agent shows what it shows; the client has the words for each.
/// @open
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AgentNote {
    NoAdapter,
    AdapterOff,
    AdapterRestarting,
    AdapterFailed,
    Replaying,
    NoStatusYet,
    Resuming,
    ResumeFailed,
    NoSession,
    StartFailed,
    GuestStarted,
    WaitingForDraft,
    WaitingForTurn,
    /// A text went in but the agent did not start on it within 10 s (it may still sit in its prompt): its queue
    /// holds until the person presses Enter or Ctrl-C there, or the agent starts a turn.
    DeliveryNotStarted,
}

/// The agent a tab runs. A guest gets only `agent`, `label`, `mark`, `model` and `status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TabAgent {
    pub agent: AgentId,
    pub label: String,
    pub mark: String,
    /// The model's label, as `detect` listed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    pub status: AgentStatus,
    // The owner's alone from here.
    pub isolated: bool,
    /// The adapter plugin that claims it; absent when none does (`why` says `noAdapter`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub adapter: Option<PluginId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub why: Option<AgentNote>,
    /// Texts waiting in the send gate.
    pub queued: u16,
    /// A resumed run exited within moments: "Start a new session" is the first action.
    pub fresh_offer: bool,
    /// The agent's name its opener gave it (a plugin, when it opened the tab); absent when none was given. A tab is
    /// named by the person's title, else this, else the program's title, else the agent's label.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    /// The agent tab whose act opened this one (an agent that ran a plugin's command), so a window can mark it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub opened_by: Option<TerminalId>,
}

/// A session id an adapter gave: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` (never a leading `-`: a CLI may take it as a
/// positional argument).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, TS)]
pub struct SessionId(String);

impl<'de> Deserialize<'de> for SessionId {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<SessionId, D::Error> {
        let text = String::deserialize(d)?;
        SessionId::parse(&text).ok_or_else(|| serde::de::Error::custom("not a session id"))
    }
}

impl SessionId {
    /// The one check every receiver runs: `None` for anything outside the shape.
    pub fn parse(text: &str) -> Option<SessionId> {
        let ok = (1..=128).contains(&text.len())
            && text.starts_with(|c: char| c.is_ascii_alphanumeric())
            && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-');
        ok.then(|| SessionId(text.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

// ---- the send gate --------------------------------------------------------------------------------------------

/// A send's id, minted by the daemon; every send has one, a refused send included.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct SendId(pub String);

/// What became of a sent text.
/// @open
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SendOutcomeKind {
    Delivered,
    Dropped,
    Refused,
}

/// Why a send was refused, at once.
/// @open
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SendRefusal {
    /// Not an agent's tab, unknown, or out of the sender's reach: one answer for all three.
    NotAnAgent,
    /// It starts with a refused prefix.
    Prefix,
    /// It holds a control character other than newline, tab or carriage return.
    Control,
    /// Too long, too many queued, or too many a minute.
    Limited,
}

/// Why a queued send was dropped.
/// @open
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DropReason {
    /// The tab closed or its program ended.
    Closed,
    /// The person cleared the queue.
    Cleared,
    /// Its sender took it back.
    Cancelled,
    /// The agent's adapter was turned off.
    AdapterOff,
    /// The sending plugin was turned off or lost its right to send.
    SenderGone,
}

/// The reason an outcome carries: a refusal's or a drop's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum SendReason {
    Refused(SendRefusal),
    Dropped(DropReason),
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsSendTextParams {
    pub placement: PlacementId,
    /// Given for the header button's direct press: the line the window showed beside it. The daemon types the line
    /// the view declared with its send default; one that differs from what the window showed is refused (`changed`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub press: Option<SendPress>,
}

/// A direct press of a view's send button: the line the window showed beside it, absent when it showed none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SendPress {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub typed: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsSendTextResult {
    /// The send's id, which the view's backend saw too.
    pub send: SendId,
    pub text: String,
    /// One line the backend asks to type after the text, before its Enter, so the agent reads it as the person's own
    /// words (show it in the picker). Pass it on in `agents.send`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub typed: Option<String>,
}

pub struct AgentsSendText;

impl Method for AgentsSendText {
    const NAME: &'static str = "agents.sendText";
    const DOC: &'static str =
        "The text a view's \"Send to agent\" sends, from its backend; mints the send's id. The owner's.";
    const CAPABILITY: Capability = Capability::AgentsSend;
    type Params = AgentsSendTextParams;
    type Result = AgentsSendTextResult;
    fn target(_: &AgentsSendTextParams) -> Target {
        Target::None
    }
}

/// The line typed after an item with the person's notes on it. This one and [`ITEM_LINE`] are all that is ever typed
/// with a view that has `notes` (ADR 0065): the item is other people's words, so nothing of it is in a typed line.
pub const ITEM_NOTES_LINE: &str = "These are my notes on it. Please go through each one.";
/// The line typed after an item with no notes.
pub const ITEM_LINE: &str = "Read it and wait for my question.";
/// The most of an item's text that is sent, in bytes of UTF-8.
pub const ITEM_MAX: usize = 40 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsItemTextParams {
    pub placement: PlacementId,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsItemTextResult {
    /// Other people's words, as the view's backend gave them: at most 40 KiB of UTF-8.
    pub text: String,
    /// It was longer.
    pub cut: bool,
}

pub struct AgentsItemText;

impl Method for AgentsItemText {
    const NAME: &'static str = "agents.itemText";
    const DOC: &'static str =
        "The text of the item a view with `notes` shows, from its backend, for the person's send. The owner's.";
    const CAPABILITY: Capability = Capability::AgentsSend;
    type Params = AgentsItemTextParams;
    type Result = AgentsItemTextResult;
    fn target(_: &AgentsItemTextParams) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsSendParams {
    pub terminal: TerminalId,
    pub text: String,
    /// The view whose "Send to agent" this is: its backend hears the outcome. With a view that has `notes`: core's own
    /// send of the item it shows, to an agent of its own project, `typed` one of core's two lines (else bad params); no
    /// plugin hears the outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub placement: Option<PlacementId>,
    /// The open file whose notes these are, of the agent's own project (else bad params): not with `placement` or
    /// `send`. No plugin hears the outcome.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub file: Option<FileId>,
    /// The id `agents.sendText` minted for this text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub send: Option<SendId>,
    /// One line typed after the text, before its Enter: the owner's client's own words, set by the popover or a press
    /// (the view's line, as the person saw it). Only with
    /// `placement` or `file` (else bad params); one line of at most 200 characters, no control or format character, no `@`,
    /// not starting with a space or a refused sign: else the send is refused, its text with it. With `send` it is the
    /// line `agents.sendText` gave under that id, or absent when it gave none: else bad params.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub typed: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsSendResult {
    pub send: SendId,
}

pub struct AgentsSend;

impl Method for AgentsSend {
    const NAME: &'static str = "agents.send";
    const DOC: &'static str =
        "The person's own send to an agent, through the send gate; its outcome follows as `agents.outcome`.";
    const CAPABILITY: Capability = Capability::AgentsSend;
    type Params = AgentsSendParams;
    type Result = AgentsSendResult;
    // The handler resolves the terminal: an unknown one answers as any tab that is not an agent's.
    fn target(_: &AgentsSendParams) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsSendIdParams {
    pub send: SendId,
}

pub struct AgentsCancel;

impl Method for AgentsCancel {
    const NAME: &'static str = "agents.cancel";
    const DOC: &'static str = "Take back one queued send (\"Don't send\"): it is dropped, `cancelled`.";
    const CAPABILITY: Capability = Capability::AgentsSend;
    type Params = AgentsSendIdParams;
    type Result = Empty;
    fn target(_: &AgentsSendIdParams) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsTerminalParams {
    pub terminal: TerminalId,
}

pub struct AgentsClear;

impl Method for AgentsClear {
    const NAME: &'static str = "agents.clear";
    const DOC: &'static str = "Drop every text queued for an agent (`cleared`).";
    const CAPABILITY: Capability = Capability::AgentsSend;
    type Params = AgentsTerminalParams;
    type Result = Empty;
    fn target(_: &AgentsTerminalParams) -> Target {
        Target::None
    }
}

/// Who queued a text: the person, a plugin by its name, or the agent's room (its messages wait).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum QueuedFrom {
    You,
    Plugin { plugin: PluginId, name: String },
    Room,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct QueuedSend {
    pub send: SendId,
    pub from: QueuedFrom,
    /// The text's first 80 characters.
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsQueueResult {
    pub queued: Vec<QueuedSend>,
    /// What became of the person's last sends to this agent, oldest first: a window whose connection was away did not
    /// hear it. The daemon keeps a few, until it ends.
    pub settled: Vec<AgentsOutcomeData>,
}

pub struct AgentsQueue;

impl Method for AgentsQueue {
    const NAME: &'static str = "agents.queue";
    const DOC: &'static str = "The texts queued for an agent, oldest first, with their senders. The owner's.";
    const CAPABILITY: Capability = Capability::AgentsSend;
    type Params = AgentsTerminalParams;
    type Result = AgentsQueueResult;
    fn target(_: &AgentsTerminalParams) -> Target {
        Target::None
    }
}

// ---- the hook -------------------------------------------------------------------------------------------------

/// The largest hook payload sent whole; above it the payload is left out and `cut` is set.
pub const MAX_HOOK_PAYLOAD: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentHookParams {
    /// The CLI's event name, `^[A-Za-z][A-Za-z0-9_.-]{0,63}$`.
    pub event: String,
    /// The CLI's JSON on standard input; absent when there was none, it was not JSON, or it was cut.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub payload: Option<serde_json::Value>,
    /// The payload was over [`MAX_HOOK_PAYLOAD`] and left out.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub cut: bool,
}

pub struct AgentHook;

impl Method for AgentHook {
    const NAME: &'static str = "agent.hook";
    const DOC: &'static str =
        "`aloft hook <event>`: an agent's CLI reports a hook; only that terminal's agent, for its own terminal.";
    const CAPABILITY: Capability = Capability::AgentHook;
    type Params = AgentHookParams;
    type Result = Empty;
    // Its terminal is the caller's own, from its credential: never from the params.
    fn target(_: &AgentHookParams) -> Target {
        Target::None
    }
}

// ---- events ---------------------------------------------------------------------------------------------------

pub struct AgentsChanged;

impl Event for AgentsChanged {
    const TOPIC: &'static str = "agents.changed";
    const DOC: &'static str = "The agents an entry can start changed: the whole list. The owner's.";
    const CAPABILITY: Capability = Capability::SettingsRead;
    type Data = AgentsListResult;
    fn target(_: &AgentsListResult) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AgentsOutcomeData {
    pub send: SendId,
    pub terminal: TerminalId,
    pub outcome: SendOutcomeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<SendReason>,
}

pub struct AgentsOutcome;

impl Event for AgentsOutcome {
    const TOPIC: &'static str = "agents.outcome";
    const DOC: &'static str = "What became of the person's send: to the connection that sent it only.";
    const CAPABILITY: Capability = Capability::AgentsSend;
    type Data = AgentsOutcomeData;
    fn target(_: &AgentsOutcomeData) -> Target {
        Target::None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_id_has_one_shape() {
        for good in ["a", "0b6f2c3e-1d2a-4f5b-9c8d-7e6f5a4b3c2d", "A.b_c-d", &"x".repeat(128)] {
            assert!(SessionId::parse(good).is_some(), "{good}");
        }
        for bad in ["", "-x", ".x", "_x", "a b", "a/b", "a\n", &"x".repeat(129), "é"] {
            assert!(SessionId::parse(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn an_adapter_reports_only_three_statuses() {
        assert_eq!(AgentStatus::reported("needsYou"), Some(AgentStatus::NeedsYou));
        assert_eq!(AgentStatus::reported("busy"), Some(AgentStatus::Busy));
        assert_eq!(AgentStatus::reported("waiting"), Some(AgentStatus::Waiting));
        for core_s in ["starting", "exited", "unknown", "needs-you", "Busy", ""] {
            assert_eq!(AgentStatus::reported(core_s), None, "{core_s}");
        }
        assert_eq!(serde_json::to_value(AgentStatus::NeedsYou).unwrap(), "needsYou");
    }

    #[test]
    fn a_reason_is_a_refusal_s_or_a_drop_s() {
        let r = SendReason::Refused(SendRefusal::NotAnAgent);
        assert_eq!(serde_json::to_value(r).unwrap(), "notAnAgent");
        let d: SendReason = serde_json::from_value(serde_json::json!("cancelled")).unwrap();
        assert_eq!(d, SendReason::Dropped(DropReason::Cancelled));
    }
}
