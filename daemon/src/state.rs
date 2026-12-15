//! The daemon's state, as far as the skeleton needs it: projects (an id, a name and a folder) and the registry of open
//! terminals, in memory. The SQLite store and its change events replace the projects half in Step 3.1.
//!
//! A terminal lives until `terminal.close` or daemon exit, not tied to a connection: a client that reloads or
//! reconnects attaches to the same terminal again.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{ProjectId, Target, TerminalId};

use crate::access::{Resolve, Resolved};
use crate::router::ConnectionId;
use crate::server::Connections;
use crate::terminal::{Grid, PtyBackend, SpawnSpec, Terminal};
use crate::viewers::Live;

/// A project: its display name and the folder its terminals start in (none: a terminal cannot be opened there).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Project {
    pub name: String,
    pub dir: Option<PathBuf>,
}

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

pub struct State {
    pub projects: Mutex<HashMap<ProjectId, Project>>,
    pub terminals: Terminals,
    spawner: Spawner,
    /// The last terminal id handed out; ids start at 1 and are never reused.
    last_terminal: AtomicU32,
    /// Set by `close_all`, under the terminals lock: from then on `open` starts nothing it would leave running.
    shutting_down: AtomicBool,
}

impl Default for State {
    fn default() -> Self {
        State::new(Spawner::none())
    }
}

impl State {
    pub fn new(spawner: Spawner) -> State {
        State {
            projects: Mutex::default(),
            terminals: Terminals::default(),
            spawner,
            last_terminal: AtomicU32::new(0),
            shutting_down: AtomicBool::new(false),
        }
    }

    /// Starts `argv` (the login shell when `None`) in the project's folder and registers it. Must run inside the
    /// daemon's runtime: the terminal's exit is watched by a task.
    pub fn open(
        &self,
        project: &ProjectId,
        argv: Option<Vec<String>>,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalId, String> {
        let dir = {
            let projects = self.projects.lock().expect("projects lock");
            let p = projects.get(project).ok_or("no such project")?;
            p.dir.clone().ok_or("this project has no folder to open a terminal in")?
        };
        // Checked here: the pty would start the program in the home folder instead.
        if !dir.is_dir() {
            return Err(format!("the project's folder {} is not a directory", dir.display()));
        }
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err(SHUTTING_DOWN.into());
        }
        let backend = self.spawner.backend.as_ref().ok_or("no pty backend in this build")?;
        let id = self
            .last_terminal
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_add(1))
            .map(|n| TerminalId(n + 1))
            .map_err(|_| "no terminal ids left; restart the daemon")?;
        let spec = SpawnSpec { argv, cwd: dir, cols, rows, env: self.spawner.env.clone() };
        let terminal = Terminal::spawn(backend.as_ref(), (self.spawner.grid)(cols, rows), spec)
            .map_err(|e| format!("cannot start: {e}"))?;
        let live = Arc::new(Live::new(id, project.clone(), terminal));
        {
            // Checked again under the lock `close_all` sets it under: a terminal is either in its list or not started.
            let mut terminals = self.terminals.lock().expect("terminals lock");
            if self.shutting_down.load(Ordering::SeqCst) {
                drop(terminals);
                live.close();
                return Err(SHUTTING_DOWN.into());
            }
            terminals.insert(id, live.clone());
        }
        live.watch_exit();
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
        match target {
            Target::None => Some(Resolved::None),
            Target::Project(id) => {
                self.projects.lock().expect("projects lock").contains_key(id).then(|| Resolved::Project(id.clone()))
            }
            Target::Terminal(id) => self
                .terminals
                .lock()
                .expect("terminals lock")
                .get(id)
                .map(|t| Resolved::Terminal { id: *id, project: t.project.clone() }),
        }
    }
}

impl Connections for State {
    /// A connection that went away stops watching every terminal, and gives up any size it owned.
    fn disconnected(&self, connection: ConnectionId) {
        for live in self.all() {
            live.detach(connection);
        }
    }
}

/// A state with projects whose folder is `/`, and fake terminals: programs that echo their input.
#[cfg(test)]
pub(crate) fn fake_state(
    projects: &[&str],
    script: crate::terminal::fake::FakeScript,
) -> (Arc<State>, Arc<crate::terminal::fake::FakeLog>) {
    use crate::terminal::fake::{FakeBackend, ReplayGrid};
    let backend = FakeBackend::new(script);
    let log = backend.log.clone();
    let spawner = Spawner {
        backend: Some(Arc::new(backend)),
        grid: Arc::new(|c, r| Box::new(ReplayGrid::new(c, r))),
        env: Vec::new(),
    };
    let state = State::new(spawner);
    for p in projects {
        state
            .projects
            .lock()
            .unwrap()
            .insert(ProjectId(p.to_string()), Project { name: p.to_string(), dir: Some("/".into()) });
    }
    (Arc::new(state), log)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::fake::FakeScript;

    #[tokio::test]
    async fn known_targets_resolve() {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        let id = s.open(&ProjectId("p1".into()), None, 80, 24).unwrap();
        assert_eq!(s.resolve(&Target::None), Some(Resolved::None));
        assert_eq!(
            s.resolve(&Target::Project(ProjectId("p1".into()))),
            Some(Resolved::Project(ProjectId("p1".into())))
        );
        assert_eq!(s.resolve(&Target::Terminal(id)), Some(Resolved::Terminal { id, project: ProjectId("p1".into()) }));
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
        let p1 = ProjectId("p1".into());
        assert_eq!(s.open(&p1, Some(vec!["cat".into()]), 80, 24), Ok(TerminalId(1)));
        assert_eq!(s.open(&p1, None, 100, 30), Ok(TerminalId(2)));
        let spawns = log.spawns();
        assert_eq!(spawns[0].argv, Some(vec!["cat".to_string()]));
        assert_eq!(spawns[0].cwd, PathBuf::from("/"));
        assert_eq!((spawns[1].argv.clone(), spawns[1].cols, spawns[1].rows), (None, 100, 30));
    }

    #[tokio::test]
    async fn a_project_without_a_folder_or_a_backend_opens_nothing() {
        let (s, log) = fake_state(&[], FakeScript::default());
        s.projects.lock().unwrap().insert(ProjectId("bare".into()), Project { name: "Bare".into(), dir: None });
        assert!(s.open(&ProjectId("bare".into()), None, 80, 24).unwrap_err().contains("no folder"));
        assert!(log.spawns().is_empty());
        let none = State::default();
        none.projects
            .lock()
            .unwrap()
            .insert(ProjectId("p".into()), Project { name: "P".into(), dir: Some("/".into()) });
        assert_eq!(none.open(&ProjectId("p".into()), None, 80, 24), Err("no pty backend in this build".into()));
    }

    #[tokio::test]
    async fn a_folder_that_is_missing_or_a_file_opens_nothing() {
        let (s, log) = fake_state(&[], FakeScript::default());
        let file = std::env::current_exe().unwrap();
        for dir in [PathBuf::from("/nonexistent/agentloft-test-folder"), file] {
            let project = Project { name: "Gone".into(), dir: Some(dir.clone()) };
            s.projects.lock().unwrap().insert(ProjectId("gone".into()), project);
            let err = s.open(&ProjectId("gone".into()), None, 80, 24).unwrap_err();
            assert_eq!(err, format!("the project's folder {} is not a directory", dir.display()));
        }
        assert!(log.spawns().is_empty(), "nothing started, so nothing starts in the home folder");
    }

    #[tokio::test]
    async fn nothing_opens_once_the_daemon_is_shutting_down() {
        let (s, log) = fake_state(&["p1"], FakeScript::default());
        let first = s.open(&ProjectId("p1".into()), None, 80, 24).unwrap();
        s.close_all(Duration::from_secs(1)).await;
        assert!(s.terminal(first).is_none(), "closed and removed");
        assert_eq!(s.open(&ProjectId("p1".into()), None, 80, 24), Err(SHUTTING_DOWN.into()));
        assert_eq!(log.spawns().len(), 1, "nothing started after the close");
        assert!(s.terminals.lock().unwrap().is_empty());
    }
}
