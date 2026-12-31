//! Starting an agent's tab and starting it again. Core decides who may start what (the origin, isolation, the
//! folder's trust for a guest's work, the model and effort from the adapter's last `detect`), records the claim,
//! asks the adapter for a command line (`agent.launch` or `agent.resume`), checks it against the adapter's
//! approved `run` list, builds the skill folder and the adapter's home, and starts the program in a pty of its own:
//! never the adapter's child, so an adapter that stops or fails leaves its agents running. The adapter's argv and env
//! go to the pty only; the record never holds them.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use agentloft_protocol::{
    AdapterLaunch, AgentDecl, AgentId, CallFrom, CallPayload, FromPrincipal, LaunchInput, PluginId, ProjectId,
    ResumeInput, SessionId, TerminalId,
};

use crate::access::{AgentOrigin, Grant, Identity};
use crate::agents::{checks, detect, home, hook};
use crate::plugins::ports::HostKey;
use crate::plugins::record::PluginRecord;
use crate::ports::{AgentRow, Leader};
use crate::state::State;
use crate::viewers::Live;

/// The ids only plugins bundled with agentloft may have.
const BUNDLED_PREFIX: &str = "agentloft.";
/// How long an adapter has to answer `launch` or `resume`, a cold start of its backend included.
pub const LAUNCH_WAIT: Duration = Duration::from_millis(agentloft_protocol::AGENT_LAUNCH_MS as u64);
/// How long an adapter has to say whether a folder is trusted; past it the folder is not.
pub const TRUSTED_WAIT: Duration = Duration::from_millis(agentloft_protocol::AGENT_TRUSTED_MS as u64);
/// How long an earlier run still alive at a resume is given to end, once told to.
pub const KILL_WAIT: Duration = Duration::from_secs(5);
/// The most a whole start takes, as its caller waits for it.
pub const START_CALL: Duration = Duration::from_secs(15);

/// Why a start was refused. Nothing was left behind: no tab, no process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refused {
    /// No adapter that is on in the project offers this agent.
    NoAdapter(AgentId),
    /// A guest's act: no agent starts for one.
    GuestCause,
    NotListed(detect::NotListed),
    /// A named mode for an agent that must be isolated: isolation is a promise no other mode was checked against.
    IsolatedInMode,
    /// The start needs isolation and the adapter has no isolated mode.
    NoIsolatedMode,
    /// A guest's work in a folder the agent does not trust (an error or no answer in time is the same).
    Untrusted,
    /// The adapter did not answer in time, or answered something core refuses.
    Adapter(String),
    /// Something core needs is not there (the data folder, the pty).
    Unavailable(String),
}

impl Refused {
    pub fn words(&self) -> String {
        match self {
            Refused::NoAdapter(a) => format!("no adapter that is on here offers the agent {}", a.0),
            Refused::GuestCause => "a guest's act starts no agent".into(),
            Refused::NotListed(detect::NotListed::Model(m)) => format!("the model {m} is not in the agent's list"),
            Refused::NotListed(detect::NotListed::Effort(e)) => format!("the effort {e} is not in the agent's list"),
            Refused::NotListed(detect::NotListed::Mode(m)) => format!("the mode {m} is not in the agent's list"),
            Refused::IsolatedInMode => "an isolated agent runs in no other mode".into(),
            Refused::NoIsolatedMode => "this agent has no isolated mode, which a guest's work needs".into(),
            Refused::Untrusted => "the agent does not trust this folder for a guest's work".into(),
            Refused::Adapter(why) => format!("the agent's adapter: {why}"),
            Refused::Unavailable(why) => why.clone(),
        }
    }
}

impl From<Refused> for crate::router::HandlerError {
    fn from(r: Refused) -> Self {
        crate::router::HandlerError::failed(r.words())
    }
}

/// An adapter plugin and its `agent` entry.
#[derive(Debug, Clone)]
pub struct Adapter {
    pub record: Arc<PluginRecord>,
    pub decl: AgentDecl,
}

impl Adapter {
    pub fn id(&self) -> &PluginId {
        &self.record.id
    }

    /// Its one backend (an adapter is app-scoped).
    pub fn key(&self) -> HostKey {
        HostKey { plugin: self.record.id.clone(), project: None }
    }

    fn of(record: Arc<PluginRecord>) -> Option<Adapter> {
        let decl = record.manifest.contributes.agent.clone()?;
        Some(Adapter { record, decl })
    }
}

/// Every installed adapter, on somewhere or not.
pub fn adapters(state: &State) -> Vec<Adapter> {
    state.plugins.work.records().into_iter().filter_map(Adapter::of).collect()
}

/// The adapter plugin `id`, if it is one.
pub fn adapter_of(state: &State, id: &PluginId) -> Option<Adapter> {
    state.plugins.registry.record(id).and_then(Adapter::of)
}

/// The adapter on in `project` that offers `agent` (agent ids are unique among the adapters that are on).
pub fn adapter_for(state: &State, agent: &AgentId, project: &ProjectId) -> Result<Adapter, Refused> {
    let registry = &state.plugins.registry;
    registry
        .on_in(project)
        .iter()
        .filter_map(|id| registry.record(id))
        .filter_map(Adapter::of)
        .find(|a| a.decl.id == agent.0)
        .ok_or_else(|| Refused::NoAdapter(agent.clone()))
}

/// A tab's agent when nothing watches its run: from its record, its adapter's manifest (none: the adapter is gone)
/// and the model's label in the adapter's last `detect`. `why`, when it has no live run: core's `note` if it has one,
/// else what the record says (a guest's work waits for the owner, no session to resume).
pub fn at_rest(
    row: &AgentRow,
    decl: Option<&AgentDecl>,
    model_label: Option<String>,
    state: &agentloft_protocol::TabState,
    note: Option<agentloft_protocol::AgentNote>,
) -> agentloft_protocol::TabAgent {
    use agentloft_protocol::{AgentNote, AgentStatus, TabState};
    let mut view = crate::agents::unclaimed(&row.agent);
    let Some(decl) = decl.filter(|_| row.adapter.is_some()) else {
        view.isolated = row.isolated;
        view.label = row.label.clone().unwrap_or(view.label);
        view.mark = row.mark.clone().unwrap_or(view.mark);
        return view;
    };
    let (status, why) = match state {
        TabState::Resuming => (AgentStatus::Starting, Some(AgentNote::Resuming)),
        TabState::Running => (AgentStatus::Unknown, None),
        TabState::FolderMissing => (AgentStatus::Unknown, note),
        TabState::Stopped => {
            let derived = if !unbound(&row.origin) {
                Some(AgentNote::GuestStarted)
            } else if row.session.is_none() {
                Some(AgentNote::NoSession)
            } else {
                None
            };
            (AgentStatus::Exited, note.or(derived))
        }
        _ => (AgentStatus::Exited, note),
    };
    agentloft_protocol::TabAgent {
        agent: row.agent.clone(),
        label: decl.label.clone(),
        mark: decl.mark.clone(),
        model: model_label.or_else(|| row.model.clone()),
        status,
        isolated: row.isolated,
        adapter: row.adapter.clone(),
        effort: row.effort.clone(),
        why,
        queued: 0,
        fresh_offer: false,
        name: None,
        opened_by: None,
    }
}

/// Whose work a start is, for the agent's whole life. An agent's work, or a plugin's acting for an agent, copies that
/// agent's origin when it is narrow (a guest's, or not known), so a guest's work never becomes the owner's.
pub fn origin_of(state: &State, who: &Identity, cause: Option<&CallFrom>) -> Result<AgentOrigin, Refused> {
    if cause.is_some_and(CallFrom::is_guest) {
        return Err(Refused::GuestCause);
    }
    let for_agent = |terminal: TerminalId| match state.model.grant(&Identity::Agent { terminal }) {
        Some(Grant::Agent {
            isolated: false,
            origin: AgentOrigin::Owner | AgentOrigin::Plugin(_) | AgentOrigin::Agent(_),
            ..
        }) => AgentOrigin::Agent(terminal),
        Some(Grant::Agent { origin: AgentOrigin::Owner | AgentOrigin::Plugin(_) | AgentOrigin::Agent(_), .. }) => {
            AgentOrigin::Unknown
        }
        Some(Grant::Agent { origin, .. }) => origin,
        _ => AgentOrigin::Unknown,
    };
    Ok(match who {
        Identity::Owner { .. } | Identity::LocalShell => AgentOrigin::Owner,
        Identity::Agent { terminal } => for_agent(*terminal),
        Identity::Plugin { id, .. } | Identity::PluginChild { id, .. } => match cause.map(|c| &c.principal) {
            Some(FromPrincipal::Agent { terminal }) => for_agent(*terminal),
            _ => AgentOrigin::Plugin(id.clone()),
        },
        Identity::Guest { .. } => return Err(Refused::GuestCause),
    })
}

/// `asked` as the disk has it now, when it is a folder in the project's: links followed on both sides.
pub fn inside(project: &Path, asked: &Path) -> Option<PathBuf> {
    let real = |p: &Path| p.canonicalize().ok().filter(|p| p.is_dir());
    let root = real(project)?;
    real(&project.join(asked)).filter(|d| d.starts_with(root))
}

/// Whether an origin may reach outside its terminal; any other is isolated.
pub fn unbound(origin: &AgentOrigin) -> bool {
    matches!(origin, AgentOrigin::Owner | AgentOrigin::Plugin(_) | AgentOrigin::Agent(_))
}

/// Whether the adapter's agent trusts `folder`, as its own config says. An error, a refusal or no answer within
/// `wait` is no.
pub async fn trusted(state: &State, adapter: &Adapter, folder: &Path, wait: Duration) -> bool {
    let Some(folder) = folder.to_str() else { return false };
    let what = CallPayload::AgentTrusted { folder: folder.to_string() };
    let call = state.plugins.hosts.call(adapter.key(), what, None, std::time::Instant::now() + wait);
    matches!(tokio::time::timeout(wait, call).await, Ok(Ok(serde_json::Value::Bool(true))))
}

/// What a start or a resume checks before it asks the adapter anything: the adapter's isolated mode and, for a guest's
/// work, the folder's trust.
pub async fn admit(state: &State, adapter: &Adapter, isolated: bool, folder: &Path) -> Result<(), Refused> {
    if !isolated {
        return Ok(());
    }
    if !adapter.decl.isolated {
        return Err(Refused::NoIsolatedMode);
    }
    let wait = state.plugins.knobs.trusted_ms.map_or(TRUSTED_WAIT, |ms| Duration::from_millis(ms.into()));
    if !trusted(state, adapter, folder, wait).await {
        return Err(Refused::Untrusted);
    }
    Ok(())
}

/// A command line ready for a pty: the adapter's argv after the checks, and the environment it adds (its own env,
/// the home's variable, the login shell's PATH).
pub struct Prepared {
    pub argv: Vec<String>,
    pub env: Vec<(String, String)>,
    pub session: Option<SessionId>,
    /// The agent runs no hook before its first prompt.
    pub quiet: bool,
}

/// What `launch` (no session) or `resume` (its session) is told: never a model or an effort on a resume.
pub fn launch_input(
    row: &AgentRow,
    id: TerminalId,
    project: &ProjectId,
    dir: &Path,
    skills: Option<&Path>,
    home: Option<&Path>,
    resume: Option<&SessionId>,
) -> CallPayload {
    let text = |p: &Path| p.to_string_lossy().into_owned();
    let input = LaunchInput {
        project: project.clone(),
        folder: text(dir),
        terminal: id,
        model: if resume.is_some() { None } else { row.model.clone() },
        effort: if resume.is_some() { None } else { row.effort.clone() },
        mode: row.mode.clone().filter(|_| !row.isolated),
        isolated: row.isolated,
        skills: skills.map(text),
        home: home.map(text),
        hook: hook::argv(),
    };
    match resume {
        Some(s) => CallPayload::AgentResume(ResumeInput { launch: input, session_id: s.clone() }),
        None => CallPayload::AgentLaunch(input),
    }
}

/// Asks the adapter for tab `id`'s command line and gets it ready: the skill folder, the adapter's answer checked,
/// its home built. Nothing is started.
pub async fn prepare(
    state: &State,
    adapter: &Adapter,
    id: TerminalId,
    project: &ProjectId,
    dir: &Path,
    row: &AgentRow,
    resume: Option<&SessionId>,
) -> Result<Prepared, Refused> {
    let data = state.plugins.work.data_dir().map_err(|e| Refused::Unavailable(e.message.clone()))?.to_path_buf();
    let skills = {
        let (agents, adapter_id, project, isolated, run) =
            (state.agents.clone(), adapter.id().clone(), project.clone(), row.isolated, row.run);
        // Built and kept in use by this run in one step, so no sweep takes it in between.
        tokio::task::spawn_blocking(move || agents.build_skills(id, run, &adapter_id, &project, isolated))
            .await
            .map_err(|e| Refused::Unavailable(format!("the skill folder: {e}")))?
            .map_err(|e| Refused::Unavailable(format!("the skill folder: {e}")))?
    };
    let home_path = match adapter.decl.home {
        Some(_) => {
            let (data, adapter_id) = (data.clone(), adapter.id().clone());
            let made = tokio::task::spawn_blocking(move || home::made(&data, &adapter_id, id))
                .await
                .map_err(|e| Refused::Unavailable(format!("the agent's home: {e}")))?
                .map_err(|e| Refused::Unavailable(e.words()))?;
            Some(made)
        }
        None => None,
    };
    let what = launch_input(row, id, project, dir, skills.as_deref(), home_path.as_deref(), resume);
    let wait = state.plugins.knobs.launch_ms.map_or(LAUNCH_WAIT, |ms| Duration::from_millis(ms.into()));
    let call = state.plugins.hosts.call(adapter.key(), what, None, std::time::Instant::now() + wait);
    let answer = match tokio::time::timeout(wait, call).await {
        Ok(Ok(answer)) => answer,
        Ok(Err(e)) => return Err(Refused::Adapter(e.message)),
        Err(_) => return Err(Refused::Adapter("no answer in time".into())),
    };
    let reply: AdapterLaunch =
        serde_json::from_value(answer).map_err(|e| Refused::Adapter(format!("an answer core cannot read: {e}")))?;
    let grant = checks::RunGrant::of(state, &adapter.record).await;
    let checked = checks::launch(reply, &grant).map_err(|r| Refused::Adapter(r.to_string()))?;
    let (session, files) = (checked.session, checked.home_files);
    let mut env: Vec<(String, String)> = checked.env.into_iter().collect();
    env.push(("PATH".into(), state.plugins.work.base_env().await.agents_path.to_string_lossy().into_owned()));
    if let Some(decl) = adapter.decl.home.clone() {
        let person =
            std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| Refused::Unavailable("no HOME".into()))?;
        let (adapter_id, isolated, skills) = (adapter.id().clone(), row.isolated, skills.clone());
        let built = tokio::task::spawn_blocking(move || {
            home::build(&data, &adapter_id, id, &decl, isolated, &person, &files, skills.as_deref())
        })
        .await
        .map_err(|e| Refused::Unavailable(format!("the agent's home: {e}")))?
        .map_err(|e| Refused::Unavailable(e.words()))?;
        env.push((built.env, built.path.to_string_lossy().into_owned()));
    }
    Ok(Prepared { argv: checked.argv, env, session, quiet: checked.quiet })
}

/// What the process table says of a pid's start.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Started {
    /// No process has that pid.
    Gone,
    /// A process with that pid started then (only compared, never read as a time).
    At(i64),
    /// A process may have that pid, but when it started cannot be read: it cannot be told apart from another.
    Unknown,
}

/// When the process `pid` started: on macOS in microseconds since the Unix epoch, on Linux [`linux_start`]. Only a pid
/// no process has is [`Started::Gone`]; one whose start this user cannot read (another user's) is unknown.
pub fn probe(pid: u32) -> Started {
    #[cfg(target_os = "linux")]
    {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok();
        let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok();
        linux_probe(stat.as_deref(), boot.as_deref())
    }
    #[cfg(target_os = "macos")]
    {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: proc_pidinfo writes at most `size` bytes into `info`, which is that big.
        let n =
            unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size) };
        if n == size {
            Started::At(info.pbi_start_tvsec as i64 * 1_000_000 + info.pbi_start_tvusec as i64)
        } else if std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            Started::Gone
        } else {
            // Another user's process (EPERM), or a start that could not be read: there may be a process.
            Started::Unknown
        }
    }
}

/// When the process `pid` started ([`probe`]); `None` when there is no such process or its start cannot be read.
pub fn process_start(pid: u32) -> Option<i64> {
    match probe(pid) {
        Started::At(at) => Some(at),
        Started::Gone | Started::Unknown => None,
    }
}

/// [`probe`] on Linux, from what `/proc/<pid>/stat` and the boot's id read (none: unreadable).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn linux_probe(stat: Option<&str>, boot_id: Option<&str>) -> Started {
    match (stat, boot_id) {
        (None, _) => Started::Gone,
        (Some(stat), Some(boot)) => linux_start(stat, boot).map_or(Started::Unknown, Started::At),
        (Some(_), None) => Started::Unknown,
    }
}

/// When a Linux process started, from its `/proc/<pid>/stat` and the boot's id: its start in clock ticks since boot,
/// with the boot's id in the high bits. Neither moves when the wall clock is set (the boot time `/proc/stat` gives is
/// worked out from the clock, so it does), and a process of another boot never matches. Only compared, never read as
/// a time.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn linux_start(stat: &str, boot_id: &str) -> Option<i64> {
    // The command's name may hold spaces and parentheses: the fields after it start past the last ')'.
    let rest = stat.get(stat.rfind(')')? + 2..)?;
    let ticks: u64 = rest.split(' ').nth(19)?.parse().ok()?;
    // FNV-1a over the boot's id, its low 23 bits above 40 bits of ticks (centuries at any tick rate Linux uses).
    let boot =
        boot_id.trim().bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3));
    i64::try_from(((boot & 0x7f_ffff) << 40) | (ticks & 0xff_ffff_ffff)).ok()
}

/// A run's session leader as it is now: its pid and start time.
pub fn leader_of(live: &Live) -> Option<Leader> {
    let pid = live.terminal.pid()?;
    Some(Leader { pid, started_at: process_start(pid)? })
}

/// Ends an earlier run of the tab still alive (the daemon was killed, not stopped, so its programs may outlive it),
/// so two runs never write one session. Its leader alive with the start time kept: its session is ended. A process
/// with that pid that started at another time is someone else's: nothing is touched. No leader: what is left of its
/// session is ended (a pid is not given out again while a process of its session lives). A process whose start cannot
/// be read is left. `true` when nothing of the earlier run is left within `wait`.
pub fn end_earlier_run(leader: Option<Leader>, wait: Duration) -> bool {
    end_earlier_run_with(leader, wait, probe, crate::terminal::pty::kill_session)
}

/// [`end_earlier_run`] over a probe and a killer of its own (tests).
pub fn end_earlier_run_with(
    leader: Option<Leader>,
    wait: Duration,
    started: impl Fn(u32) -> Started,
    kill: impl Fn(i32, Duration) -> bool,
) -> bool {
    let Some(leader) = leader else { return true };
    let Ok(sid) = i32::try_from(leader.pid) else { return true };
    match started(leader.pid) {
        Started::At(at) if at != leader.started_at => true,
        // With no start to tell it by, the pid may be another program's now: it is never killed.
        Started::Unknown => {
            eprintln!("agents: process {} of an earlier run cannot be told apart from another; it is left", leader.pid);
            true
        }
        Started::At(_) | Started::Gone => kill(sid, wait),
    }
}

/// The open of a new agent tab (`terminal.open`, `terminal.openEntry`, `host.agents.open`): who asked decides
/// the origin, and [`open_as`] does the rest.
pub async fn open(
    state: Arc<State>,
    who: &Identity,
    cause: Option<&CallFrom>,
    open: crate::state::Open,
) -> Result<(TerminalId, bool), Refused> {
    let origin = origin_of(&state, who, cause)?;
    open_as(state, origin, who.clone(), open).await
}

/// Opens a new agent tab for work of `origin`, opened by `by`: refused before anything is made when the adapter is
/// missing, the choice not listed or a guest's work not allowed; once the tab is made, a failed start removes it.
pub async fn open_as(
    state: Arc<State>,
    origin: AgentOrigin,
    by: Identity,
    open: crate::state::Open,
) -> Result<(TerminalId, bool), Refused> {
    let crate::state::Open { project, launch, title, frame_title, at, entry, size, colours, cwd, name, mode, file: _ } =
        open;
    let crate::ports::Launch::Agent { agent, model, effort } = launch else {
        return Err(Refused::Unavailable("not an agent's launch".into()));
    };
    let adapter = adapter_for(&state, &agent, &project)?;
    let cached = detect::cached(state.records.as_ref(), adapter.id());
    let (model, effort) =
        detect::choice(cached.as_ref(), model.as_deref(), effort.as_deref()).map_err(Refused::NotListed)?;
    let mode = detect::mode(cached.as_ref(), mode).map_err(Refused::NotListed)?;
    let folder = state.model.project(&project).ok_or_else(|| Refused::Unavailable("no such project".into()))?.folder;
    let dir = cwd.clone().unwrap_or(folder);
    if !dir.is_dir() {
        return Err(Refused::Unavailable(format!("the folder {} is not a directory", dir.display())));
    }
    let isolated = !unbound(&origin);
    if isolated && mode.is_some() {
        return Err(Refused::IsolatedInMode);
    }
    admit(&state, &adapter, isolated, &dir).await?;
    if state.is_shutting_down() {
        return Err(Refused::Unavailable(crate::state::SHUTTING_DOWN.into()));
    }
    let row = AgentRow {
        adapter: Some(adapter.id().clone()),
        agent: agent.clone(),
        model,
        effort,
        origin,
        isolated,
        session: None,
        run: 1,
        leader: None,
        label: None,
        mark: None,
        name,
        typed: false,
        mode,
    };
    let launch = crate::ports::Launch::Agent { agent, model: row.model.clone(), effort: row.effort.clone() };
    let title = title.or_else(|| Some(adapter.decl.label.clone()));
    let new = crate::ports::NewTerminal {
        project: project.clone(),
        launch,
        title,
        frame_title,
        by,
        at,
        entry,
        agent: Some(row.agent.clone()),
        cwd,
        file: None,
        install: None,
    };
    let record = match state.records.create_agent_terminal(new.clone(), row.clone()) {
        Ok(crate::ports::Created::New(record)) => record,
        Ok(crate::ports::Created::Running(id)) => {
            let _ = state.layouts.change(&project, crate::ports::LayoutChange::Raise { terminal: id });
            return Ok((id, true));
        }
        Err(e) => return Err(Refused::Unavailable(format!("{e:?}"))),
    };
    let id = record.id;
    let viewport = size.unwrap_or(crate::state::RESTORED_SIZE);
    state.mark_sizeless(id, size.is_none());
    // The start runs on its own, so a caller that stops waiting (its connection closed, it cancelled, its time ran
    // out) never leaves a half-made tab: given up before its program starts, it is undone like a failed one.
    let given_up = Arc::new(AtomicBool::new(false));
    let _waiting = Waiting(given_up.clone());
    let started = tokio::spawn(async move {
        let size = (viewport, colours);
        match start_run(&state, &adapter, id, &project, &dir, row, None, size, 1, Some(&given_up)).await {
            Ok(()) => {
                state.records.opened(id);
                Ok((id, false))
            }
            Err(refused) => {
                state.mark_sizeless(id, false);
                let _ = state.records.remove_terminal(id);
                // A home or skill folder made for it goes with it.
                state.agents.forget(id);
                Err(refused)
            }
        }
    });
    started.await.unwrap_or_else(|e| Err(Refused::Unavailable(format!("the start: {e}"))))
}

/// Says a start is given up when its caller's future drops before the start answered.
struct Waiting(Arc<AtomicBool>);

impl Drop for Waiting {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Starts run `run` of agent tab `id` (a new session, or `resume`'s), records it, registers it and tells the status:
/// the claim is kept before the program starts, and the run's leader once it has.
#[allow(clippy::too_many_arguments)]
pub async fn start_run(
    state: &Arc<State>,
    adapter: &Adapter,
    id: TerminalId,
    project: &ProjectId,
    dir: &Path,
    mut row: AgentRow,
    resume: Option<&SessionId>,
    size: ((u16, u16), crate::terminal::queries::Colours),
    run: u32,
    given_up: Option<&AtomicBool>,
) -> Result<(), Refused> {
    // Another run of the tab still runs: refused before anything of that run (its status, record, skill folder) is
    // touched. `register` refuses it too, but by then the status would have taken the new run for the tab's.
    if state.terminal(id).is_some_and(|l| l.run != run && l.exited().is_none() && !l.is_closing()) {
        return Err(Refused::Unavailable("the tab is still running".into()));
    }
    row.adapter = Some(adapter.id().clone());
    row.run = run;
    row.leader = None;
    // As its adapter declares the agent now: what the tab shows while that adapter is gone.
    (row.label, row.mark) = (Some(adapter.decl.label.clone()), Some(adapter.decl.mark.clone()));
    let prepared = prepare(state, adapter, id, project, dir, &row, resume).await?;
    if given_up.is_some_and(|g| g.load(Ordering::SeqCst)) {
        return Err(Refused::Unavailable("the start was given up".into()));
    }
    if let Some(s) = prepared.session {
        row.session = Some(s);
    }
    // Signed out, it starts with its sign-in, whatever its adapter said before: no guest sees this run, from before its first
    // word, until a check made for it says that it is signed in (ADR 0082). Kept with the run, or it does not start.
    let was = state.tab(id).is_some_and(|t| t.sign_in);
    let told = given_up.is_none();
    state.records.begin_run(id, row.clone(), told).map_err(|e| Refused::Unavailable(format!("{e:?}")))?;
    // Nothing new was shown: the tab is as the last run left it.
    let undo = || {
        if !was {
            state.records.show_run(id, run, told);
        }
    };
    state.resumes.forget(id);
    // Its first hook may come before `started_with` below.
    let _starting = state.agents.starting(id, run);
    let check = detect::RunCheck::begin(state, adapter);
    let live = state
        .spawn_program(id, project, Some(prepared.argv), prepared.env, dir.to_path_buf(), size, run)
        .map_err(|e| {
            undo();
            Refused::Unavailable(e)
        })?;
    row.leader = leader_of(&live);
    // The leader is kept before the run's exit is watched (`register`): the watch forgets it when the run exits, so a
    // run that ends at once never leaves it behind.
    if let Err(e) = state.records.put_agent(id, row.clone()) {
        eprintln!("agents: terminal {}: its run's leader was not kept: {e:?}", id.0);
    }
    // The status hears of the run before its exit is watched, so a run that ends at once is seen ended.
    let claim = row.claim();
    if let Some(claim) = &claim {
        state.agents.started_with(id, run, claim, prepared.quiet);
    }
    if let Err(e) = state.register(live) {
        if claim.is_some() {
            state.agents.ended(id, run);
        }
        state.records.run_exited(id, run);
        undo();
        return Err(Refused::Unavailable(e));
    }
    // Only now: until this run took the tab, a guest would have seen the last one.
    tokio::spawn(detect::follow_sign_in(Arc::downgrade(state), adapter.clone(), id, run, check));
    Ok(())
}

/// What core keeps of a tab's starts beside its record: why the last Run again started nothing, and which tabs are
/// starting now.
#[derive(Default)]
pub struct Resumes {
    /// Why a Run again of a tab whose run had ended started nothing: shown beside that ended run until one starts.
    failed: std::sync::Mutex<std::collections::HashMap<TerminalId, agentloft_protocol::AgentNote>>,
    /// The tabs a Run again is starting now: one at a time each.
    starting: std::sync::Mutex<std::collections::HashSet<TerminalId>>,
}

/// Tab `id` is starting again until this drops.
pub struct Starting<'a> {
    resumes: &'a Resumes,
    id: TerminalId,
}

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        self.resumes.starting.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&self.id);
    }
}

impl Resumes {
    /// A new run of `id` starts, or the tab closes.
    pub fn forget(&self, id: TerminalId) {
        self.failed.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&id);
    }

    /// A Run again of `id` started nothing, for this reason.
    pub fn failed(&self, id: TerminalId, note: agentloft_protocol::AgentNote) {
        self.failed.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(id, note);
    }

    /// Tab `id` starts again under the answer; `None` while another start of it is under way.
    pub fn begin(&self, id: TerminalId) -> Option<Starting<'_>> {
        let fresh = self.starting.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(id);
        fresh.then_some(Starting { resumes: self, id })
    }

    /// Why the last Run again of `id` started nothing, until a run starts.
    pub fn note(&self, id: TerminalId) -> Option<agentloft_protocol::AgentNote> {
        self.failed.lock().unwrap_or_else(std::sync::PoisonError::into_inner).get(&id).copied()
    }
}

/// Where an agent's tab stands when the daemon starts: resuming when its adapter is on in its project, it has a
/// session and the work is the owner's (or a plugin's or an agent's acting for the owner); else stopped, and why. A
/// guest's work, or work whose origin is not known, never resumes on its own.
pub fn restored(
    row: Option<&AgentRow>,
    adapter_on: bool,
) -> (agentloft_protocol::TabState, agentloft_protocol::AgentNote) {
    use agentloft_protocol::{AgentNote, TabState};
    match row {
        Some(row) if row.adapter.is_some() && adapter_on => {
            if !unbound(&row.origin) {
                (TabState::Stopped, AgentNote::GuestStarted)
            } else if row.session.is_none() {
                (TabState::Stopped, AgentNote::NoSession)
            } else {
                (TabState::Resuming, AgentNote::Resuming)
            }
        }
        _ => (TabState::Stopped, AgentNote::NoAdapter),
    }
}

/// Whether `row`'s adapter is installed and on in `project`.
pub fn adapter_on(state: &State, row: &AgentRow, project: &ProjectId) -> bool {
    row.adapter.as_ref().and_then(|a| adapter_of(state, a)).is_some_and(|a| a.record.on.contains(project))
}

/// Starts agent tab `id` again: its session resumed (`fresh`: a new session; none kept: a new one too), after any
/// earlier run of it still alive has ended. A guest's work starts again only while that guest's access stands, and
/// stays isolated. On a refusal the tab is left stopped with why.
pub async fn run_again(
    state: &Arc<State>,
    id: TerminalId,
    fresh: bool,
    colours: Option<crate::terminal::queries::Colours>,
) -> Result<u32, Refused> {
    run_again_with(state, id, fresh, colours, end_earlier_run).await
}

/// [`run_again`], ending an earlier run with `end` (tests: one that will not stop).
pub async fn run_again_with(
    state: &Arc<State>,
    id: TerminalId,
    fresh: bool,
    colours: Option<crate::terminal::queries::Colours>,
    end: fn(Option<Leader>, Duration) -> bool,
) -> Result<u32, Refused> {
    let state = state.clone();
    // On its own, so a caller that stops waiting never leaves a start half done: it runs to its end.
    let started = tokio::spawn(async move { run_again_now(&state, id, fresh, colours, end).await });
    started.await.unwrap_or_else(|e| Err(Refused::Unavailable(format!("the start: {e}"))))
}

async fn run_again_now(
    state: &Arc<State>,
    id: TerminalId,
    fresh: bool,
    colours: Option<crate::terminal::queries::Colours>,
    end: fn(Option<Leader>, Duration) -> bool,
) -> Result<u32, Refused> {
    // One start of a tab at a time: a second is refused at once and leaves the tab as the first makes it.
    let Some(_one) = state.resumes.begin(id) else {
        return Err(Refused::Unavailable("the tab is already starting".into()));
    };
    let result = run_again_inner(state, id, fresh, colours, end).await;
    if let Err((refused, note)) = &result {
        state.agents.resume_failed(id);
        let record = state.model.terminal_records().into_iter().find(|r| r.id == id);
        match (record, state.terminal(id)) {
            (Some(record), None) => {
                let run = state.run_of(id).unwrap_or(1);
                state.set_dormant_why(id, &record.project, run, agentloft_protocol::TabState::Stopped, Some(*note));
                state.records.changed(id);
            }
            // Its ended run stays shown; the reason goes beside it, so the tab offers what can still be done.
            (Some(_), Some(_)) => {
                state.resumes.failed(id, *note);
                state.records.changed(id);
            }
            // Closed while it started: what the start made after the close (its home, its skill folder) goes too.
            (None, _) => state.agents.forget(id),
        }
        eprintln!("agents: terminal {} did not start again: {}", id.0, refused.words());
    }
    result.map_err(|(r, _)| r)
}

async fn run_again_inner(
    state: &Arc<State>,
    id: TerminalId,
    fresh: bool,
    colours: Option<crate::terminal::queries::Colours>,
    end: fn(Option<Leader>, Duration) -> bool,
) -> Result<u32, (Refused, agentloft_protocol::AgentNote)> {
    use agentloft_protocol::AgentNote;
    let gone = |why: &str| (Refused::Unavailable(why.into()), AgentNote::StartFailed);
    let record =
        state.model.terminal_records().into_iter().find(|r| r.id == id).ok_or_else(|| gone("terminal closed"))?;
    let old = state.terminal(id);
    if old.as_ref().is_some_and(|l| l.is_closing() || l.exited().is_none()) {
        return Err(gone("the tab is still running"));
    }
    // The folder it was opened in, or none: an agent of a worktree that is gone never works in the main checkout instead.
    let dir = match &record.cwd {
        Some(cwd) => state.model.project(&record.project).and_then(|p| inside(&p.folder, cwd)),
        None => state.dir_of(&record).filter(|d| d.is_dir()),
    };
    let dir = dir.ok_or_else(|| gone("the tab's folder is gone"))?;
    let row = state.records.agent_row(id).ok_or((Refused::NoAdapter(AgentId(String::new())), AgentNote::NoAdapter))?;
    let no_adapter = || (Refused::NoAdapter(row.agent.clone()), AgentNote::NoAdapter);
    let adapter = match &row.adapter {
        Some(a) => adapter_of(state, a).filter(|a| a.record.on.contains(&record.project)).ok_or_else(no_adapter)?,
        // A tab from before agents were plugins: the bundled adapter that offers its agent here now claims it. Never
        // another plugin declaring that agent: the tab's history is the bundled agent's.
        None => adapter_for(state, &row.agent, &record.project)
            .ok()
            .filter(|a| a.id().0.starts_with(BUNDLED_PREFIX))
            .ok_or_else(no_adapter)?,
    };
    if let AgentOrigin::Guest { guest, .. } = &row.origin
        && state.model.grant(&Identity::Guest { id: guest.clone() }).is_none()
    {
        let why = "the guest whose work this is no longer has access";
        return Err((Refused::Unavailable(why.into()), AgentNote::GuestStarted));
    }
    let leader = row.leader;
    let wait = state.plugins.knobs.kill_wait_ms.map_or(KILL_WAIT, |ms| Duration::from_millis(ms.into()));
    let ended = tokio::task::spawn_blocking(move || end(leader, wait)).await.unwrap_or(false);
    if !ended {
        return Err((
            Refused::Unavailable("the earlier run of this agent did not stop".into()),
            AgentNote::StartFailed,
        ));
    }
    let resume = if fresh { None } else { row.session.clone() };
    let note = if resume.is_some() { AgentNote::ResumeFailed } else { AgentNote::StartFailed };
    admit(state, &adapter, row.isolated, &dir).await.map_err(|r| (r, note))?;
    if state.is_shutting_down() {
        return Err((Refused::Unavailable(crate::state::SHUTTING_DOWN.into()), note));
    }
    let next = state.run_of(id).unwrap_or(row.run).max(row.run).wrapping_add(1).max(1);
    let size = old.as_ref().map_or(crate::state::RESTORED_SIZE, |l| l.terminal.size());
    let colours = colours.or_else(|| old.as_ref().map(|l| l.terminal.colours())).unwrap_or_default();
    let mut row = row;
    if fresh {
        row.session = None;
    }
    state.records.clear_program_title(id);
    start_run(state, &adapter, id, &record.project, &dir, row, resume.as_ref(), (size, colours), next, None)
        .await
        .map_err(|r| (r, note))?;
    if let Some(old) = &old {
        old.close();
        old.drop_viewers();
    }
    state.records.changed(id);
    Ok(next)
}

/// Once the daemon serves: every tab restored as resuming starts again, a few at a time.
pub async fn after_listen(state: Arc<State>) {
    let gate = Arc::new(tokio::sync::Semaphore::new(crate::state::RESTORE_AT_ONCE));
    let mut resumes = Vec::new();
    for (id, _, _) in state.resuming_tabs() {
        let (state, gate) = (state.clone(), gate.clone());
        resumes.push(tokio::spawn(async move {
            let _turn = gate.acquire_owned().await.expect("the gate stays open");
            let _ = run_again(&state, id, false, None).await;
        }));
    }
    for r in resumes {
        let _ = r.await;
    }
}

#[cfg(test)]
#[path = "start_tests.rs"]
pub(crate) mod tests;
