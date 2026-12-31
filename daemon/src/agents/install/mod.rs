//! Installing a coding agent from the app (ADR 0082): the maker's own command, a fixed text of this module's chosen by
//! the agent's id, runs in an ordinary tab. How it went is not read from the installer (its pipe ends well with no
//! internet and without curl): an agent is installed when its program is found and answers `--version`, and else the
//! daemon looks for the reason itself. The agent then takes the tab's place. One installer at a time on a computer; the
//! others wait, and a failed one holds them until the person says what next. The jobs are memory: an install does not
//! outlive its daemon.
//!
//! One task follows all of them ([`tend`]): whatever happens (an exit, a closed tab, a plugin that comes on) only wakes it,
//! and it looks anew at how things are. So a job ends in one place ([`Inner::end`]), whatever ended it and whenever.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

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
    /// How long an installer runs before the person is told that it takes long.
    #[serde(default)]
    pub slow_ms: Option<u32>,
}

/// How often a program that was not found is looked for again while its tab is open.
const LOOK_AGAIN: Duration = Duration::from_secs(10);
/// How long the tab says "installed" before the agent takes it, at least: long enough to be read.
const SHOWN: Duration = Duration::from_millis(1500);
/// How long an installer runs before the person is told that it takes long. It is never ended for that.
const SLOW: Duration = Duration::from_secs(600);
/// How long the next installer waits for one whose tab was closed, before the person is told so: far longer than the kill
/// that ends a program takes.
const STOP_WAIT: Duration = Duration::from_secs(5);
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
    /// Its own number: a later install of the same agent is another job.
    nr: u64,
    known: &'static Known,
    project: ProjectId,
    by: Identity,
    size: (u16, u16),
    colours: Colours,
    state: InstallState,
    /// The tab its installer runs in, and which run of it.
    tab: Option<(TerminalId, u32)>,
    /// How that run ended, once it has.
    exit: Option<Exit>,
    /// Since when its installer runs.
    since: Option<Instant>,
    slow: bool,
    trouble: Option<InstallTrouble>,
    help: Option<String>,
}

/// Why a job is over.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    /// Its agent has the tab.
    Opened,
    /// Its tab is gone.
    Closed,
    /// The person takes others in its place.
    Instead,
    /// Its installer did not start.
    NotStarted,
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
    /// How many jobs there have been.
    count: u64,
    /// The installers whose tabs were closed, until they are known to have stopped.
    stopping: Vec<(&'static Known, Exit)>,
    seen: HashMap<&'static str, Seen>,
    not_now: Option<bool>,
    /// [`tend`] runs.
    tended: bool,
}

impl Inner {
    /// The one end of `job`, and of no other: what was begun for it may come to its end after a new one took its place. Those
    /// that waited have their turn, unless the person closed the tab before its agent was there, which gives them up with it,
    /// or nothing starts here.
    fn end(&mut self, job: &Job, why: End) {
        let Some(at) = self.jobs.iter().position(|j| (j.nr, j.tab) == (job.nr, job.tab)) else { return };
        let gone = self.jobs.remove(at);
        if let Some(exit) = gone.exit.filter(|e| e.borrow().is_none()) {
            self.stopping.push((gone.known, exit));
        }
        if why == End::NotStarted || (why == End::Closed && gone.state != InstallState::Installed) {
            self.jobs.retain(|j| j.state != InstallState::Next);
        }
    }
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

    /// Something an install may wait for has changed.
    pub(super) fn ticked(&self) {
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
            slow: j.slow,
            help: j.help.clone(),
        });
    }

    /// Whether an install of the agent that `plugin` opens is under way.
    pub(super) fn has(&self, plugin: &PluginId) -> bool {
        self.lock().jobs.iter().any(|j| j.known.plugin == plugin.0)
    }

    /// Changes `job`, if it is there still.
    fn change(&self, job: &Job, f: impl FnOnce(&mut Job)) {
        if let Some(j) = self.lock().jobs.iter_mut().find(|j| (j.nr, j.tab) == (job.nr, job.tab)) {
            f(j);
        }
        self.ticked();
    }

    fn end(&self, job: &Job, why: End) {
        self.lock().end(job, why);
        self.ticked();
    }

    /// Waits until every installer whose tab was closed has stopped: two that write to the same places never run at once.
    /// Under the turn.
    async fn stopped(&self, wait: Duration) -> Result<(), HandlerError> {
        let stopping = self.lock().stopping.clone();
        let deadline = tokio::time::Instant::now() + wait;
        for (known, mut exit) in stopping {
            if tokio::time::timeout_at(deadline, exit.wait_for(Option::is_some)).await.is_err() {
                let why = format!("the installer of {} is still being stopped: try again in a moment", known.label);
                return Err(HandlerError::failed(why));
            }
        }
        self.lock().stopping.clear();
        Ok(())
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

/// The installer that runs in place of the makers'. A test daemon that was given none installs nothing.
fn stand_in(knobs: &crate::plugins::knobs::Knobs) -> Result<Option<&StandIn>, HandlerError> {
    match &knobs.installer {
        None if knobs.given => Err(HandlerError::failed("a test daemon runs no maker's installer")),
        given => Ok(given.as_ref()),
    }
}

/// Installs `ask.agents`, one after the other: the first at once unless another's installer runs. One that failed is tried
/// again in its own tab; asking for others alone gives it up. One that is installed opens as soon as its plugin is on.
/// Answers the tab of the one of them that runs now, and that tab's project.
pub async fn install(state: &Arc<State>, ask: Ask) -> Result<Option<(TerminalId, ProjectId)>, HandlerError> {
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
    stand_in(&state.plugins.knobs)?;
    // On its own: a window that goes meanwhile leaves nothing half done.
    let state = state.clone();
    let done = tokio::spawn(async move { install_now(&state, ask, asked).await });
    done.await.unwrap_or_else(|e| Err(HandlerError::failed(format!("the install: {e}"))))
}

async fn install_now(
    state: &Arc<State>,
    ask: Ask,
    asked: Vec<&'static Known>,
) -> Result<Option<(TerminalId, ProjectId)>, HandlerError> {
    let _turn = state.installs.turn.lock().await;
    look(state).await;
    end_closed(state);
    state.installs.stopped(STOP_WAIT).await?;
    let mut given_up = None;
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
                false => {
                    let failed = inner.jobs[at].clone();
                    given_up = failed.tab.map(|(t, _)| t);
                    inner.end(&failed, End::Instead);
                }
            }
        }
        for k in &asked {
            if new(&inner, k) && !here(&inner, k) {
                inner.count += 1;
                let nr = inner.count;
                inner.jobs.push(Job {
                    nr,
                    known: k,
                    project: ask.project.clone(),
                    by: ask.by.clone(),
                    size: ask.size,
                    colours: ask.colours,
                    state: InstallState::Next,
                    tab: None,
                    exit: None,
                    since: None,
                    slow: false,
                    trouble: None,
                    help: None,
                });
            }
        }
    }
    if let Some(tab) = given_up {
        let _ = state.close(tab);
    }
    let started = start_next(state);
    tend(state);
    // Kept or not, the person's answer is the install itself.
    let _ = set_not_now(state, false);
    detect::changed(state);
    started?;
    let inner = state.installs.lock();
    let running = inner.jobs.iter().find(|j| j.state == InstallState::Running && asked.contains(&j.known));
    Ok(running.and_then(|j| Some((j.tab?.0, j.project.clone()))))
}

/// Starts the first one that waits, unless one runs, a failed one holds the others or an installed one is about to open.
/// Under the turn.
fn start_next(state: &Arc<State>) -> Result<(), HandlerError> {
    let job = {
        let mut inner = state.installs.lock();
        let holds = |j: &Job| match j.state {
            InstallState::Running | InstallState::Failed => true,
            InstallState::Installed => adapter_on(state, j).is_some(),
            InstallState::Next => false,
        };
        if inner.jobs.iter().any(holds) {
            return Ok(());
        }
        let Some(job) = inner.jobs.iter_mut().find(|j| j.state == InstallState::Next) else { return Ok(()) };
        (job.state, job.trouble, job.help) = (InstallState::Running, None, None);
        (job.since, job.slow) = (Some(Instant::now()), false);
        job.clone()
    };
    match run(state, &job) {
        Ok(tab) => {
            let exit = state.terminal(tab.0).filter(|l| l.run == tab.1).map(|l| l.terminal.on_exit());
            state.installs.change(&job, |j| (j.tab, j.exit) = (Some(tab), exit));
            Ok(())
        }
        Err(e) => {
            state.installs.end(&job, End::NotStarted);
            Err(e)
        }
    }
}

/// The adapter that opens the agent of `job`, if it is on in the job's project: the bundled one, no other.
fn adapter_on(state: &State, job: &Job) -> Option<start::Adapter> {
    start::adapter_for(state, &AgentId(job.known.id.into()), &job.project).ok().filter(|a| a.id().0 == job.known.plugin)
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

/// Ends the jobs whose tabs are gone, and says whether one did. Under the turn.
fn end_closed(state: &State) -> bool {
    let tabs = state.model.terminal_records();
    let open = |id: TerminalId| !state.is_leaving(id) && tabs.iter().any(|r| r.id == id);
    let mut inner = state.installs.lock();
    let closed: Vec<_> = inner.jobs.iter().filter(|j| j.tab.is_some_and(|(id, _)| !open(id))).cloned().collect();
    closed.iter().for_each(|j| inner.end(j, End::Closed));
    !closed.is_empty()
}

/// Follows the jobs until there is none, if nothing does yet.
fn tend(state: &Arc<State>) {
    if std::mem::replace(&mut state.installs.lock().tended, true) {
        return;
    }
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        // When a program that was not found was last looked for.
        let mut looked = Instant::now();
        let mut told = None;
        loop {
            let Some(s) = state.upgrade() else { return };
            // Listened to before the look, so nothing that changes after it is missed.
            let (mut layouts, mut changes) = (s.model.layout_changes(), s.installs.changes.subscribe());
            let (exit, at_most) = match step(&s, &mut looked, &mut told).await {
                Then::Again => continue,
                Then::Over => return,
                Then::Wait { exit, at_most } => (exit, at_most),
            };
            drop(s);
            let exited = async {
                match exit {
                    Some(mut exit) => drop(exit.wait_for(Option::is_some).await),
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                r = layouts.changed() => if r.is_err() { return },
                r = changes.changed() => if r.is_err() { return },
                () = exited => {}
                () = tokio::time::sleep(at_most) => {}
            }
        }
    });
}

/// What [`tend`] does after a step.
enum Then {
    Again,
    Wait { exit: Option<Exit>, at_most: Duration },
    Over,
}

/// How a program ended, once it has: its code, if no signal ended it.
type Exit = tokio::sync::watch::Receiver<Option<Option<i32>>>;

/// How the jobs stood when the windows last heard of them.
type Told = Vec<(&'static str, InstallState, Option<(TerminalId, u32)>, Option<InstallTrouble>, bool)>;

/// Looks at how the jobs stand and does the one next thing. What takes long is done without the turn, and counts only if
/// its job stands as it did.
async fn step(state: &Arc<State>, looked: &mut Instant, told: &mut Option<Told>) -> Then {
    let knob = state.plugins.knobs.installer.as_ref();
    let ms = |ms: Option<u32>, or: Duration| ms.map_or(or, |ms| Duration::from_millis(ms.into()));
    let (again, slow) = (ms(knob.and_then(|k| k.pause_ms), LOOK_AGAIN), ms(knob.and_then(|k| k.slow_ms), SLOW));
    let jobs = {
        let _turn = state.installs.turn.lock().await;
        let ended = end_closed(state);
        let started = start_next(state);
        if let Err(e) = &started {
            eprintln!("agents: the next installer did not start: {}", e.0.message);
        }
        let jobs = {
            let mut inner = state.installs.lock();
            inner.tended = !inner.jobs.is_empty();
            inner.jobs.clone()
        };
        if ended || started.is_err() {
            look(state).await;
        }
        jobs
    };
    let stands: Told = jobs.iter().map(|j| (j.known.id, j.state, j.tab, j.trouble, j.slow)).collect();
    if told.as_ref() != Some(&stands) {
        *told = Some(stands);
        detect::changed(state);
    }
    if jobs.is_empty() {
        return Then::Over;
    }
    // One that is installed opens before the next one starts.
    for job in jobs.iter().filter(|j| j.state == InstallState::Installed) {
        if let Some(adapter) = adapter_on(state, job)
            && take_place(state, job, &adapter).await
        {
            state.installs.end(job, End::Opened);
            return Then::Again;
        }
    }
    let mut wait = Then::Wait { exit: None, at_most: again };
    for job in &jobs {
        let Some((id, run)) = job.tab else { continue };
        match job.state {
            InstallState::Running => {
                let Some(live) = state.terminal(id).filter(|l| l.run == run) else { continue };
                let exit = live.terminal.on_exit();
                let ended = *exit.borrow();
                if let Some(code) = ended {
                    *looked = Instant::now();
                    let found = verdict(state, job.known, code).await;
                    settle(state, job, found).await;
                    return Then::Again;
                }
                let left = slow.saturating_sub(job.since.map(|s| s.elapsed()).unwrap_or_default());
                if left.is_zero() && !job.slow {
                    state.installs.change(job, |j| j.slow = true);
                    return Then::Again;
                }
                wait = Then::Wait { exit: Some(exit), at_most: if job.slow { LOOK_AGAIN } else { left } };
            }
            InstallState::Failed if job.trouble == Some(InstallTrouble::NotFound) && looked.elapsed() >= again => {
                *looked = Instant::now();
                if let Some(path) = find(state, job.known).await {
                    let found = answers(state, job.known, &path).await;
                    settle(state, job, found).await;
                    return Then::Again;
                }
            }
            _ => {}
        }
    }
    wait
}

/// Why an agent is not there, and a command that helps.
type Trouble = (InstallTrouble, Option<String>);

/// What came of an installer that ended with `code`.
async fn verdict(state: &State, known: &'static Known, code: Option<i32>) -> Result<(), Trouble> {
    if let Some(path) = find(state, known).await {
        return answers(state, known, &path).await;
    }
    let trouble = reason::Facts::gather(state, code, known.url(state.plugins.knobs.installer.as_ref())).await.trouble();
    let help = match trouble {
        InstallTrouble::NoCurl => reason::package_command(state, "curl").await,
        _ => None,
    };
    Err((trouble, help))
}

/// Whether the program at `path` answers. One that does not is as good as none until its file changes, for every daemon
/// after this one too: Install stays offered.
async fn answers(state: &State, known: &'static Known, path: &Path) -> Result<(), Trouble> {
    // Taken first: a file that is replaced meanwhile is not the one that did not answer.
    let asked = stamp(path);
    let said = reason::answers(path, state.install_env()).await;
    let broken = said.is_err().then_some(asked).flatten();
    if state.records.broken(known.id) != broken
        && let Err(e) = state.records.set_broken(known.id, broken.as_deref())
    {
        eprintln!("agents: that {} does not run was not kept: {e:?}", known.program);
    }
    said.map_err(|trouble| (trouble, None))
}

/// Which file `path` is, as it is now.
fn stamp(path: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt as _;
    let meta = std::fs::metadata(path).ok()?;
    Some(format!("{} {} {}.{}", path.display(), meta.len(), meta.mtime(), meta.mtime_nsec()))
}

/// Says what came of `job`'s installer, unless its tab was closed or the person tried again meanwhile.
async fn settle(state: &Arc<State>, job: &Job, found: Result<(), Trouble>) {
    let _turn = state.installs.turn.lock().await;
    look(state).await;
    if end_closed(state)
        || !state.installs.lock().jobs.iter().any(|j| (j.nr, j.tab, j.state) == (job.nr, job.tab, job.state))
    {
        return;
    }
    state.installs.change(job, |j| {
        (j.state, j.trouble, j.help) = match found {
            Ok(()) => (InstallState::Installed, None, None),
            Err((trouble, help)) => (InstallState::Failed, Some(trouble), help),
        };
    });
}

/// Where `known`'s program is now, the person's shell asked for its PATH again.
async fn find(state: &State, known: &Known) -> Option<PathBuf> {
    let base = state.plugins.work.base_env_again().await;
    which(known.program, &entries(&base.agents_path, &[]), &[])
}

/// The agent takes its installer's tab: the same terminal, its record the agent's from now on, then the agent's first run in
/// place of the installer's. `false`: it did not become the agent's (its tab was closed, or the store refused). A start that
/// fails, for want of the project's folder too, leaves the agent's tab as any other's, with why and Run again.
async fn take_place(state: &Arc<State>, job: &Job, adapter: &start::Adapter) -> bool {
    let (known, Some((id, run))) = (job.known, job.tab) else { return false };
    let agent = AgentId(known.id.into());
    let pause = state.plugins.knobs.installer.as_ref().and_then(|i| i.pause_ms);
    let shown = tokio::time::sleep(pause.map_or(SHOWN, |ms| Duration::from_millis(ms.into())));
    tokio::join!(detect::refresh(state, adapter.id()), shown);
    let Some(old) = state.terminal(id).filter(|l| l.run == run && !l.is_closing()) else { return false };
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
    let size = (old.terminal.size(), old.terminal.colours());
    let next = run.wrapping_add(1).max(1);
    let started = match state.model.project(&job.project).map(|p| p.folder).filter(|d| d.is_dir()) {
        Some(dir) => start::start_run(state, adapter, id, &job.project, &dir, row, None, size, next, None).await,
        None => Err(start::Refused::Unavailable("the project's folder is gone".into())),
    };
    match started {
        Ok(()) => {
            old.close();
            old.drop_viewers();
        }
        Err(refused) => {
            eprintln!("agents: terminal {}: {} did not start: {}", id.0, known.label, refused.words());
            // Closed while it started: what the start made after the close goes too.
            match state.model.terminal_records().iter().any(|r| r.id == id) {
                true => state.resumes.failed(id, AgentNote::StartFailed),
                false => state.agents.forget(id),
            }
        }
    }
    state.records.changed(id);
    true
}

/// Looks which agents are on this computer: a look at the PATH's folders and `~/.local/bin`, nothing run. What it finds goes
/// into the list, but for a program that did not answer after its install ([`answers`]); an adapter whose own check says
/// otherwise is asked again.
pub async fn look(state: &State) {
    let base = state.plugins.work.base_env().await;
    let shell = state.login_shell();
    let broken = KNOWN.iter().filter_map(|k| Some((k.id, state.records.broken(k.id)?))).collect::<HashMap<_, _>>();
    let seen: HashMap<&'static str, Seen> = tokio::task::spawn_blocking(move || {
        let (ours, theirs) = (entries(&base.agents_path, &[]), entries(&base.path, &[]));
        let see = |k: &'static Known| {
            let program = which(k.program, &ours, &[]);
            let found = program.is_some_and(|p| broken.get(k.id).is_none_or(|b| stamp(&p).as_ref() != Some(b)));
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
