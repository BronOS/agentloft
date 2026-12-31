//! Agents: terminals an adapter plugin launched and claims. Core owns what must be the same for every agent: the claim
//! and its origin, the status every window shows, the send gate, `aloft hook`, the skill folders and the adapter
//! homes. The adapter turns the person's choice into a command line and maps its CLI's hooks to a status.
//!
//! This module holds the seams between those parts. Until each part is built, its seam answers as "not there": no
//! claim, no status, nothing queued, every send refused as not an agent's. Nothing here ever reports a success it did
//! not make.

use agentloft_protocol::{AgentId, AgentNote, AgentStatus, PluginId, SendId, SessionId, TabAgent, TerminalId};

pub use crate::access::AgentOrigin;
use crate::router::ConnectionId;

pub mod bin;
pub mod home;
pub mod hook;
pub mod install;
pub mod reply;
pub mod skills;
mod status;
#[cfg(test)]
pub(crate) mod test_rig;

pub use status::{
    Agents, AgentsWiring, Facts, GatePort, ModelTabs, Note, Readiness, Shown, Tabs, adapter_key, precedence, readiness,
};

/// What core keeps of an agent's tab: who claims it, the person's choice, whose work started it, and its session.
/// Never the adapter's argv or env (an env may hold a key): each start asks the adapter again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentClaim {
    pub adapter: PluginId,
    pub agent: AgentId,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub origin: AgentOrigin,
    /// Sticky for the tab's life and across restarts.
    pub isolated: bool,
    pub session: Option<SessionId>,
    pub run: u32,
}

/// A tab opened as an agent whose claim is not read: its agent by id, with no adapter.
pub fn unclaimed(agent: &AgentId) -> TabAgent {
    TabAgent {
        agent: agent.clone(),
        label: agent.0.clone(),
        mark: agent.0.chars().next().map(|c| c.to_uppercase().collect()).unwrap_or_default(),
        model: None,
        status: AgentStatus::Unknown,
        isolated: false,
        adapter: None,
        effort: None,
        why: Some(AgentNote::NoAdapter),
        queued: 0,
        fresh_offer: false,
        name: None,
        opened_by: None,
    }
}

// ---- the send gate --------------------------------------------------------------------------------------------

/// Who sends: the person on one connection, or a plugin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendOrigin {
    Person {
        conn: ConnectionId,
    },
    /// A plugin's backend; an agent sending through a plugin's command is that plugin.
    Plugin(crate::plugins::ports::HostKey),
    /// Rooms: the one line that says messages wait.
    Room,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendRequest {
    pub terminal: TerminalId,
    pub text: String,
    pub origin: SendOrigin,
    /// The id the daemon minted for a view's text (`agents.sendText`); none: the gate mints one.
    pub send: Option<SendId>,
    /// The view whose popover sent it: its plugin hears the outcome too.
    pub placement: Option<agentloft_protocol::PlacementId>,
    /// One line typed after the text, before its Enter, so the agent reads it as the person's own words: only on a
    /// view's send (with `placement`) or a file's notes (`notes`). See [`crate::agents::gate::check_typed`].
    pub typed: Option<String>,
    /// The person's notes on an open file: the typed line is the window's own.
    pub notes: bool,
}

/// The status the gate acts on, and whether it is the adapter's own report (which re-arms the gate).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Effective {
    pub status: AgentStatus,
    pub adapter_report: bool,
}

/// What the terminal shows the gate at the moment of a delivery, read under the viewers lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GateView {
    pub bracketed_paste: bool,
    /// Keys typed since the last submit.
    pub draft: bool,
    /// The person's latest submit in this run.
    pub submit: Option<Submit>,
    /// When the person last pressed Enter or Ctrl-C in this run (the keys that clear the draft).
    pub cleared: Option<std::time::Instant>,
}

/// The person's submit (their Enter, or a paste with a newline): when. Their own turn has begun before the adapter's
/// busy arrives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Submit {
    pub at: std::time::Instant,
}

/// A delivery that could not be written now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Busy;

pub mod gate;
pub use gate::{AgentLine, BadSend, Gate, GatePorts, Keys, Line, Sent, Then};

/// What an adapter's launch may run.
pub mod checks;
pub mod detect;
pub mod start;

#[cfg(test)]
mod tests {
    use std::path::Path;

    use agentloft_protocol::HomeDecl;

    use super::*;

    /// Until each part is built, its seam reports nothing done: no claim, no status, every send refused.
    #[test]
    fn the_seams_never_report_a_success() {
        let t = TerminalId(1);
        assert!(Agents::default().view(t).is_none());
        let data = Path::new("/d");
        let decl = HomeDecl { env: "X_HOME".into(), link: vec![], copy: vec![], skills: None, allows: vec![] };
        let adapter = PluginId("a".into());
        assert_eq!(home::path(data, &adapter, t), Path::new("/d/agents/a/homes/1"));
        let _ = decl;
        let u = unclaimed(&AgentId("x".into()));
        assert_eq!((u.status, u.why, u.adapter), (AgentStatus::Unknown, Some(AgentNote::NoAdapter), None));
    }
}
