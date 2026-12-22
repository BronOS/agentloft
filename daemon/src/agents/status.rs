//! The agents' status: one precedence for every window and guest, from what core knows of each tab's run and what its
//! adapter last reported. Core holds an agent's adapter running while the agent runs ([`HoldKind::Agent`]), follows
//! the adapter's backend ([`Readiness`]), and drops the sends a plugin may no longer make.
//!
//! Locks: [`Agents`]'s own lock is a leaf. Nothing outside it (the records, the gate, the backends, the viewers'
//! callback) is called while it is held: the state is read or changed under it, then it is released, then they are
//! told.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

use agentloft_protocol::{
    AgentNote, AgentStatus, DropReason, HostState, PluginId, PluginScope, ProjectId, SessionId, TabAgent, TerminalId,
};

use super::hook::Queue;
use super::{AgentClaim, Effective, Gate, unclaimed};
use crate::access::Resolved;
use crate::plugins::ports::{HoldGuard, HoldKind, HostKey, Hosts, Registry};
use crate::ports::{Model, Records};

/// How often a quiet run's terminal is looked at until its prompt is up.
const PROMPT_POLL: Duration = Duration::from_millis(100);

/// How an adapter's backend is doing, as its agents' status shows it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Readiness {
    /// Running, or not running and free to start on the next hook.
    #[default]
    Ready,
    /// Restarting after a crash, or stopping.
    Restarting,
    /// Crashed too often: started again only by the person.
    Failed,
    /// Turned off where the agent runs, or removed.
    Off,
}

/// What the precedence reads about one tab.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Facts {
    /// Its run exited or was stopped, or none started (a tab whose folder is missing starts nothing).
    pub ended: bool,
    pub resuming: bool,
    /// An adapter claims it.
    pub claimed: bool,
    pub adapter: Readiness,
    /// Hooks held while the adapter was away are still being replayed.
    pub replaying: bool,
    /// No report within its time after the spawn.
    pub silent: bool,
    /// The gate delivered a text and the adapter has not reported since.
    pub core_busy: bool,
    /// The adapter's last report.
    pub report: Option<AgentStatus>,
    /// A run that runs no hook before its first prompt has its prompt up (its terminal has bracketed paste on).
    pub prompt_up: bool,
}

/// What a tab shows, and whether it is the adapter's own report (which re-arms the gate).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Shown {
    pub status: AgentStatus,
    pub why: Option<AgentNote>,
    pub adapter_report: bool,
}

/// The one precedence: the first rule that matches wins.
pub fn precedence(f: &Facts) -> Shown {
    let core = |status, why| Shown { status, why, adapter_report: false };
    if f.ended {
        return core(AgentStatus::Exited, None);
    }
    if f.resuming {
        return core(AgentStatus::Starting, Some(AgentNote::Resuming));
    }
    if !f.claimed {
        return core(AgentStatus::Unknown, Some(AgentNote::NoAdapter));
    }
    match f.adapter {
        Readiness::Ready => {}
        Readiness::Restarting => return core(AgentStatus::Unknown, Some(AgentNote::AdapterRestarting)),
        Readiness::Failed => return core(AgentStatus::Unknown, Some(AgentNote::AdapterFailed)),
        Readiness::Off => return core(AgentStatus::Unknown, Some(AgentNote::AdapterOff)),
    }
    if f.replaying {
        return core(AgentStatus::Unknown, Some(AgentNote::Replaying));
    }
    if f.silent {
        return core(AgentStatus::Unknown, Some(AgentNote::NoStatusYet));
    }
    if f.core_busy {
        return core(AgentStatus::Busy, None);
    }
    match f.report {
        Some(status) => Shown { status, why: None, adapter_report: true },
        // An agent that says nothing before its first prompt waits for it once the prompt is up.
        None if f.prompt_up => core(AgentStatus::Waiting, None),
        None => core(AgentStatus::Starting, None),
    }
}

/// What the status needs of the gate.
pub trait GatePort: Send + Sync {
    fn report(&self, id: TerminalId, run: u32, eff: Effective);
    /// A report whose hook arrived at `at`.
    fn report_at(&self, id: TerminalId, run: u32, eff: Effective, at: Option<std::time::Instant>);
    fn drop_all(&self, id: TerminalId, why: DropReason);
    fn drop_sender(&self, plugin: &PluginId, why: DropReason);
    fn queued(&self, id: TerminalId) -> u16;
    /// What alone holds the tab's oldest text, when it is the person: their draft or their own turn.
    fn held(&self, id: TerminalId) -> Option<AgentNote>;
}

impl GatePort for Gate {
    fn report(&self, id: TerminalId, run: u32, eff: Effective) {
        Gate::report(self, id, run, eff)
    }
    fn report_at(&self, id: TerminalId, run: u32, eff: Effective, at: Option<std::time::Instant>) {
        Gate::report_at(self, id, run, eff, at)
    }
    fn drop_all(&self, id: TerminalId, why: DropReason) {
        Gate::drop_all(self, id, why)
    }
    fn drop_sender(&self, plugin: &PluginId, why: DropReason) {
        Gate::drop_sender(self, plugin, why)
    }
    fn queued(&self, id: TerminalId) -> u16 {
        Gate::queued(self, id)
    }
    fn held(&self, id: TerminalId) -> Option<AgentNote> {
        Gate::held(self, id)
    }
}

/// What the status needs of the tabs' records.
pub trait Tabs: Send + Sync {
    /// The agent claim of a tab.
    fn claim(&self, id: TerminalId) -> Option<AgentClaim>;
    /// The project a tab is in.
    fn project(&self, id: TerminalId) -> Option<ProjectId>;
    fn set_session(&self, id: TerminalId, run: u32, session: SessionId);
    /// The program's own title.
    fn set_title(&self, id: TerminalId, title: String);
    /// Every tab kept.
    fn terminals(&self) -> Vec<TerminalId>;
}

/// The daemon's tabs: the records and the model.
pub struct ModelTabs {
    pub records: Arc<dyn Records>,
    pub model: Arc<dyn Model>,
}

impl Tabs for ModelTabs {
    fn claim(&self, id: TerminalId) -> Option<AgentClaim> {
        self.records.claim(id)
    }
    fn project(&self, id: TerminalId) -> Option<ProjectId> {
        match self.model.resolve(&agentloft_protocol::Target::Terminal(id)) {
            Some(Resolved::Terminal { project, .. }) => Some(project),
            _ => None,
        }
    }
    fn set_session(&self, id: TerminalId, run: u32, session: SessionId) {
        self.records.set_session(id, run, session)
    }
    fn set_title(&self, id: TerminalId, title: String) {
        self.records.set_program_title(id, title)
    }
    fn terminals(&self) -> Vec<TerminalId> {
        self.model.terminal_records().into_iter().map(|t| t.id).collect()
    }
}

/// Writes a line in an adapter's log.
pub type Note = Arc<dyn Fn(&PluginId, &str) + Send + Sync>;

/// What [`Agents`] works with, given once the daemon has built it.
pub struct AgentsWiring {
    /// The daemon's data folder: the adapters' homes and skill folders are under `agents/` there.
    pub data: std::path::PathBuf,
    pub tabs: Arc<dyn Tabs>,
    pub hosts: Arc<dyn Hosts>,
    pub registry: Arc<dyn Registry>,
    pub gate: Arc<dyn GatePort>,
    /// A tab's agent changed: tell its viewers.
    pub changed: Arc<dyn Fn(TerminalId) + Send + Sync>,
    /// A line in an adapter's log.
    pub note: Note,
    /// How long after its spawn a run with no report shows `unknown`.
    pub no_status: Duration,
    /// Whether tab `id`'s run `run` has bracketed paste on: a quiet run's prompt is up.
    pub paste_on: Arc<dyn Fn(TerminalId, u32) -> bool + Send + Sync>,
    /// Core's own limit on one hook's call to the adapter.
    pub hook_wait: Duration,
}

pub(super) struct Wired {
    pub(super) w: AgentsWiring,
    pub(super) me: Weak<Agents>,
}

/// One tab's run, as the status knows it.
pub(super) struct Tab {
    pub(super) run: u32,
    pub(super) claim: AgentClaim,
    pub(super) key: HostKey,
    pub(super) project: ProjectId,
    pub(super) report: Option<AgentStatus>,
    pub(super) core_busy: bool,
    pub(super) ended: bool,
    pub(super) timed_out: bool,
    /// The run runs no hook before its first prompt (its adapter said so at launch or resume).
    pub(super) quiet: bool,
    /// A quiet run's prompt came up.
    pub(super) prompt_up: bool,
    pub(super) replaying: bool,
    /// A replayed answer said busy: when its hook arrived. The replay's end tells the gate so, before what the tab
    /// shows.
    pub(super) replay_busy: Option<std::time::Instant>,
    /// When the hook whose answer gave `report` arrived: the gate reads the agent's turns by their hooks' arrival.
    pub(super) report_at: Option<std::time::Instant>,
    /// A hook was dropped (its adapter never took it): it may have been the new prompt that clears the adapter's reply,
    /// so only a reply written after it came (this wall time, the latest such hook's) is shown.
    pub(super) reply_stale: Option<crate::ports::Time>,
    pub(super) queue: Queue,
    pub(super) hold: Option<HoldGuard>,
}

/// A run whose program is being started ([`Agents::starting`]).
pub struct StartingRun<'a> {
    agents: &'a Agents,
    id: TerminalId,
    run: u32,
}

impl Drop for StartingRun<'_> {
    fn drop(&mut self) {
        let mut inner = self.agents.lock();
        if inner.starting.get(&self.id).is_some_and(|(run, _)| *run == self.run) {
            inner.starting.remove(&self.id);
        }
    }
}

/// Lines logged once (per adapter and value), and at most so many of them.
#[derive(Default)]
pub(super) struct Once(HashSet<(PluginId, String)>);

const ONCE_CAP: usize = 256;

impl Once {
    /// True the first time: the line is to be written.
    pub(super) fn first(&mut self, plugin: &PluginId, what: &str) -> bool {
        self.0.len() < ONCE_CAP && self.0.insert((plugin.clone(), what.to_string()))
    }
}

#[derive(Default)]
pub(super) struct Inner {
    pub(super) tabs: HashMap<TerminalId, Tab>,
    /// By backend and project: an app adapter's one backend serves projects it may be on in or off.
    pub(super) ready: HashMap<(HostKey, ProjectId), Readiness>,
    pub(super) resuming: HashSet<TerminalId>,
    /// Runs whose program is being started, before [`Agents::started_with`]: their hooks so far. A quick program
    /// reports its first hook while its start is still being recorded.
    pub(super) starting: HashMap<TerminalId, (u32, Queue)>,
    /// The plugins that may send to agents now.
    senders: Option<HashSet<PluginId>>,
    pub(super) once: Once,
}

impl Inner {
    pub(super) fn readiness(&self, key: &HostKey, project: &ProjectId) -> Readiness {
        self.ready.get(&(key.clone(), project.clone())).copied().unwrap_or_default()
    }

    pub(super) fn facts(&self, id: TerminalId) -> Option<Facts> {
        let tab = self.tabs.get(&id)?;
        Some(Facts {
            ended: tab.ended,
            resuming: self.resuming.contains(&id),
            claimed: true,
            adapter: self.readiness(&tab.key, &tab.project),
            replaying: tab.replaying,
            silent: tab.timed_out && tab.report.is_none() && !tab.prompt_up,
            core_busy: tab.core_busy,
            report: tab.report,
            prompt_up: tab.prompt_up,
        })
    }
}

/// The agents' status, one precedence for every window and guest. Until [`Agents::wire`], it knows no agent.
#[derive(Default)]
pub struct Agents {
    pub(super) wired: OnceLock<Wired>,
    pub(super) inner: Mutex<Inner>,
    /// The skill folder each terminal's run was built with. Its lock is held over a build and a release, so a folder
    /// is never removed between the build that hands it out and the record that it is in use.
    pub(super) skills: Mutex<HashMap<TerminalId, (u32, std::path::PathBuf)>>,
}

/// A skill folder no run uses any more goes; called with the in-use lock held.
fn release(
    used: &mut HashMap<TerminalId, (u32, std::path::PathBuf)>,
    data: &std::path::Path,
    folder: Option<std::path::PathBuf>,
) {
    let Some(folder) = folder else { return };
    if !used.values().any(|(_, f)| *f == folder) {
        super::skills::release(data, &folder);
    }
}

/// Which backend serves an adapter's agents in a project.
pub fn adapter_key(registry: &dyn Registry, adapter: &PluginId, project: &ProjectId) -> HostKey {
    let per_project = registry.record(adapter).is_some_and(|r| r.scope() == PluginScope::Project);
    HostKey { plugin: adapter.clone(), project: per_project.then(|| project.clone()) }
}

/// The adapter's readiness for agents in `project`, from its record and its backend's state.
pub fn readiness(registry: &dyn Registry, hosts: &dyn Hosts, key: &HostKey, project: &ProjectId) -> Readiness {
    let Some(record) = registry.record(&key.plugin) else { return Readiness::Off };
    if !record.on.contains(project) {
        return Readiness::Off;
    }
    let status = hosts.status(&key.plugin).into_iter().find(|s| s.project == key.project);
    match status {
        Some(s) if s.state == HostState::Failed => Readiness::Failed,
        Some(s) if s.state == HostState::Stopping => Readiness::Restarting,
        // A restart after a crash is under way.
        Some(s) if s.state == HostState::Starting && s.restarts > 0 => Readiness::Restarting,
        // Ended with holds kept: a crash, its restart scheduled.
        Some(s) if s.state == HostState::Absent && s.last_exit.is_some() && !s.holds.is_empty() => {
            Readiness::Restarting
        }
        _ => Readiness::Ready,
    }
}

impl Agents {
    /// Gives the status what it works with, once; later calls change nothing. No run is live yet: every skill
    /// folder goes, and the home of every tab no longer kept. Then it follows the adapters' backends and the plugins'
    /// records.
    pub fn wire(self: &Arc<Self>, w: AgentsWiring) {
        let (hosts, registry) = (w.hosts.clone(), w.registry.clone());
        let (data, kept) = (w.data.clone(), w.tabs.terminals().into_iter().collect::<HashSet<_>>());
        if self.wired.set(Wired { w, me: Arc::downgrade(self) }).is_err() {
            return;
        }
        super::skills::sweep_all(&data);
        // The model must hold the stored tabs by now: a tab missing from it loses its home.
        super::home::sweep(&data, &|id| kept.contains(&id));
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::spawn(follow(Arc::downgrade(self), hosts, registry));
        }
    }

    /// Wired: its methods do what they say.
    pub fn is_wired(&self) -> bool {
        self.wired.get().is_some()
    }

    pub(super) fn w(&self) -> Option<&AgentsWiring> {
        self.wired.get().map(|w| &w.w)
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn changed(&self, id: TerminalId) {
        if let Some(w) = self.w() {
            (w.changed)(id);
        }
    }

    /// The tab's status may have changed by core's own doing: the gate hears it (never as the adapter's report),
    /// then the viewers.
    pub(super) fn tell(&self, id: TerminalId) {
        let Some(w) = self.w() else { return };
        let now = {
            let inner = self.lock();
            inner.tabs.get(&id).map(|t| t.run).zip(inner.facts(id))
        };
        if let Some((run, facts)) = now {
            let shown = precedence(&facts);
            w.gate.report(id, run, Effective { status: shown.status, adapter_report: false });
        }
        self.changed(id);
    }

    /// A tab's agent as the owner sees it; `None` for a tab no adapter claims (and before [`Agents::wire`]).
    pub fn view(&self, id: TerminalId) -> Option<TabAgent> {
        let w = self.w()?;
        let (claim, shown) = {
            let inner = self.lock();
            match (inner.tabs.get(&id), inner.facts(id)) {
                (Some(tab), Some(facts)) => (tab.claim.clone(), precedence(&facts)),
                _ => {
                    let resuming = inner.resuming.contains(&id);
                    drop(inner);
                    // No run since the daemon started: ended, unless one is resuming.
                    let claim = w.tabs.claim(id)?;
                    let facts = Facts { ended: !resuming, resuming, claimed: true, ..Facts::default() };
                    (claim, precedence(&facts))
                }
            }
        };
        let decl = w.registry.record(&claim.adapter).and_then(|r| r.manifest.contributes.agent.clone());
        let base = unclaimed(&claim.agent);
        Some(TabAgent {
            agent: claim.agent.clone(),
            label: decl.as_ref().map_or(base.label, |d| d.label.clone()),
            mark: decl.as_ref().map_or(base.mark, |d| d.mark.clone()),
            model: claim.model.clone(),
            status: shown.status,
            isolated: claim.isolated,
            adapter: Some(claim.adapter.clone()),
            effort: claim.effort.clone(),
            // A status note wins; else a text the person alone holds (their draft, their turn) says so.
            why: shown.why.or_else(|| w.gate.held(id)),
            queued: w.gate.queued(id),
            fresh_offer: false,
            name: None,
            opened_by: None,
        })
    }

    /// Run `run` of tab `id` is about to start: until the answer drops, its hooks are kept for the queue that
    /// [`Agents::started_with`] makes. Dropped without one (the program did not start), they go.
    pub fn starting(&self, id: TerminalId, run: u32) -> StartingRun<'_> {
        self.lock().starting.insert(id, (run, Queue::default()));
        StartingRun { agents: self, id, run }
    }

    /// A run started with this claim: the old run is forgotten, the adapter is held running while this one runs, and
    /// the time for its first report starts.
    pub fn started(&self, id: TerminalId, run: u32, claim: &AgentClaim) {
        self.started_with(id, run, claim, false);
    }

    /// As [`Agents::started`]; a `quiet` run runs no hook before its first prompt, so its terminal is watched until
    /// its prompt is up (bracketed paste on): it then shows waiting.
    pub fn started_with(&self, id: TerminalId, run: u32, claim: &AgentClaim, quiet: bool) {
        let Some(wired) = self.wired.get() else { return };
        let w = &wired.w;
        let Some(project) = w.tabs.project(id) else { return };
        let key = adapter_key(&*w.registry, &claim.adapter, &project);
        let ready = readiness(&*w.registry, &*w.hosts, &key, &project);
        let hold = w.hosts.hold(&key, HoldKind::Agent(id)).ok();
        let mut tab = Tab {
            run,
            claim: claim.clone(),
            key: key.clone(),
            project: project.clone(),
            report: None,
            core_busy: false,
            ended: false,
            timed_out: false,
            quiet,
            prompt_up: false,
            replaying: false,
            replay_busy: None,
            report_at: None,
            reply_stale: None,
            queue: Queue::default(),
            hold,
        };
        let old = {
            let mut inner = self.lock();
            inner.resuming.remove(&id);
            inner.ready.insert((key, project), ready);
            // The hooks that came while it started, in one step with the tab: the next goes behind them.
            if let Some((_, early)) = inner.starting.remove(&id).filter(|(of, _)| *of == run && ready != Readiness::Off)
            {
                tab.queue = early;
            }
            inner.tabs.insert(id, tab)
        };
        drop(old);
        self.kick(id);
        if tokio::runtime::Handle::try_current().is_ok() {
            let (me, wait) = (wired.me.clone(), w.no_status);
            tokio::spawn(async move {
                tokio::time::sleep(wait).await;
                if let Some(me) = me.upgrade() {
                    me.timed_out(id, run);
                }
            });
            if quiet {
                let me = wired.me.clone();
                tokio::spawn(async move {
                    loop {
                        tokio::time::sleep(PROMPT_POLL).await;
                        match me.upgrade() {
                            Some(me) if me.prompt_poll(id, run) => {}
                            _ => return,
                        }
                    }
                });
            }
        }
        self.tell(id);
    }

    /// Looks at a quiet run's terminal once: its prompt is up when it has bracketed paste on, and the run then shows
    /// waiting. False once there is nothing more to look for: the run ended or was replaced, its adapter reported, or
    /// its prompt is up.
    fn prompt_poll(&self, id: TerminalId, run: u32) -> bool {
        let looking = |inner: &Inner| {
            inner
                .tabs
                .get(&id)
                .is_some_and(|t| t.run == run && t.quiet && !t.ended && !t.prompt_up && t.report.is_none())
        };
        if !looking(&self.lock()) {
            return false;
        }
        let Some(w) = self.w() else { return false };
        // Outside the lock: the terminal's own lock is taken.
        if !(w.paste_on)(id, run) {
            return true;
        }
        {
            let mut inner = self.lock();
            if !looking(&inner) {
                return false;
            }
            if let Some(t) = inner.tabs.get_mut(&id) {
                t.prompt_up = true;
            }
        }
        self.tell(id);
        false
    }

    fn timed_out(&self, id: TerminalId, run: u32) {
        let shows = {
            let mut inner = self.lock();
            match inner.tabs.get_mut(&id) {
                Some(tab) if tab.run == run && !tab.ended => {
                    tab.timed_out = true;
                    tab.report.is_none()
                }
                _ => false,
            }
        };
        if shows {
            self.tell(id);
        }
    }

    /// A run ended: its hooks and texts waiting go, and the adapter is no longer held for it.
    pub fn ended(&self, id: TerminalId, run: u32) {
        let hold = {
            let mut inner = self.lock();
            inner.resuming.remove(&id);
            match inner.tabs.get_mut(&id) {
                Some(tab) if tab.run == run => {
                    tab.ended = true;
                    tab.queue.clear();
                    tab.hold.take()
                }
                _ => return,
            }
        };
        drop(hold);
        self.drop_skills(id, Some(run));
        if let Some(w) = self.w() {
            w.gate.drop_all(id, DropReason::Closed);
        }
        self.tell(id);
    }

    /// The tab closed: nothing of it is kept, its homes included.
    pub fn forget(&self, id: TerminalId) {
        let tab = {
            let mut inner = self.lock();
            inner.resuming.remove(&id);
            inner.tabs.remove(&id)
        };
        drop(tab);
        self.drop_skills(id, None);
        if let Some(w) = self.w() {
            super::home::remove(&w.data, id);
        }
    }

    /// Builds the skill folder for a run of `adapter`'s agent in this terminal (`skills::build`) and records it in use
    /// in one step: it stays while that run lives, and the run's earlier folder goes if no other run uses it.
    pub fn build_skills(
        &self,
        id: TerminalId,
        run: u32,
        adapter: &PluginId,
        project: &ProjectId,
        isolated: bool,
    ) -> std::io::Result<Option<std::path::PathBuf>> {
        let Some(w) = self.w() else { return Err(std::io::Error::other("agents are not wired")) };
        let mut used = self.skills.lock().unwrap_or_else(|e| e.into_inner());
        let folder = super::skills::build(&w.data, &*w.registry, adapter, project, isolated)?;
        let old = match &folder {
            Some(f) => used.insert(id, (run, f.clone())),
            None => used.remove(&id),
        };
        release(&mut used, &w.data, old.map(|(_, f)| f));
        Ok(folder)
    }

    /// Records a skill folder in use by a run, as `build_skills` does after its build.
    #[cfg(test)]
    pub(crate) fn uses_skills(&self, id: TerminalId, run: u32, folder: std::path::PathBuf) {
        let Some(w) = self.w() else { return };
        let mut used = self.skills.lock().unwrap();
        let old = used.insert(id, (run, folder));
        release(&mut used, &w.data, old.map(|(_, f)| f));
    }

    /// The terminal's run ended (that run, or with `None` any): its skill folder goes if no other run uses it.
    fn drop_skills(&self, id: TerminalId, run: Option<u32>) {
        let Some(w) = self.w() else { return };
        let mut used = self.skills.lock().unwrap_or_else(|e| e.into_inner());
        if used.get(&id).is_some_and(|(r, _)| run.is_none_or(|run| run == *r)) {
            let old = used.remove(&id).map(|(_, f)| f);
            release(&mut used, &w.data, old);
        }
    }

    /// The tab's agent is being resumed as `run`: it shows `starting` until a run starts or ends.
    pub fn resuming(&self, id: TerminalId, run: u32) {
        let _ = run;
        self.lock().resuming.insert(id);
        self.tell(id);
    }

    /// A resume (or a Run again) did not start a run: the tab's agent no longer shows `starting` for it.
    pub fn resume_failed(&self, id: TerminalId) {
        if self.lock().resuming.remove(&id) {
            self.tell(id);
        }
    }

    /// The gate delivered a text: core's own `busy` until the adapter reports again.
    pub fn delivered(&self, id: TerminalId, run: u32) {
        {
            let mut inner = self.lock();
            match inner.tabs.get_mut(&id) {
                Some(tab) if tab.run == run && !tab.ended => tab.core_busy = true,
                _ => return,
            }
        }
        self.tell(id);
    }

    /// The agent did not start on a delivery: core's own busy ends, and the tab shows the adapter's status again (with
    /// the gate's note).
    pub fn not_started(&self, id: TerminalId, run: u32) {
        {
            let mut inner = self.lock();
            match inner.tabs.get_mut(&id) {
                Some(tab) if tab.run == run && !tab.ended && tab.core_busy => tab.core_busy = false,
                _ => return,
            }
        }
        self.tell(id);
    }

    /// Something the tab shows changed (its queue): tell its viewers.
    pub fn touch(&self, id: TerminalId) {
        self.changed(id);
    }

    /// An adapter's backend for its agents in `project` is now `ready`. Turned off: their waiting hooks and texts go
    /// and it is no longer held for them. Back: hooks held while it was away are replayed, in order, and it is held
    /// again. Agents of the same backend in another project are not touched.
    pub fn adapter(&self, key: &HostKey, project: &ProjectId, ready: Readiness) {
        let Some(wired) = self.wired.get() else { return };
        let w = &wired.w;
        let (ids, off, kick, rehold, holds) = {
            let mut inner = self.lock();
            let was = inner.ready.insert((key.clone(), project.clone()), ready);
            let moved = was != Some(ready);
            let (mut ids, mut off, mut kick, mut rehold, mut holds) = (vec![], vec![], vec![], vec![], vec![]);
            for (id, tab) in inner.tabs.iter_mut().filter(|(_, t)| &t.key == key && &t.project == project && !t.ended) {
                if moved {
                    ids.push(*id);
                }
                match ready {
                    Readiness::Off if moved => {
                        tab.queue.clear();
                        (tab.replaying, tab.replay_busy) = (false, None);
                        holds.extend(tab.hold.take());
                        off.push(*id);
                    }
                    Readiness::Ready => {
                        if moved && !tab.queue.is_empty() {
                            tab.replaying = true;
                            kick.push(*id);
                        }
                        if tab.hold.is_none() {
                            rehold.push((*id, tab.run));
                        }
                    }
                    _ => {}
                }
            }
            (ids, off, kick, rehold, holds)
        };
        drop(holds);
        for id in &off {
            w.gate.drop_all(*id, DropReason::AdapterOff);
        }
        for (id, run) in rehold {
            let Ok(guard) = w.hosts.hold(key, HoldKind::Agent(id)) else { continue };
            let spare = {
                let mut inner = self.lock();
                match inner.tabs.get_mut(&id) {
                    Some(tab) if tab.run == run && !tab.ended && tab.hold.is_none() => tab.hold.replace(guard),
                    _ => Some(guard),
                }
            };
            drop(spare);
        }
        for id in kick {
            self.kick(id);
        }
        for id in ids {
            self.tell(id);
        }
    }

    /// The readiness of every backend that serves an agent now (of one plugin, or all), read again.
    fn refresh(&self, plugin: Option<&PluginId>) {
        let Some(w) = self.w() else { return };
        let keys: HashSet<(HostKey, ProjectId)> = {
            let inner = self.lock();
            inner
                .tabs
                .values()
                .filter(|t| !t.ended && plugin.is_none_or(|p| &t.key.plugin == p))
                .map(|t| (t.key.clone(), t.project.clone()))
                .collect()
        };
        for (key, project) in keys {
            let ready = readiness(&*w.registry, &*w.hosts, &key, &project);
            self.adapter(&key, &project, ready);
        }
    }

    /// The plugins that may send to agents now (on somewhere, with the right); one that no longer may loses its
    /// texts waiting.
    fn refresh_senders(&self) {
        let Some(w) = self.w() else { return };
        let now = may_send(&w.registry.manager().map(|m| m.records()).unwrap_or_default());
        let gone: Vec<PluginId> = {
            let mut inner = self.lock();
            let before = inner.senders.replace(now.clone()).unwrap_or_default();
            before.difference(&now).cloned().collect()
        };
        for plugin in gone {
            w.gate.drop_sender(&plugin, DropReason::SenderGone);
        }
    }
}

/// The plugins that may send to agents: on somewhere, with the right.
pub fn may_send(records: &[Arc<crate::plugins::record::PluginRecord>]) -> HashSet<PluginId> {
    use agentloft_protocol::ProtocolRight;
    records
        .iter()
        .filter(|r| !r.on.is_empty() && r.rights.protocol.contains(&ProtocolRight::AgentsSend))
        .map(|r| r.id.clone())
        .collect()
}

/// Follows the adapters' backends and the plugins' records for as long as the status lives.
async fn follow(me: Weak<Agents>, hosts: Arc<dyn Hosts>, registry: Arc<dyn Registry>) {
    use tokio::sync::broadcast::error::RecvError;
    // Subscribed before the first read, so no change falls between.
    let mut backends = hosts.changes();
    let mut records = registry.changes();
    let mut records_live = true;
    {
        let Some(me) = me.upgrade() else { return };
        me.refresh(None);
        me.refresh_senders();
    }
    loop {
        tokio::select! {
            got = backends.recv() => {
                let Some(me) = me.upgrade() else { return };
                match got {
                    Ok(change) => me.refresh(Some(&change.plugin)),
                    Err(RecvError::Lagged(_)) => me.refresh(None),
                    Err(RecvError::Closed) => return,
                }
            }
            got = records.changed(), if records_live => {
                let Some(me) = me.upgrade() else { return };
                if got.is_err() {
                    records_live = false;
                    continue;
                }
                me.refresh(None);
                me.refresh_senders();
            }
        }
    }
}

#[cfg(test)]
#[path = "status_tests.rs"]
mod tests;
