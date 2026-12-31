//! The checks on what an adapter answers `launch` and `resume` with, before core starts its agent in a terminal: the
//! program must be one the adapter's approved run list names (resolved as a plugin's programs are, never from a
//! folder a plugin may write or a project), the arguments within caps and free of the flags that switch off an
//! agent's own permission checks, and the environment's names within the rules a plugin's programs meet. Core adds
//! the terminal's token and the adapter's home after these checks, so an adapter can set neither. A refusal names the
//! program, a flag or a variable, never a value: an adapter may put a key in either.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use agentloft_protocol::{AdapterLaunch, HomeFile, SessionId};

use crate::handlers::plugin::processes::{base_of, fenced, setting_programs};
use crate::plugins::ports::HostKey;
use crate::plugins::procs::env::{EnvRefusal, absolute, check_names, entries, which};
use crate::plugins::record::PluginRecord;
use crate::state::State;

/// At most this many arguments, and this many bytes of them in all.
pub const MAX_ARGS: usize = 256;
pub const MAX_ARGV_BYTES: usize = 128 * 1024;
/// At most this many bytes of names and values in the environment an adapter asks for (each variable is also
/// capped on its own, as a plugin's programs' are).
pub const MAX_ENV_BYTES: usize = 32 * 1024;

/// Flags that turn off an agent's own permission prompts, its sandbox or its trust in hooks: no agent agentloft
/// starts ever gets one, whatever its adapter says. `--yolo` is Codex's hidden alias; the last one lets a later
/// switch to bypass mode happen without asking.
pub const DANGEROUS_FLAGS: [&str; 5] = [
    "--dangerously-skip-permissions",
    "--dangerously-bypass-approvals-and-sandbox",
    "--dangerously-bypass-hook-trust",
    "--yolo",
    "--allow-dangerously-skip-permissions",
];

/// Options whose value turns the same off: their spellings, that value, and the name a refusal gives.
const DANGEROUS_VALUES: [(&[&str], &str, &str); 3] = [
    (&["--permission-mode"], "bypassPermissions", "--permission-mode bypassPermissions"),
    (&["--sandbox", "-s"], "danger-full-access", "--sandbox danger-full-access"),
    (&["--ask-for-approval", "-a"], "never", "--ask-for-approval never"),
];

/// The same settings as config overrides (`-c key=value`): the key (its last dotted part, so a profile's too), the
/// value, the name a refusal gives.
const DANGEROUS_CONFIG: [(&str, &str, &str); 2] = [
    ("sandbox_mode", "danger-full-access", "sandbox_mode=danger-full-access"),
    ("approval_policy", "never", "approval_policy=never"),
];

/// What an adapter may start: its approved run list, the programs its settings grant, the login shell's PATH, the
/// folders no program may run from, and the variable core sets to the adapter's home (if it has one).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunGrant {
    /// `capabilities.run`.
    pub run: Vec<String>,
    /// Programs its settings name, as the owner saved them: those of a `$setting:<key>` its run list names.
    pub settings: Vec<PathBuf>,
    /// The login shell's PATH.
    pub login_path: Vec<PathBuf>,
    /// The folders no program may run from (every project, the plugin's data, a folder it may write).
    pub fenced: Vec<PathBuf>,
    /// The variable its manifest's `home.env` names: core sets it, the adapter never does.
    pub home_env: Option<String>,
}

impl RunGrant {
    /// What `record`'s adapter may start: the same run list, setting grants (the app's: an adapter is an app plugin),
    /// PATH and fenced folders its own programs get, and its home's variable.
    pub async fn of(s: &State, record: &PluginRecord) -> RunGrant {
        let run = record.manifest.capabilities.run.clone();
        let named: BTreeSet<&str> = run.iter().filter_map(|e| e.strip_prefix("$setting:")).collect();
        let key = HostKey { plugin: record.id.clone(), project: None };
        let settings = setting_programs(s, &key, None)
            .into_iter()
            .filter(|(k, _)| named.contains(k.as_str()))
            .map(|(_, program)| PathBuf::from(program))
            .collect();
        let home_env = record.manifest.contributes.agent.as_ref().and_then(|a| a.home.as_ref()).map(|h| h.env.clone());
        RunGrant {
            settings,
            login_path: std::env::split_paths(&base_of(s, record).await.path).collect(),
            fenced: fenced(s, record),
            home_env,
            run,
        }
    }
}

/// A launch that passed: the program's real path first, then the adapter's arguments; the adapter's variables; and
/// the rest of its answer, carried on as it came (the session id parsed again).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckedLaunch {
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub session: Option<SessionId>,
    pub title: Option<String>,
    pub home_files: Vec<HomeFile>,
    /// The agent runs no hook before its first prompt.
    pub quiet: bool,
}

/// Why a launch was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// No program at all.
    NoProgram,
    /// The program is not on the adapter's approved run list.
    NotListed(String),
    /// Listed, but not found where a program may run from.
    NotFound(String),
    /// Too many arguments, too long, or one holding a NUL.
    Arguments,
    /// One of [`DANGEROUS_FLAGS`].
    Dangerous(&'static str),
    /// A variable's name, its value or their number.
    Env(EnvRefusal),
    /// The variables are over [`MAX_ENV_BYTES`] in all.
    EnvTooBig,
    /// The variable core sets to the adapter's home.
    HomeEnv(String),
    /// A session id not of the shape a session id has (it reaches the agent's arguments on resume).
    SessionId,
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refusal::NoProgram => write!(f, "the adapter named no program"),
            Refusal::NotListed(p) => write!(f, "{p} is not on the adapter's approved run list"),
            Refusal::NotFound(p) => write!(f, "{p} is not found where a program may run from"),
            Refusal::Arguments => {
                write!(f, "the arguments are over {MAX_ARGS} or {MAX_ARGV_BYTES} bytes, or one holds a NUL")
            }
            Refusal::Dangerous(flag) => write!(f, "{flag} is never passed to an agent"),
            Refusal::Env(e) => write!(f, "{e}"),
            Refusal::EnvTooBig => write!(f, "the variables are over {MAX_ENV_BYTES} bytes in all"),
            Refusal::HomeEnv(n) => write!(f, "{n} is set by agentloft to the adapter's home"),
            Refusal::SessionId => write!(f, "the session id is not one"),
        }
    }
}

/// Checks what an adapter answered `launch` or `resume` with against what it may start.
pub fn launch(reply: AdapterLaunch, run: &RunGrant) -> Result<CheckedLaunch, Refusal> {
    let AdapterLaunch { argv, env, session_id, title, home_files, quiet_until_prompt } = reply;
    let session = match session_id {
        Some(s) => Some(SessionId::parse(&s).ok_or(Refusal::SessionId)?),
        None => None,
    };
    let mut checked = check(argv, env.unwrap_or_default(), run)?;
    checked.session = session;
    checked.title = title;
    checked.home_files = home_files.unwrap_or_default();
    checked.quiet = quiet_until_prompt == Some(true);
    Ok(checked)
}

/// The session id core resumes an agent with, checked again before it reaches `resume`'s arguments.
pub fn resume_session(stored: &str) -> Result<SessionId, Refusal> {
    SessionId::parse(stored).ok_or(Refusal::SessionId)
}

/// Checks an adapter's `argv` and `env` against what it may start.
pub fn check(argv: Vec<String>, env: BTreeMap<String, String>, run: &RunGrant) -> Result<CheckedLaunch, Refusal> {
    let Some(program) = argv.first() else { return Err(Refusal::NoProgram) };
    let total: usize = argv.iter().map(String::len).sum();
    if argv.len() > MAX_ARGS || total > MAX_ARGV_BYTES || argv.iter().any(|a| a.contains('\0')) {
        return Err(Refusal::Arguments);
    }
    if let Some(flag) = dangerous(&argv[1..]) {
        return Err(Refusal::Dangerous(flag));
    }
    check_names(&env).map_err(Refusal::Env)?;
    if env.iter().map(|(k, v)| k.len() + v.len()).sum::<usize>() > MAX_ENV_BYTES {
        return Err(Refusal::EnvTooBig);
    }
    if let Some(home) = run.home_env.as_ref().filter(|h| env.contains_key(*h)) {
        return Err(Refusal::HomeEnv(home.clone()));
    }
    let real = resolve(program, run)?;
    let mut argv = argv;
    argv[0] = real.to_string_lossy().into_owned();
    Ok(CheckedLaunch { argv, env, session: None, title: None, home_files: Vec::new(), quiet: false })
}

/// The first off switch among `args`: a [`DANGEROUS_FLAGS`] flag alone or with a value (`--flag=…`); an option of
/// [`DANGEROUS_VALUES`] with its value next to it, after `=`, or joined to a short option; a config override of
/// [`DANGEROUS_CONFIG`] after `-c` or `--config`, or joined to either. Values compare without quotes or spaces
/// around them.
fn dangerous(args: &[String]) -> Option<&'static str> {
    let with_value = |arg: &str, option: &str| -> Option<Option<String>> {
        if arg == option {
            return Some(None);
        }
        let rest = arg.strip_prefix(option)?;
        let joined =
            if option.starts_with("--") { rest.strip_prefix('=')? } else { rest.strip_prefix('=').unwrap_or(rest) };
        Some(Some(joined.to_string()))
    };
    let bare = |v: &str| v.trim().trim_matches(|c| c == '"' || c == '\'').to_string();
    let config = |v: &str| {
        let (key, value) = v.split_once('=')?;
        let key = bare(key);
        let last = key.rsplit('.').next().unwrap_or(&key);
        let value = bare(value);
        DANGEROUS_CONFIG.into_iter().find(|(k, v, _)| last == *k && value == *v).map(|(_, _, name)| name)
    };
    for (i, arg) in args.iter().enumerate() {
        let next = args.get(i + 1).map(String::as_str);
        if let Some(flag) =
            DANGEROUS_FLAGS.into_iter().find(|f| arg == f || arg.strip_prefix(f).is_some_and(|r| r.starts_with('=')))
        {
            return Some(flag);
        }
        for (options, value, name) in DANGEROUS_VALUES {
            for option in options {
                let given = match with_value(arg, option) {
                    Some(Some(joined)) => Some(joined),
                    Some(None) => next.map(str::to_string),
                    None => None,
                };
                if given.is_some_and(|g| bare(&g) == value) {
                    return Some(name);
                }
            }
        }
        for option in ["-c", "--config"] {
            let given = match with_value(arg, option) {
                Some(Some(joined)) => Some(joined),
                Some(None) => next.map(str::to_string),
                None => None,
            };
            if let Some(name) = given.as_deref().and_then(config) {
                return Some(name);
            }
        }
    }
    None
}

/// The program's real path, if the run list names it: a name on the login PATH, an absolute entry as it is; a
/// `$setting:<key>` entry covers the programs its settings grant.
fn resolve(program: &str, run: &RunGrant) -> Result<PathBuf, Refusal> {
    let by_setting = run.run.iter().any(|e| e.starts_with("$setting:"));
    let listed = run.run.iter().any(|e| e == program)
        || (by_setting && run.settings.iter().any(|p| p.as_os_str() == std::ffi::OsStr::new(program)));
    if !listed {
        return Err(Refusal::NotListed(program.to_string()));
    }
    let found = if Path::new(program).is_absolute() {
        absolute(Path::new(program), &run.fenced)
    } else {
        let path = std::env::join_paths(&run.login_path).unwrap_or_default();
        which(program, &entries(&path, &run.fenced), &run.fenced)
    };
    found.ok_or_else(|| Refusal::NotFound(program.to_string()))
}

#[cfg(test)]
#[path = "checks_tests.rs"]
mod tests;
