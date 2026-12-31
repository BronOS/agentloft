//! Installing a coding agent from the app (ADR 0082): the maker's own command, a fixed text of this module's chosen by
//! the agent's id, runs in an ordinary tab. How it went is not read from the installer (its pipe ends well with no
//! internet and without curl): an agent is installed when its program is found and answers `--version`, and else the
//! daemon looks for the reason itself. The agent then takes the tab's place. One installer at a time on a computer; the
//! others wait, and a failed one holds them until the person says what next. Everything here is memory: an install does
//! not outlive its daemon.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::Duration;

use agentloft_protocol::{
    AgentAdvice, AgentId, AgentInfo, AgentInstall, AgentInstaller, AgentNote, InstallState, InstallTrouble, MoveTo,
    PluginId, ProjectId, TerminalId,
};

use crate::access::{AgentOrigin, Identity};
use crate::agents::{detect, start};
use crate::plugins::procs::env::{OWN_BIN, entries, which};
use crate::ports::{AgentRow, At, Launch, NewTerminal};
use crate::router::HandlerError;
use crate::state::State;
use crate::terminal::queries::Colours;

mod reason;

/// An agent agentloft can install: all of it fixed here, so nothing a client, a plugin, a page or an agent says is ever
/// a part of what runs.
#[derive(Debug, PartialEq, Eq)]
pub struct Known {
    pub id: &'static str,
    /// As its bundled adapter's manifest names it.
    pub label: &'static str,
    /// The program, in [`OWN_BIN`] once it is installed.
    pub program: &'static str,
    pub by: &'static str,
    pub account: &'static str,
    /// The maker's command.
    line: &'static str,
    /// Where the installer comes from: asked, when the program is not there, whether this computer reaches it.
    url: &'static str,
    /// The bundled adapter that opens it. No other plugin's agent is installed here or takes the tab, whatever its id.
    pub plugin: &'static str,
    /// The file its sign-in is kept in, from the home folder, where the adapter gives each terminal a home of its own: the
    /// link to it is made before the file is there, or a first sign-in would stay in that home and go with the tab.
    pub sign_in_file: Option<&'static str>,
    /// On Linux, a program of the system's it works better with, and the package it is in.
    wants: Option<(&'static str, &'static str)>,
}

const KNOWN: [Known; 2] = [
    Known {
        id: "claude",
        label: "Claude Code",
        program: "claude",
        by: "Anthropic",
        account: "You sign in with your Claude account.",
        line: "curl -fsSL https://claude.ai/install.sh | bash",
        url: "https://claude.ai/install.sh",
        plugin: "agentloft.claude",
        sign_in_file: None,
        wants: None,
    },
    Known {
        id: "codex",
        label: "Codex",
        program: "codex",
        by: "OpenAI",
        account: "You sign in with your ChatGPT account.",
        line: "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
        url: "https://chatgpt.com/codex/install.sh",
        plugin: "agentloft.codex",
        sign_in_file: Some(".codex/auth.json"),
        wants: Some(("bwrap", "bubblewrap")),
    },
];

/// The agent `id`, if agentloft can install it.
pub fn known(id: &AgentId) -> Option<&'static Known> {
    KNOWN.iter().find(|k| k.id == id.0)
}

/// The agent the bundled adapter `plugin` opens, if agentloft can install it.
pub fn of_plugin(plugin: &PluginId) -> Option<&'static Known> {
    KNOWN.iter().find(|k| k.plugin == plugin.0)
}

/// A test daemon's installer in place of the makers': no test reaches a real one (`--plugin-test`, refused in a release).
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StandIn {
    /// Run as `<program> <agent id>` (absolute).
    pub program: PathBuf,
    /// The address asked in place of the maker's.
    pub url: String,
    /// How often a program that was not found is looked for again, and how long "installed" is shown.
    #[serde(default)]
    pub pause_ms: Option<u32>,
}

/// How often a program that was not found is looked for again while its tab is open.
const LOOK_AGAIN: Duration = Duration::from_secs(10);
/// How long the tab says "installed" before the agent takes it, at least: long enough to be read.
const SHOWN: Duration = Duration::from_millis(1500);
/// How long the program may take to answer `--version`: its first start, on a small server.
const VERSION_WAIT: Duration = Duration::from_secs(30);

impl Known {
    /// The command that runs, and that the person reads before.
    fn line(&self, stand_in: Option<&StandIn>) -> String {
        match stand_in {
            Some(s) => format!("{} {}", crate::shell_line::quoted(&s.program.to_string_lossy()), self.id),
            None => self.line.to_string(),
        }
    }

    fn url<'a>(&self, stand_in: Option<&'a StandIn>) -> &'a str {
        stand_in.map_or(self.url, |s| s.url.as_str())
    }

    /// The site's name: "claude.ai".
    fn from(&self) -> &'static str {
        self.url.trim_start_matches("https://").split('/').next().unwrap_or(self.url)
    }
}

/// The program and arguments that run `line` in `shell`: the line shown first, as a person would have typed it, then run
/// by their login shell, with their proxies and settings. A shell that may not read a POSIX pipe gets `sh` in its place.
fn argv(shell: &str, line: &str) -> Vec<String> {
    let name = shell.rsplit('/').next().unwrap_or(shell);
    let shell = if matches!(name, "sh" | "bash" | "zsh" | "dash" | "ksh" | "fish") { shell } else { "/bin/sh" };
    let show = r#"printf '\033[2m$ %s\033[0m\n' "$1"; exec "$0" -l -i -c "$1""#;
    ["/bin/sh", "-c", show, shell, line].map(String::from).to_vec()
}

/// One agent the person asked for.
#[derive(Debug, Clone)]
struct Job {
    known: &'static Known,
    project: ProjectId,
    by: Identity,
    size: (u16, u16),
    colours: Colours,
    state: InstallState,
    /// The tab its installer runs in, and which run of it.
    tab: Option<(TerminalId, u32)>,
    trouble: Option<InstallTrouble>,
    help: Option<String>,
}

/// What a look at the disk said of an agent; nothing of it runs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Seen {
    found: bool,
    path_line: Option<String>,
    advice: Option<AgentAdvice>,
}

#[derive(Default)]
struct Inner {
    jobs: Vec<Job>,
    seen: HashMap<&'static str, Seen>,
    not_now: Option<bool>,
}

/// The installs of this computer, and what is on it.
pub struct Installs {
    inner: Mutex<Inner>,
    /// One change of the jobs at a time, with the tabs it opens and closes. Taken before any other lock.
    turn: tokio::sync::Mutex<()>,
    /// Ticks with every change of the jobs.
    changes: tokio::sync::watch::Sender<u64>,
}

impl Default for Installs {
    fn default() -> Installs {
        Installs { inner: Mutex::default(), turn: Default::default(), changes: tokio::sync::watch::channel(0).0 }
    }
}

impl Installs {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn ticked(&self) {
        self.changes.send_modify(|n| *n += 1);
    }

    /// Adds to `info` what agentloft knows of installing it; nothing for another plugin's agent, whatever its id.
    pub(super) fn tell(&self, info: &mut AgentInfo, stand_in: Option<&StandIn>) {
        let Some(k) = known(&info.id).filter(|k| k.plugin == info.plugin.0) else { return };
        info.installer = Some(AgentInstaller {
            by: k.by.into(),
            account: k.account.into(),
            command: k.line(stand_in),
            program: k.program.into(),
            to: format!("~/{OWN_BIN}/{}", k.program),
        });
        let inner = self.lock();
        if let Some(seen) = inner.seen.get(k.id) {
            info.found = Some(seen.found);
            info.path_line = seen.path_line.clone();
            info.advice = seen.advice.clone();
        }
        info.installing = inner.jobs.iter().find(|j| j.known == k).map(|j| AgentInstall {
            state: j.state,
            terminal: j.tab.map(|(t, _)| t),
            trouble: j.trouble,
            from: k.from().into(),
            help: j.help.clone(),
        });
    }

    /// Whether `known`'s job runs in run `run` of tab `id` still.
    fn is_at(&self, known: &'static Known, id: TerminalId, run: u32) -> bool {
        self.lock().jobs.iter().any(|j| j.known == known && j.tab == Some((id, run)))
    }

    /// Changes `known`'s job, if it is there.
    fn change(&self, known: &'static Known, f: impl FnOnce(&mut Job)) {
        if let Some(j) = self.lock().jobs.iter_mut().find(|j| j.known == known) {
            f(j);
        }
        self.ticked();
    }

    /// Its tab is closed: the job goes, and with an installer the person stopped or gave up, those that waited for it.
    fn dropped(&self, known: &'static Known) {
        let mut inner = self.lock();
        let Some(at) = inner.jobs.iter().position(|j| j.known == known) else { return };
        let gone = inner.jobs.remove(at);
        if gone.state != InstallState::Installed {
            inner.jobs.retain(|j| j.state != InstallState::Next);
        }
        drop(inner);
        self.ticked();
    }
}

/// Whether the person put the question off on this computer.
pub fn not_now(state: &State) -> bool {
    *state.installs.lock().not_now.get_or_insert_with(|| state.records.not_now())
}

/// "Not now", or an install, which takes it back.
pub fn set_not_now(state: &State, on: bool) -> Result<(), HandlerError> {
    if not_now(state) != on {
        state.records.set_not_now(on)?;
        state.installs.lock().not_now = Some(on);
    }
    Ok(())
}

/// What the person's window asked for.
pub struct Ask {
    pub project: ProjectId,
    pub agents: Vec<AgentId>,
    pub by: Identity,
    pub size: (u16, u16),
    pub colours: Colours,
}

/// Installs `ask.agents`, one after the other: the first at once unless another's installer runs. One that failed is tried
/// again in its own tab; asking for others alone gives it up. One that is installed and waits for its plugin opens.
/// Answers the tab of the one of them that runs now.
pub async fn install(state: &Arc<State>, ask: Ask) -> Result<Option<TerminalId>, HandlerError> {
    let mut asked: Vec<&'static Known> = Vec::new();
    for id in &ask.agents {
        let k =
            known(id).ok_or_else(|| HandlerError::bad_params(format!("agentloft has no installer for {}", id.0)))?;
        if !asked.contains(&k) {
            asked.push(k);
        }
    }
    if asked.is_empty() {
        return Err(HandlerError::bad_params("name an agent to install"));
    }
    let _turn = state.installs.turn.lock().await;
    look(state).await;
    let mut given_up = None;
    let mut opens = Vec::new();
    {
        let mut inner = state.installs.lock();
        let here = |inner: &Inner, k: &Known| inner.seen.get(k.id).is_some_and(|s| s.found);
        let new = |inner: &Inner, k: &'static Known| !inner.jobs.iter().any(|j| j.known == k);
        if asked.iter().all(|k| new(&inner, k) && here(&inner, k)) {
            return Err(HandlerError::failed(format!("{} is on this computer already", asked[0].label)));
        }
        if let Some(at) = inner.jobs.iter().position(|j| j.state == InstallState::Failed) {
            match asked.contains(&inner.jobs[at].known) {
                // In its own tab again, before those that waited for it.
                true => {
                    let mut again = inner.jobs.remove(at);
                    again.state = InstallState::Next;
                    inner.jobs.insert(0, again);
                }
                false => given_up = inner.jobs.remove(at).tab.map(|(t, _)| t),
            }
        }
        for k in &asked {
            if let Some(j) = inner.jobs.iter().find(|j| j.known == *k) {
                if let (InstallState::Installed, Some((id, run))) = (j.state, j.tab) {
                    opens.push((*k, id, run));
                }
            } else if !here(&inner, k) {
                inner.jobs.push(Job {
                    known: k,
                    project: ask.project.clone(),
                    by: ask.by.clone(),
                    size: ask.size,
                    colours: ask.colours,
                    state: InstallState::Next,
                    tab: None,
                    trouble: None,
                    help: None,
                });
            }
        }
    }
    if let Some(tab) = given_up {
        let _ = state.close(tab);
    }
    for (k, id, run) in opens {
        take_place(state, k, id, run).await;
    }
    let started = start_next(state);
    // Kept or not, the person's answer is the install itself.
    let _ = set_not_now(state, false);
    detect::changed(state);
    started?;
    let inner = state.installs.lock();
    let running = inner.jobs.iter().find(|j| j.state == InstallState::Running && asked.contains(&j.known));
    Ok(running.and_then(|j| j.tab).map(|(id, _)| id))
}

/// Starts the first one that waits, unless one runs or a failed one holds the others. Under the turn.
fn start_next(state: &Arc<State>) -> Result<(), HandlerError> {
    let job = {
        let mut inner = state.installs.lock();
        if inner.jobs.iter().any(|j| matches!(j.state, InstallState::Running | InstallState::Failed)) {
            return Ok(());
        }
        let Some(job) = inner.jobs.iter_mut().find(|j| j.state == InstallState::Next) else { return Ok(()) };
        (job.state, job.trouble, job.help) = (InstallState::Running, None, None);
        job.clone()
    };
    let known = job.known;
    match run(state, &job) {
        Ok(tab) => {
            state.installs.change(known, |j| j.tab = Some(tab));
            tokio::spawn(watch(Arc::downgrade(state), known, tab));
            Ok(())
        }
        Err(e) => {
            // It never ran: nothing of it stays, nor what waited for it.
            state.installs.dropped(known);
            Err(e)
        }
    }
}

/// Runs the installer: again in its tab, else in a new one, last in the main area.
fn run(state: &Arc<State>, job: &Job) -> Result<(TerminalId, u32), HandlerError> {
    if let Some((id, _)) = job.tab {
        return Ok((id, state.restart(id, Some(job.colours))?));
    }
    let line = job.known.line(state.plugins.knobs.installer.as_ref());
    let new = NewTerminal {
        project: job.project.clone(),
        launch: Launch::Command { argv: argv(&state.login_shell(), &line) },
        title: None,
        frame_title: None,
        by: job.by.clone(),
        at: At::Main(MoveTo::Tab { before: None }),
        entry: None,
        agent: None,
        cwd: None,
        file: None,
        install: Some(AgentId(job.known.id.into())),
    };
    Ok((state.open_new(new, job.size, job.colours)?, 1))
}

/// Follows run `run` of tab `id` until its installer has ended and the person has what comes of it, or the tab is gone.
async fn watch(state: Weak<State>, known: &'static Known, (id, run): (TerminalId, u32)) {
    let Some(s) = state.upgrade() else { return };
    let Some(live) = s.terminal(id).filter(|l| l.run == run) else { return };
    let (mut exit, mut layouts, mut changes) =
        (live.terminal.on_exit(), s.model.layout_changes(), s.installs.changes.subscribe());
    let code = match exit.wait_for(Option::is_some).await {
        Ok(code) => code.flatten(),
        Err(_) => None,
    };
    let pause = s.plugins.knobs.installer.as_ref().and_then(|i| i.pause_ms).map(|ms| Duration::from_millis(ms.into()));
    drop((live, s));
    let gone = |s: &State| {
        let there = !s.is_leaving(id) && s.model.terminal_records().iter().any(|r| r.id == id);
        if !there && s.installs.is_at(known, id, run) {
            s.installs.dropped(known);
            detect::changed(s);
        }
        !there
    };
    let mut verdict = None;
    let mut looks = true;
    loop {
        {
            let Some(s) = state.upgrade() else { return };
            if gone(&s) || !s.installs.is_at(known, id, run) {
                return;
            }
            if std::mem::take(&mut looks)
                && let Some(path) = find(&s, known).await
            {
                let _turn = s.installs.turn.lock().await;
                if gone(&s) || !s.installs.is_at(known, id, run) {
                    return;
                }
                match reason::answers(&path, s.program_env()).await {
                    Ok(()) => {
                        s.installs
                            .change(known, |j| (j.state, j.trouble, j.help) = (InstallState::Installed, None, None));
                        look(&s).await;
                        detect::changed(&s);
                        let opened = take_place(&s, known, id, run).await;
                        if let Err(e) = start_next(&s) {
                            eprintln!("agents: the next installer did not start: {}", e.0.message);
                        }
                        detect::changed(&s);
                        if opened {
                            return;
                        }
                        // It waits for its plugin: nothing more to look for.
                        verdict = Some(InstallTrouble::Other);
                    }
                    Err(trouble) => {
                        verdict = Some(trouble);
                        failed(&s, known, trouble, None);
                    }
                }
            } else if verdict.is_none() {
                let stand_in = s.plugins.knobs.installer.clone();
                let facts = reason::Facts::gather(&s, code, known.url(stand_in.as_ref())).await;
                let trouble = facts.trouble();
                let help = match trouble {
                    InstallTrouble::NoCurl => reason::package_command(&s, "curl").await,
                    _ => None,
                };
                if gone(&s) || !s.installs.is_at(known, id, run) {
                    return;
                }
                verdict = Some(trouble);
                failed(&s, known, trouble, help);
            }
        }
        tokio::select! {
            r = layouts.changed() => if r.is_err() { return },
            r = changes.changed() => if r.is_err() { return },
            _ = tokio::time::sleep(pause.unwrap_or(LOOK_AGAIN)), if verdict == Some(InstallTrouble::NotFound) => looks = true,
        }
    }
}

fn failed(state: &State, known: &'static Known, trouble: InstallTrouble, help: Option<String>) {
    state.installs.change(known, |j| (j.state, j.trouble, j.help) = (InstallState::Failed, Some(trouble), help));
    detect::changed(state);
}

/// Where `known`'s program is now, the person's shell asked for its PATH again.
async fn find(state: &State, known: &Known) -> Option<PathBuf> {
    let base = state.plugins.work.base_env_again().await;
    which(known.program, &entries(&base.path, &[]), &[])
}

/// The agent takes its installer's tab: the same terminal, its record the agent's from now on, then the agent's first run in
/// place of the installer's. `false` while its bundled plugin is not on in the project: the tab waits, and says so. A start
/// that fails leaves the agent's tab as any other's, with why and Run again.
async fn take_place(state: &Arc<State>, known: &'static Known, id: TerminalId, run: u32) -> bool {
    let agent = AgentId(known.id.into());
    let Some(record) = state.model.terminal_records().into_iter().find(|r| r.id == id) else { return true };
    let adapter = match start::adapter_for(state, &agent, &record.project) {
        Ok(adapter) if adapter.id().0 == known.plugin => adapter,
        _ => return false,
    };
    let pause = state.plugins.knobs.installer.as_ref().and_then(|i| i.pause_ms);
    let shown = tokio::time::sleep(pause.map_or(SHOWN, |ms| Duration::from_millis(ms.into())));
    tokio::join!(detect::refresh(state, adapter.id()), shown);
    let Some(old) = state.terminal(id).filter(|l| l.run == run && !l.is_closing()) else { return true };
    let Some(dir) = state.dir_of(&record).filter(|d| d.is_dir()) else { return true };
    let row = AgentRow {
        adapter: Some(adapter.id().clone()),
        agent: agent.clone(),
        model: None,
        effort: None,
        origin: AgentOrigin::Owner,
        isolated: false,
        session: None,
        run,
        leader: None,
        label: None,
        mark: None,
        name: None,
        typed: false,
        mode: None,
    };
    let launch = Launch::Agent { agent, model: None, effort: None };
    if let Err(e) = state.records.become_agent(id, launch, known.label, row.clone()) {
        eprintln!("agents: terminal {}: its installer's tab did not become {}'s: {e:?}", id.0, known.label);
        return false;
    }
    {
        let mut inner = state.installs.lock();
        inner.jobs.retain(|j| j.known != known);
    }
    state.installs.ticked();
    let size = (old.terminal.size(), old.terminal.colours());
    let next = run.wrapping_add(1).max(1);
    match start::start_run(state, &adapter, id, &record.project, &dir, row, None, size, next, None).await {
        Ok(()) => {
            old.close();
            old.drop_viewers();
        }
        Err(refused) => {
            eprintln!("agents: terminal {}: {} did not start: {}", id.0, known.label, refused.words());
            state.resumes.failed(id, AgentNote::StartFailed);
        }
    }
    state.records.changed(id);
    true
}

/// Looks which agents are on this computer: a look at the PATH's folders and `~/.local/bin`, nothing run. What it finds goes
/// into the list; an adapter whose own check says otherwise is asked again.
pub async fn look(state: &State) {
    let base = state.plugins.work.base_env().await;
    let shell = state.login_shell();
    let seen: HashMap<&'static str, Seen> = tokio::task::spawn_blocking(move || {
        let (ours, theirs) = (entries(&base.path, &[]), entries(&base.shell_path, &[]));
        let see = |k: &'static Known| {
            let found = which(k.program, &ours, &[]).is_some();
            let path_line = (found && which(k.program, &theirs, &[]).is_none()).then(|| path_line(&shell));
            let missing = |program| cfg!(target_os = "linux") && which(program, &theirs, &[]).is_none();
            let advice = k.wants.filter(|(program, _)| found && missing(program)).and_then(|(_, package)| {
                Some(AgentAdvice { package: package.into(), command: reason::package_line(&theirs, package)? })
            });
            (k.id, Seen { found, path_line, advice })
        };
        KNOWN.iter().map(see).collect()
    })
    .await
    .unwrap_or_default();
    for k in &KNOWN {
        let plugin = PluginId(k.plugin.into());
        let on = start::adapter_of(state, &plugin).is_some_and(|a| !a.record.on.is_empty());
        let said = state.records.detected(&plugin).map(|(d, _)| d.installed);
        if on && said.is_some() && said != seen.get(k.id).map(|s| s.found) {
            detect::ask(state, &plugin);
        }
    }
    let mut inner = state.installs.lock();
    let changed = inner.seen != seen;
    inner.seen = seen;
    drop(inner);
    if changed {
        detect::changed(state);
    }
}

/// The line that puts `~/.local/bin` on the PATH of the person's own shell, for terminals outside agentloft.
fn path_line(shell: &str) -> String {
    let file = match shell.rsplit('/').next() {
        Some("fish") => return "fish_add_path ~/.local/bin".into(),
        Some("bash") => "~/.bashrc",
        Some("zsh") => "~/.zshrc",
        _ => "~/.profile",
    };
    format!(r#"echo 'export PATH="$HOME/.local/bin:$PATH"' >> {file}"#)
}

/// The link a home needs before its file is there ([`Known::sign_in_file`]): the file's folder is made, the person's alone.
pub fn sign_in_link(plugin: &PluginId, path: &str, home: &Path) -> Option<PathBuf> {
    let file = of_plugin(plugin)?.sign_in_file.filter(|f| *f == path.trim_start_matches("~/"))?;
    let target = home.join(file);
    let folder = target.parent()?;
    if !folder.is_dir() {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(folder).ok()?;
    }
    Some(target)
}

#[cfg(test)]
mod tests;
