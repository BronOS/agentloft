//! The command line: the stand-in's own options, then the flags of the CLI it poses as. A flag the posed-as CLI does
//! not take stops it, as the real CLIs do, so an adapter that passes a wrong flag fails here too.

use std::path::PathBuf;

/// Who it poses as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Persona {
    /// Driven by the test adapter: hooks from `--hook`, events named after the statuses.
    Direct,
    Claude,
    Codex,
}

impl Persona {
    pub fn name(self) -> &'static str {
        match self {
            Persona::Direct => "direct",
            Persona::Claude => "claude",
            Persona::Codex => "codex",
        }
    }
}

/// What it was asked to do, besides running a session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    Session,
    Version,
    Help,
    /// `codex debug models`.
    DebugModels,
    /// `codex resume --help`.
    ResumeHelp,
    /// `claude auth status`, `codex login status`.
    LoginStatus,
}

/// Which children lose every variable whose name holds `TOKEN` (Codex's default for its tool commands).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Strip {
    pub hooks: bool,
    pub tools: bool,
}

#[derive(Debug, Clone)]
pub struct Args {
    pub persona: Persona,
    pub mode: Mode,
    pub state: Option<PathBuf>,
    pub fixtures: Option<PathBuf>,
    pub script: Option<PathBuf>,
    pub never_hooks: bool,
    pub ignore_hup: bool,
    pub paste_mode: bool,
    pub max_turns: u32,
    pub max_hooks: u32,
    pub max_secs: u64,
    /// Direct: the hook's argv; the event is appended.
    pub hook: Option<Vec<String>>,
    pub strip: Strip,
    /// Codex: run a hook only when the home's `config.toml` trusts it.
    pub codex_trust: bool,
    pub session_id: Option<String>,
    pub resume: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Claude: the `--settings` value (JSON text or a file).
    pub settings: Option<String>,
    pub plugin_dirs: Vec<PathBuf>,
    /// Flags taken and kept only for the record (`--restricted`, `-s read-only`, …).
    pub noted: Vec<String>,
    /// Direct: a folder of skills (`<name>/SKILL.md`) to list, as the CLIs list theirs.
    pub skills: Option<PathBuf>,
    /// Direct: the variable naming the agent's home, whose entries it lists in `home.json`.
    pub home_env: Option<String>,
    /// A prompt given on the command line: the first turn.
    pub prompt: Option<String>,
    /// Every argument as given.
    pub raw: Vec<String>,
}

pub const DEFAULT_MAX_TURNS: u32 = 200;
pub const DEFAULT_MAX_HOOKS: u32 = 500;
pub const DEFAULT_MAX_SECS: u64 = 900;

/// A refusal, with the exit code the real CLI would use.
#[derive(Debug)]
pub struct Refused {
    pub code: i32,
    pub message: String,
}

fn refused(message: impl Into<String>) -> Refused {
    Refused { code: 2, message: message.into() }
}

pub fn parse(raw: Vec<String>) -> Result<Args, Refused> {
    let mut a = Args {
        persona: Persona::Direct,
        mode: Mode::Session,
        state: std::env::var_os("STAND_IN_STATE").map(PathBuf::from),
        fixtures: None,
        script: None,
        never_hooks: false,
        ignore_hup: false,
        paste_mode: true,
        max_turns: DEFAULT_MAX_TURNS,
        max_hooks: DEFAULT_MAX_HOOKS,
        max_secs: DEFAULT_MAX_SECS,
        hook: None,
        strip: Strip { hooks: false, tools: false },
        codex_trust: true,
        session_id: None,
        resume: None,
        model: None,
        effort: None,
        settings: None,
        plugin_dirs: Vec::new(),
        skills: None,
        home_env: None,
        noted: Vec::new(),
        prompt: None,
        raw: raw.clone(),
    };
    let mut strip_set = false;
    let mut rest = Vec::new();
    let mut it = raw.into_iter();
    // The stand-in's own options come first in the argv the wrapper scripts write; they are taken anywhere.
    while let Some(arg) = it.next() {
        let mut value = |name: &str| it.next().ok_or_else(|| refused(format!("{name} needs a value")));
        match arg.as_str() {
            "--as" => {
                a.persona = match value("--as")?.as_str() {
                    "claude" => Persona::Claude,
                    "codex" => Persona::Codex,
                    "direct" => Persona::Direct,
                    other => return Err(refused(format!("--as takes claude, codex or direct, not {other}"))),
                }
            }
            "--state" => a.state = Some(value("--state")?.into()),
            "--fixtures" => a.fixtures = Some(value("--fixtures")?.into()),
            "--script" => a.script = Some(value("--script")?.into()),
            "--never-hooks" => a.never_hooks = true,
            "--ignore-hup" => a.ignore_hup = true,
            "--no-paste-mode" => a.paste_mode = false,
            "--no-codex-trust" => a.codex_trust = false,
            "--max-turns" => a.max_turns = number(&value("--max-turns")?)?,
            "--max-hooks" => a.max_hooks = number(&value("--max-hooks")?)?,
            "--max-secs" => a.max_secs = number(&value("--max-secs")?)?,
            "--strip-token" => {
                strip_set = true;
                a.strip = match value("--strip-token")?.as_str() {
                    "none" => Strip { hooks: false, tools: false },
                    "hooks" => Strip { hooks: true, tools: false },
                    "tools" => Strip { hooks: false, tools: true },
                    "both" => Strip { hooks: true, tools: true },
                    other => {
                        return Err(refused(format!("--strip-token takes none, hooks, tools or both, not {other}")));
                    }
                }
            }
            "--hook" => {
                let text = value("--hook")?;
                let argv: Vec<String> = serde_json::from_str(&text)
                    .map_err(|e| refused(format!("--hook takes an argv as a JSON array of strings: {e}")))?;
                if argv.is_empty() {
                    return Err(refused("--hook takes a program"));
                }
                a.hook = Some(argv);
            }
            _ => rest.push(arg),
        }
    }
    if !strip_set && a.persona == Persona::Codex {
        a.strip = Strip { hooks: true, tools: true };
    }
    match a.persona {
        Persona::Direct => direct(&mut a, rest)?,
        Persona::Claude => claude(&mut a, rest)?,
        Persona::Codex => codex(&mut a, rest)?,
    }
    if a.persona == Persona::Direct && a.hook.is_none() && !a.never_hooks && a.mode == Mode::Session {
        return Err(refused("without --as, give --hook '<argv as JSON>' or --never-hooks"));
    }
    Ok(a)
}

fn number<T: std::str::FromStr>(s: &str) -> Result<T, Refused> {
    s.parse().map_err(|_| refused(format!("{s} is not a number")))
}

fn take(it: &mut std::vec::IntoIter<String>, name: &str) -> Result<String, Refused> {
    match it.next() {
        Some(v) => Ok(v),
        None => Err(Refused { code: 1, message: format!("error: option '{name}' argument missing") }),
    }
}

fn unknown(arg: &str) -> Refused {
    Refused { code: 1, message: format!("error: unknown option '{arg}'") }
}

fn direct(a: &mut Args, rest: Vec<String>) -> Result<(), Refused> {
    let mut it = rest.into_iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--session-id" => a.session_id = Some(take(&mut it, &arg)?),
            "--resume" => a.resume = Some(take(&mut it, &arg)?),
            "--model" => a.model = Some(take(&mut it, &arg)?),
            "--effort" => a.effort = Some(take(&mut it, &arg)?),
            "--skills" => a.skills = Some(take(&mut it, &arg)?.into()),
            "--home-env" => a.home_env = Some(take(&mut it, &arg)?),
            "--isolated" => a.noted.push(arg),
            "--version" => a.mode = Mode::Version,
            "--help" => a.mode = Mode::Help,
            _ => return Err(unknown(&arg)),
        }
    }
    Ok(())
}

/// Claude Code's flags that the adapters may use, with whether each takes a value.
const CLAUDE_VALUED: &[&str] =
    &["--session-id", "--resume", "--settings", "--plugin-dir", "--model", "--effort", "--tools", "--permission-mode"];
const CLAUDE_BARE: &[&str] = &["--restricted", "--strict-mcp-config"];

fn claude(a: &mut Args, rest: Vec<String>) -> Result<(), Refused> {
    let mut it = rest.into_iter();
    let mut positional: Vec<String> = Vec::new();
    while let Some(arg) = it.next() {
        // `--flag=value` is the same as `--flag value`.
        let (name, inline) = match arg.split_once('=') {
            Some((n, v)) if n.starts_with("--") => (n.to_string(), Some(v.to_string())),
            _ => (arg.clone(), None),
        };
        if CLAUDE_VALUED.contains(&name.as_str()) {
            let v = match inline {
                Some(v) => v,
                None => take(&mut it, &name)?,
            };
            match name.as_str() {
                "--session-id" => a.session_id = Some(v),
                "--resume" => a.resume = Some(v),
                "--settings" => {
                    if a.settings.is_some() {
                        return Err(Refused { code: 1, message: "error: --settings given twice".into() });
                    }
                    a.settings = Some(v)
                }
                "--plugin-dir" => a.plugin_dirs.push(v.into()),
                "--model" => a.model = Some(v),
                "--effort" => a.effort = Some(v),
                _ => a.noted.push(format!("{name}={v}")),
            }
            continue;
        }
        if inline.is_none() && CLAUDE_BARE.contains(&name.as_str()) {
            a.noted.push(name);
            continue;
        }
        match arg.as_str() {
            "-v" | "--version" => a.mode = Mode::Version,
            "-h" | "--help" => a.mode = Mode::Help,
            s if s.starts_with('-') => return Err(unknown(s)),
            _ => positional.push(arg),
        }
    }
    match positional.as_slice() {
        [] => {}
        [auth, status] if auth == "auth" && status == "status" => a.mode = Mode::LoginStatus,
        [prompt] => a.prompt = Some(prompt.clone()),
        [_, extra, ..] => return Err(Refused { code: 1, message: format!("error: too many arguments: {extra}") }),
    }
    if a.session_id.is_some() && a.resume.is_some() {
        return Err(Refused { code: 1, message: "error: --session-id cannot be used with --resume".into() });
    }
    Ok(())
}

fn codex(a: &mut Args, rest: Vec<String>) -> Result<(), Refused> {
    let mut it = rest.into_iter();
    let mut positional = Vec::new();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "-m" | "--model" => a.model = Some(take(&mut it, &arg)?),
            "-c" | "--config" => {
                let kv = take(&mut it, &arg)?;
                let Some((k, v)) = kv.split_once('=') else {
                    return Err(Refused { code: 2, message: format!("error: -c takes key=value, not {kv}") });
                };
                if k.trim() == "model_reasoning_effort" {
                    a.effort = Some(v.trim().trim_matches('"').to_string());
                }
                a.noted.push(format!("-c {kv}"));
            }
            "-s" | "--sandbox" | "-a" | "--ask-for-approval" | "-C" | "--cd" => {
                let v = take(&mut it, &arg)?;
                a.noted.push(format!("{arg} {v}"));
            }
            "--no-daemon" => a.noted.push(arg),
            "-V" | "--version" => a.mode = Mode::Version,
            "-h" | "--help" => a.mode = Mode::Help,
            s if s.starts_with('-') => {
                return Err(Refused { code: 2, message: format!("error: unexpected argument '{s}' found") });
            }
            _ => positional.push(arg),
        }
    }
    let mut pos = positional.into_iter();
    match pos.next().as_deref() {
        None => {}
        Some("resume") if a.mode == Mode::Help => a.mode = Mode::ResumeHelp,
        Some("login") => match pos.next().as_deref() {
            Some("status") => a.mode = Mode::LoginStatus,
            other => return Err(Refused { code: 2, message: format!("error: unknown login command {other:?}") }),
        },
        Some("resume") => {
            a.resume = Some(pos.next().ok_or_else(|| Refused {
                code: 2,
                message: "error: resume needs a session id (this stand-in takes no --last)".into(),
            })?);
            a.prompt = pos.next();
        }
        Some("debug") => match pos.next().as_deref() {
            Some("models") => a.mode = Mode::DebugModels,
            other => {
                return Err(Refused { code: 2, message: format!("error: unknown debug command {other:?}") });
            }
        },
        Some(first) => a.prompt = Some(first.to_string()),
    }
    if let Some(extra) = pos.next() {
        return Err(Refused { code: 2, message: format!("error: unexpected argument '{extra}' found") });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(args: &[&str]) -> Result<Args, Refused> {
        parse(args.iter().map(|s| s.to_string()).collect())
    }

    #[test]
    fn an_unknown_claude_flag_is_refused() {
        let e = p(&["--as", "claude", "--dangerously-skip-permissions"]).unwrap_err();
        assert!(e.message.contains("unknown option"), "{}", e.message);
    }

    #[test]
    fn claude_flags_are_read() {
        let a = p(&["--as", "claude", "--session-id", "s1", "--model=opus", "--effort", "high", "--plugin-dir", "/x"])
            .unwrap();
        assert_eq!(a.session_id.as_deref(), Some("s1"));
        assert_eq!(a.model.as_deref(), Some("opus"));
        assert_eq!(a.effort.as_deref(), Some("high"));
        assert_eq!(a.plugin_dirs, [PathBuf::from("/x")]);
    }

    #[test]
    fn codex_reads_resume_and_effort() {
        let a = p(&["--as", "codex", "--no-daemon", "-m", "m1", "-c", "model_reasoning_effort=low", "resume", "u1"])
            .unwrap();
        assert_eq!(a.resume.as_deref(), Some("u1"));
        assert_eq!(a.effort.as_deref(), Some("low"));
        assert_eq!(a.strip, Strip { hooks: true, tools: true });
        let e = p(&["--as", "codex", "--dangerously-bypass-hook-trust"]).unwrap_err();
        assert!(e.message.contains("unexpected argument"));
    }

    #[test]
    fn status_and_resume_help_are_answered() {
        assert_eq!(p(&["--as", "claude", "auth", "status"]).unwrap().mode, Mode::LoginStatus);
        assert_eq!(p(&["--as", "codex", "login", "status"]).unwrap().mode, Mode::LoginStatus);
        assert_eq!(p(&["--as", "codex", "resume", "--help"]).unwrap().mode, Mode::ResumeHelp);
        assert_eq!(p(&["--as", "codex", "--help"]).unwrap().mode, Mode::Help);
        let a = p(&["--as", "codex", "resume", "--no-daemon", "--sandbox", "read-only", "u1"]).unwrap();
        assert_eq!(a.resume.as_deref(), Some("u1"));
        assert!(p(&["--as", "claude", "one", "two"]).is_err());
    }

    #[test]
    fn direct_needs_a_hook() {
        assert!(p(&[]).is_err());
        assert!(p(&["--never-hooks"]).is_ok());
        assert!(p(&["--hook", "[]"]).is_err());
        assert_eq!(p(&["--hook", r#"["aloft","hook"]"#]).unwrap().hook.unwrap(), ["aloft", "hook"]);
    }
}
