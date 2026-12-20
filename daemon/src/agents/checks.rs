//! What an adapter's launch may run: its program from the approved `run` list, its env names and sizes.

use std::collections::BTreeMap;
use std::path::PathBuf;

use agentloft_protocol::AdapterLaunch;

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
