//! A stand-in for a coding agent's CLI, for agentloft's tests: a prompt in a terminal, hooks like the real CLIs', and
//! no model. See README.md.

mod args;
mod hooks;
mod input;
mod session;
mod term;

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use args::{Args, Mode, Persona};
use hooks::{Event, Hooks};
use input::{Key, Parser};
use session::Session;

/// How long a lone Escape waits for the rest of a sequence.
const ESCAPE_WAIT: Duration = Duration::from_millis(50);
/// The most bytes it reads in a run.
const MAX_INPUT: usize = 64 << 20;

/// What one turn does.
#[derive(Debug, Default, Clone)]
struct Turn {
    ask: bool,
    run: Option<String>,
    sleep_ms: u64,
    reply: Option<String>,
    exit: Option<i32>,
}

enum Busy {
    Idle,
    /// A turn running for a while; it ends with `reply`.
    Sleeping {
        until: Instant,
        turn: Turn,
    },
    /// A permission ask, waiting for y or n.
    Asking {
        turn: Turn,
    },
}

struct Agent {
    a: Args,
    hooks: Hooks,
    session: Session,
    logs: Option<PathBuf>,
    script: Vec<Value>,
    run_turns: u32,
    hooks_sent: u32,
    started: Instant,
    input_bytes: usize,
    line: String,
    busy: Busy,
    queued: Vec<String>,
    /// Codex's SessionStart, held until the first prompt starts a turn (its source).
    start_pending: Option<&'static str>,
}

fn main() {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    // For the daemon's tests: which sources this binary was built from (`build.rs`).
    if raw.len() == 1 && raw[0] == "--stand-in-sources" {
        println!("{}", env!("STAND_IN_SOURCES"));
        return;
    }
    let a = match args::parse(raw) {
        Ok(a) => a,
        Err(r) => {
            eprintln!("{}", r.message);
            std::process::exit(r.code);
        }
    };
    match a.mode {
        Mode::Version => {
            print!("{}", fixture_text(&a, "version.txt").unwrap_or_else(|| default_version(a.persona)));
            return;
        }
        Mode::Help => {
            print!("{}", fixture_text(&a, "help.txt").unwrap_or_else(|| default_help(a.persona)));
            return;
        }
        Mode::DebugModels => {
            print!("{}", fixture_text(&a, "debug-models.json").unwrap_or_else(default_models));
            return;
        }
        Mode::ResumeHelp => {
            print!("{}", fixture_text(&a, "resume-help.txt").unwrap_or_else(default_resume_help));
            return;
        }
        Mode::LoginStatus => {
            print!("{}", fixture_text(&a, "login-status.txt").unwrap_or_else(|| default_login(a.persona)));
            return;
        }
        Mode::Session => {}
    }
    if a.ignore_hup {
        // SAFETY: setting a signal's disposition to ignore, before any thread starts.
        unsafe { libc::signal(libc::SIGHUP, libc::SIG_IGN) };
    }
    let mut agent = match Agent::start(a) {
        Ok(agent) => agent,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    agent.run();
}

fn fixture_text(a: &Args, name: &str) -> Option<String> {
    let f = a.fixtures.as_ref()?;
    fs::read_to_string(f.join(name)).ok()
}

fn default_version(p: Persona) -> String {
    match p {
        Persona::Codex => "codex-cli 0.177.4\n".into(),
        _ => "2.1.353 (Claude Code)\n".into(),
    }
}

fn default_help(p: Persona) -> String {
    match p {
        Persona::Codex => {
            "Usage: codex [OPTIONS] [PROMPT]\n       codex [OPTIONS] <COMMAND> [ARGS]\n\nCommands:\n  resume  \
            Resume a previous interactive session\n  login   Manage login\n  debug   Internal debugging commands\n\n\
            Options:\n  -c, --config <key=value>\n  -m, --model <MODEL>\n{CODEX_POLICY}  -C, --cd <DIR>\n      \
            --no-daemon\n  -h, --help\n  -V, --version\n"
                .replace("{CODEX_POLICY}", CODEX_POLICY)
        }
        _ => "Usage: claude [options] [command] [prompt]\n\nOptions:\n  --session-id <uuid>\n  -r, --resume \
            [value]\n  --settings <file-or-json>\n  --plugin-dir <path>\n  --model <model>\n  --effort <level>  Effort level (choices: low, medium, high, xhigh)\n  \
            --restricted\n  --strict-mcp-config\n  --tools <tools...>\n  --permission-mode <mode>\n  -v, --version\n  \
            -h, --help\n"
            .into(),
    }
}

/// The sandbox and approval options as Codex lists them, with their values (the adapter's gate reads both).
const CODEX_POLICY: &str = "  -s, --sandbox <SANDBOX_MODE>\n          [possible values: read-only, workspace-write, \
    danger-full-access]\n  -a, --ask-for-approval <APPROVAL_POLICY>\n          [possible values: untrusted, on-failure, \
    on-request, never]\n";

fn default_resume_help() -> String {
    format!(
        "Resume a previous interactive session\n\nUsage: codex resume [OPTIONS] [SESSION_ID] [PROMPT]\n\nOptions:\n  \
         -c, --config <key=value>\n  -m, --model <MODEL>\n{CODEX_POLICY}      --no-daemon\n  -h, --help\n"
    )
}

fn default_login(p: Persona) -> String {
    match p {
        Persona::Codex => "Logged in using ChatGPT\n".into(),
        _ => format!("{}\n", json!({"loggedIn": true, "authMethod": "claude.ai"})),
    }
}

fn default_models() -> String {
    let level = |e: &str| json!({"effort": e});
    let m = |slug: &str, name: &str| {
        json!({"slug": slug, "display_name": name, "visibility": "list",
               "supported_reasoning_levels": [level("low"), level("medium"), level("high")]})
    };
    format!("{}\n", json!({"models": [m("qa-model-a", "QA model A"), m("qa-model-b", "QA model B")]}))
}

/// Writes to the terminal; a terminal that went away is not an error here.
fn out(s: &str) {
    let mut o = std::io::stdout().lock();
    let _ = o.write_all(s.as_bytes());
    let _ = o.flush();
}

impl Agent {
    fn start(a: Args) -> Result<Agent, String> {
        let hooks = Hooks::load(&a)?;
        let script = match &a.script {
            Some(p) => {
                let text = fs::read_to_string(p).map_err(|e| format!("--script {}: {e}", p.display()))?;
                let v: Value = serde_json::from_str(&text).map_err(|e| format!("--script: not JSON: {e}"))?;
                v.get("turns").and_then(Value::as_array).cloned().ok_or("--script: no turns list")?
            }
            None => Vec::new(),
        };
        let state = a.state.clone();
        let (session, resumed) = match &a.resume {
            Some(id) => (Session::resume(a.persona, state.as_deref(), id)?, true),
            None => (Session::new(a.persona, state.as_deref(), a.session_id.clone())?, false),
        };
        let logs = state.as_ref().map(|s| s.join(&session.id));
        if let Some(dir) = &logs {
            fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
            fs::write(dir.join("argv.json"), json!(a.raw).to_string()).map_err(|e| e.to_string())?;
            let pids = state.as_ref().expect("state").join("pids");
            fs::create_dir_all(&pids).map_err(|e| e.to_string())?;
            fs::write(pids.join(std::process::id().to_string()), &session.id).map_err(|e| e.to_string())?;
        }
        let mut agent = Agent {
            a,
            hooks,
            session,
            logs,
            script,
            run_turns: 0,
            hooks_sent: 0,
            started: Instant::now(),
            input_bytes: 0,
            line: String::new(),
            busy: Busy::Idle,
            queued: Vec::new(),
            start_pending: None,
        };
        term::raw();
        agent.banner(resumed);
        let source = if resumed { "resume" } else { "startup" };
        // Codex runs its SessionStart hooks only when the first prompt starts a turn, never at launch.
        if matches!(agent.a.persona, Persona::Codex) {
            agent.start_pending = Some(source);
        } else {
            agent.hook(Event::Start, json!({ "source": source }));
        }
        agent.prompt();
        if let Some(p) = agent.a.prompt.clone() {
            agent.submit(p);
        }
        Ok(agent)
    }

    fn banner(&mut self, resumed: bool) {
        let a = &self.a;
        out(&format!(
            "stand-in {} session {} model {} effort {}\r\n",
            a.persona.name(),
            self.session.id,
            a.model.as_deref().unwrap_or("-"),
            a.effort.as_deref().unwrap_or("-")
        ));
        if !a.noted.is_empty() {
            out(&format!("flags {}\r\n", a.noted.join(" ")));
        }
        let skills = self.skills();
        for s in &skills {
            out(&format!("skill {s}\r\n"));
        }
        self.log("skills.json", &json!(skills).to_string(), false);
        if let Some(home) = self.a.home_env.as_ref().and_then(std::env::var_os) {
            let home = PathBuf::from(home);
            out(&format!("home {}\r\n", home.display()));
            self.log("home.json", &home_listing(&home).to_string(), false);
        }
        if resumed {
            out(&format!("resumed {} after {} turns\r\n", self.session.id, self.session.turns));
            if let Some(last) = self.session.texts.last() {
                out(&format!("last {}\r\n", last.replace('\n', "\r\n")));
            }
        }
    }

    /// The skills the CLI would load: Claude's from each `--plugin-dir` (a plugin, or a folder of plugins), Codex's
    /// from `$CODEX_HOME/skills/`. Each is `<folder name>` of a `SKILL.md` folder.
    fn skills(&self) -> Vec<String> {
        let mut found = Vec::new();
        let list = |dir: &Path, prefix: &str, found: &mut Vec<String>| {
            let Ok(rd) = fs::read_dir(dir) else { return };
            let mut names: Vec<String> = rd
                .flatten()
                .filter(|e| e.path().join("SKILL.md").is_file())
                .map(|e| format!("{prefix}{}", e.file_name().to_string_lossy()))
                .collect();
            names.sort();
            found.extend(names);
        };
        match self.a.persona {
            Persona::Claude => {
                for d in &self.a.plugin_dirs {
                    if d.join("skills").is_dir() {
                        list(&d.join("skills"), "", &mut found);
                    } else if let Ok(rd) = fs::read_dir(d) {
                        for e in rd.flatten() {
                            list(&e.path().join("skills"), "", &mut found);
                        }
                    }
                }
            }
            Persona::Codex => {
                if let Ok(home) = hooks::codex_home() {
                    list(&home.join("skills"), "", &mut found);
                }
            }
            Persona::Direct => {
                // A folder of skills, or one that holds `skills/` (as Claude's plugin folder does).
                if let Some(dir) = &self.a.skills {
                    let inner = dir.join("skills");
                    list(if inner.is_dir() { &inner } else { dir }, "", &mut found);
                }
            }
        }
        found
    }

    fn log(&self, file: &str, text: &str, append: bool) {
        let Some(dir) = &self.logs else { return };
        let path = dir.join(file);
        let r = if append {
            OpenOptions::new().create(true).append(true).open(&path).and_then(|mut f| writeln!(f, "{text}"))
        } else {
            fs::write(&path, text)
        };
        if let Err(e) = r {
            eprintln!("{}: {e}", path.display());
        }
    }

    fn cap(&self, name: &str) -> ! {
        eprintln!("cap: {name}");
        exit(3)
    }

    fn hook(&mut self, event: Event, extra: Value) {
        let name = event.name(self.a.persona);
        let tool = matches!(event, Event::PreTool | Event::PostTool | Event::Permission).then_some("Bash");
        self.hook_named(name, extra, tool);
    }

    fn hook_named(&mut self, name: &str, extra: Value, tool: Option<&str>) {
        if self.a.never_hooks {
            return;
        }
        let extra: Map<String, Value> = extra.as_object().cloned().unwrap_or_default();
        for (cmd, key) in self.hooks.commands(name, tool) {
            self.hooks_sent += 1;
            if self.hooks_sent > self.a.max_hooks {
                self.cap("hooks");
            }
            if let Some(untrusted) = self.hooks.untrusted(&key) {
                self.log(
                    "hooks.log",
                    &json!({"event": name, "skipped": "untrusted", "key": untrusted}).to_string(),
                    true,
                );
                continue;
            }
            let payload = hooks::payload(&self.a, name, &self.session.id, &extra);
            let ran = hooks::run(&cmd, payload.to_string().as_bytes(), self.a.strip.hooks);
            let line = json!({"event": name, "code": ran.code, "stdout": ran.stdout, "stderr": ran.stderr,
                              "timedOut": ran.timed_out, "ms": ran.ms as u64});
            self.log("hooks.log", &line.to_string(), true);
        }
    }

    fn prompt(&self) {
        if self.a.paste_mode {
            out("\x1b[?2004h");
        }
        out(&format!("> {}", self.line.replace('\n', "\r\n")));
    }

    fn run(&mut self) -> ! {
        let mut parser = Parser::default();
        let mut buf = [0u8; 4096];
        loop {
            let left = Duration::from_secs(self.a.max_secs).saturating_sub(self.started.elapsed());
            if left.is_zero() {
                self.cap("secs");
            }
            let mut wait = left;
            if parser.pending_escape() {
                wait = wait.min(ESCAPE_WAIT);
            }
            if let Busy::Sleeping { until, .. } = &self.busy {
                wait = wait.min(until.saturating_duration_since(Instant::now()));
            }
            match term::read(&mut buf, wait) {
                term::Read::Bytes(n) => {
                    self.input_bytes += n;
                    if self.input_bytes > MAX_INPUT {
                        self.cap("input");
                    }
                    for key in parser.feed(&buf[..n]) {
                        self.key(key);
                    }
                }
                term::Read::Timeout => {
                    for key in parser.flush() {
                        self.key(key);
                    }
                }
                term::Read::Closed => self.closed(),
            }
            if let Busy::Sleeping { until, .. } = &self.busy
                && Instant::now() >= *until
            {
                let Busy::Sleeping { turn, .. } = std::mem::replace(&mut self.busy, Busy::Idle) else { unreachable!() };
                self.finish(turn);
            }
        }
    }

    /// The terminal went away: exit, or, told to ignore hang-ups, live on until killed or the time cap.
    fn closed(&mut self) -> ! {
        if !self.a.ignore_hup {
            exit(0);
        }
        self.log("events.log", "terminal closed; living on", true);
        loop {
            let left = Duration::from_secs(self.a.max_secs).saturating_sub(self.started.elapsed());
            if left.is_zero() {
                self.cap("secs");
            }
            std::thread::sleep(left.min(Duration::from_millis(200)));
        }
    }

    fn key(&mut self, key: Key) {
        if let Busy::Asking { .. } = self.busy {
            match key {
                Key::Text(t) if t == "y" || t == "n" => {
                    let Busy::Asking { turn } = std::mem::replace(&mut self.busy, Busy::Idle) else { unreachable!() };
                    out(&format!("{t}\r\n"));
                    if t == "y" {
                        self.tool(turn);
                    } else {
                        self.finish(Turn { reply: Some("denied".into()), exit: turn.exit, ..Turn::default() });
                    }
                }
                Key::Esc | Key::CtrlC => self.interrupt(),
                _ => {}
            }
            return;
        }
        match key {
            Key::Text(t) => {
                self.line.push_str(&t);
                out(&t);
            }
            Key::Paste(bytes) => {
                let text = String::from_utf8_lossy(&bytes).into_owned();
                self.log("paste.log", &json!({"paste": text}).to_string(), true);
                let text = text.replace("\r\n", "\n").replace('\r', "\n");
                out(&text.replace('\n', "\r\n"));
                self.line.push_str(&text);
            }
            Key::Backspace => {
                if self.line.pop().is_some() {
                    out("\x08 \x08");
                }
            }
            Key::Enter => {
                let line = std::mem::take(&mut self.line);
                let busy = !matches!(self.busy, Busy::Idle);
                self.log("paste.log", &json!({"submit": line, "busy": busy}).to_string(), true);
                out("\r\n");
                if busy {
                    self.queued.push(line);
                } else {
                    self.submit(line);
                }
            }
            Key::CtrlC => {
                if matches!(self.busy, Busy::Idle) {
                    self.line.clear();
                    out("^C\r\n");
                    self.prompt();
                } else {
                    self.interrupt();
                }
            }
            Key::Esc => {
                if !matches!(self.busy, Busy::Idle) {
                    self.interrupt();
                }
            }
            Key::CtrlD => {
                if self.line.is_empty() && matches!(self.busy, Busy::Idle) {
                    self.end(0);
                }
            }
        }
    }

    fn interrupt(&mut self) {
        self.busy = Busy::Idle;
        out("\r\n[interrupted]\r\n");
        self.hook(Event::Interrupt, json!({}));
        self.prompt();
        self.next_queued();
    }

    fn end(&mut self, code: i32) -> ! {
        self.hook(Event::End, json!({ "reason": "exit" }));
        out("\r\nbye\r\n");
        exit(code)
    }

    /// What a submitted line does: the script's entry for this turn, else the line read as a command.
    fn plan(&self, index: u32, line: &str) -> Turn {
        if let Some(s) = self.script.get(index as usize) {
            return Turn {
                ask: s["ask"].as_bool().unwrap_or(false),
                run: s["run"].as_str().map(String::from),
                sleep_ms: s["sleepMs"].as_u64().unwrap_or(0),
                reply: s["reply"].as_str().map(String::from),
                exit: s["exit"].as_i64().map(|c| c as i32),
            };
        }
        let (word, rest) = line.trim().split_once(' ').unwrap_or((line.trim(), ""));
        match word {
            "ask" => Turn { ask: true, ..Turn::default() },
            "run" => Turn { run: Some(rest.to_string()), ..Turn::default() },
            "sleep" => Turn { sleep_ms: rest.trim().parse().unwrap_or(1000), ..Turn::default() },
            "reply" => Turn { reply: Some(rest.to_string()), ..Turn::default() },
            _ => Turn { reply: Some(format!("echo: {line}")), ..Turn::default() },
        }
    }

    fn submit(&mut self, line: String) {
        let trimmed = line.trim();
        // Two commands that are not turns: one hook alone, and leaving.
        if self.script.get(self.run_turns as usize).is_none() {
            if let Some(rest) = trimmed.strip_prefix("hook ") {
                let (event, extra) = rest.split_once(' ').unwrap_or((rest, "{}"));
                let extra: Value = serde_json::from_str(extra).unwrap_or_else(|_| json!({}));
                self.hook_named(event.trim(), extra, None);
                self.prompt();
                return;
            }
            if trimmed == "exit" || trimmed.starts_with("exit ") {
                let code = trimmed[4..].trim().parse().unwrap_or(0);
                self.end(code);
            }
        }
        let turn = self.plan(self.run_turns, &line);
        self.run_turns += 1;
        if self.run_turns > self.a.max_turns {
            self.cap("turns");
        }
        if let Err(e) = self.session.add_turn(&line) {
            eprintln!("{e}");
        }
        if let Some(source) = self.start_pending.take() {
            self.hook(Event::Start, json!({ "source": source }));
        }
        self.hook(Event::Submit, json!({ "prompt": line }));
        if turn.ask {
            self.hook(
                Event::PreTool,
                json!({"tool_name": "Bash", "tool_input": {"command": turn.run.clone().unwrap_or_default()}}),
            );
            self.hook(
                Event::Permission,
                json!({"tool_name": "Bash", "tool_input": {"command": turn.run.clone().unwrap_or_default()}}),
            );
            out("Allow? [y/n] ");
            self.busy = Busy::Asking { turn };
            return;
        }
        if turn.run.is_some() {
            self.hook(
                Event::PreTool,
                json!({"tool_name": "Bash", "tool_input": {"command": turn.run.clone().unwrap_or_default()}}),
            );
        }
        self.tool(turn);
    }

    /// Runs the turn's tool (allowed; an ask with no command allows a tool that does nothing), then sleeps or
    /// finishes.
    fn tool(&mut self, mut turn: Turn) {
        if let Some(cmd) = turn.run.clone() {
            let ran = hooks::run(
                &hooks::Cmd::Shell { command: cmd.clone(), timeout: Some(30.0), matcher: None },
                b"",
                self.a.strip.tools,
            );
            let text = format!("{}{}", ran.stdout, ran.stderr);
            out(&text.replace('\n', "\r\n"));
            self.log("tools.log", &json!({"run": cmd, "code": ran.code, "out": text}).to_string(), true);
            if turn.reply.is_none() {
                turn.reply = Some(format!("ran: exit {}", ran.code.map_or("none".into(), |c| c.to_string())));
            }
        }
        if turn.run.is_some() || turn.ask {
            let cmd = turn.run.clone().unwrap_or_default();
            self.hook(Event::PostTool, json!({"tool_name": "Bash", "tool_input": {"command": cmd}}));
        }
        if turn.sleep_ms > 0 {
            let until = Instant::now() + Duration::from_millis(turn.sleep_ms);
            turn.sleep_ms = 0;
            self.busy = Busy::Sleeping { until, turn };
            return;
        }
        self.finish(turn);
    }

    fn finish(&mut self, turn: Turn) {
        self.busy = Busy::Idle;
        let reply = turn.reply.unwrap_or_else(|| "done".into());
        out(&format!("{}\r\n", reply.replace('\n', "\r\n")));
        self.hook(Event::Stop, json!({"last_assistant_message": reply, "stop_hook_active": false}));
        if let Some(code) = turn.exit {
            self.end(code);
        }
        self.prompt();
        self.next_queued();
    }

    fn next_queued(&mut self) {
        if matches!(self.busy, Busy::Idle) && !self.queued.is_empty() {
            let line = self.queued.remove(0);
            self.submit(line);
        }
    }
}

/// Each entry at a home's top: a link (and where it points), or a file (its text, when short), or a folder.
fn home_listing(home: &Path) -> Value {
    let mut out = Map::new();
    let Ok(rd) = fs::read_dir(home) else { return json!({ "missing": home.display().to_string() }) };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let p = e.path();
        let v = match fs::symlink_metadata(&p) {
            Ok(m) if m.file_type().is_symlink() => {
                json!({"link": fs::read_link(&p).map(|t| t.display().to_string()).unwrap_or_default()})
            }
            Ok(m) if m.is_dir() => json!({"dir": true}),
            Ok(m) if m.len() <= 64 * 1024 => json!({"text": fs::read_to_string(&p).unwrap_or_default()}),
            Ok(m) => json!({"size": m.len()}),
            Err(e) => json!({"error": e.to_string()}),
        };
        out.insert(name, v);
    }
    Value::Object(out)
}

fn exit(code: i32) -> ! {
    out("\x1b[?2004l");
    term::restore();
    std::process::exit(code)
}
