//! The hooks: where their commands come from for each persona, the payload each event carries, and running them one
//! at a time, each with a pipe for stdin (never the terminal), its output kept, and a time limit.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::args::{Args, Persona};

/// What happened in the agent, before it is named for a persona.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Start,
    Submit,
    PreTool,
    Permission,
    PostTool,
    Stop,
    Interrupt,
    End,
}

impl Event {
    /// The event's name for this persona: the vendor's for Claude and Codex, a status name for the test adapter.
    pub fn name(self, persona: Persona) -> &'static str {
        match persona {
            Persona::Direct => match self {
                Event::Start | Event::Stop | Event::Interrupt => "waiting",
                Event::Submit | Event::PreTool | Event::PostTool => "busy",
                Event::Permission => "needsYou",
                Event::End => "end",
            },
            Persona::Claude | Persona::Codex => match self {
                Event::Start => "SessionStart",
                Event::Submit => "UserPromptSubmit",
                Event::PreTool => "PreToolUse",
                Event::Permission => "PermissionRequest",
                Event::PostTool => "PostToolUse",
                Event::Stop => "Stop",
                Event::Interrupt => "Interrupt",
                Event::End => "SessionEnd",
            },
        }
    }
}

/// One command to run for an event.
#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    /// An argv, the event appended (the test adapter's `--hook`).
    Argv(Vec<String>),
    /// A shell command line, run by `sh -c` (Claude's and Codex's hook entries).
    Shell { command: String, timeout: Option<f64>, matcher: Option<String> },
}

/// An event's name, then its commands in order, each with its Codex trust key.
pub type HookTable = Vec<(String, Vec<(Cmd, String)>)>;

/// The hooks for every event name.
#[derive(Debug, Default)]
pub struct Hooks {
    direct: Option<Vec<String>>,
    by_event: HookTable,
    /// Codex: the home's `config.toml` as read at start, to check each hook's trust.
    trust: Option<toml_edit::DocumentMut>,
    home_hooks: Option<PathBuf>,
}

/// Reads `{"hooks": {Event: [{"matcher"?, "hooks": [{"type": "command", "command", "timeout"?}]}]}}`, strictly: any
/// other shape is an error, as a wrong file would be for the real CLI.
pub fn read_hook_table(v: &Value, file: &str) -> Result<HookTable, String> {
    let Some(table) = v.get("hooks") else { return Ok(Vec::new()) };
    let table = table.as_object().ok_or(format!("{file}: hooks is not an object"))?;
    let mut out = Vec::new();
    for (event, groups) in table {
        let groups = groups.as_array().ok_or(format!("{file}: hooks.{event} is not a list"))?;
        let mut cmds = Vec::new();
        for (gi, g) in groups.iter().enumerate() {
            let g = g.as_object().ok_or(format!("{file}: hooks.{event}[{gi}] is not an object"))?;
            for k in g.keys() {
                if k != "matcher" && k != "hooks" {
                    return Err(format!("{file}: hooks.{event}[{gi}] has an unknown field {k}"));
                }
            }
            let matcher = match g.get("matcher") {
                None => None,
                Some(Value::String(s)) => Some(s.clone()),
                Some(_) => return Err(format!("{file}: hooks.{event}[{gi}].matcher is not text")),
            };
            let list = g
                .get("hooks")
                .and_then(Value::as_array)
                .ok_or(format!("{file}: hooks.{event}[{gi}].hooks is not a list"))?;
            for (hi, h) in list.iter().enumerate() {
                let at = format!("{file}: hooks.{event}[{gi}].hooks[{hi}]");
                let h = h.as_object().ok_or(format!("{at} is not an object"))?;
                if h.get("type").and_then(Value::as_str) != Some("command") {
                    return Err(format!("{at}.type is not \"command\""));
                }
                let command = h.get("command").and_then(Value::as_str).ok_or(format!("{at}.command is not text"))?;
                let timeout = match h.get("timeout") {
                    None => None,
                    Some(t) => Some(t.as_f64().filter(|t| *t > 0.0).ok_or(format!("{at}.timeout is not a number"))?),
                };
                let key = format!("{}:{gi}:{hi}", snake(event));
                cmds.push((Cmd::Shell { command: command.into(), timeout, matcher: matcher.clone() }, key));
            }
        }
        out.push((event.clone(), cmds));
    }
    Ok(out)
}

/// `SessionStart` → `session_start`: the event's part of Codex's trust key.
pub fn snake(event: &str) -> String {
    let mut s = String::new();
    for (i, c) in event.chars().enumerate() {
        if c.is_ascii_uppercase() {
            if i > 0 {
                s.push('_');
            }
            s.push(c.to_ascii_lowercase());
        } else {
            s.push(c);
        }
    }
    s
}

impl Hooks {
    pub fn load(a: &Args) -> Result<Hooks, String> {
        let mut h = Hooks::default();
        if a.never_hooks {
            return Ok(h);
        }
        match a.persona {
            Persona::Direct => h.direct = a.hook.clone(),
            Persona::Claude => {
                if let Some(s) = &a.settings {
                    let text = if s.trim_start().starts_with('{') {
                        s.clone()
                    } else {
                        std::fs::read_to_string(s).map_err(|e| format!("--settings {s}: {e}"))?
                    };
                    let v: Value = serde_json::from_str(&text).map_err(|e| format!("--settings: not JSON: {e}"))?;
                    if !v.is_object() {
                        return Err("--settings: not an object".into());
                    }
                    h.by_event = read_hook_table(&v, "--settings")?;
                }
            }
            Persona::Codex => {
                let home = codex_home()?;
                let file = home.join("hooks.json");
                if file.exists() {
                    let text = std::fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
                    let v: Value =
                        serde_json::from_str(&text).map_err(|e| format!("{}: not JSON: {e}", file.display()))?;
                    h.by_event = read_hook_table(&v, "hooks.json")?;
                    h.home_hooks = Some(file);
                }
                let config = home.join("config.toml");
                if config.exists() {
                    let text = std::fs::read_to_string(&config).map_err(|e| format!("{}: {e}", config.display()))?;
                    // Codex refuses to start on a config that does not parse.
                    let doc: toml_edit::DocumentMut =
                        text.parse().map_err(|e| format!("Error loading config.toml: {e}"))?;
                    h.trust = Some(doc);
                }
                if !a.codex_trust {
                    h.trust = None;
                    h.home_hooks = None;
                }
            }
        }
        Ok(h)
    }

    /// The commands to run for this event name (a tool event's matcher is matched against the tool, `Bash`).
    pub fn commands(&self, event: &str, tool: Option<&str>) -> Vec<(Cmd, Option<String>)> {
        if let Some(argv) = &self.direct {
            let mut argv = argv.clone();
            argv.push(event.to_string());
            return vec![(Cmd::Argv(argv), None)];
        }
        let mut out = Vec::new();
        for (name, cmds) in &self.by_event {
            if name != event {
                continue;
            }
            for (cmd, key) in cmds {
                if let (Cmd::Shell { matcher: Some(m), .. }, Some(tool)) = (cmd, tool)
                    && !m.is_empty()
                    && m != "*"
                    && !m.split('|').any(|p| p == tool)
                {
                    continue;
                }
                out.push((cmd.clone(), Some(key.clone())));
            }
        }
        out
    }

    /// Codex runs a hook only when its home's `config.toml` holds a trust hash under
    /// `hooks.state."<home>/hooks.json:<event>:<group>:<index>"`. `None`: trusted (or not Codex).
    pub fn untrusted(&self, key: &Option<String>) -> Option<String> {
        let (Some(file), Some(key)) = (&self.home_hooks, key) else { return None };
        let names: Vec<String> = {
            let mut v = vec![file.display().to_string()];
            if let Ok(real) = file.canonicalize() {
                v.push(real.display().to_string());
            }
            v
        };
        let state = self.trust.as_ref().and_then(|d| d.get("hooks")).and_then(|h| h.get("state"));
        for n in &names {
            let full = format!("{n}:{key}");
            let hash = state.and_then(|s| s.get(&full)).and_then(|e| e.get("trusted_hash")).and_then(|h| h.as_str());
            if hash.is_some_and(|h| !h.is_empty()) {
                return None;
            }
        }
        Some(format!("{}:{key}", names[0]))
    }
}

pub fn codex_home() -> Result<PathBuf, String> {
    match std::env::var_os("CODEX_HOME") {
        Some(h) if !h.is_empty() => Ok(PathBuf::from(h)),
        _ => {
            let home = std::env::var_os("HOME").ok_or("no HOME")?;
            Ok(Path::new(&home).join(".codex"))
        }
    }
}

/// The payload for an event: a recorded one from `<fixtures>/payloads/<Event>.json` when there is one, else the
/// fields the vendor's docs list; either way with this session's values laid over.
pub fn payload(a: &Args, event: &str, session: &str, extra: &Map<String, Value>) -> Value {
    let recorded = a
        .fixtures
        .as_ref()
        .map(|f| f.join("payloads").join(format!("{event}.json")))
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(Value::is_object);
    let cwd = std::env::current_dir().map(|d| d.display().to_string()).unwrap_or_default();
    let mut v = recorded.unwrap_or_else(|| match a.persona {
        Persona::Direct => json!({}),
        Persona::Claude => json!({ "permission_mode": "default" }),
        Persona::Codex => json!({ "permission_mode": "default", "model": a.model.clone().unwrap_or_default() }),
    });
    let m = v.as_object_mut().expect("an object");
    m.insert("session_id".into(), json!(session));
    m.insert("cwd".into(), json!(cwd));
    if a.persona != Persona::Direct {
        m.insert("hook_event_name".into(), json!(event));
        m.insert("transcript_path".into(), json!(format!("{cwd}/.stand-in-transcript-{session}.jsonl")));
    }
    for (k, val) in extra {
        m.insert(k.clone(), val.clone());
    }
    v
}

/// What one hook did.
#[derive(Debug, Clone)]
pub struct Ran {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub ms: u128,
}

/// The longest any hook may run, whatever its config says.
pub const HOOK_CAP: Duration = Duration::from_secs(30);
/// Without a timeout in its config.
pub const HOOK_DEFAULT: Duration = Duration::from_secs(10);

pub fn run(cmd: &Cmd, input: &[u8], strip_token: bool) -> Ran {
    let (mut c, limit) = match cmd {
        Cmd::Argv(argv) => {
            let mut c = Command::new(&argv[0]);
            c.args(&argv[1..]);
            (c, HOOK_DEFAULT)
        }
        Cmd::Shell { command, timeout, .. } => {
            let mut c = Command::new("/bin/sh");
            c.arg("-c").arg(command);
            let limit = timeout.map(Duration::from_secs_f64).unwrap_or(HOOK_DEFAULT).min(HOOK_CAP);
            (c, limit)
        }
    };
    if strip_token {
        strip(&mut c);
    }
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let started = Instant::now();
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => {
            return Ran { code: None, stdout: String::new(), stderr: e.to_string(), timed_out: false, ms: 0 };
        }
    };
    let mut stdin = child.stdin.take().expect("piped");
    let data = input.to_vec();
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&data);
    });
    let mut out = child.stdout.take().expect("piped");
    let mut err = child.stderr.take().expect("piped");
    let ro = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = out.read_to_end(&mut s);
        s
    });
    let re = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = err.read_to_end(&mut s);
        s
    });
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if started.elapsed() >= limit => {
                timed_out = true;
                let _ = child.kill();
                break child.wait().ok();
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(5)),
            Err(_) => break None,
        }
    };
    let text = |of: std::thread::JoinHandle<Vec<u8>>| match timed_out {
        // What the shell started still has the pipes (Ubuntu's `sh` starts even a lone command as a program of its own):
        // its end is not waited for, and a hook that was cut has said nothing.
        true => String::new(),
        false => String::from_utf8_lossy(&of.join().unwrap_or_default()).into_owned(),
    };
    let (stdout, stderr) = (text(ro), text(re));
    if !timed_out {
        let _ = writer.join();
    }
    Ran { code: status.and_then(|s| s.code()), stdout, stderr, timed_out, ms: started.elapsed().as_millis() }
}

/// Removes every variable whose name holds `TOKEN`, as Codex's default environment policy does.
pub fn strip(c: &mut Command) {
    for (k, _) in std::env::vars_os() {
        if k.to_string_lossy().to_ascii_uppercase().contains("TOKEN") {
            c.env_remove(k);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hook_table_is_read_strictly() {
        let v = json!({"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "x", "timeout": 2}]}]}});
        let t = read_hook_table(&v, "f").unwrap();
        assert_eq!(t[0].0, "Stop");
        assert_eq!(t[0].1[0].1, "stop:0:0");
        let bad = json!({"hooks": {"Stop": [{"hooks": [{"type": "prompt", "command": "x"}]}]}});
        assert!(read_hook_table(&bad, "f").is_err());
        let extra = json!({"hooks": {"Stop": [{"hooks": [], "when": 1}]}});
        assert!(read_hook_table(&extra, "f").is_err());
    }

    #[test]
    fn snake_names() {
        assert_eq!(snake("SessionStart"), "session_start");
        assert_eq!(snake("Stop"), "stop");
        assert_eq!(snake("PreToolUse"), "pre_tool_use");
    }

    #[test]
    fn a_hook_is_cut_at_its_timeout() {
        // The second has the shell start `sleep` and wait for it, on every system.
        for command in ["sleep 20", "sleep 20; true"] {
            let r = run(&Cmd::Shell { command: command.into(), timeout: Some(0.2), matcher: None }, b"", false);
            assert!(r.timed_out, "{command}");
            assert!(r.ms < 10_000, "{command}: {} ms", r.ms);
        }
    }

    #[test]
    fn a_hook_gets_the_payload_on_a_pipe() {
        let r = run(&Cmd::Argv(vec!["sh".into(), "-c".into(), "cat; [ -t 0 ] || echo pipe".into()]), b"hi ", false);
        assert_eq!(r.stdout, "hi pipe\n");
        assert_eq!(r.code, Some(0));
    }
}
