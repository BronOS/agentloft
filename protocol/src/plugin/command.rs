//! Commands: `aloft <name>` runs a plugin's command. The caller is an agent in a terminal, the local shell, a plugin's
//! child or an owner connection; files arrive as stdin bytes, never paths.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::PluginId;
use crate::capability::Target;
use crate::methods::{Empty, ProjectId};

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct CommandRunParams {
    /// The caller's own id for this run, scoped to its connection (`command.abort` names it).
    pub run: u32,
    pub name: String,
    pub argv: Vec<String>,
    /// Base64, at most 1 MiB of bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stdin: Option<String>,
    pub cwd: String,
    /// The local shell's `--project`, or an owner connection's project; an agent's and a child's are their own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct CommandRunResult {
    /// Base64.
    pub stdout: String,
    /// Base64.
    pub stderr: String,
    pub code: i32,
}

method!(
    CommandRun,
    "command.run",
    "Run a plugin's command (`aloft <name>`); answered when it ends (30 s).",
    CommandRun,
    CommandRunParams => CommandRunResult,
    |_p| Target::None
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct CommandAbortParams {
    pub run: u32,
}

method!(CommandAbort, "command.abort", "Abort one of this connection's command runs (Ctrl+C).", CommandRun, CommandAbortParams => Empty, |_p| {
    Target::None
});

/// One plugin command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CommandInfo {
    pub name: String,
    pub plugin: PluginId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct CommandListResult {
    pub commands: Vec<CommandInfo>,
}

method!(CommandList, "command.list", "The plugin commands installed.", CommandRun, Empty => CommandListResult, |_p| Target::None);
