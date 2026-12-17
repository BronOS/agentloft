//! `agents.*`: the coding agents a New tab menu entry can start, with the models and efforts each offers. Until
//! agents have adapters (Step 3.4) the daemon answers from a dated table; a plain command entry always works.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::Empty;
use crate::capability::{Capability, Target};
use crate::method::Method;

/// An agent's id, such as `claude` or `codex`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct AgentId(pub String);

/// One choice in a list: what is sent, and what is shown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Choice {
    pub id: String,
    pub label: String,
}

/// One model of an agent, with the efforts it offers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AgentModel {
    pub id: String,
    pub label: String,
    pub efforts: Vec<Choice>,
}

/// An agent: its efforts when no model is chosen, and its models. Every list starts with "Default" (id `default`),
/// which passes nothing to the agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AgentInfo {
    pub id: AgentId,
    pub label: String,
    pub efforts: Vec<Choice>,
    pub models: Vec<AgentModel>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AgentsListResult {
    pub agents: Vec<AgentInfo>,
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
