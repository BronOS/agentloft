//! The daemon's state: the ports to the domain (projects, terminal records, settings, access; `crate::ports`) and the
//! registry of running terminals.
//!
//! A terminal lives until `terminal.close` or daemon exit, not tied to a connection: a client that reloads or
//! reconnects attaches to the same terminal again.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{ProjectId, Target, TerminalId};
use tokio::sync::Semaphore;

use crate::access::{Grant, Identity, Lookup, Resolve, Resolved};
use crate::ports::{
    AccessStore, AgentTokens, Clock, Fanout, Launch, LiveStatus, Model, Projects, Records, Revoke, SettingsStore,
    TabState, Terminals as TerminalsPort,
};
use crate::router::ConnectionId;
use crate::server::Connections;
use crate::terminal::{Grid, PtyBackend, SpawnSpec, Terminal};
use crate::viewers::{AttachBucket, Live};

/// What `terminal.open` answers once the daemon has begun to exit.
pub const SHUTTING_DOWN: &str = "the daemon is shutting down";

/// Makes a grid of a size.
pub type GridFactory = Arc<dyn Fn(u16, u16) -> Box<dyn Grid> + Send + Sync>;

/// How terminals are started: the pty backend, the grid, and the environment children get.
#[derive(Clone)]
pub struct Spawner {
    /// `None`: this build has no pty backend, and opening a terminal fails.
    pub backend: Option<Arc<dyn PtyBackend>>,
    pub grid: GridFactory,
    /// The children's environment (`terminal::child_env` of the daemon's).
    pub env: Vec<(String, String)>,
}

impl Spawner {
    /// No backend: `terminal.open` answers `failed`.
    pub fn none() -> Spawner {
        Spawner { backend: None, grid: Arc::new(crate::terminal::default_grid), env: Vec::new() }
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
            settings_store: model,
            fanout,
            agent_tokens: not_built,
            clock: Arc::new(crate::ports::SystemClock),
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
    /// The running terminals.
    pub terminals: Terminals,
    spawner: Spawner,
    /// Set by `close_all`, under the terminals lock: from then on `open` starts nothing it would leave running.
    shutting_down: AtomicBool,
    /// What the terminal side keeps per connection, dropped when it disconnects.
    connections: Mutex<HashMap<ConnectionId, PerConnection>>,
}

/// A connection's attach tokens and snapshot build slot.
struct PerConnection {
    slot: Arc<Semaphore>,
    attaches: AttachBucket,
}

impl PerConnection {
    fn new() -> PerConnection {
        PerConnection { slot: Arc::new(Semaphore::new(1)), attaches: AttachBucket::new(tokio::time::Instant::now()) }
    }
}

/// The running terminals' states, for the model's tabs.
struct LiveRegistry(Terminals);

impl LiveStatus for LiveRegistry {
    fn status(&self, id: TerminalId) -> (u32, TabState) {
        let live = self.0.lock().expect("terminals lock").get(&id).cloned();
        match live.and_then(|l| l.exited()) {
            Some(code) => (1, TabState::Exited { code }),
            None => (1, TabState::Running),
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
        } = ports;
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
            terminals: Terminals::default(),
            spawner,
            shutting_down: AtomicBool::new(false),
            connections: Mutex::default(),
        }
    }

    fn per_connection<T>(&self, connection: ConnectionId, f: impl FnOnce(&mut PerConnection) -> T) -> T {
        let mut all = self.connections.lock().expect("connections lock");
        f(all.entry(connection).or_insert_with(PerConnection::new))
    }

    /// The connection's snapshot build slot: its snapshots are built one at a time, in order.
    pub fn snapshot_slot(&self, connection: ConnectionId) -> Arc<Semaphore> {
        self.per_connection(connection, |c| c.slot.clone())
    }

    /// Takes one of the connection's attach tokens, or answers the milliseconds until the next.
    pub fn take_attach(&self, connection: ConnectionId) -> Result<(), u32> {
        self.per_connection(connection, |c| c.attaches.take(tokio::time::Instant::now()))
    }

    /// What the running terminals are doing, for the model.
    pub fn live_status(&self) -> Arc<dyn LiveStatus> {
        Arc::new(LiveRegistry(self.terminals.clone()))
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
        let dir = self.model.project(project).ok_or("no such project")?.folder;
        // Checked here: the pty would start the program in the home folder instead.
        if !dir.is_dir() {
            return Err(format!("the project's folder {} is not a directory", dir.display()));
        }
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(SHUTTING_DOWN.into());
        }
        let backend = self.spawner.backend.as_ref().ok_or("no pty backend in this build")?;
        let argv = match &launch {
            Launch::Shell => None,
            Launch::Command { argv } => Some(argv.clone()),
        };
        let record = self.records.create_terminal(project, launch, title, by).map_err(|e| format!("{e:?}"))?;
        let id = record.id;
        let spec = SpawnSpec { argv, cwd: dir, cols, rows, env: self.spawner.env.clone() };
        let terminal = match Terminal::spawn(backend.as_ref(), (self.spawner.grid)(cols, rows), spec) {
            Ok(t) => t,
            Err(e) => {
                let _ = self.records.remove_terminal(id);
                return Err(format!("cannot start: {e}"));
            }
        };
        let live = Arc::new(Live::new(id, project.clone(), terminal));
        {
            // Checked again under the lock `close_all` sets it under: a terminal is either in its list or not started.
            let mut terminals = self.terminals.lock().expect("terminals lock");
            if self.shutting_down.load(Ordering::SeqCst) {
                drop(terminals);
                live.close();
                let _ = self.records.remove_terminal(id);
                return Err(SHUTTING_DOWN.into());
            }
            terminals.insert(id, live.clone());
        }
        live.watch_exit();
        self.records.opened(id);
        Ok(id)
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
            let terminals = self.terminals.clone();
            async move { live.finish_close(&terminals, deadline).await }
        });
        futures_util::future::join_all(waits).await;
    }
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
}

impl Connections for State {
    /// A connection that went away stops watching every terminal, and gives up any size it owned.
    fn disconnected(&self, connection: ConnectionId) {
        for live in self.all() {
            live.detach(connection);
        }
        self.connections.lock().expect("connections lock").remove(&connection);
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
    use crate::access::Scope;
    use crate::ports::fake::{MemModel, RecordingFanout};
    use crate::terminal::fake::{FakeBackend, ReplayGrid};
    let backend = FakeBackend::new(script);
    let log = backend.log.clone();
    let spawner = Spawner {
        backend: Some(Arc::new(backend)),
        grid: Arc::new(|c, r| Box::new(ReplayGrid::new(c, r))),
        env: Vec::new(),
    };
    let mem = Arc::new(MemModel::default());
    for (n, p) in projects.iter().enumerate() {
        mem.seed_project(p, p, "/".into());
        mem.seed_guest(&ProjectId(p.to_string()), "Guest", Scope::All, [n as u8 + 1; 32]);
    }
    let fanout = Arc::new(RecordingFanout::default());
    let state = Arc::new(State::new(spawner, Ports::mem(mem.clone(), fanout.clone())));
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

    #[tokio::test]
    async fn known_targets_resolve() {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        let id = shell(&s, &p1()).unwrap();
        assert_eq!(s.resolve(&Target::None), Some(Resolved::None));
        assert_eq!(s.resolve(&Target::Project(p1())), Some(Resolved::Project(p1())));
        assert_eq!(s.resolve(&Target::Terminal(id)), Some(Resolved::Terminal { id, project: p1() }));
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
    async fn opening_announces_the_tab_list_then_the_tab() {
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
        assert_eq!(topics[0].0, "tabs.changed");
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
}
