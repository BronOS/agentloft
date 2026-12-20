//! Agents: terminals an adapter plugin launched and claims. Core owns what must be the same for every agent: the claim
//! and its origin, the status every window shows, the send gate, `aloft hook`, the skill folders and the adapter
//! homes. The adapter turns the person's choice into a command line and maps its CLI's hooks to a status.
//!
//! This module holds the seams between those parts. Until each part is built, its seam answers as "not there": no
//! claim, no status, nothing queued, every send refused as not an agent's. Nothing here ever reports a success it did
//! not make.

use std::io;
use std::path::{Path, PathBuf};

use agentloft_protocol::{
    AdapterLaunch, AgentId, AgentNote, AgentStatus, DropReason, HomeDecl, HomeFile, PluginId, ProjectId, SendId,
    SendRefusal, SessionId, TabAgent, TerminalId,
};
use futures_util::future::BoxFuture;
use serde_json::Value;

pub use crate::access::AgentOrigin;
use crate::router::ConnectionId;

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

/// How an adapter's backend is doing, as its agents' status shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Readiness {
    Ready,
    Restarting,
    Failed,
    Off,
}

/// The agents' status, one precedence for every window and guest.
#[derive(Default)]
pub struct Agents {}

impl Agents {
    /// A tab's agent as the owner sees it; `None` for a tab no adapter claims.
    pub fn view(&self, _id: TerminalId) -> Option<TabAgent> {
        None
    }

    /// One hook of a terminal's agent, answered within the hook's deadline.
    pub fn hook(&self, _id: TerminalId, _run: u32, _event: String, _payload: Option<Value>) -> BoxFuture<'static, ()> {
        Box::pin(async {})
    }

    /// The gate delivered a text: core's own `busy` until the adapter reports again.
    pub fn delivered(&self, _id: TerminalId, _run: u32) {}

    /// A run started with this claim.
    pub fn started(&self, _id: TerminalId, _run: u32, _claim: &AgentClaim) {}

    /// A run ended.
    pub fn ended(&self, _id: TerminalId, _run: u32) {}

    /// An adapter's backend changed state.
    pub fn adapter(&self, _plugin: &PluginId, _ready: Readiness) {}

    /// Something the tab shows changed (its queue): tell its viewers.
    pub fn touch(&self, _id: TerminalId) {}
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
    }
}

// ---- the send gate --------------------------------------------------------------------------------------------

/// Who sends: the person on one connection, or a plugin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendOrigin {
    Person { conn: ConnectionId },
    Plugin(PluginId),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SendRequest {
    pub terminal: TerminalId,
    pub text: String,
    pub origin: SendOrigin,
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
}

/// A delivery that could not be written now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Busy;

/// Texts waiting for their agent, one locked step per tab.
#[derive(Default)]
pub struct Gate {}

impl Gate {
    /// Refused, until the gate is built: no tab is an agent's to it.
    pub fn send(&self, _s: SendRequest) -> Result<SendId, SendRefusal> {
        Err(SendRefusal::NotAnAgent)
    }

    pub fn report(&self, _id: TerminalId, _run: u32, _eff: Effective) {}

    pub fn drop_all(&self, _id: TerminalId, _why: DropReason) {}

    /// Every text of one plugin, everywhere.
    pub fn drop_sender(&self, _plugin: &PluginId, _why: DropReason) {}

    pub fn queued(&self, _id: TerminalId) -> u16 {
        0
    }
}

// ---- what a start builds --------------------------------------------------------------------------------------

/// The skill folders of the plugins on in a project, for one adapter.
pub mod skills {
    use super::*;

    /// `None` when isolated or when no plugin on there has skills.
    pub fn build(
        _data: &Path,
        _reg: &dyn crate::plugins::ports::Registry,
        _adapter: &PluginId,
        _project: &ProjectId,
        _isolated: bool,
    ) -> io::Result<Option<PathBuf>> {
        Ok(None)
    }
}

/// An adapter's home for one terminal, rebuilt before each start.
pub mod home {
    // A copied `.toml` and an adapter's file of the same name merge as TOML, keeping the person's comments.
    use toml_edit as _;

    use super::*;

    /// The home built for an adapter's agent in one terminal.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct BuiltHome {
        /// The variable the home's folder is set in.
        pub env: String,
        pub path: PathBuf,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum HomeError {
        /// Not built yet, or a file it could not place.
        Unavailable(String),
    }

    pub fn path(data: &Path, adapter: &PluginId, terminal: TerminalId) -> PathBuf {
        data.join("agents").join(&adapter.0).join("home").join(terminal.0.to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build(
        _data: &Path,
        _adapter: &PluginId,
        _terminal: TerminalId,
        _decl: &HomeDecl,
        _isolated: bool,
        _home_dir: &Path,
        _files: &[HomeFile],
    ) -> Result<BuiltHome, HomeError> {
        Err(HomeError::Unavailable("an adapter's home is not built yet".into()))
    }
}

/// `aloft hook`.
pub mod hook {
    /// The command line an agent's CLI runs for a hook, before the event's name; empty until it is built.
    pub fn argv() -> Vec<String> {
        Vec::new()
    }
}

/// What an adapter's launch may run.
pub mod checks {
    use std::collections::BTreeMap;

    use super::*;

    /// What the adapter's approved manifest lets it run.
    #[derive(Debug, Clone, Default, PartialEq, Eq)]
    pub struct RunGrant {
        /// `capabilities.run`.
        pub run: Vec<String>,
        /// Programs its settings name.
        pub settings: Vec<PathBuf>,
        /// The login shell's PATH.
        pub login_path: Vec<PathBuf>,
        /// The folders its fence grants.
        pub fenced: Vec<PathBuf>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct CheckedLaunch {
        pub argv: Vec<String>,
        pub env: BTreeMap<String, String>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct Refusal(pub String);

    pub fn launch(_reply: AdapterLaunch, _run: &RunGrant) -> Result<CheckedLaunch, Refusal> {
        Err(Refusal("an adapter's launch is not checked yet".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Until each part is built, its seam reports nothing done: no claim, no status, every send refused.
    #[test]
    fn the_seams_never_report_a_success() {
        let t = TerminalId(1);
        assert!(Agents::default().view(t).is_none());
        let gate = Gate::default();
        let s = SendRequest { terminal: t, text: "x".into(), origin: SendOrigin::Plugin(PluginId("a".into())) };
        assert_eq!(gate.send(s), Err(SendRefusal::NotAnAgent));
        assert_eq!(gate.queued(t), 0);
        let data = Path::new("/d");
        let decl = HomeDecl { env: "X_HOME".into(), link: vec![], copy: vec![], skills: None };
        let adapter = PluginId("a".into());
        assert!(home::build(data, &adapter, t, &decl, false, Path::new("/h"), &[]).is_err());
        assert_eq!(home::path(data, &adapter, t), Path::new("/d/agents/a/home/1"));
        let reply =
            AdapterLaunch { argv: vec!["x".into()], env: None, session_id: None, title: None, home_files: None };
        assert!(checks::launch(reply, &checks::RunGrant::default()).is_err());
        assert!(hook::argv().is_empty());
        let u = unclaimed(&AgentId("x".into()));
        assert_eq!((u.status, u.why, u.adapter), (AgentStatus::Unknown, Some(AgentNote::NoAdapter), None));
    }
}
