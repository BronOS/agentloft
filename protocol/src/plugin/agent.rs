//! The agent adapter API: what the daemon asks an adapter's backend (`agent.*` call kinds, with their deadlines),
//! the backend's `host.agents.*` methods for plugins that drive agents, and a send's outcome to its sender.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{PlacementId, SubResult, TerminalPlace};
use crate::capability::Target;
use crate::methods::{
    AgentId, AgentModel, AgentStatus, AgentsListResult, AgentsSendResult, Choice, Empty, ProjectId, SendId,
    SendOutcomeKind, SendReason, SessionId, TerminalId,
};

/// Each call kind's deadline, in milliseconds. A hook's adapter gets less inside its host; core's backstop is this.
pub const AGENT_DETECT_MS: u32 = 10_000;
pub const AGENT_LAUNCH_MS: u32 = 10_000;
pub const AGENT_HOOK_MS: u32 = 2_000;
pub const AGENT_TRUSTED_MS: u32 = 2_000;
pub const AGENT_REPLY_MS: u32 = 5_000;
pub const SEND_OUTCOME_MS: u32 = 10_000;

/// Call kind names kept for a later need: no `CallPayload` takes one. `agent.prepare` would let an adapter write its
/// home's files after core built the home, should a CLI need the home before it can say what they hold.
pub const RESERVED_CALL_KINDS: &[&str] = &["agent.prepare"];

/// `agent.detect`'s answer: whether the CLI is there and signed in, and what it offers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Detected {
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub signed_in: Option<bool>,
    #[serde(default)]
    pub models: Vec<AgentModel>,
    #[serde(default)]
    pub efforts: Vec<Choice>,
    /// Named ways to run the agent that a plugin may ask for when it opens one (`code`, "Code Mode").
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<Choice>>")]
    pub modes: Vec<Choice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
    /// Installed but cannot be used, in the adapter's words (an update it needs): the agent shows as failed with them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unusable: Option<String>,
}

/// What an adapter turns into a command line: the person's choice and the places core prepared.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LaunchInput {
    pub project: ProjectId,
    /// The folder the agent runs in.
    pub folder: String,
    pub terminal: TerminalId,
    /// From `detect`'s list; absent: the agent's own. Never on a resume.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    /// One of `detect`'s `modes`, on a resume too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mode: Option<String>,
    pub isolated: bool,
    /// The skill folder core built; absent when isolated or when no plugin on here has skills.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub skills: Option<String>,
    /// The home core is about to build for this terminal; absent without `contributes.agent.home`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub home: Option<String>,
    /// The command line of `aloft hook`, to which the CLI's hooks append the event name.
    pub hook: Vec<String>,
}

/// `agent.resume`: the launch input (without a model or an effort) and the session to resume.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ResumeInput {
    #[serde(flatten)]
    pub launch: LaunchInput,
    pub session_id: SessionId,
}

/// A text file an adapter asks core to put in its home. A name that is copied is merged into the copy (a `.toml` as
/// TOML), a linked name is refused, any other name is created. Text only, capped.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct HomeFile {
    /// Relative, at most 3 parts, no `..`.
    pub name: String,
    pub text: String,
}

/// `agent.launch`'s and `agent.resume`'s answer. Its env goes to the agent's terminal only, never to the store or a
/// log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AdapterLaunch {
    /// The program (a name in the adapter's `run` list), then its arguments.
    pub argv: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub env: Option<BTreeMap<String, String>>,
    /// The session this launch starts, when the adapter chooses it (checked by core).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub home_files: Option<Vec<HomeFile>>,
    /// The agent runs no hook before its first prompt: until its first report, core shows it waiting once its terminal
    /// has bracketed paste on (its prompt is up), so a text sent at once goes in as that prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub quiet_until_prompt: Option<bool>,
}

/// `agent.hook`: one hook of an agent this adapter claims. Its terminal comes from the caller's credential.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HookInput {
    pub event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub payload: Option<serde_json::Value>,
    /// The payload was too large and left out.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub cut: bool,
    pub terminal: TerminalId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<SessionId>,
    pub project: ProjectId,
}

/// `agent.hook`'s answer. No text: nothing an adapter writes reaches the agent through a hook.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HookAnswer {
    /// `busy`, `waiting` or `needsYou`; any other word is ignored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status: Option<String>,
    /// Checked by core; a bad one is ignored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
}

impl HookAnswer {
    /// The status it reports, when it is one an adapter may report.
    pub fn status(&self) -> Option<AgentStatus> {
        self.status.as_deref().and_then(AgentStatus::reported)
    }
}

/// `agent.reply`: the latest reply of a session this adapter claims.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReplyInput {
    pub session_id: SessionId,
    pub terminal: TerminalId,
}

/// An agent's latest reply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LatestReply {
    pub markdown: String,
    /// RFC 3339.
    pub at: String,
    pub turn_id: String,
}

/// `sendOutcome`: what became of a text this plugin sent, or that its view's "Send to agent" sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SendOutcomeData {
    pub id: SendId,
    /// The agent's terminal; absent only for an id minted for a view's popover that never went to an agent (dropped,
    /// `cancelled`: the person closed the popover, or it was not used in time or was pushed out by newer ones).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub terminal: Option<TerminalId>,
    pub outcome: SendOutcomeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<SendReason>,
    /// The view placement whose "Send to agent" this was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub placement: Option<PlacementId>,
    /// That placement's view, so a backend started by the outcome can route it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub view: Option<String>,
}

// ---- host.agents.* ------------------------------------------------------------------------------------------------

method!(
    HostAgentsKinds,
    "host.agents.kinds",
    "The agents that can be started, as the + menu lists them.",
    HostAgentsRead,
    Empty => AgentsListResult,
    |_p| Target::None
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostAgentsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

/// An agent's tab as a plugin sees it: never its session or what it shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AgentSummary {
    pub terminal: TerminalId,
    pub project: ProjectId,
    pub agent: AgentId,
    pub label: String,
    pub mark: String,
    /// The title the person gave the tab, kept current when they rename it; left out when they gave none (never a
    /// program's or an adapter's title) and for a guest's act.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    /// The agent's name its opener gave it; left out when none was given and for a guest's act.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    pub status: AgentStatus,
    pub queued: u16,
    pub isolated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostAgentsListResult {
    pub agents: Vec<AgentSummary>,
}

method!(
    HostAgentsList,
    "host.agents.list",
    "The agents running in the projects the plugin reaches, with their status.",
    HostAgentsRead,
    HostAgentsListParams => HostAgentsListResult,
    |p| super::project_target(&p.project)
);

method!(
    HostAgentsWatch,
    "host.agents.watch",
    "Watch the agents running in the projects the plugin reaches; the first signal is the snapshot.",
    HostAgentsRead,
    HostAgentsListParams => SubResult,
    |p| super::project_target(&p.project)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostAgentsOpenParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    pub agent: AgentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<TerminalPlace>,
    /// The agent's name, the plugin's word (never the person's title, which it does not replace): one line of plain
    /// text, at most 64 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    /// The folder it starts in: a path in the project's folder, relative to it or whole. Absent: the project's folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    /// One of its adapter's named modes (`detect`'s `modes`), for the agent's whole life.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mode: Option<String>,
}

method!(
    HostAgentsOpen,
    "host.agents.open",
    "Start an agent in a project, as the person would from the + menu.",
    HostAgentsOpen,
    HostAgentsOpenParams => super::HostTerminalsOpenResult,
    |p| super::project_target(&p.project)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostAgentsSendParams {
    pub terminal: TerminalId,
    pub text: String,
    /// Never given: a backend's send types no line (bad params), so a backend never speaks as the person unseen. Only
    /// a view's Send to agent, which the person sees before Send, carries one.
    #[serde(default, skip_serializing)]
    #[ts(skip)]
    pub typed: Option<serde_json::Value>,
}

method!(
    HostAgentsSend,
    "host.agents.send",
    "Send text to an agent through the send gate; the outcome comes back as a `sendOutcome` call.",
    HostAgentsSend,
    HostAgentsSendParams => AgentsSendResult,
    // The handler resolves the terminal: an unknown one answers as any tab that is not an agent's.
    |_p| Target::None
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostAgentsCancelParams {
    pub send: SendId,
}

method!(
    HostAgentsCancel,
    "host.agents.cancel",
    "Take back one of the plugin's queued sends: it is dropped, `cancelled`.",
    HostAgentsSend,
    HostAgentsCancelParams => Empty,
    |_p| Target::None
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostAgentsLatestReplyParams {
    pub terminal: TerminalId,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostAgentsLatestReplyResult {
    /// Absent: no reply yet, no session, or the adapter keeps none.
    pub reply: Option<LatestReply>,
}

method!(
    HostAgentsLatestReply,
    "host.agents.latestReply",
    "An agent's latest reply, from its adapter.",
    HostAgentsRead,
    HostAgentsLatestReplyParams => HostAgentsLatestReplyResult,
    |p| Target::Terminal(p.terminal)
);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin::CallPayload;

    /// A name kept for later is never a kind the daemon sends or a backend can be sent.
    #[test]
    fn agent_prepare_is_reserved() {
        for kind in RESERVED_CALL_KINDS {
            let call = serde_json::json!({ "kind": kind, "payload": {} });
            assert!(serde_json::from_value::<CallPayload>(call).is_err(), "{kind} is a call kind");
        }
        let detect = serde_json::json!({ "kind": "agent.detect", "payload": {} });
        assert!(serde_json::from_value::<CallPayload>(detect).is_ok(), "the check itself reads kinds");
    }

    /// Core knows agents only through their adapters, and no agent's endpoint at all: no agent type, field or method
    /// names a vendor, and none has a provider (the harness's own config picks where a model runs).
    #[test]
    fn no_agent_type_names_a_provider() {
        let agent_types = [
            "AgentId",
            "AgentModel",
            "AgentState",
            "AgentInfo",
            "AgentsListResult",
            "AgentsCheckParams",
            "AgentStatus",
            "AgentNote",
            "TabAgent",
            "SessionId",
            "SendId",
            "SendOutcomeKind",
            "SendRefusal",
            "DropReason",
            "SendReason",
            "AgentsSendTextParams",
            "AgentsSendTextResult",
            "AgentsSendParams",
            "AgentsSendResult",
            "AgentsSendIdParams",
            "AgentsTerminalParams",
            "QueuedFrom",
            "QueuedSend",
            "AgentsQueueResult",
            "AgentHookParams",
            "AgentsOutcomeData",
            "AgentDecl",
            "HomeDecl",
            "Detected",
            "LaunchInput",
            "ResumeInput",
            "HomeFile",
            "AdapterLaunch",
            "HookInput",
            "HookAnswer",
            "ReplyInput",
            "LatestReply",
            "SendOutcomeData",
            "AgentSummary",
            "HostAgentsListParams",
            "HostAgentsListResult",
            "HostAgentsOpenParams",
            "HostAgentsSendParams",
            "HostAgentsCancelParams",
            "HostAgentsLatestReplyParams",
            "HostAgentsLatestReplyResult",
        ];
        let words = ["provider", "claude", "codex", "anthropic", "openai", "gemini"];
        let decls = crate::methods::ts_declarations(&ts_rs::Config::new());
        for name in agent_types {
            let (_, decl) = decls.iter().find(|(n, _)| n == name).unwrap_or_else(|| panic!("{name} is declared"));
            let low = decl.to_lowercase();
            for w in words {
                assert!(!low.contains(w), "{name} names {w}");
            }
        }
        for m in crate::methods::all_methods().into_iter().filter(|m| m.name.contains("agent")) {
            for w in words {
                assert!(!m.name.contains(w) && !m.doc.to_lowercase().contains(w), "{} names {w}", m.name);
            }
        }
        let schema = serde_json::to_string(&schemars::schema_for!(crate::plugin::AgentDecl)).unwrap().to_lowercase();
        assert!(!schema.contains("provider"), "contributes.agent has a provider");
    }

    #[test]
    fn a_hook_answer_s_status_is_one_an_adapter_may_set() {
        let a = |s: &str| HookAnswer { status: Some(s.into()), ..HookAnswer::default() };
        assert_eq!(a("needsYou").status(), Some(AgentStatus::NeedsYou));
        assert_eq!(a("exited").status(), None);
        assert_eq!(a("starting").status(), None);
    }

    #[test]
    fn every_agent_call_is_answered() {
        let i = || LaunchInput {
            project: ProjectId("p".into()),
            folder: "/p".into(),
            terminal: TerminalId(1),
            model: None,
            effort: None,
            mode: None,
            isolated: false,
            skills: None,
            home: None,
            hook: vec!["aloft".into(), "hook".into()],
        };
        let s = SessionId::parse("s1").unwrap();
        let calls = [
            CallPayload::AgentDetect {},
            CallPayload::AgentLaunch(i()),
            CallPayload::AgentResume(ResumeInput { launch: i(), session_id: s.clone() }),
            CallPayload::AgentTrusted { folder: "/p".into() },
            CallPayload::AgentReply(ReplyInput { session_id: s, terminal: TerminalId(1) }),
            CallPayload::SendOutcome(SendOutcomeData {
                id: SendId("s".into()),
                terminal: Some(TerminalId(1)),
                outcome: SendOutcomeKind::Delivered,
                reason: None,
                placement: None,
                view: None,
            }),
        ];
        for c in calls {
            assert!(c.answered(), "{c:?}");
        }
    }
}
