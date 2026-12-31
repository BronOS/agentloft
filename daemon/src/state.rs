//! The daemon's state: the ports to the domain (projects, terminal records, settings, access; `crate::ports`) and the
//! registry of running terminals.
//!
//! A terminal lives until `terminal.close` or daemon exit, not tied to a connection: a client that reloads or
//! reconnects attaches to the same terminal again.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{
    CloseOnExit, EntryId, FrameEvent, FrameEventData, FrameWhat, MoveTo, ProjectId, TabKind, Target, TerminalId,
};
use tokio::sync::Semaphore;

use crate::access::{Grant, Identity, Lookup, Resolve, Resolved};
use crate::ports::{
    AccessStore, AgentTokens, At, Clock, Created, Fanout, Launch, LayoutChange, Layouts, LiveStatus, Model,
    NewTerminal, Projects, Records, Revoke, SettingsStore, TabState, Terminals as TerminalsPort,
};
use crate::router::{Caller, ConnectionId, HandlerError};
use crate::server::Connections;
use crate::terminal::queries::Colours;
use crate::terminal::{Grid, PtyBackend, SpawnSpec, Terminal};
use crate::viewers::{AttachBucket, Live};

/// The size a tab's process starts at when no viewer gave one (a restored shell): the first person to type or press
/// Fit sizes it.
pub const RESTORED_SIZE: (u16, u16) = (80, 24);

/// At most one program title per this long reaches the model.
pub const TITLE_EVERY: Duration = Duration::from_millis(500);

/// How many restored shells start at once.
pub const RESTORE_AT_ONCE: usize = 4;

/// What `terminal.open` answers once the daemon has begun to exit.
pub const SHUTTING_DOWN: &str = "the daemon is shutting down";
/// [`State::open_while`], [`State::restart_while`].
const NOT_ANY_MORE: &str = "it may not be opened any more";

/// What a start answers whose tab was closed, or whose project was removed, while it started.
pub const CLOSED: &str = "terminal closed";

/// The environment a program starts with, asked at each start (so a change, a login shell's PATH say, reaches the
/// next program). The daemon's own environment, minus its own variables, unless something fills it otherwise.
pub type Environment = Arc<dyn Fn() -> Vec<(String, String)> + Send + Sync>;

/// Makes a grid of a size.
pub type GridFactory = Arc<dyn Fn(u16, u16) -> Box<dyn Grid> + Send + Sync>;

/// How terminals are started: the pty backend, the grid, and the environment children get.
#[derive(Clone)]
pub struct Spawner {
    /// `None`: this build has no pty backend, and opening a terminal fails.
    pub backend: Option<Arc<dyn PtyBackend>>,
    pub grid: GridFactory,
    /// The children's environment (`terminal::child_env` of the daemon's), asked at each start.
    pub env: Environment,
}

impl Spawner {
    /// No backend: `terminal.open` answers `failed`.
    pub fn none() -> Spawner {
        Spawner { backend: None, grid: Arc::new(crate::terminal::default_grid), env: Arc::new(Vec::new) }
    }
}

/// The open terminals by id. Shared with the tasks that remove a closed terminal.
pub type Terminals = Arc<Mutex<HashMap<TerminalId, Arc<Live>>>>;

/// The ports the state calls, each behind a trait (`crate::ports`).
#[derive(Clone)]
pub struct Ports {
    pub model: Arc<dyn Model>,
    pub records: Arc<dyn Records>,
    pub access: Arc<dyn AccessStore>,
    pub revoke: Arc<dyn Revoke>,
    pub terminals_port: Arc<dyn TerminalsPort>,
    pub project_store: Arc<dyn Projects>,
    pub settings_store: Arc<dyn SettingsStore>,
    pub fanout: Arc<dyn Fanout>,
    pub agent_tokens: Arc<dyn AgentTokens>,
    pub clock: Arc<dyn Clock>,
    pub layouts: Arc<dyn Layouts>,
    /// The Browser's pages.
    pub pages: Arc<dyn crate::ports::Pages>,
    /// The folders outside a project the person allowed.
    pub folders: Arc<dyn crate::ports::Folders>,
    pub rooms: Arc<dyn crate::ports::Rooms>,
    /// The open files' panes.
    pub file_panes: Arc<dyn crate::ports::FilePanes>,
    pub save_temps: Arc<dyn crate::ports::SaveTemps>,
    /// The plugin runtime's ports.
    pub plugins: crate::plugins::Hub,
}

impl Ports {
    /// Every domain port from one in-memory model; the ports not built yet are stubs. The caller wires the model
    /// (`MemModel::wire`) once the state exists, with [`State::live_status`].
    pub fn mem(model: Arc<crate::ports::fake::MemModel>, fanout: Arc<dyn Fanout>) -> Ports {
        let not_built = Arc::new(crate::ports::fake::NotBuilt);
        Ports {
            model: model.clone(),
            records: model.clone(),
            access: model.clone(),
            revoke: not_built.clone(),
            terminals_port: not_built.clone(),
            project_store: model.clone(),
            settings_store: model.clone(),
            fanout,
            agent_tokens: not_built.clone(),
            clock: Arc::new(crate::ports::SystemClock),
            layouts: model,
            pages: not_built.clone(),
            folders: not_built.clone(),
            rooms: not_built.clone(),
            file_panes: not_built.clone(),
            save_temps: not_built.clone(),
            plugins: crate::plugins::Hub::fake(),
        }
    }
}

pub struct State {
    pub model: Arc<dyn Model>,
    pub records: Arc<dyn Records>,
    pub access: Arc<dyn AccessStore>,
    pub revoke: Arc<dyn Revoke>,
    pub terminals_port: Arc<dyn TerminalsPort>,
    pub project_store: Arc<dyn Projects>,
    pub settings_store: Arc<dyn SettingsStore>,
    pub fanout: Arc<dyn Fanout>,
    pub agent_tokens: Arc<dyn AgentTokens>,
    pub clock: Arc<dyn Clock>,
    pub layouts: Arc<dyn Layouts>,
    /// The Browser's pages, and the file server behind local ones.
    pub pages: Arc<dyn crate::ports::Pages>,
    /// The folders outside a project the person allowed.
    pub folders: Arc<dyn crate::ports::Folders>,
    pub files: crate::browser::files::Files,
    pub rooms: Arc<dyn crate::ports::Rooms>,
    /// The open files' panes, and their bytes over HTTP.
    pub file_panes: Arc<dyn crate::ports::FilePanes>,
    pub transfers: Arc<crate::transfers::Transfers>,
    /// The plugin runtime's ports.
    pub plugins: crate::plugins::Hub,
    /// The running terminals.
    pub terminals: Terminals,
    /// The agents' status.
    pub agents: Arc<crate::agents::Agents>,
    /// Texts waiting for their agents.
    pub gate: Arc<crate::agents::Gate>,
    /// Rooms at the gate, their invites and send rates.
    pub desk: Arc<crate::rooms::desk::Desk>,
    /// The adapters' checks running now, and the last that failed.
    pub detect: crate::agents::detect::Checks,
    /// The agents being installed, and which are on this computer.
    pub installs: crate::agents::install::Installs,
    /// The agents' resumed runs, for the offer of a new session.
    pub resumes: Arc<crate::agents::start::Resumes>,
    spawner: Spawner,
    /// Set by `close_all`, under the terminals lock: from then on `open` starts nothing it would leave running, and a
    /// run that ends keeps its tab (the daemon's exit is not the program's).
    shutting_down: Arc<AtomicBool>,
    /// What the terminal side keeps per connection, dropped when it disconnects.
    connections: Mutex<HashMap<ConnectionId, PerConnection>>,
    /// The tabs with no process. A leaf lock: nothing is taken under it (the model's status reads take it under the
    /// model's locks).
    dormant: DormantMap,
    /// One "Run again" at a time, so two never start two processes for one tab. Taken before any other lock, by
    /// `restart` only, and held across its spawn and `Records::changed`.
    restarting: Mutex<()>,
    /// Runs started while the daemon began to exit, so never registered: killed at once, and waited for by
    /// `close_all` as the registered ones are. A leaf lock.
    stragglers: Mutex<Vec<Arc<Live>>>,
    /// The tabs and projects a close or a removal has claimed: no run of theirs registers from then on, so a run
    /// that was starting meanwhile ends instead (close always wins). Changed and read under the terminals lock.
    ended: Arc<Mutex<Ended>>,
    /// Held while a frame's buttons or who hears them change, and through a press: the two change together, so a
    /// press reaches whoever set the buttons it was pressed on. Taken before the emit mutex (`crate::ports`).
    frames: Mutex<()>,
    /// Who hears each frame's presses and its program's end. A leaf lock.
    setters: Setters,
    /// Terminals started without a viewport (a command line has no screen): the first owner that attaches sizes
    /// them. A leaf lock.
    sizeless: Mutex<HashSet<TerminalId>>,
    /// An agent's `overlay.open` and `frame.set` calls, per calling terminal (`crate::handlers::overlay`). A leaf lock.
    pub(crate) agent_rates: Mutex<HashMap<(TerminalId, &'static str), crate::handlers::overlay::Bucket>>,
    /// What open files' pages ask about the files near theirs, per pane (`crate::files::beside`). A leaf lock.
    pub(crate) near: crate::files::beside::Turns,
    /// The projects where an owner connection watches a terminal.
    shown: Arc<crate::viewers::ShownProjects>,
}

/// What [`State::open_at`] opens, and where.
pub struct Open {
    pub project: ProjectId,
    pub launch: Launch,
    /// A person's title.
    pub title: Option<String>,
    /// The opener's title for the frame.
    pub frame_title: Option<String>,
    pub at: At,
    /// The menu entry it opens: one already running in a panel or the stack is answered instead.
    pub entry: Option<EntryId>,
    /// The first viewport. Without one it starts at [`RESTORED_SIZE`], and the first owner that attaches sizes it.
    pub size: Option<(u16, u16)>,
    pub colours: Colours,
    /// A folder inside a grant, already through the fence (a plugin's `cwd`, D86); none: the project's folder.
    pub cwd: Option<std::path::PathBuf>,
    /// The agent's name its opener (a plugin) gave it: never the person's title. Agents only.
    pub name: Option<String>,
    /// The adapter's named mode a plugin asked for. Agents only.
    pub mode: Option<String>,
    /// The file its command runs for: a terminal that runs the same command for it is answered instead.
    pub file: Option<agentloft_protocol::TabFile>,
}

/// A connection that hears a frame.
#[derive(Clone)]
pub(crate) struct Setter {
    pub connection: ConnectionId,
    pub outbox: crate::outbox::Outbox,
}

impl Setter {
    fn of(caller: &Caller) -> Setter {
        Setter { connection: caller.connection, outbox: caller.outbox.clone() }
    }
}

/// Who hears a frame. Its opener hears its program's end, whoever sets buttons later; whoever last set its buttons
/// hears their presses, and the end too.
#[derive(Clone, Default)]
pub(crate) struct Hearers {
    opener: Option<Setter>,
    buttons: Option<Setter>,
}

type Setters = Arc<Mutex<HashMap<TerminalId, Hearers>>>;

/// Tells a frame's opener and its buttons' setter (once, if they are one connection) that its program ended, through
/// the grant check (`send_event`). Before the terminal is forgotten, so it still resolves.
fn tell_ended(setters: &Setters, id: TerminalId, code: Option<i32>) {
    let Some(Hearers { opener, buttons }) = setters.lock().expect("setters lock").get(&id).cloned() else { return };
    let buttons = buttons.filter(|b| opener.as_ref().is_none_or(|o| o.connection != b.connection));
    for s in opener.into_iter().chain(buttons) {
        s.outbox.send_event::<FrameEvent>(&FrameEventData { terminal: id, what: FrameWhat::Ended { code } });
    }
}

/// What [`State::ended`] holds. Ids are never reused while the daemon runs, so nothing is ever taken out, but for a
/// close whose commit failed.
#[derive(Default)]
struct Ended {
    tabs: std::collections::HashSet<TerminalId>,
    projects: std::collections::HashSet<ProjectId>,
    /// The tab closes claimed and not yet committed (or failed): a second close waits for the first one's outcome.
    closing: HashMap<TerminalId, Arc<Closing>>,
}

impl Ended {
    /// Claims tab `id`'s close; false if a close or a removal claimed it first.
    fn claim(&mut self, id: TerminalId) -> bool {
        let claimed = self.tabs.insert(id);
        if claimed {
            self.closing.insert(id, Arc::default());
        }
        claimed
    }
}

/// A claimed close's outcome: whether its delete committed, once it did or failed.
#[derive(Default)]
struct Closing {
    committed: Mutex<Option<bool>>,
    settled: std::sync::Condvar,
}

/// How long a close waits for another close of the same tab to commit or fail: a store write, so well within this.
const CLOSING_WAIT: Duration = Duration::from_secs(10);

/// Ends tab `id`'s claimed close: `committed`, or failed (the claim is let go, so a later close tries again). Whoever
/// waits for it hears the outcome.
/// Settles a committed close when dropped: after the tab is torn down, however that ends.
struct SettleOnDrop<'a>(&'a Mutex<Ended>, TerminalId);

impl Drop for SettleOnDrop<'_> {
    fn drop(&mut self) {
        settle(self.0, self.1, true);
    }
}

fn settle(ended: &Mutex<Ended>, id: TerminalId, committed: bool) {
    let closing = {
        let mut ended = ended.lock().expect("ended lock");
        if !committed {
            ended.tabs.remove(&id);
        }
        ended.closing.remove(&id)
    };
    if let Some(closing) = closing {
        *closing.committed.lock().expect("closing lock") = Some(committed);
        closing.settled.notify_all();
    }
}

/// How many words of a terminal's text a connection may ask about each second: more than a person points at, and few
/// enough that a loop costs the disk little.
pub const PATHS_A_SECOND: u32 = 200;

/// A connection's attach tokens and snapshot build slot.
struct PerConnection {
    slot: Arc<Semaphore>,
    attaches: AttachBucket,
    /// The words of terminals' text it may ask about ([`State::take_paths`]).
    paths: crate::auth::front_door::Bucket,
    /// The one lookup of such words it may have going ([`State::paths_slot`]).
    looking: Arc<Semaphore>,
    /// The client's terminal colours, once it reported them.
    appearance: Option<Colours>,
}

impl PerConnection {
    fn new() -> PerConnection {
        PerConnection {
            slot: Arc::new(Semaphore::new(1)),
            attaches: AttachBucket::new(tokio::time::Instant::now()),
            paths: crate::auth::front_door::Bucket::new(PATHS_A_SECOND, PATHS_A_SECOND),
            looking: Arc::new(Semaphore::new(1)),
            appearance: None,
        }
    }
}

/// A tab with no process: a command not run again since the daemon started, or a tab whose project folder is gone.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Dormant {
    project: ProjectId,
    /// The run its last process had (1 when none ran since the daemon started).
    run: u32,
    /// `Stopped`, `FolderMissing` or (an agent's) `Resuming`.
    state: TabState,
    /// Why an agent's tab has no process, when core knows.
    note: Option<agentloft_protocol::AgentNote>,
}

type DormantMap = Arc<Mutex<HashMap<TerminalId, Dormant>>>;

/// The terminals' states, for the model's tabs: the registry's runs, then the dormant tabs.
struct LiveRegistry {
    terminals: Terminals,
    dormant: DormantMap,
    agents: Arc<crate::agents::Agents>,
    resumes: Arc<crate::agents::start::Resumes>,
}

impl LiveStatus for LiveRegistry {
    fn status(&self, id: TerminalId) -> (u32, TabState) {
        let live = self.terminals.lock().expect("terminals lock").get(&id).cloned();
        if let Some(live) = live {
            return match live.ended() {
                Some((code, closed)) => (live.run, TabState::Exited { code, closed }),
                None => (live.run, TabState::Running),
            };
        }
        match self.dormant.lock().expect("dormant lock").get(&id) {
            Some(d) => (d.run, d.state.clone()),
            // Created and not registered yet: an open in progress.
            None => (1, TabState::Running),
        }
    }

    fn agent(&self, id: TerminalId) -> Option<agentloft_protocol::TabAgent> {
        self.agents.view(id)
    }

    fn agent_note(&self, id: TerminalId) -> Option<agentloft_protocol::AgentNote> {
        let dormant = self.dormant.lock().expect("dormant lock").get(&id).and_then(|d| d.note);
        dormant.or_else(|| self.resumes.note(id))
    }

    fn cut_guests(&self, id: TerminalId) {
        let live = self.terminals.lock().expect("terminals lock").get(&id).cloned();
        if let Some(live) = live {
            live.cut_guests();
        }
    }
}

impl State {
    pub fn new(spawner: Spawner, ports: Ports) -> State {
        let Ports {
            model,
            records,
            access,
            revoke,
            terminals_port,
            project_store,
            settings_store,
            fanout,
            agent_tokens,
            clock,
            layouts,
            pages,
            folders,
            rooms,
            file_panes,
            save_temps,
            plugins,
        } = ports;
        let model_too = model.clone();
        let (rooms_too, clock_too, gate) = (rooms.clone(), clock.clone(), Arc::<crate::agents::Gate>::default());
        let alive: crate::browser::files::Alive = Arc::new(move |who| model_too.grant(who).is_some());
        let files = crate::browser::files::Files::new(plugins.fence.clone(), alive);
        let transfers = Arc::new(crate::transfers::Transfers::new(
            plugins.fence.clone(),
            file_panes.clone(),
            folders.clone(),
            save_temps,
            fanout.clone(),
        ));
        State {
            model,
            records,
            access,
            revoke,
            terminals_port,
            project_store,
            settings_store,
            fanout,
            agent_tokens,
            clock,
            layouts,
            pages,
            folders,
            rooms,
            file_panes,
            transfers,
            files,
            plugins,
            terminals: Terminals::default(),
            agents: Arc::default(),
            desk: Arc::new(crate::rooms::desk::Desk::new(rooms_too, gate.clone(), clock_too)),
            gate,
            detect: Default::default(),
            installs: Default::default(),
            resumes: Arc::default(),
            spawner,
            shutting_down: Arc::new(AtomicBool::new(false)),
            connections: Mutex::default(),
            dormant: DormantMap::default(),
            restarting: Mutex::default(),
            stragglers: Mutex::default(),
            ended: Arc::default(),
            frames: Mutex::default(),
            setters: Setters::default(),
            sizeless: Mutex::default(),
            agent_rates: Mutex::default(),
            near: Default::default(),
            shown: crate::viewers::ShownProjects::new(),
        }
    }

    /// The projects where an owner connection watches a terminal, as they change (the plugin backends' presence).
    pub fn presence(&self) -> tokio::sync::watch::Receiver<std::collections::BTreeSet<ProjectId>> {
        self.shown.watch()
    }

    /// Changes terminal `id`'s frame. With buttons, `caller` hears them from now on: their presses and its program's
    /// end.
    pub fn set_frame(
        &self,
        id: TerminalId,
        change: crate::ports::FrameChange,
        caller: &Caller,
    ) -> Result<(), HandlerError> {
        let _frames = self.frames.lock().expect("frames lock");
        let buttons = change.buttons.is_some();
        self.records.set_frame(id, change)?;
        if buttons {
            self.setters.lock().expect("setters lock").entry(id).or_default().buttons = Some(Setter::of(caller));
        }
        Ok(())
    }

    /// The opener of terminal `id` hears its program's end, whoever sets its buttons.
    pub fn hear_opened(&self, id: TerminalId, caller: &Caller) {
        self.hear_opened_from(id, caller.connection, &caller.outbox);
    }

    /// [`State::hear_opened`] for a deferred call's connection.
    pub fn hear_opened_from(&self, id: TerminalId, connection: ConnectionId, outbox: &crate::outbox::Outbox) {
        let _frames = self.frames.lock().expect("frames lock");
        let mut setters = self.setters.lock().expect("setters lock");
        setters.entry(id).or_default().opener.get_or_insert_with(|| Setter { connection, outbox: outbox.clone() });
    }

    /// The tabs restored as resuming, with their project and run, for the resumes once the daemon serves.
    pub(crate) fn resuming_tabs(&self) -> Vec<(TerminalId, ProjectId, u32)> {
        let dormant = self.dormant.lock().expect("dormant lock");
        dormant
            .iter()
            .filter(|(_, d)| d.state == TabState::Resuming)
            .map(|(id, d)| (*id, d.project.clone(), d.run))
            .collect()
    }

    /// The run a tab has now: its live run's, else its dormant one's.
    pub(crate) fn run_of(&self, id: TerminalId) -> Option<u32> {
        self.terminal(id).map(|l| l.run).or_else(|| self.dormant.lock().expect("dormant lock").get(&id).map(|d| d.run))
    }

    /// The daemon is stopping: nothing opens or starts any more.
    pub(crate) fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    /// A press of button `button` on terminal `id`'s frame, for its setter only: refused for a button the frame does
    /// not have, a disabled one, or a frame nobody hears any more.
    pub fn press(&self, id: TerminalId, button: &str) -> Result<(), HandlerError> {
        let _frames = self.frames.lock().expect("frames lock");
        let frame = self.tab(id).and_then(|t| t.frame).ok_or_else(|| HandlerError::failed("no frame"))?;
        let b = frame.buttons.iter().find(|b| b.id == button).ok_or_else(|| HandlerError::failed("no such button"))?;
        if b.disabled == Some(true) {
            return Err(HandlerError::failed("the button is disabled"));
        }
        let setter = self.setters.lock().expect("setters lock").get(&id).and_then(|h| h.buttons.clone());
        let heard = setter.is_some_and(|s| {
            let what = FrameWhat::Pressed { button: button.to_string() };
            s.outbox.send_event::<FrameEvent>(&FrameEventData { terminal: id, what })
        });
        if heard { Ok(()) } else { Err(HandlerError::failed("nobody hears this frame")) }
    }

    /// The settings as they are now.
    pub fn settings(&self) -> Option<agentloft_protocol::Settings> {
        self.model.snapshot(self.live_status().as_ref(), &mut || 0).settings
    }

    /// Whether terminal `id` waits for its first owner's viewport; true once, to the caller that takes it.
    pub fn take_sizeless(&self, id: TerminalId) -> bool {
        self.sizeless.lock().expect("sizeless lock").remove(&id)
    }

    /// Opens a terminal where `open` says. An agent's launch becomes its command first (from listed choices only),
    /// with the agent's label as the title. A panel or overlay entry that is running is answered as it is
    /// (`existing`), an overlay raised, and nothing starts; if that run is closing, this waits for it to go and tries
    /// once more.
    /// The folder a terminal runs in: the one its opener named while that is still a folder, else its project's.
    pub(crate) fn dir_of(&self, record: &crate::ports::TerminalRecord) -> Option<std::path::PathBuf> {
        record.cwd.clone().filter(|d| d.is_dir()).or_else(|| self.model.project(&record.project).map(|p| p.folder))
    }

    pub fn open_at(&self, caller: &Caller, open: Open) -> Result<(TerminalId, bool), HandlerError> {
        self.open_by(caller.identity.clone(), open)
    }

    /// [`State::open_at`] for `by`. An agent's tab opens through its adapter (`crate::agents::start::open`), never here.
    pub fn open_by(&self, by: Identity, open: Open) -> Result<(TerminalId, bool), HandlerError> {
        self.open_while(by, open, &|| true)
    }

    /// [`State::open_by`], where the program is started only if `may` still says so: asked right before it starts, when
    /// nothing is waited for any more.
    pub fn open_while(
        &self,
        by: Identity,
        open: Open,
        may: &dyn Fn() -> bool,
    ) -> Result<(TerminalId, bool), HandlerError> {
        let Open { project, launch, title, frame_title, at, entry, size, colours, cwd, name: _, mode: _, file } = open;
        if let Launch::Agent { agent, .. } = &launch {
            return Err(HandlerError::failed(format!("the agent {} opens through its adapter", agent.0)));
        }
        // From here on it is a command as any other, and stays the same one for Run again.
        let launch = match launch {
            Launch::Line { line } => Launch::Command {
                argv: crate::shell_line::argv(&crate::terminal::pty::login_shell(&(self.spawner.env)()), &line),
            },
            other => other,
        };
        let agent = None;
        let folder = self.model.project(&project).ok_or("no such project")?.folder;
        let dir = cwd.clone().unwrap_or(folder);
        if !dir.is_dir() {
            return Err(format!("the folder {} is not a directory", dir.display()).into());
        }
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(SHUTTING_DOWN.into());
        }
        if self.spawner.backend.is_none() {
            return Err("no pty backend in this build".into());
        }
        let new = NewTerminal { project, launch, title, frame_title, by, at, entry, agent, cwd, file, install: None };
        for attempt in 0..2 {
            let record = match self.records.create_terminal(new.clone())? {
                Created::New(record) => record,
                Created::Running(id) => {
                    // Claimed by a close, or exited and about to close itself (a docked or overlay program always
                    // does): never answered, it is gone in a moment.
                    let closing = self.is_leaving(id)
                        || self
                            .terminal(id)
                            .is_some_and(|l| l.exited().is_some() && !self.shutting_down.load(Ordering::SeqCst));
                    if closing && attempt == 0 {
                        self.wait_forgotten(id);
                        continue;
                    }
                    if closing {
                        return Err(HandlerError::failed("the entry's program is still closing"));
                    }
                    // A stack's own terminal comes to the top; a panel's stays where it is.
                    let _ = self.layouts.change(&new.project, LayoutChange::Raise { terminal: id });
                    return Ok((id, true));
                }
            };
            let id = record.id;
            let viewport = size.unwrap_or(RESTORED_SIZE);
            if size.is_none() {
                self.sizeless.lock().expect("sizeless lock").insert(id);
            }
            let started =
                self.spawn(&record, dir.clone(), (viewport, colours), 1, may).and_then(|live| self.register(live));
            if let Err(e) = started {
                self.sizeless.lock().expect("sizeless lock").remove(&id);
                let _ = self.records.remove_terminal(id);
                return Err(e.into());
            }
            self.records.opened(id);
            return Ok((id, false));
        }
        Err(HandlerError::failed("the entry's program is still closing"))
    }

    /// Whether tab `id` is being closed: it is in the model for a moment yet, and runs nothing any more.
    pub(crate) fn is_leaving(&self, id: TerminalId) -> bool {
        self.ended.lock().expect("ended lock").tabs.contains(&id)
    }

    /// Waits until terminal `id` has left the model: its close has told the clients and dropped it from the layout. A
    /// close forgets its tab within [`CLOSE_WAIT`](crate::handlers::terminal::CLOSE_WAIT), so this waits that long and
    /// a second more, at most. The wait blocks only this call: on the daemon's runtime the worker's other tasks move
    /// to another thread meanwhile.
    fn wait_forgotten(&self, id: TerminalId) {
        let wait = || {
            let deadline = std::time::Instant::now() + crate::handlers::terminal::CLOSE_WAIT + Duration::from_secs(1);
            while self.model.terminal_records().iter().any(|t| t.id == id) && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        let flavor = tokio::runtime::Handle::try_current().map(|h| h.runtime_flavor());
        if matches!(flavor, Ok(tokio::runtime::RuntimeFlavor::MultiThread)) {
            tokio::task::block_in_place(wait);
        } else {
            wait();
        }
    }

    fn per_connection<T>(&self, connection: ConnectionId, f: impl FnOnce(&mut PerConnection) -> T) -> T {
        let mut all = self.connections.lock().expect("connections lock");
        f(all.entry(connection).or_insert_with(PerConnection::new))
    }

    /// The terminal colours the connection reported, if it did.
    pub fn appearance(&self, connection: ConnectionId) -> Option<Colours> {
        self.connections.lock().expect("connections lock").get(&connection).and_then(|c| c.appearance)
    }

    /// Keeps the connection's terminal colours (until it disconnects) and gives them to every tab it owns the size of.
    pub fn set_appearance(&self, connection: ConnectionId, colours: Colours) {
        self.per_connection(connection, |c| c.appearance = Some(colours));
        for live in self.all() {
            if live.owner() == Some(connection) {
                live.terminal.set_colours(colours);
            }
        }
    }

    /// After a gesture by `connection`: a new size owner gives the tab its colours, if it reported them. The tab keeps
    /// them when the owner leaves.
    pub fn colours_follow_owner(&self, live: &Live, connection: ConnectionId) {
        if let Some(colours) = self.appearance(connection)
            && live.owner() == Some(connection)
            && live.terminal.colours() != colours
        {
            live.terminal.set_colours(colours);
        }
    }

    /// The connection's snapshot build slot: its snapshots are built one at a time, in order.
    pub fn snapshot_slot(&self, connection: ConnectionId) -> Arc<Semaphore> {
        self.per_connection(connection, |c| c.slot.clone())
    }

    /// Takes one of the connection's attach tokens, or answers the milliseconds until the next.
    pub fn take_attach(&self, connection: ConnectionId) -> Result<(), u32> {
        self.per_connection(connection, |c| c.attaches.take(tokio::time::Instant::now()))
    }

    /// Counts `words` more of a terminal's text that a connection asks about, or answers the milliseconds until it may.
    pub fn take_paths(&self, connection: ConnectionId, words: usize) -> Result<(), u32> {
        let now = tokio::time::Instant::now();
        self.per_connection(connection, |c| c.paths.take_all(words, now))
    }

    /// The connection's place for one lookup of a terminal's words.
    pub fn paths_slot(&self, connection: ConnectionId) -> Arc<Semaphore> {
        self.per_connection(connection, |c| c.looking.clone())
    }

    /// What the running terminals are doing, for the model.
    pub fn live_status(&self) -> Arc<dyn LiveStatus> {
        Arc::new(LiveRegistry {
            terminals: self.terminals.clone(),
            dormant: self.dormant.clone(),
            agents: self.agents.clone(),
            resumes: self.resumes.clone(),
        })
    }

    /// Starts `launch` in the project's folder as a new tab, registers it, and announces it. Must run inside the
    /// daemon's runtime: the terminal's exit is watched by a task.
    pub fn open(
        &self,
        project: &ProjectId,
        launch: Launch,
        title: Option<String>,
        by: &Identity,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalId, String> {
        self.open_coloured(project, launch, title, by, (cols, rows), Colours::default())
    }

    /// [`State::open`], with the opener's colours for the program's colour queries.
    pub fn open_coloured(
        &self,
        project: &ProjectId,
        launch: Launch,
        title: Option<String>,
        by: &Identity,
        (cols, rows): (u16, u16),
        colours: Colours,
    ) -> Result<TerminalId, String> {
        let dir = self.model.project(project).ok_or("no such project")?.folder;
        // Checked here: the pty would start the program in the home folder instead.
        if !dir.is_dir() {
            return Err(format!("the project's folder {} is not a directory", dir.display()));
        }
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(SHUTTING_DOWN.into());
        }
        if self.spawner.backend.is_none() {
            return Err("no pty backend in this build".into());
        }
        let new = NewTerminal {
            project: project.clone(),
            launch,
            title,
            frame_title: None,
            by: by.clone(),
            at: At::Main(MoveTo::Tab { before: None }),
            entry: None,
            agent: None,
            cwd: None,
            file: None,
            install: None,
        };
        let record = match self.records.create_terminal(new).map_err(|e| format!("{e:?}"))? {
            Created::New(record) => record,
            Created::Running(id) => return Ok(id),
        };
        let id = record.id;
        // No tab is left that never ran: a failed start removes the record it was given.
        let started =
            self.spawn(&record, dir, ((cols, rows), colours), 1, &|| true).and_then(|live| self.register(live));
        if let Err(e) = started {
            let _ = self.records.remove_terminal(id);
            return Err(e);
        }
        self.records.opened(id);
        Ok(id)
    }

    /// Opens a tab of core's own (an agent's installer) and starts its command; nothing of it stays when that fails.
    pub(crate) fn open_new(
        &self,
        new: NewTerminal,
        size: (u16, u16),
        colours: Colours,
    ) -> Result<TerminalId, HandlerError> {
        let dir = self.model.project(&new.project).ok_or("no such project")?.folder;
        if !dir.is_dir() {
            return Err(format!("the folder {} is not a directory", dir.display()).into());
        }
        let record = self.records.create_terminal(new)?.record().ok_or("not a new tab")?;
        let started = self.spawn(&record, dir, (size, colours), 1, &|| true).and_then(|live| self.register(live));
        if let Err(e) = started {
            let _ = self.records.remove_terminal(record.id);
            return Err(e.into());
        }
        self.records.opened(record.id);
        Ok(record.id)
    }

    /// The person's login shell, as a shell tab starts it.
    pub(crate) fn login_shell(&self) -> String {
        crate::terminal::pty::login_shell(&(self.spawner.env)())
    }

    /// The person's home folder.
    pub(crate) fn home(&self) -> Option<PathBuf> {
        let env = (self.spawner.env)();
        let home = env.iter().find(|(n, _)| n == "HOME").map(|(_, v)| PathBuf::from(v))?;
        (home.is_absolute() && home.is_dir()).then_some(home)
    }

    /// The person's PATH without what depends on the folder a program starts in.
    fn path_of_no_folder(&self) -> String {
        let env = (self.spawner.env)();
        crate::agents::bin::without_relative(env.iter().find(|(n, _)| n == "PATH").map(|(_, v)| v.as_str()))
    }

    /// What the daemon itself starts around an install: a terminal's PATH, without the folders that depend on where one is.
    pub(crate) fn install_env(&self) -> Vec<(String, String)> {
        let mut env = (self.spawner.env)();
        env.retain(|(n, _)| n != "PATH");
        env.push(("PATH".into(), self.path_of_no_folder()));
        self.with_our_path(env)
    }

    /// `env` with the PATH every program in a terminal has: the daemon's own `aloft` before any other, and `~/.local/bin` at
    /// its end, where the makers' installers put an agent and a fresh system's shell does not look.
    fn with_our_path(&self, mut env: Vec<(String, String)>) -> Vec<(String, String)> {
        let Ok(data) = self.plugins.work.data_dir() else { return env };
        let of = |name: &str| env.iter().find(|(n, _)| n == name).map(|(_, v)| v.clone());
        let own =
            of("HOME").filter(|h| h.starts_with('/')).map(|h| format!("{h}/{}", crate::plugins::procs::env::OWN_BIN));
        let mut path = crate::agents::bin::first_on(of("PATH").as_deref(), &crate::agents::bin::dir(data));
        if let Some(own) = own.filter(|own| !path.split(':').any(|d| d == own)) {
            path = format!("{path}:{own}");
        }
        env.retain(|(n, _)| n != "PATH");
        env.push(("PATH".into(), path));
        env
    }

    /// Starts a process for the tab, with its agent token, as run `run`, if `may` says so once all that has to be looked
    /// for on the disk was. Not registered yet.
    pub(crate) fn spawn(
        &self,
        tab: &crate::ports::TerminalRecord,
        dir: PathBuf,
        ((cols, rows), colours): ((u16, u16), Colours),
        run: u32,
        may: &dyn Fn() -> bool,
    ) -> Result<Arc<Live>, String> {
        // Never through a shell but the person's own for their own line (ADR 0062): the argv reaches the program as given.
        let argv = match &tab.launch {
            Launch::Shell => None,
            Launch::Command { argv } => Some(argv.clone()),
            // An agent's command line comes from its adapter at each start (`crate::agents::start`).
            Launch::Agent { .. } => return Err("an agent starts through its adapter".into()),
            Launch::Line { .. } => return Err("a line is a command by the time it starts".into()),
        };
        let mut extra = Vec::new();
        // The person's command for a file runs in every project: no project's folder may supply its program.
        if tab.file.is_some() {
            let path = self.path_of_no_folder();
            crate::files::command::outside(argv.as_deref().unwrap_or_default(), &dir, &path)?;
            extra.push(("PATH".to_string(), path));
        }
        // A maker's installer is the person's too, not the project's: it starts at home.
        let dir = match tab.install {
            Some(_) => {
                extra.push(("PATH".to_string(), self.path_of_no_folder()));
                self.home().ok_or("there is no home folder to install into")?
            }
            None => dir,
        };
        if !may() {
            return Err(NOT_ANY_MORE.into());
        }
        self.spawn_program(tab.id, &tab.project, argv, extra, dir, ((cols, rows), colours), run)
    }

    /// Starts `argv` (none: the shell) for tab `id` as run `run`, with `extra` added to its environment (an
    /// agent's, from its adapter: to the pty only, never stored or logged) and its agent token last, so nothing an
    /// adapter says replaces it. Not registered yet.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn spawn_program(
        &self,
        id: TerminalId,
        project: &ProjectId,
        argv: Option<Vec<String>>,
        extra: Vec<(String, String)>,
        dir: PathBuf,
        ((cols, rows), colours): ((u16, u16), Colours),
        run: u32,
    ) -> Result<Arc<Live>, String> {
        let backend = self.spawner.backend.as_ref().ok_or("no pty backend in this build")?;
        let mut env = (self.spawner.env)();
        for (name, value) in extra {
            env.retain(|(n, _)| n != &name);
            env.push((name, value));
        }
        env = self.with_our_path(env);
        env.retain(|(n, _)| n != "AGENTLOFT_TOKEN");
        let token = self.agent_tokens.mint(id, run).map_err(|e| format!("cannot start: {e}"))?;
        if !token.is_empty() {
            env.push(("AGENTLOFT_TOKEN".into(), token));
        }
        let spec = SpawnSpec { argv, cwd: dir, cols, rows, env };
        match Terminal::spawn_coloured(backend.as_ref(), (self.spawner.grid)(cols, rows), spec, colours) {
            Ok(terminal) => {
                // Which process and tty this run is, so `aloft` without a token inside it is known as its agent.
                if let Some(pid) = terminal.pid() {
                    self.agent_tokens.placed(id, run, pid, terminal.tty_name());
                }
                Ok(Arc::new(Live::of_run(id, project.clone(), terminal, run)))
            }
            Err(e) => {
                self.agent_tokens.forget(id, run);
                Err(format!("cannot start: {e}"))
            }
        }
    }

    /// A terminal started without a screen takes its first owner's (`take_sizeless`).
    pub(crate) fn mark_sizeless(&self, id: TerminalId, sizeless: bool) {
        let mut set = self.sizeless.lock().expect("sizeless lock");
        if sizeless {
            set.insert(id);
        } else {
            set.remove(&id);
        }
    }

    /// Puts a started run in the registry (in place of an earlier run of its tab) and watches for its exit, which
    /// forgets its agent token and announces the tab's new state.
    pub(crate) fn register(&self, live: Arc<Live>) -> Result<(), String> {
        {
            // Checked under the lock `close_all` sets it under: a terminal is either in its list or not started.
            let mut terminals = self.terminals.lock().expect("terminals lock");
            if self.shutting_down.load(Ordering::SeqCst) {
                drop(terminals);
                live.close();
                self.agent_tokens.forget(live.id, live.run);
                self.stragglers.lock().expect("stragglers lock").push(live);
                return Err(SHUTTING_DOWN.into());
            }
            // Its tab closed or its project removed while it started: it ends here, and nothing is left running.
            let ended = {
                let ended = self.ended.lock().expect("ended lock");
                ended.tabs.contains(&live.id) || ended.projects.contains(&live.project)
            };
            if ended {
                drop(terminals);
                live.close();
                self.agent_tokens.forget(live.id, live.run);
                return Err(CLOSED.into());
            }
            // Another run of the tab still runs: two programs never share one tab (nor an agent's session).
            if terminals
                .get(&live.id)
                .is_some_and(|old| old.run != live.run && old.exited().is_none() && !old.is_closing())
            {
                drop(terminals);
                live.close();
                self.agent_tokens.forget(live.id, live.run);
                return Err("the tab is still running".into());
            }
            live.report_shown(self.shown.clone());
            terminals.insert(live.id, live.clone());
            // Under the terminals lock: a close finds the tab running or dormant, never neither.
            self.dormant.lock().expect("dormant lock").remove(&live.id);
        }
        self.watch_titles(&live);
        let (records, tokens, terminals) = (self.records.clone(), self.agent_tokens.clone(), self.terminals.clone());
        let (shutting_down, model, status) = (self.shutting_down.clone(), self.model.clone(), self.live_status());
        let (ended, layouts, setters) = (self.ended.clone(), self.layouts.clone(), self.setters.clone());
        let (agents, desk) = (self.agents.clone(), self.desk.clone());
        let run = Arc::downgrade(&live);
        live.watch_exit_then(move || {
            let Some(live) = run.upgrade() else { return };
            let id = live.id;
            // This run's token, whether or not a newer run holds the tab by now: that one has its own.
            tokens.forget(id, live.run);
            // An agent's run ended: its status, and its leader is no longer kept (its pid may be another's later).
            agents.ended(id, live.run);
            records.run_exited(id, live.run);
            // A close had begun: its end tells the clients (`finish_close`), once.
            if live.is_closing() {
                return;
            }
            let code = live.exited().flatten();
            // The setting and the tab's kind, before the terminals lock: the model's reads take it under their own. A
            // docked or overlay program closes itself whatever the setting says.
            let docked = layouts.layout(&live.project).is_some_and(|(_, l)| {
                matches!(
                    crate::layout::place_of(&l, id),
                    Some(crate::layout::Place::Panel | crate::layout::Place::Overlay)
                )
            });
            let snapshot = model.snapshot(status.as_ref(), &mut || 0);
            let tab = snapshot.tabs.iter().find(|t| t.terminal == id);
            // An installer's tab stays whatever the setting says: its agent takes it, or it says what went wrong.
            let installer = tab.is_some_and(|t| t.install.is_some());
            let wanted = !installer
                && (docked || {
                    match (snapshot.settings, tab.map(|t| t.kind)) {
                        (Some(settings), Some(kind)) => {
                            closes_on_exit(settings.close_on_exit, kind, live.exited().unwrap_or(None))
                        }
                        _ => false,
                    }
                });
            // Only while this run is the tab's current one. Read under the lock `close_all` sets its flag under: a run killed by the
            // daemon's exit keeps its tab, to be restored. The close is claimed there too, so a Run again from now
            // on starts nothing, and a person's close that claimed it first is left to finish.
            let (current, close) = {
                let terminals = terminals.lock().expect("terminals lock");
                let current = terminals.get(&id).is_some_and(|l| Arc::ptr_eq(l, &live));
                let close = current
                    && wanted
                    && !shutting_down.load(Ordering::SeqCst)
                    && ended.lock().expect("ended lock").claim(id);
                (current, close)
            };
            if !current {
                return;
            }
            if close {
                // Committed before the tab goes: a failed delete keeps the exited view, as "never" would.
                match records.delete_terminal(id) {
                    Ok(()) => {
                        desk.leave(id, "its tab closed");
                        let closed = close_tab(live, &terminals, &records, tokens.as_ref(), &setters, &agents);
                        settle(&ended, id, true);
                        if closed {
                            return;
                        }
                    }
                    Err(e) => {
                        eprintln!("terminal {}: its program exited; closing the tab: {e:?}", id.0);
                        settle(&ended, id, false);
                    }
                }
            }
            records.changed(id);
            tell_ended(&setters, id, code);
        });
        Ok(())
    }

    /// Hands the program's titles to the model (memory only, never the store), at most one per [`TITLE_EVERY`]: the
    /// latest wins, so a program that sets its title on every redraw costs two events a second.
    fn watch_titles(&self, live: &Arc<Live>) {
        let mut titles = live.terminal.on_title();
        let (records, terminals, run, id) =
            (self.records.clone(), self.terminals.clone(), Arc::downgrade(live), live.id);
        tokio::spawn(async move {
            while titles.changed().await.is_ok() {
                let Some(title) = titles.borrow_and_update().clone() else { continue };
                let current = terminals
                    .lock()
                    .expect("terminals lock")
                    .get(&id)
                    .is_some_and(|l| std::ptr::eq(l.as_ref(), run.as_ptr()));
                if !current {
                    return;
                }
                records.set_program_title(id, title);
                tokio::time::sleep(TITLE_EVERY).await;
            }
        });
    }

    /// "Run again": starts the tab's command (or shell) again under the same id, once it has exited, is stopped, or
    /// its folder is back. The earlier run's leftovers are killed and its viewers dropped; clients attach to the new
    /// run when they see its number.
    pub fn restart(&self, id: TerminalId, colours: Option<Colours>) -> Result<u32, String> {
        self.restart_while(id, colours, &|| true)
    }

    /// [`State::restart`], if `may` still says so right before the program starts, as in [`State::open_while`].
    pub fn restart_while(
        &self,
        id: TerminalId,
        colours: Option<Colours>,
        may: &dyn Fn() -> bool,
    ) -> Result<u32, String> {
        let _one = self.restarting.lock().expect("restart lock");
        let record = self.model.terminal_records().into_iter().find(|r| r.id == id).ok_or("terminal closed")?;
        let old = self.terminal(id);
        let dormant = self.dormant.lock().expect("dormant lock").get(&id).cloned();
        let run = match (&old, &dormant) {
            (Some(live), _) if live.is_closing() => return Err("terminal closed".into()),
            (Some(live), _) if live.exited().is_none() => return Err("the tab is still running".into()),
            (Some(live), _) => live.run,
            (None, Some(d)) => d.run,
            (None, None) => return Err("the tab is still opening".into()),
        };
        let dir = self.dir_of(&record).ok_or("terminal closed")?;
        if !dir.is_dir() {
            return Err(format!("the folder {} is not a directory", dir.display()));
        }
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(SHUTTING_DOWN.into());
        }
        self.still_its_file(&record)?;
        let size = old.as_ref().map_or(RESTORED_SIZE, |l| l.terminal.size());
        // The restarting client's colours, else the earlier run's.
        let colours = colours.or_else(|| old.as_ref().map(|l| l.terminal.colours())).unwrap_or_default();
        let next = run.wrapping_add(1).max(1);
        let live = self.spawn(&record, dir, (size, colours), next, may)?;
        // The earlier program's title goes before the new run's title watcher starts, so it never wipes the new one.
        self.records.clear_program_title(id);
        // Refused, and the new run killed, if the tab was closed or its project removed meanwhile: that close
        // finishes the earlier run.
        self.register(live)?;
        if let Some(old) = &old {
            // What the earlier run left in its group goes; its viewers stop (no event: the tab is not closing).
            old.close();
            old.drop_viewers();
        }
        self.records.changed(id);
        Ok(next)
    }

    /// Refuses a command opened for a file whose path, which is among its words, no longer names that very file: a link
    /// that took its place may lead out of the folder the person opened it in ([`Spot::found`], as for a first start).
    ///
    /// [`Spot::found`]: crate::files::allowed::Spot::found
    fn still_its_file(&self, record: &crate::ports::TerminalRecord) -> Result<(), String> {
        let (Some(file), Launch::Command { argv }) = (&record.file, &record.launch) else { return Ok(()) };
        let folder = self.model.project(&record.project).ok_or(CLOSED)?.folder;
        let spot = crate::files::allowed::spot(&folder, &self.folders.folders_of(&record.project), &file.path);
        let found = spot.and_then(|spot| spot.found(&*self.transfers.fence, &file.path).ok()?.whole);
        match found.is_some_and(|whole| argv.contains(&whole)) {
            true => Ok(()),
            false => Err(format!("{} is gone, or is another file now: open it again", file.path)),
        }
    }

    /// Tab `id` as the model shows it (the same as its `terminal.changed`), for an answer.
    pub fn tab(&self, id: TerminalId) -> Option<agentloft_protocol::TabInfo> {
        let status = self.live_status();
        self.model.snapshot(status.as_ref(), &mut || 0).tabs.into_iter().find(|t| t.terminal == id)
    }

    /// Whether tab `id` has no process (stopped, or its folder missing).
    pub fn is_dormant(&self, id: TerminalId) -> bool {
        self.dormant.lock().expect("dormant lock").contains_key(&id)
    }

    /// Keeps that the person typed in agent tab `id`, or sent its agent a text: once, and for the tab's life. False: the
    /// store would not, and the next key tries again.
    pub fn keep_typed(&self, id: TerminalId) -> bool {
        let kept = self.records.agent_typed(id);
        if let Err(e) = &kept {
            eprintln!("agents: terminal {}: that the person typed there was not kept: {e:?}", id.0);
        }
        kept.is_ok()
    }

    /// Whether a plugin may close agent tab `id`: the person never typed there, in any run. No key goes in from here on.
    /// What is not known counts as typed.
    pub fn bar_untyped(&self, id: TerminalId) -> bool {
        self.records.agent_row(id).is_some_and(|r| !r.typed) && self.terminal(id).is_none_or(|l| l.bar_keys())
    }

    /// `terminal.close`: claims the tab (from then on no run of it registers, so a Run again or a restore that is
    /// starting one ends it instead), commits its removal, then closes its run (see [`close_tab`]) or drops a tab with
    /// no process. A close another one claimed first (a second click, or "close when the program exits") answers that
    /// one's outcome: ok once it committed; if it failed, this close tries in its turn and answers for itself.
    pub fn close(&self, id: TerminalId) -> Result<(), crate::router::HandlerError> {
        for _ in 0..3 {
            let (run, dormant, other) = {
                let terminals = self.terminals.lock().expect("terminals lock");
                let run = terminals.get(&id).cloned();
                let dormant = self.dormant.lock().expect("dormant lock").contains_key(&id);
                if run.is_none() && !dormant {
                    return Err(CLOSED.into());
                }
                let mut ended = self.ended.lock().expect("ended lock");
                let other = if ended.claim(id) { None } else { Some(ended.closing.get(&id).cloned()) };
                (run, dormant, other)
            };
            match other {
                None => return self.close_claimed(id, run, dormant),
                // Committed already, or claimed by a removal of its project: closed.
                Some(None) => return Ok(()),
                Some(Some(closing)) => {
                    let committed = closing.committed.lock().expect("closing lock");
                    let (committed, _) = closing
                        .settled
                        .wait_timeout_while(committed, CLOSING_WAIT, |c| c.is_none())
                        .expect("closing lock");
                    match *committed {
                        Some(true) => return Ok(()),
                        Some(false) => continue, // that close failed and let go: this one tries
                        None => break,
                    }
                }
            }
        }
        Err("the tab is still closing".into())
    }

    /// The rest of [`State::close`], once it claimed tab `id`.
    fn close_claimed(
        &self,
        id: TerminalId,
        run: Option<Arc<Live>>,
        dormant: bool,
    ) -> Result<(), crate::router::HandlerError> {
        // Committed before anything is torn down: a failed delete leaves the tab as it was, and answers why.
        let committed = match run {
            Some(_) => self.records.delete_terminal(id),
            None => self.records.remove_terminal(id),
        };
        if let Err(e) = committed {
            settle(&self.ended, id, false);
            // The store's own words, as every other failed write answers them.
            return Err(match e {
                crate::ports::DomainError::NotFound => CLOSED.into(),
                e => e.into(),
            });
        }
        let _settle = SettleOnDrop(&self.ended, id);
        self.desk.leave(id, "its tab closed");
        match run {
            Some(run) => {
                close_tab(run, &self.terminals, &self.records, self.agent_tokens.as_ref(), &self.setters, &self.agents);
            }
            None => {
                debug_assert!(dormant);
                self.dormant.lock().expect("dormant lock").remove(&id);
                self.agents.forget(id);
            }
        }
        Ok(())
    }

    /// Gives the agents' status what it works with: the tabs, the backends, the gate and the way to tell a tab's
    /// viewers. Called once the stored tabs are back in the model (its sweep keeps only their homes), before any start.
    pub fn wire_agents(&self) {
        let Ok(data) = self.plugins.work.data_dir() else { return };
        let ms = |knob: Option<u32>, default: u64| Duration::from_millis(knob.map_or(default, u64::from));
        let records = self.records.clone();
        let terminals = self.terminals.clone();
        self.agents.wire(crate::agents::AgentsWiring {
            data: data.to_path_buf(),
            tabs: Arc::new(crate::agents::ModelTabs { records: self.records.clone(), model: self.model.clone() }),
            hosts: self.plugins.hosts.clone(),
            registry: self.plugins.registry.clone(),
            gate: self.gate.clone(),
            changed: Arc::new(move |id| records.changed(id)),
            note: adapter_note(data, self.clock.clone()),
            no_status: ms(self.plugins.knobs.no_status_ms, 30_000),
            hook_wait: ms(self.plugins.knobs.hook_ms, 2_000),
            paste_on: Arc::new(move |id, run| {
                let live = terminals.lock().expect("terminals lock").get(&id).cloned();
                live.is_some_and(|l| l.run == run && l.terminal.bracketed_paste())
            }),
        });
    }

    /// Marks tab `id` as having no process.
    pub(crate) fn set_dormant(&self, id: TerminalId, project: &ProjectId, run: u32, state: TabState) {
        self.set_dormant_why(id, project, run, state, None);
    }

    /// [`State::set_dormant`] for an agent's tab, with why it has no process.
    pub(crate) fn set_dormant_why(
        &self,
        id: TerminalId,
        project: &ProjectId,
        run: u32,
        state: TabState,
        note: Option<agentloft_protocol::AgentNote>,
    ) {
        let dormant = Dormant { project: project.clone(), run, state, note };
        self.dormant.lock().expect("dormant lock").insert(id, dormant);
    }

    pub fn terminal(&self, id: TerminalId) -> Option<Arc<Live>> {
        self.terminals.lock().expect("terminals lock").get(&id).cloned()
    }

    fn all(&self) -> Vec<Arc<Live>> {
        self.terminals.lock().expect("terminals lock").values().cloned().collect()
    }

    /// Closes every terminal (daemon exit): kills each process group, waits at most `wait` for them all, tells the
    /// viewers, and empties the registry.
    pub async fn close_all(&self, wait: Duration) {
        let all: Vec<Arc<Live>> = {
            let terminals = self.terminals.lock().expect("terminals lock");
            self.shutting_down.store(true, Ordering::SeqCst);
            terminals.values().cloned().collect()
        };
        for live in &all {
            live.close();
        }
        let deadline = tokio::time::Instant::now() + wait;
        let waits = all.iter().map(|live| {
            let live = live.clone();
            let (terminals, records) = (self.terminals.clone(), self.records.clone());
            // Every client is told each end before the daemon closes its socket.
            async move { live.finish_close(&terminals, deadline, || records.changed(live.id)).await }
        });
        futures_util::future::join_all(waits).await;
        // What started while the flag flipped: not in the list above, killed by `register`, waited for here (and
        // again for any that came while waiting).
        loop {
            let late = std::mem::take(&mut *self.stragglers.lock().expect("stragglers lock"));
            if late.is_empty() {
                break;
            }
            let waits = late.into_iter().map(|live| async move {
                let mut exit = live.terminal.on_exit();
                let _ = tokio::time::timeout_at(deadline, exit.wait_for(Option::is_some)).await;
            });
            futures_util::future::join_all(waits).await;
        }
    }
}

/// Whether a run that ended by itself closes its tab, by the "Close a tab when its program exits" setting: `Always`;
/// `Never`; `Success`, a command that exited 0, or a shell that exited at all (Ctrl+D after a failed command too).
/// `code` is `None` for a run killed by a signal: under `Success` it keeps its tab, so the person sees what happened.
pub(crate) fn closes_on_exit(choice: CloseOnExit, kind: TabKind, code: Option<i32>) -> bool {
    match (choice, kind) {
        (CloseOnExit::Always, _) => true,
        (CloseOnExit::Never, _) => false,
        (CloseOnExit::Success, TabKind::Shell) => code.is_some(),
        (CloseOnExit::Success, TabKind::Command | TabKind::Agent) => code == Some(0),
    }
}

/// Closes a running tab whose removal is committed, for `terminal.close` and for a run that ends whose tab
/// [`closes_on_exit`]: kills its process group and forgets its agent token; once the program is gone (at most
/// [`CLOSE_WAIT`](crate::handlers::terminal::CLOSE_WAIT)) every client is told its end (`terminal.changed`, exited),
/// then the tab leaves memory and the layout (`layout.changed`).
/// `false` if a close had begun already.
/// Writes the daemon's own line about an adapter's agents in that adapter's log, under `data`.
pub(crate) fn adapter_note(data: &std::path::Path, clock: Arc<dyn Clock>) -> crate::agents::Note {
    let logs = agentloft_protocol::paths::plugin_dirs(data).logs;
    Arc::new(move |plugin, text| {
        if let Ok(mut log) = crate::plugins::log::PluginLog::open(&logs, plugin) {
            log.write(clock.now(), None, crate::plugins::log::Source::Agentloft, text);
        }
    })
}

fn close_tab(
    live: Arc<Live>,
    terminals: &Terminals,
    records: &Arc<dyn Records>,
    tokens: &dyn AgentTokens,
    setters: &Setters,
    agents: &Arc<crate::agents::Agents>,
) -> bool {
    if !live.close() {
        return false;
    }
    tokens.forget(live.id, live.run);
    let (terminals, records, setters, agents) = (terminals.clone(), records.clone(), setters.clone(), agents.clone());
    let deadline = tokio::time::Instant::now() + crate::handlers::terminal::CLOSE_WAIT;
    tokio::spawn(async move {
        let id = live.id;
        let told = || {
            records.changed(id);
            tell_ended(&setters, id, live.exited().flatten());
        };
        live.finish_close(&terminals, deadline, told).await;
        // After the end went out: until now the terminal resolved, so the events passed the grant check.
        records.forget_terminal(id);
        setters.lock().expect("setters lock").remove(&id);
        // Its program has ended: the agent's status and its home go.
        agents.forget(id);
    });
    true
}

impl Resolve for State {
    fn resolve(&self, target: &Target) -> Option<Resolved> {
        self.model.resolve(target)
    }
}

impl Lookup for State {
    fn grant(&self, who: &Identity) -> Option<Grant> {
        self.model.grant(who)
    }

    /// A call still pending to this backend: only a backend's link names one.
    fn cause(&self, who: &Identity, call: agentloft_protocol::CallId) -> Option<agentloft_protocol::CallFrom> {
        match who {
            Identity::Plugin { id, project } => {
                let key = crate::plugins::ports::HostKey { plugin: id.clone(), project: project.clone() };
                self.plugins.hosts.pending(&key, call)
            }
            _ => None,
        }
    }
}

impl Connections for State {
    /// A connection that went away stops watching every terminal, and gives up any size it owned.
    fn disconnected(&self, connection: ConnectionId) {
        for live in self.all() {
            live.detach(connection);
        }
        self.connections.lock().expect("connections lock").remove(&connection);
        // Its frames' buttons go with it; their titles stay.
        let _frames = self.frames.lock().expect("frames lock");
        let heard: Vec<TerminalId> = {
            let mut setters = self.setters.lock().expect("setters lock");
            let mut ids = Vec::new();
            setters.retain(|id, h| {
                let is = |s: &Option<Setter>| s.as_ref().is_some_and(|s| s.connection == connection);
                if is(&h.opener) {
                    h.opener = None;
                }
                if is(&h.buttons) {
                    h.buttons = None;
                    ids.push(*id);
                }
                h.opener.is_some() || h.buttons.is_some()
            });
            ids
        };
        if !heard.is_empty() {
            self.records.clear_buttons(&heard);
        }
        drop(_frames);
        // Its views' instances end, and their holds on the backends.
        self.plugins.views.disconnected(connection);
        self.plugins.trash.asks.disconnected(connection);
        self.transfers.disconnected(connection);
    }

    /// A guest starts with its tab list as of now recorded as sent: a client that never calls `state.sync` is not
    /// told of a change outside its view either.
    fn welcomed(&self, grant: &Grant, outbox: &crate::outbox::Outbox) {
        if matches!(grant, Grant::Guest { .. }) {
            let live = self.live_status();
            let full = self.model.snapshot(live.as_ref(), &mut || outbox.seq());
            crate::handlers::state::seed_tab_list(grant, &full, outbox);
        }
    }
}

impl TerminalsPort for State {
    /// Kills the project's terminals and takes them out of the registry at once (nothing resolves to them from here),
    /// forgets their agent tokens and drops its dormant tabs; the waits for the programs run on their own, each at
    /// most `CLOSE_WAIT`. Never blocks: handlers are synchronous.
    fn close_project(&self, project: &ProjectId) {
        let closing: Vec<Arc<Live>> = {
            let mut terminals = self.terminals.lock().expect("terminals lock");
            // A run of the project still starting ends when it registers.
            self.ended.lock().expect("ended lock").projects.insert(project.clone());
            let ids: Vec<TerminalId> = terminals.values().filter(|l| &l.project == project).map(|l| l.id).collect();
            ids.iter().filter_map(|id| terminals.remove(id)).collect()
        };
        // From the entries themselves: the project's records may be gone already.
        let stopped: Vec<TerminalId> = {
            let mut dormant = self.dormant.lock().expect("dormant lock");
            let ids = dormant.iter().filter(|(_, d)| &d.project == project).map(|(id, _)| *id).collect();
            dormant.retain(|_, d| &d.project != project);
            ids
        };
        for id in stopped {
            self.agents.forget(id);
        }
        let deadline = tokio::time::Instant::now() + crate::handlers::terminal::CLOSE_WAIT;
        for live in closing {
            self.agent_tokens.forget(live.id, live.run);
            live.close();
            let (terminals, agents) = (self.terminals.clone(), self.agents.clone());
            // The project's records are gone: its removal told the clients.
            tokio::spawn(async move {
                live.finish_close(&terminals, deadline, || {}).await;
                agents.forget(live.id);
            });
        }
    }
}

/// A state for tests: an in-memory model with the projects named (folder `/`) and one guest of each, `g1` of the
/// first and so on, scope all; fake terminals (programs that echo their input); events to a recording fanout.
#[cfg(test)]
pub(crate) struct Fake {
    pub state: Arc<State>,
    pub log: Arc<crate::terminal::fake::FakeLog>,
    pub mem: Arc<crate::ports::fake::MemModel>,
    pub fanout: Arc<crate::ports::fake::RecordingFanout>,
}

#[cfg(test)]
pub(crate) fn fake(projects: &[&str], script: crate::terminal::fake::FakeScript) -> Fake {
    fake_with(projects, script, |_, _| {})
}

/// [`fake`], with some of its ports replaced.
#[cfg(test)]
pub(crate) fn fake_with(
    projects: &[&str],
    script: crate::terminal::fake::FakeScript,
    adjust: impl FnOnce(&mut Ports, &mut Spawner),
) -> Fake {
    use crate::access::Scope;
    use crate::ports::fake::{MemModel, RecordingFanout};
    use crate::terminal::fake::{FakeBackend, ReplayGrid};
    let backend = FakeBackend::new(script);
    let log = backend.log.clone();
    let mut spawner = Spawner {
        backend: Some(Arc::new(backend)),
        grid: Arc::new(|c, r| Box::new(ReplayGrid::new(c, r))),
        env: Arc::new(Vec::new),
    };
    let mem = Arc::new(MemModel::default());
    for (n, p) in projects.iter().enumerate() {
        mem.seed_project(p, p, "/".into());
        mem.seed_guest(&ProjectId(p.to_string()), "Guest", Scope::All, [n as u8 + 1; 32]);
    }
    let fanout = Arc::new(RecordingFanout::default());
    let mut ports = Ports::mem(mem.clone(), fanout.clone());
    adjust(&mut ports, &mut spawner);
    let state = Arc::new(State::new(spawner, ports));
    mem.wire(fanout.clone(), state.live_status());
    Fake { state, log, mem, fanout }
}

/// [`fake`]'s state and log.
#[cfg(test)]
pub(crate) fn fake_state(
    projects: &[&str],
    script: crate::terminal::fake::FakeScript,
) -> (Arc<State>, Arc<crate::terminal::fake::FakeLog>) {
    let f = fake(projects, script);
    (f.state, f.log)
}

/// [`fake`] with plugin records and scripted backends (`plugins::fake::RecordingHosts`, or any `Hosts`).
#[cfg(test)]
pub(crate) fn fake_with_plugins(
    projects: &[&str],
    records: Vec<crate::plugins::record::PluginRecord>,
    hosts: Arc<dyn crate::plugins::ports::Hosts>,
) -> Fake {
    use crate::plugins::ports::PluginRecords as _;
    let f = fake_with(projects, crate::terminal::fake::FakeScript::default(), move |ports, _| {
        ports.plugins.hosts = hosts;
    });
    for r in records {
        f.mem.set_plugin(Arc::new(r));
    }
    f
}

/// A plugin backend's identity in tests: an app host, or a project host.
#[cfg(test)]
pub(crate) fn plugin(id: &str, project: Option<&str>) -> Identity {
    Identity::Plugin { id: agentloft_protocol::PluginId(id.into()), project: project.map(|p| ProjectId(p.into())) }
}

/// The owner's identity in tests: the `local` device.
#[cfg(test)]
pub(crate) fn owner() -> Identity {
    Identity::Owner { device: agentloft_protocol::DeviceId::local() }
}

/// Guest `g<n>` of [`fake`]: the guest of the n-th project named.
#[cfg(test)]
pub(crate) fn guest(n: u32) -> Identity {
    Identity::Guest { id: agentloft_protocol::GuestId(format!("g{n}")) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::fake::{MemModel, RecordingFanout};
    use crate::terminal::fake::FakeScript;
    use std::path::PathBuf;

    fn p1() -> ProjectId {
        ProjectId("p1".into())
    }

    fn shell(s: &State, project: &ProjectId) -> Result<TerminalId, String> {
        s.open(project, Launch::Shell, None, &owner(), 80, 24)
    }

    /// A close that finds another close of the tab mid-commit (the program exited and "close when it exits" claimed
    /// it) answers that one's outcome: it waits; if that close failed, it closes the tab itself; if that one committed,
    /// it answers ok. Never ok for a tab that stays.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_close_behind_another_answers_its_outcome() {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        let (failed, committed) = (shell(&s, &p1()).unwrap(), shell(&s, &p1()).unwrap());
        for (id, first_commits) in [(failed, false), (committed, true)] {
            assert!(s.ended.lock().unwrap().claim(id), "the first close claims tab {id:?}");
            let second = tokio::task::spawn_blocking({
                let s = s.clone();
                move || s.close(id)
            });
            std::thread::sleep(Duration::from_millis(100));
            assert!(!second.is_finished(), "the second close waits for the first one's outcome");
            settle(&s.ended, id, first_commits);
            let answer = second.await.unwrap();
            assert!(answer.is_ok(), "the second close of tab {id:?}: {:?}", answer.err().map(|e| format!("{e:?}")));
        }
        let records: Vec<TerminalId> = s.model.terminal_records().iter().map(|r| r.id).collect();
        assert!(!records.contains(&failed), "the second close closed the tab the first one failed to");
    }

    /// Waiting for a closing run to go holds only its own call: the runtime's other work goes on meanwhile, even with
    /// one worker.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn waiting_for_a_close_leaves_the_worker_to_others() {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        let id = shell(&s, &p1()).unwrap();
        let (started, waiting) = std::sync::mpsc::channel();
        let wait = tokio::spawn({
            let s = s.clone();
            async move {
                started.send(()).unwrap();
                s.wait_forgotten(id);
            }
        });
        waiting.recv().unwrap();
        let (ran, other) = std::sync::mpsc::channel();
        tokio::spawn(async move { ran.send(()).unwrap() });
        let went_on = other.recv_timeout(Duration::from_secs(1)).is_ok();
        s.close(id).unwrap();
        wait.await.unwrap();
        assert!(went_on, "another task ran while the wait went on");
    }

    #[tokio::test]
    async fn known_targets_resolve() {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        let id = shell(&s, &p1()).unwrap();
        assert_eq!(s.resolve(&Target::None), Some(Resolved::None));
        assert_eq!(s.resolve(&Target::Project(p1())), Some(Resolved::Project(p1())));
        let opener = owner();
        let place = crate::access::Place::Main;
        assert_eq!(
            s.resolve(&Target::Terminal(id)),
            Some(Resolved::Terminal { id, project: p1(), opener, place, private: false })
        );
    }

    #[tokio::test]
    async fn unknown_targets_do_not_resolve() {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        assert_eq!(s.resolve(&Target::Project(ProjectId("nope".into()))), None);
        assert_eq!(s.resolve(&Target::Terminal(TerminalId(4))), None);
    }

    #[tokio::test]
    async fn terminal_ids_count_up_and_start_in_the_projects_folder() {
        let (s, log) = fake_state(&["p1"], FakeScript::default());
        let cat = Launch::Command { argv: vec!["cat".into()] };
        assert_eq!(s.open(&p1(), cat, None, &owner(), 80, 24), Ok(TerminalId(1)));
        assert_eq!(s.open(&p1(), Launch::Shell, None, &owner(), 100, 30), Ok(TerminalId(2)));
        let spawns = log.spawns();
        assert_eq!(spawns[0].argv, Some(vec!["cat".to_string()]));
        assert_eq!(spawns[0].cwd, PathBuf::from("/"));
        assert_eq!((spawns[1].argv.clone(), spawns[1].cols, spawns[1].rows), (None, 100, 30));
        let records = s.model.terminal_records();
        assert_eq!(records.iter().map(|r| r.id).collect::<Vec<_>>(), vec![TerminalId(1), TerminalId(2)]);
        assert_eq!(records[0].opened_by, owner());
    }

    #[tokio::test]
    async fn opening_announces_the_layout_then_the_tab() {
        let f = fake(&["p1"], FakeScript::default());
        let (outbox, _) = crate::ports::fake::recording_outbox(f.mem.clone());
        f.fanout.add(Identity::LocalShell, outbox.clone());
        let id = shell(&f.state, &p1()).unwrap();
        let topics: Vec<(String, serde_json::Value)> = outbox
            .queued_text()
            .iter()
            .map(|t| serde_json::from_str::<serde_json::Value>(t).unwrap())
            .map(|v| (v["topic"].as_str().unwrap().to_string(), v["data"].clone()))
            .collect();
        assert_eq!(topics[0].0, "layout.changed");
        assert_eq!(topics[0].1["tabs"][0]["terminal"], id.0);
        assert_eq!(topics[1].0, "terminal.changed");
        assert_eq!(topics[1].1["state"]["kind"], "running");
    }

    #[tokio::test]
    async fn without_a_backend_nothing_opens_and_no_record_is_left() {
        let mem = Arc::new(MemModel::default());
        mem.seed_project("p", "P", "/".into());
        let none = State::new(Spawner::none(), Ports::mem(mem.clone(), Arc::new(RecordingFanout::default())));
        assert_eq!(shell(&none, &ProjectId("p".into())), Err("no pty backend in this build".into()));
        assert!(none.model.terminal_records().is_empty());
    }

    #[tokio::test]
    async fn a_folder_that_is_missing_or_a_file_opens_nothing() {
        let f = fake(&[], FakeScript::default());
        let file = std::env::current_exe().unwrap();
        for (n, dir) in [PathBuf::from("/nonexistent/agentloft-test-folder"), file].into_iter().enumerate() {
            let id = format!("gone{n}");
            f.mem.seed_project(&id, "Gone", dir.clone());
            let err = shell(&f.state, &ProjectId(id)).unwrap_err();
            assert_eq!(err, format!("the project's folder {} is not a directory", dir.display()));
        }
        assert!(f.log.spawns().is_empty(), "nothing started, so nothing starts in the home folder");
        assert!(f.state.model.terminal_records().is_empty());
    }

    #[tokio::test]
    async fn nothing_opens_once_the_daemon_is_shutting_down() {
        let (s, log) = fake_state(&["p1"], FakeScript::default());
        let first = shell(&s, &p1()).unwrap();
        s.close_all(Duration::from_secs(1)).await;
        assert!(s.terminal(first).is_none(), "closed and removed");
        assert_eq!(shell(&s, &p1()), Err(SHUTTING_DOWN.into()));
        assert_eq!(log.spawns().len(), 1, "nothing started after the close");
        assert!(s.terminals.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn close_all_waits_for_a_run_that_started_as_the_flag_flipped() {
        use crate::ports::CreateTab as _;
        use crate::terminal::fake::FAKE_HANGUP_GRACE;
        let f = fake(&["p1"], FakeScript { ignore_hangup: true, ..FakeScript::default() });
        // Started before the flag flipped, registered after it: an open racing the shutdown.
        let tab = f.state.records.create_tab(&p1(), Launch::Shell, None, &owner()).unwrap();
        let live = f.state.spawn(&tab, PathBuf::from("/"), ((80, 24), Colours::default()), 1, &|| true).unwrap();
        let started = tokio::time::Instant::now();
        f.state.shutting_down.store(true, Ordering::SeqCst);
        assert_eq!(f.state.register(live.clone()), Err(SHUTTING_DOWN.into()));
        assert!(f.state.terminal(tab.id).is_none(), "never registered");
        assert!(live.terminal.on_exit().borrow().is_none(), "still dying: it ignores the hangup");
        f.state.close_all(Duration::from_secs(10)).await;
        assert!(live.terminal.on_exit().borrow().is_some(), "close_all waited for its kill");
        assert!(started.elapsed() >= FAKE_HANGUP_GRACE);
    }
}
