//! Commands: `aloft <name>` runs a plugin's command. The caller is an agent in a terminal, the local shell, a plugin's
//! child or an owner connection; files arrive as stdin bytes, never paths.

use std::collections::BTreeMap;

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
    /// The command goes on as one of the caller's own (ADR 0075): `aloft` starts what the caller typed after `--`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub run: Option<CommandGoesOn>,
}

/// What the caller's own command gets from the plugin: values for variables the caller named, and nothing else. Never in a
/// log: its `Debug` says only the names.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct CommandGoesOn {
    /// By the name of the variable; each is in the caller's arguments before `--`, as `NAME=…`.
    pub env: BTreeMap<String, String>,
    /// What `aloft` hides wherever the command prints it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hide: Vec<String>,
}

impl std::fmt::Debug for CommandGoesOn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "CommandGoesOn {{ env: {:?}, hide: {} }}", self.env.keys().collect::<Vec<_>>(), self.hide.len())
    }
}

/// The most variables, texts to hide, and bytes of both together.
pub const GOES_ON_VARS: usize = 32;
pub const GOES_ON_HIDE: usize = 128;
pub const GOES_ON_BYTES: usize = 256 * 1024;

/// The caller's own command: what it typed after the first `--`, program first.
pub fn own_command(argv: &[String]) -> Option<&[String]> {
    let at = argv.iter().position(|a| a == "--")?;
    Some(&argv[at + 1..]).filter(|c| c.first().is_some_and(|program| !program.is_empty()))
}

/// Whether the caller asked for this variable: `NAME=…` is one of its arguments before `--`.
fn asked_for(argv: &[String], name: &str) -> bool {
    let shaped = !name.is_empty()
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_');
    shaped
        && argv
            .iter()
            .take_while(|a| *a != "--")
            .any(|a| a.strip_prefix(name).is_some_and(|rest| rest.starts_with('=')))
}

impl CommandGoesOn {
    /// The one rule of ADR 0075: a plugin gives values, and what runs and what it is given are the caller's own words. The error
    /// names no value.
    pub fn check(&self, argv: &[String]) -> Result<(), String> {
        if own_command(argv).is_none() {
            return Err("the caller typed no command after --".into());
        }
        if self.env.len() > GOES_ON_VARS || self.hide.len() > GOES_ON_HIDE {
            return Err(format!("at most {GOES_ON_VARS} variables and {GOES_ON_HIDE} texts to hide"));
        }
        let bytes: usize =
            self.env.iter().map(|(k, v)| k.len() + v.len()).chain(self.hide.iter().map(String::len)).sum();
        if bytes > GOES_ON_BYTES {
            return Err(format!("variables and texts to hide are at most {} KiB together", GOES_ON_BYTES >> 10));
        }
        for (name, value) in &self.env {
            if !asked_for(argv, name) {
                return Err("a variable the caller did not name as NAME=… before --".into());
            }
            if value.contains('\0') {
                return Err(format!("the value of {name} has a NUL in it"));
            }
        }
        Ok(())
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(words: &[&str]) -> Vec<String> {
        words.iter().map(|w| w.to_string()).collect()
    }
    fn gives(vars: &[(&str, &str)]) -> CommandGoesOn {
        CommandGoesOn { env: vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), hide: vec![] }
    }

    #[test]
    fn a_plugin_gives_values_and_chooses_nothing() {
        let typed = argv(&["run", "--env", "TOKEN=GitHub/API token", "--", "gh", "pr", "PATH=x", "--", "y"]);
        assert_eq!(own_command(&typed).unwrap(), &typed[4..], "from the first -- on, a later one is the command's");
        assert_eq!(gives(&[("TOKEN", "v")]).check(&typed), Ok(()));
        // Not one the caller did not name, not one only the command's own arguments name, not a piece of a name.
        for name in ["PATH", "LD_PRELOAD", "TOK", "TOKEN2", "run", "", "TOKEN=GitHub/API token", "1A"] {
            assert!(gives(&[(name, "v")]).check(&typed).is_err(), "{name}");
        }
        for none in [&["run", "TOKEN=x"][..], &["run", "TOKEN=x", "--"], &["TOKEN=x", "--", ""], &[]] {
            assert!(gives(&[]).check(&argv(none)).is_err(), "{none:?}");
        }
        assert!(gives(&[("TOKEN", "a\0b")]).check(&typed).is_err());
        assert!(gives(&[("TOKEN", &"x".repeat(GOES_ON_BYTES))]).check(&typed).is_err());
    }

    #[test]
    fn its_debug_says_no_value() {
        let mut on = gives(&[("TOKEN", "made-up-secret")]);
        on.hide.push("made-up-secret".into());
        let said =
            format!("{:?}", CommandRunResult { stdout: String::new(), stderr: String::new(), code: 0, run: Some(on) });
        assert!(said.contains("TOKEN") && !said.contains("made-up"), "{said}");
    }
}
