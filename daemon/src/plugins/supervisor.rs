//! The backends (ADR 0024, "Lifecycle"): each is `absent → starting → ready → stopping`, or `failed`. A call starts
//! one lazily; holds keep it up (a pending call, a view, a watch, a live child, a kept timer, the backend's own
//! `host.hold`), and with none for the idle time it is stopped. A backend that exits, breaks a frame, goes silent or
//! does not call `host.ready` in time has crashed: its calls are answered `unavailable` (`backendDown`), and while
//! holds remain it starts again after 1 s, 5 s, 30 s; the fourth crash within five minutes is `failed`.
//!
//! A plugin that keeps running (ADR 0064) has a hold of its own while it is on anywhere, and nobody has to call it:
//! after each change to the records, each stop and each turn-off that ends, its backend is started where it is absent.
//!
//! A stop: the `stop` call with its grace, then the link is closed, TERM to the group, a short grace, KILL.
//!
//! How a backend's process starts is a [`Launch`] (Deno, or an in-process fake), and how its link reaches the daemon
//! a [`Wire`] (the daemon's connection loop, or a test's). No lock is held across an await.

use std::collections::{HashMap, VecDeque};
use std::pin::Pin;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use agentloft_protocol::{
    CallFrom, CallId, CallPayload, ErrorCode, HoldId, HoldInfo, HostPlugin, HostReadyResult, HostState, HostStatus,
    LastExit, PluginCallData, PluginId, ProjectId, StopReason, SubId, WireError, reason,
};
use futures_util::FutureExt;
use futures_util::future::{BoxFuture, Shared};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{broadcast, oneshot, watch};

use super::click::Click;
use super::hub::Deps;
use super::link::{Ended, LinkError, Wired};
use super::ports::{HoldGuard, HoldKind, HostKey, Hosts, Registry, Subs};
use crate::ports::Clock;

/// How long a started backend has to call `host.ready`.
pub const READY: Duration = Duration::from_secs(10);
/// A backend with no hold for this long is stopped.
pub const IDLE: Duration = Duration::from_secs(60);
/// The waits before the first, second and third restart after a crash.
pub const BACKOFF: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(5), Duration::from_secs(30)];
/// Crashes counted within this window; one past [`MAX_CRASHES`] is `failed`.
pub const CRASH_WINDOW: Duration = Duration::from_secs(300);
pub const MAX_CRASHES: usize = 3;
/// The `stop` call's grace, then TERM's.
pub const STOP_GRACE: Duration = Duration::from_secs(5);
pub const TERM_GRACE: Duration = Duration::from_secs(2);
/// Explicit holds a plugin may keep, across all its backends.
pub const MAX_ASKED_HOLDS: usize = 8;

/// The timings, from the runtime's own values and the test knobs.
#[derive(Debug, Clone, Copy)]
pub struct Timings {
    pub ready: Duration,
    pub idle: Duration,
    pub backoff: [Duration; 3],
    pub stop_grace: Duration,
    pub term_grace: Duration,
}

impl Timings {
    pub fn from_knobs(k: &super::knobs::Knobs) -> Timings {
        let ms = |v: Option<u32>, d: Duration| v.map_or(d, |v| Duration::from_millis(v.into()));
        Timings {
            ready: ms(k.ready_ms, READY),
            idle: ms(k.idle_ms, IDLE),
            backoff: k.backoff_ms.map_or(BACKOFF, |b| b.map(|v| Duration::from_millis(v.into()))),
            stop_grace: ms(k.stop_grace_ms, STOP_GRACE),
            term_grace: TERM_GRACE,
        }
    }
}

// ---- how a backend runs -------------------------------------------------------------------------------------------

/// How a backend's process ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Exit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
}

/// A started backend's process: its group is signalled, its end awaited.
pub trait Process: Send + Sync {
    /// TERM (`false`) or KILL (`true`) to the process group.
    fn signal(&self, kill: bool);
    /// Resolves with how it ended (every call, also after it ended).
    fn exited(&self) -> BoxFuture<'static, Exit>;
}

/// A started backend: its stdout and stdin, and its process.
pub struct Launched {
    pub input: Pin<Box<dyn AsyncRead + Send>>,
    pub output: Pin<Box<dyn AsyncWrite + Send>>,
    pub pid: Option<u32>,
    pub process: Arc<dyn Process>,
}

/// Starts a backend's process.
pub trait Launch: Send + Sync {
    fn launch(&self, key: &HostKey) -> Result<Launched, WireError>;
    /// What a launch needs once for all backends and may take seconds: done before the backend's lock is taken, since a
    /// window's calls wait for that lock.
    fn prepare(&self) -> Result<(), WireError> {
        Ok(())
    }
    /// A line of the daemon's own about `key`'s backend (started, stopped, crashed) for its plugin's log.
    fn note(&self, key: &HostKey, text: &str) {
        let _ = (key, text);
    }
}

/// How a backend's link reaches the daemon.
pub trait Wire: Send + Sync {
    /// Serves the link until it ends; refused when there is no daemon to serve it.
    fn serve(&self, key: &HostKey, link: Wired) -> Result<(), WireError>;
    /// Sends a `plugin.call` on the backend's link; false when it has none open.
    fn send(&self, key: &HostKey, call: &PluginCallData) -> bool;
    /// Closes the backend's link as a stop (4403).
    fn close(&self, key: &HostKey);
}

/// A deadline as the tokio clock counts: the time left from now (so a paused test clock counts it too).
fn on_tokio(deadline: Instant) -> tokio::time::Instant {
    tokio::time::Instant::now() + deadline.saturating_duration_since(Instant::now())
}

/// How many stops of its backend's start a call waits through before it gives up.
const STOPS_A_CALL_WAITS: u32 = 3;

fn backend_down(why: &str) -> WireError {
    WireError::new(ErrorCode::Unavailable, why.to_string()).because(reason::BACKEND_DOWN)
}

fn refused(why: &str) -> WireError {
    WireError::new(ErrorCode::Refused, why.to_string())
}

// ---- the supervisor -----------------------------------------------------------------------------------------------

struct Pending {
    from: Option<CallFrom>,
    /// The person's act it carries.
    act: Option<Arc<Click>>,
    answer: oneshot::Sender<Result<serde_json::Value, WireError>>,
    /// The most its answer may be, serialized.
    max: usize,
}

/// A turn-off under way: its id, the plugin, and the project (none: all of the plugin's backends).
type TurningOff = (u64, PluginId, Option<ProjectId>);

/// A command's answer carries its stdout and stderr (1 MiB each) as base64; any other answer is a plugin message.
const COMMAND_ANSWER_MAX: usize = 2 * (1usize << 20).div_ceil(3) * 4 + 64 * 1024;

fn answer_max(what: &CallPayload) -> usize {
    match what {
        CallPayload::Command { .. } => COMMAND_ANSWER_MAX,
        _ => super::ports::MAX_PLUGIN_DATA,
    }
}

#[derive(Default)]
struct Inner {
    state: Option<HostState>,
    since: i64,
    pid: Option<u32>,
    restarts: u32,
    /// When the recent crashes were, on the tokio clock.
    crashes: VecDeque<tokio::time::Instant>,
    last_exit: Option<LastExit>,
    /// The current run; a task of an older run changes nothing.
    run: u64,
    process: Option<Arc<dyn Process>>,
    holds: HashMap<u64, (HoldKind, Option<String>)>,
    next_hold: u64,
    pending: HashMap<u32, Pending>,
    /// Calls on their way to the backend (waiting for a stop, a start, its ready): like a hold, they keep the idle
    /// stop off, so a backend that just became ready is not stopped before they are sent.
    waiting: u32,
    subs: Arc<Subs>,
    /// Bumped whenever the holds change, so an idle timer knows it is stale.
    idle_epoch: u64,
    /// Stops begun, so a call that waited knows one came (and maybe went) meanwhile.
    stops: u64,
    /// The current run's crash is waited out. Only that run's timer ends it, or the next start.
    restart_scheduled: bool,
    /// The stop under way: one task a run, owned here, which every caller awaits (a dropped caller drops only its
    /// wait).
    stopping: Option<Shared<BoxFuture<'static, ()>>>,
}

impl Inner {
    fn state(&self) -> HostState {
        self.state.unwrap_or(HostState::Absent)
    }

    fn running(&self) -> bool {
        matches!(self.state(), HostState::Starting | HostState::Ready)
    }

    fn idle(&self) -> bool {
        self.holds.is_empty() && self.pending.is_empty() && self.waiting == 0
    }
}

struct Host {
    key: HostKey,
    inner: Mutex<Inner>,
    /// Ticks on every state change of this backend.
    changed: watch::Sender<u64>,
}

impl Host {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().expect("host lock")
    }
}

/// The [`Hosts`] port.
pub struct Supervisor {
    me: Weak<Supervisor>,
    registry: Arc<dyn Registry>,
    launch: Arc<dyn Launch>,
    wire: Arc<dyn Wire>,
    clock: Arc<dyn Clock>,
    timings: Timings,
    hosts: Mutex<HashMap<HostKey, Arc<Host>>>,
    changes: broadcast::Sender<agentloft_protocol::HostChangedData>,
    next_call: std::sync::atomic::AtomicU32,
    /// The plugins' programs: a backend's are killed when it ends.
    children: std::sync::OnceLock<Arc<super::procs::children::Children>>,
    /// Taken by `host.hold` alone: the count across a plugin's backends and the new hold are one step.
    hold_gate: Mutex<()>,
    /// Turn-offs under way (`Hosts::turning_off`): their backends do not start.
    off: Arc<Mutex<Vec<TurningOff>>>,
    next_off: std::sync::atomic::AtomicU64,
    /// A stop or a turn-off ended: what keeps running may be absent now.
    look: Arc<tokio::sync::Notify>,
    /// The daemon is exiting: nothing starts any more.
    exiting: std::sync::atomic::AtomicBool,
}

impl Supervisor {
    pub fn new(
        registry: Arc<dyn Registry>,
        launch: Arc<dyn Launch>,
        wire: Arc<dyn Wire>,
        clock: Arc<dyn Clock>,
        timings: Timings,
    ) -> Arc<Supervisor> {
        Arc::new_cyclic(|me| Supervisor {
            me: me.clone(),
            registry,
            launch,
            wire,
            clock,
            timings,
            hosts: Mutex::default(),
            hold_gate: Mutex::default(),
            changes: broadcast::channel(64).0,
            next_call: std::sync::atomic::AtomicU32::new(0),
            children: std::sync::OnceLock::new(),
            off: Arc::default(),
            next_off: std::sync::atomic::AtomicU64::new(0),
            look: Arc::default(),
            exiting: std::sync::atomic::AtomicBool::new(false),
        })
    }

    /// The programs a backend's end kills.
    pub fn kill_children_with(&self, children: Arc<super::procs::children::Children>) {
        let _ = self.children.set(children);
    }

    fn host(&self, key: &HostKey) -> Arc<Host> {
        let mut hosts = self.hosts.lock().expect("hosts lock");
        hosts
            .entry(key.clone())
            .or_insert_with(|| {
                Arc::new(Host { key: key.clone(), inner: Mutex::default(), changed: watch::channel(0).0 })
            })
            .clone()
    }

    /// Whether `key`'s host lock is held right now (for tests).
    #[cfg(test)]
    pub(crate) fn host_locked(&self, key: &HostKey) -> bool {
        self.existing(key).is_some_and(|h| h.inner.try_lock().is_err())
    }

    fn existing(&self, key: &HostKey) -> Option<Arc<Host>> {
        self.hosts.lock().expect("hosts lock").get(key).cloned()
    }

    fn mint_call(&self) -> u32 {
        // Wraps past u32::MAX, skipping 0; a pending call that old does not exist (calls end by their deadline).
        loop {
            let n = self.next_call.fetch_add(1, std::sync::atomic::Ordering::Relaxed).wrapping_add(1);
            if n != 0 {
                return n;
            }
        }
    }

    /// Records a state change: `since`, the watchers, the broadcast.
    fn set_state(&self, host: &Host, inner: &mut Inner, state: HostState) {
        if inner.state() != state || inner.state.is_none() {
            inner.state = Some(state);
            inner.since = self.clock.now().0;
        }
        let status = status_of(&host.key, inner);
        host.changed.send_modify(|n| *n += 1);
        let _ =
            self.changes.send(agentloft_protocol::HostChangedData { plugin: host.key.plugin.clone(), host: status });
    }

    // ---- starting --------------------------------------------------------------------------------------------

    /// A linked plugin's folder read again (outside any lock, off the async workers: a big folder takes a while),
    /// then [`Supervisor::start_as`].
    async fn start_fresh(&self, host: &Arc<Host>, word: &str, after_crash: bool) -> Result<(), WireError> {
        if host.lock().state() == HostState::Absent {
            let (registry, plugin, launch) = (self.registry.clone(), host.key.plugin.clone(), self.launch.clone());
            let reloaded =
                tokio::task::spawn_blocking(move || registry.reload_linked(&plugin).and_then(|_| launch.prepare()))
                    .await
                    .unwrap_or_else(|_| Err(backend_down("the plugin's folder could not be read")));
            if let Err(e) = reloaded {
                self.launch.note(&host.key, &format!("did not start: {}", e.message));
                return Err(e);
            }
        }
        self.start_as(host, word, after_crash)
    }

    /// [`Supervisor::start`], its log line saying `word` (`started`, `restarted`); `after_crash`: a restart after a
    /// crash, which `restarts` counts (any other start begins the count again).
    fn start_as(&self, host: &Arc<Host>, word: &str, after_crash: bool) -> Result<(), WireError> {
        let mut inner = host.lock();
        match inner.state() {
            HostState::Starting | HostState::Ready => return Ok(()),
            HostState::Stopping => return Err(backend_down("the backend is stopping")),
            HostState::Failed => return Err(backend_down("the backend failed: restart it from its page")),
            HostState::Absent => {}
        }
        let key = &host.key;
        if let Some(why) = self.held_off(key) {
            return Err(refused(why));
        }
        let record = self.registry.record(&key.plugin).ok_or_else(|| refused("no such plugin"))?;
        let on = match &key.project {
            Some(p) => record.on.contains(p),
            None => !record.on.is_empty(),
        };
        if !on {
            return Err(refused("the plugin is not on there"));
        }
        let launched = self.launch.launch(key);
        let launched = launched.inspect_err(|e| self.launch.note(key, &format!("did not start: {}", e.message)))?;
        let link = super::link::wire(launched.input, launched.output, super::link::Side::Daemon);
        let ended = link.ended.clone();
        if let Err(e) = self.wire.serve(key, link) {
            launched.process.signal(true);
            self.launch.note(key, &format!("did not start: {}", e.message));
            return Err(e);
        }
        match launched.pid {
            Some(pid) => self.launch.note(key, &format!("{word} (pid {pid})")),
            None => self.launch.note(key, word),
        }
        inner.run += 1;
        if !after_crash {
            inner.restarts = 0;
        }
        inner.pid = launched.pid;
        inner.process = Some(launched.process.clone());
        inner.subs = Arc::new(Subs::after(&inner.subs));
        inner.restart_scheduled = false;
        let run = inner.run;
        self.set_state(host, &mut inner, HostState::Starting);
        drop(inner);
        self.watch_run(host.clone(), run, launched.process, ended);
        Ok(())
    }

    /// Why no backend of `key` may start now, whoever asks.
    fn held_off(&self, key: &HostKey) -> Option<&'static str> {
        if self.exiting.load(std::sync::atomic::Ordering::SeqCst) {
            return Some("agentloft is stopping");
        }
        let off = self.off.lock().expect("off lock").iter().any(|(_, plugin, project)| {
            *plugin == key.plugin && project.as_ref().is_none_or(|p| key.project.as_ref() == Some(p))
        });
        off.then_some("the plugin is being turned off")
    }

    // ---- plugins that keep running -----------------------------------------------------------------------------

    /// One look at every plugin that keeps running: held and started where it is absent, and let go where it is on
    /// nowhere any more, or no longer asks for it.
    async fn look_after_kept(&self) {
        let kept = self.registry.kept();
        let hosts: Vec<Arc<Host>> = self.hosts.lock().expect("hosts lock").values().cloned().collect();
        for host in hosts.iter().filter(|h| !kept.contains(&h.key.plugin)) {
            let mut inner = host.lock();
            let before = inner.holds.len();
            inner.holds.retain(|_, (kind, _)| *kind != HoldKind::Kept);
            if inner.holds.len() != before {
                inner.idle_epoch += 1;
                self.maybe_idle(host, &mut inner);
            }
        }
        // Together: one that is slow to start holds up no other.
        let kept = kept.into_iter().map(|plugin| self.keep(HostKey { plugin, project: None }));
        futures_util::future::join_all(kept).await;
    }

    /// Holds one, and starts it where it is absent. Not one that waits out a crash, or that failed: those come back as
    /// any other backend with a hold does.
    async fn keep(&self, key: HostKey) {
        let host = self.host(&key);
        {
            let mut inner = host.lock();
            if !inner.holds.values().any(|(kind, _)| *kind == HoldKind::Kept) {
                inner.next_hold += 1;
                let id = inner.next_hold;
                inner.holds.insert(id, (HoldKind::Kept, None));
                inner.idle_epoch += 1;
            }
            // A stop for new code or a turn-off forgets the crashes, and with them the wait.
            let waits = inner.restart_scheduled && !inner.crashes.is_empty();
            if inner.state() != HostState::Absent || waits || self.held_off(&key).is_some() {
                return;
            }
        }
        // Refused (turned off meanwhile, a folder that cannot be read): no crash; the next change looks again.
        if let Err(e) = self.start_fresh(&host, "started", false).await
            && e.code != ErrorCode::Refused
        {
            let mut inner = host.lock();
            if inner.state() == HostState::Absent {
                self.crashed(&host, &mut inner, format!("did not start: {}", e.message));
            }
        }
    }

    /// Watches one run: its process's end, its link's end, and the ready deadline.
    fn watch_run(
        &self,
        host: Arc<Host>,
        run: u64,
        process: Arc<dyn Process>,
        mut ended: watch::Receiver<Option<Ended>>,
    ) {
        let me = self.me.clone();
        let ready = self.timings.ready;
        tokio::spawn(async move {
            let exited = process.exited();
            tokio::pin!(exited);
            let deadline = tokio::time::sleep(ready);
            tokio::pin!(deadline);
            let mut readied = false;
            let why = loop {
                tokio::select! {
                    exit = &mut exited => break Why::Exited(exit),
                    changed = ended.changed() => {
                        let gone = changed.is_err();
                        let end = ended.borrow().clone();
                        match end {
                            Some(Ended::Closed(Some(4403))) => {}
                            Some(end) => break Why::Link(end),
                            None if gone => break Why::Link(Ended::Eof),
                            None => {}
                        }
                    }
                    () = &mut deadline, if !readied => {
                        if host.lock().state() == HostState::Starting {
                            break Why::NoReady;
                        }
                        readied = true;
                    }
                }
            };
            let Some(me) = me.upgrade() else { return };
            // A crash, unless this run is being stopped (the stop path owns its end) or is over.
            let exit = match why {
                Why::Exited(exit) => exit,
                _ => {
                    process.signal(true);
                    process.exited().await
                }
            };
            me.ended(&host, run, why_text(&why), exit);
        });
    }

    /// A run ended. Unless it was stopped, that is a crash.
    fn ended(&self, host: &Arc<Host>, run: u64, why: String, exit: Exit) {
        let mut inner = host.lock();
        if inner.run != run || inner.state() == HostState::Stopping || !inner.running() {
            return;
        }
        let crashed = format!("crashed: {why} ({})", exit_text(exit));
        self.end_run(&host.key, &mut inner, exit, why);
        self.crashed(host, &mut inner, crashed);
    }

    /// A crash (a run that ended unasked, or a restart after one that could not start): counted; past the limit the
    /// backend is failed, else, while it is held, started again after the backoff.
    fn crashed(&self, host: &Arc<Host>, inner: &mut Inner, crashed: String) {
        let now = tokio::time::Instant::now();
        inner.crashes.push_back(now);
        while inner.crashes.front().is_some_and(|t| now.duration_since(*t) > CRASH_WINDOW) {
            inner.crashes.pop_front();
        }
        if inner.crashes.len() > MAX_CRASHES {
            let failed = format!(
                "{crashed}; failed: {} crashes within 5 minutes, restart it from its page",
                inner.crashes.len()
            );
            self.launch.note(&host.key, &failed);
            self.set_state(host, inner, HostState::Failed);
            return;
        }
        self.set_state(host, inner, HostState::Absent);
        if inner.holds.is_empty() {
            self.launch.note(&host.key, &format!("{crashed}; it starts again when next needed"));
        } else if inner.restart_scheduled {
            self.launch.note(&host.key, &crashed);
        } else {
            inner.restart_scheduled = true;
            let wait = self.timings.backoff[(inner.crashes.len() - 1).min(2)];
            self.launch.note(&host.key, &format!("{crashed}; it restarts in {}", wait_text(wait)));
            let (me, host) = (self.me.clone(), host.clone());
            let run = inner.run;
            tokio::spawn(async move {
                tokio::time::sleep(wait).await;
                let Some(me) = me.upgrade() else { return };
                {
                    let mut inner = host.lock();
                    if inner.run != run {
                        // A call started it meanwhile. Has that run crashed too, the wait under way is its own.
                        return;
                    }
                    if inner.state() != HostState::Absent || inner.holds.is_empty() {
                        inner.restart_scheduled = false;
                        return;
                    }
                    inner.restarts += 1;
                }
                if let Err(e) = me.start_fresh(&host, "restarted after a crash", true).await {
                    let mut inner = host.lock();
                    if inner.run == run {
                        inner.restart_scheduled = false;
                    }
                    if e.code == ErrorCode::Refused {
                        // Refused (being turned off, no longer on): no crash, and no more tries; the next call
                        // starts it, when it may.
                        me.launch.note(&host.key, &format!("not restarted: {}", e.message));
                    } else if inner.state() == HostState::Absent {
                        // Not started (Deno gone, a broken linked manifest): a crash too, retried or failed.
                        me.crashed(&host, &mut inner, format!("did not restart: {}", e.message));
                    }
                }
            });
        }
    }

    /// What every end of a run does: pending calls answered, subscriptions and the backend's own holds ended, the
    /// process forgotten (answering a oneshot never blocks, so this runs under the host's lock).
    fn end_run(&self, key: &HostKey, inner: &mut Inner, exit: Exit, why: String) {
        // Its programs die with it.
        if let Some(children) = self.children.get() {
            children.kill_all(key);
        }
        for (_, p) in inner.pending.drain() {
            let _ = p.answer.send(Err(backend_down("the backend ended")));
        }
        inner.subs.clear();
        inner.holds.retain(|_, (kind, _)| !matches!(kind, HoldKind::Asked(_) | HoldKind::Watch(_) | HoldKind::SignIn));
        inner.idle_epoch += 1;
        inner.process = None;
        inner.pid = None;
        inner.last_exit = Some(LastExit { code: exit.code, signal: exit.signal.map(signal_name), why });
    }

    /// Waits while the backend is stopping.
    async fn until_stopped(&self, host: &Arc<Host>, deadline: tokio::time::Instant) -> Result<(), WireError> {
        let mut changed = host.changed.subscribe();
        while host.lock().state() == HostState::Stopping {
            match tokio::time::timeout_at(deadline, changed.changed()).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => return Err(backend_down("the backend is gone")),
                Err(_) => return Err(WireError::new(ErrorCode::Timeout, "the backend did not stop in time")),
            }
        }
        Ok(())
    }

    /// Waits until the backend is ready, or refuses.
    async fn until_ready(&self, host: &Arc<Host>, deadline: tokio::time::Instant) -> Result<(), WireError> {
        let mut changed = host.changed.subscribe();
        loop {
            match host.lock().state() {
                HostState::Ready => return Ok(()),
                HostState::Starting => {}
                _ => return Err(backend_down("the backend is not running")),
            }
            match tokio::time::timeout_at(deadline, changed.changed()).await {
                Ok(Ok(())) => {}
                Ok(Err(_)) => return Err(backend_down("the backend is gone")),
                Err(_) => return Err(WireError::new(ErrorCode::Timeout, "the backend did not start in time")),
            }
        }
    }

    // ---- holds and idleness ------------------------------------------------------------------------------------

    fn add_hold(&self, host: &Arc<Host>, kind: HoldKind, why: Option<String>) -> Result<HoldGuard, WireError> {
        let mut inner = host.lock();
        // A page waits on a failed backend: its hold is what makes the person's "Start again" start it (row 9).
        let page_on_failed = matches!(kind, HoldKind::View(_)) && inner.state() == HostState::Failed;
        if !inner.running() && !page_on_failed {
            return Err(backend_down("the backend is not running"));
        }
        inner.next_hold += 1;
        let id = inner.next_hold;
        inner.holds.insert(id, (kind, why));
        inner.idle_epoch += 1;
        let (me, host) = (self.me.clone(), host.clone());
        Ok(HoldGuard::new(move || {
            if let Some(me) = me.upgrade() {
                let mut inner = host.lock();
                if inner.holds.remove(&id).is_some() {
                    inner.idle_epoch += 1;
                    me.maybe_idle(&host, &mut inner);
                }
            }
        }))
    }

    /// With nothing held, the idle stop is armed; any hold or call meanwhile disarms it.
    fn maybe_idle(&self, host: &Arc<Host>, inner: &mut Inner) {
        if !inner.running() || !inner.idle() {
            return;
        }
        let (epoch, run) = (inner.idle_epoch, inner.run);
        let (me, host) = (self.me.clone(), host.clone());
        let idle = self.timings.idle;
        tokio::spawn(async move {
            tokio::time::sleep(idle).await;
            let Some(me) = me.upgrade() else { return };
            // Checked and set `stopping` under one lock, so a hold or call taken meanwhile is never stopped.
            let still = move |inner: &Inner| inner.idle_epoch == epoch && inner.run == run && inner.idle();
            me.stop_if(host, StopReason::Idle, still).await;
        });
    }

    // ---- calls -------------------------------------------------------------------------------------------------

    async fn call_ready(
        &self,
        host: Arc<Host>,
        what: CallPayload,
        from: Option<CallFrom>,
        act: Option<Arc<Click>>,
        deadline: Instant,
    ) -> Result<serde_json::Value, WireError> {
        let deadline = on_tokio(deadline);
        self.until_ready(&host, deadline).await?;
        let call = self.mint_call();
        let (tx, rx) = oneshot::channel();
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        let max = answer_max(&what);
        let data = PluginCallData {
            plugin: host.key.plugin.clone(),
            call: CallId(call),
            from: from.clone(),
            deadline: Some(u32::try_from(left.as_millis()).unwrap_or(u32::MAX)),
            what,
        };
        {
            let mut inner = host.lock();
            if inner.state() != HostState::Ready {
                return Err(backend_down("the backend is not running"));
            }
            inner.pending.insert(call, Pending { from, act: act.clone(), answer: tx, max });
            inner.idle_epoch += 1;
        }
        // Past its deadline, or given up by its caller (cancelled, its connection closed: this future is dropped), the
        // call is forgotten and the backend hears `abort`.
        let mut give_up = GiveUp { sup: self, host: &host, call, armed: true };
        if !self.wire.send(&host.key, &data) {
            give_up.armed = false;
            self.forget(&host, call);
            return Err(backend_down("the backend's link is closed"));
        }
        // A click that was handed on is used up from here; until here it goes back when this call ends.
        if let Some(act) = act {
            act.arrived();
        }
        match tokio::time::timeout_at(deadline, rx).await {
            Ok(Ok(answer)) => {
                give_up.armed = false;
                answer
            }
            Ok(Err(_)) => {
                give_up.armed = false;
                Err(backend_down("the backend ended"))
            }
            Err(_) => Err(WireError::new(ErrorCode::Timeout, "no answer in time")),
        }
    }

    /// Drops a pending call; true when it was still pending.
    fn forget(&self, host: &Arc<Host>, call: u32) -> bool {
        let mut inner = host.lock();
        let was = inner.pending.remove(&call).is_some();
        if was {
            inner.idle_epoch += 1;
            self.maybe_idle(host, &mut inner);
        }
        was
    }

    // ---- stopping ----------------------------------------------------------------------------------------------

    /// Stops one backend, or waits for the stop already under way. The stop runs in its own task, so a caller that
    /// is dropped (a closed connection, a cancel, a timeout) drops only its wait and the backend still ends.
    fn stop_one(&self, host: Arc<Host>, why: StopReason) -> BoxFuture<'static, ()> {
        self.stop_if(host, why, |_| true)
    }

    /// [`Supervisor::stop_one`], when `still` holds for the running backend (checked under the same lock that marks
    /// it `stopping`).
    fn stop_if(&self, host: Arc<Host>, why: StopReason, still: impl FnOnce(&Inner) -> bool) -> BoxFuture<'static, ()> {
        let mut inner = host.lock();
        if let Some(stopping) = inner.stopping.clone() {
            return stopping.boxed();
        }
        if !inner.running() || !still(&inner) {
            return futures_util::future::ready(()).boxed();
        }
        let ready = inner.state() == HostState::Ready;
        inner.stops += 1;
        self.set_state(&host, &mut inner, HostState::Stopping);
        let (process, run) = (inner.process.clone(), inner.run);
        let (me, task_host) = (self.me.clone(), host.clone());
        let task = tokio::spawn(async move {
            if let Some(me) = me.upgrade() {
                let mut guard =
                    StopGuard { sup: me.clone(), host: task_host.clone(), process: process.clone(), run, done: false };
                me.stop_run(task_host, why, process, run, ready).await;
                guard.done = true;
            }
        });
        let stopping = async move {
            let _ = task.await;
        }
        .boxed()
        .shared();
        inner.stopping = Some(stopping.clone());
        stopping.boxed()
    }

    /// One stop: its `stop` call within the grace, then the link closed, TERM, the short grace, KILL.
    async fn stop_run(
        &self,
        host: Arc<Host>,
        why: StopReason,
        process: Option<Arc<dyn Process>>,
        run: u64,
        ready: bool,
    ) {
        if ready {
            let deadline = Instant::now() + self.timings.stop_grace;
            let call = self.stop_call(&host, why, deadline);
            // A backend that ends meanwhile (its hook done and it exited, or killed at the daemon's exit) is not
            // waited for to the end of the grace.
            match &process {
                Some(p) => {
                    tokio::select! {
                        _ = call => {}
                        _ = p.exited() => {}
                    }
                }
                None => call.await,
            }
        }
        self.wire.close(&host.key);
        let exit = match process {
            Some(process) => {
                process.signal(false);
                match tokio::time::timeout(self.timings.term_grace, process.exited()).await {
                    Ok(exit) => exit,
                    Err(_) => {
                        process.signal(true);
                        process.exited().await
                    }
                }
            }
            None => Exit::default(),
        };
        let mut inner = host.lock();
        inner.stopping = None;
        if inner.run == run {
            self.end_run(&host.key, &mut inner, exit, format!("stopped: {}", stop_word(why)));
            self.launch.note(&host.key, &format!("stopped: {} ({})", stop_text(why), exit_text(exit)));
            self.set_state(&host, &mut inner, HostState::Absent);
        }
    }

    /// The `stop` call, which runs while the backend is already `stopping`.
    fn stop_call(&self, host: &Arc<Host>, why: StopReason, deadline: Instant) -> BoxFuture<'static, ()> {
        let call = self.mint_call();
        let (tx, rx) = oneshot::channel();
        host.lock()
            .pending
            .insert(call, Pending { from: None, act: None, answer: tx, max: super::ports::MAX_PLUGIN_DATA });
        let data = PluginCallData {
            plugin: host.key.plugin.clone(),
            call: CallId(call),
            from: None,
            deadline: Some(u32::try_from(self.timings.stop_grace.as_millis()).unwrap_or(u32::MAX)),
            what: CallPayload::Stop { reason: why },
        };
        let sent = self.wire.send(&host.key, &data);
        let host = host.clone();
        async move {
            if sent {
                let _ = tokio::time::timeout_at(on_tokio(deadline), rx).await;
            }
            host.lock().pending.remove(&call);
        }
        .boxed()
    }

    fn keys_of(&self, plugin: &PluginId, project: Option<&ProjectId>) -> Vec<Arc<Host>> {
        let hosts = self.hosts.lock().expect("hosts lock");
        hosts
            .values()
            .filter(|h| &h.key.plugin == plugin && project.is_none_or(|p| h.key.project.as_ref() == Some(p)))
            .cloned()
            .collect()
    }
}

/// Ends a stop that did not finish (its task panicked): `stopping` cleared, the process killed and the run ended,
/// so the backend is absent and the next call starts it, never stuck stopping.
struct StopGuard {
    sup: Arc<Supervisor>,
    host: Arc<Host>,
    process: Option<Arc<dyn Process>>,
    run: u64,
    done: bool,
}

impl Drop for StopGuard {
    fn drop(&mut self) {
        // However it ended: one that keeps running is started again, unless it is on nowhere any more.
        self.sup.look.notify_one();
        if self.done {
            return;
        }
        if let Some(p) = &self.process {
            p.signal(true);
        }
        // The panic may have held the host's lock: take it anyway, and lift the poison for later users.
        let mut inner = self.host.inner.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.host.inner.clear_poison();
        inner.stopping = None;
        if inner.run == self.run && inner.state() == HostState::Stopping {
            self.sup.end_run(&self.host.key, &mut inner, Exit::default(), "the stop failed".into());
            self.sup.launch.note(&self.host.key, "the stop failed; the backend was killed");
            self.sup.set_state(&self.host, &mut inner, HostState::Absent);
        }
    }
}

enum Why {
    Exited(Exit),
    Link(Ended),
    NoReady,
}

fn why_text(why: &Why) -> String {
    match why {
        Why::Exited(_) => "exited".into(),
        Why::Link(Ended::Broken(LinkError::NotReading)) => "it read nothing while its frames made answers wait".into(),
        Why::Link(Ended::Broken(e)) => format!("a bad frame: {e}"),
        Why::Link(Ended::Closed(_)) => "its link was closed".into(),
        Why::Link(Ended::Eof) => "its output ended".into(),
        Why::NoReady => "no host.ready in time".into(),
    }
}

/// Why a backend was stopped, as its log says it.
fn stop_text(why: StopReason) -> &'static str {
    match why {
        StopReason::Idle => "idle",
        StopReason::Disabled => "turned off",
        StopReason::Update => "updated",
        StopReason::Uninstall => "uninstalled",
        StopReason::Restart => "restart",
        StopReason::DaemonStop => "agentloft is stopping",
    }
}

/// How a process ended, as a log line says it.
fn exit_text(exit: Exit) -> String {
    match (exit.code, exit.signal) {
        (Some(code), _) => format!("exit code {code}"),
        (None, Some(sig)) => format!("signal {}", signal_name(sig)),
        (None, None) => "no exit status".into(),
    }
}

fn wait_text(wait: Duration) -> String {
    if wait.as_millis().is_multiple_of(1000) {
        format!("{} s", wait.as_secs())
    } else {
        format!("{} ms", wait.as_millis())
    }
}

fn stop_word(why: StopReason) -> &'static str {
    match why {
        StopReason::Idle => "idle",
        StopReason::Disabled => "disabled",
        StopReason::Update => "update",
        StopReason::Uninstall => "uninstall",
        StopReason::Restart => "restart",
        StopReason::DaemonStop => "daemonStop",
    }
}

pub(crate) fn signal_name(sig: i32) -> String {
    match sig {
        libc::SIGTERM => "TERM".into(),
        libc::SIGKILL => "KILL".into(),
        libc::SIGINT => "INT".into(),
        libc::SIGHUP => "HUP".into(),
        libc::SIGSEGV => "SEGV".into(),
        libc::SIGABRT => "ABRT".into(),
        libc::SIGTRAP => "TRAP".into(),
        n => n.to_string(),
    }
}

fn status_of(key: &HostKey, inner: &Inner) -> HostStatus {
    HostStatus {
        project: key.project.clone(),
        state: inner.state(),
        pid: inner.pid,
        since: crate::ports::Time(inner.since).rfc3339(),
        restarts: inner.restarts,
        holds: inner
            .holds
            .values()
            .map(|(kind, why)| HoldInfo { kind: hold_word(kind).into(), reason: why.clone() })
            .chain(inner.pending.values().next().map(|_| HoldInfo { kind: "call".into(), reason: None }))
            .collect(),
        last_exit: inner.last_exit.clone(),
    }
}

fn hold_word(kind: &HoldKind) -> &'static str {
    match kind {
        HoldKind::View(_) => "view",
        HoldKind::Watch(_) => "watch",
        HoldKind::Timer(_) => "timer",
        HoldKind::Process(_) => "process",
        HoldKind::Asked(_) => "asked",
        HoldKind::Agent(_) => "agent",
        HoldKind::SignIn => "signIn",
        HoldKind::Kept => "keepRunning",
    }
}

impl Hosts for Supervisor {
    fn call(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<CallFrom>,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>> {
        self.call_with(key, what, from, None, deadline)
    }

    fn click_of(&self, key: &HostKey, call: CallId) -> Option<Arc<Click>> {
        self.existing(key)?.lock().pending.get(&call.0)?.act.clone()
    }

    fn call_with(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<CallFrom>,
        act: Option<Arc<Click>>,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>> {
        let host = self.host(&key);
        let Some(me) = self.me.upgrade() else {
            return async { Err(backend_down("the daemon is exiting")) }.boxed();
        };
        // A backend stopping (idle, say) is waited for, then started again: a trigger is never lost to a stop. So is
        // one stopped while the call waits for it to start (a restart after a setting is granted), a few times at most.
        // From here until it ends the call keeps the idle stop off (`waiting`), as a hold does: an idle stop armed
        // before it came is stale, and none is armed while it waits for the backend to be ready.
        let waiting = Waiting::new(&me, &host);
        async move {
            let _waiting = waiting;
            let deadline_at = on_tokio(deadline);
            let mut stopped = 0;
            loop {
                // A stop begun from here on, under way or already over when the call looks (even one begun while the
                // call waits out an earlier stop), is waited out and the backend started again; a refused start, a
                // crash or the deadline is the answer.
                let stops = host.lock().stops;
                me.until_stopped(&host, deadline_at).await?;
                let e = match me.start_fresh(&host, "started", false).await {
                    Ok(()) => match me.until_ready(&host, deadline_at).await {
                        Ok(()) if host.lock().state() == HostState::Ready => break,
                        Ok(()) => backend_down("the backend is not running"),
                        Err(e) => e,
                    },
                    Err(e) => e,
                };
                let stopped_since = host.lock().stops != stops;
                if stopped < STOPS_A_CALL_WAITS && stopped_since && e.code != ErrorCode::Timeout {
                    stopped += 1;
                } else {
                    return Err(e);
                }
            }
            me.call_ready(host, what, from, act, deadline).await
        }
        .boxed()
    }

    fn call_running(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<CallFrom>,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>> {
        let (Some(host), Some(me)) = (self.existing(&key), self.me.upgrade()) else {
            return async { Err(backend_down("the backend is not running")) }.boxed();
        };
        if host.lock().state() != HostState::Ready {
            return async { Err(backend_down("the backend is not running")) }.boxed();
        }
        async move { me.call_ready(host, what, from, None, deadline).await }.boxed()
    }

    fn notify(&self, key: &HostKey, what: CallPayload, from: Option<CallFrom>) {
        let Some(host) = self.existing(key) else { return };
        if host.lock().state() != HostState::Ready {
            return;
        }
        let data =
            PluginCallData { plugin: key.plugin.clone(), call: CallId(self.mint_call()), from, deadline: None, what };
        self.wire.send(key, &data);
    }

    fn signal(&self, key: &HostKey, sub: SubId, data: serde_json::Value) {
        self.notify(key, CallPayload::Signal { sub, data }, None);
    }

    fn pending(&self, key: &HostKey, call: CallId) -> Option<CallFrom> {
        let host = self.existing(key)?;
        let inner = host.lock();
        let pending = inner.pending.get(&call.0)?;
        // A call the daemon started (a timer, a stop hook, a view's lifecycle) has no one's act behind it: what its
        // handler asks for, the plugin asks for itself.
        Some(pending.from.clone().unwrap_or_else(|| CallFrom {
            principal: agentloft_protocol::FromPrincipal::Plugin { plugin: key.plugin.clone() },
            client: None,
            project: key.project.clone(),
            chain: Vec::new(),
            guest: None,
            handed: None,
            agent: None,
        }))
    }

    fn hold(&self, key: &HostKey, kind: HoldKind) -> Result<HoldGuard, WireError> {
        let host = self.existing(key).ok_or_else(|| backend_down("the backend is not running"))?;
        self.add_hold(&host, kind, None)
    }

    fn status(&self, plugin: &PluginId) -> Vec<HostStatus> {
        let mut all: Vec<HostStatus> =
            self.keys_of(plugin, None).iter().map(|h| status_of(&h.key, &h.lock())).collect();
        all.sort_by(|a, b| a.project.cmp(&b.project));
        all
    }

    fn changes(&self) -> broadcast::Receiver<agentloft_protocol::HostChangedData> {
        self.changes.subscribe()
    }

    fn stop(&self, plugin: &PluginId, project: Option<&ProjectId>, reason: StopReason) -> BoxFuture<'static, ()> {
        let hosts = self.keys_of(plugin, project);
        let me = self.me.clone();
        async move {
            let Some(me) = me.upgrade() else { return };
            futures_util::future::join_all(hosts.iter().cloned().map(|h| me.stop_one(h, reason))).await;
            // New code, a turn-off or an uninstall starts afresh: a failure and its crash count do not carry over,
            // and an uninstalled plugin's backends are forgotten.
            if matches!(reason, StopReason::Update | StopReason::Disabled | StopReason::Uninstall) {
                for host in &hosts {
                    let mut inner = host.lock();
                    if inner.running() {
                        continue;
                    }
                    inner.crashes.clear();
                    inner.restarts = 0;
                    if inner.state() == HostState::Failed {
                        me.set_state(host, &mut inner, HostState::Absent);
                    }
                    // Forgotten only once the removal is recorded (the stop before it, while the stop hook saves
                    // what it keeps, leaves the backend known: a call meanwhile finds it, not a fresh one).
                    if reason == StopReason::Uninstall && me.registry.record(&host.key.plugin).is_none() {
                        drop(inner);
                        me.hosts.lock().expect("hosts lock").remove(&host.key);
                    }
                }
            }
        }
        .boxed()
    }

    fn restart(&self, plugin: &PluginId, reason: StopReason) -> BoxFuture<'static, ()> {
        self.restart_where(plugin, None, reason)
    }

    fn turning_off(&self, plugin: &PluginId, project: Option<&ProjectId>) -> HoldGuard {
        let id = self.next_off.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.off.lock().expect("off lock").push((id, plugin.clone(), project.cloned()));
        let (off, look) = (self.off.clone(), self.look.clone());
        HoldGuard::new(move || {
            off.lock().expect("off lock").retain(|(i, ..)| *i != id);
            look.notify_one();
        })
    }

    fn restart_where(
        &self,
        plugin: &PluginId,
        project: Option<&ProjectId>,
        reason: StopReason,
    ) -> BoxFuture<'static, ()> {
        // An app plugin's one backend serves every project: it is the one restarted for any of them.
        let mut hosts = self.keys_of(plugin, None);
        if let Some(p) = project {
            hosts.retain(|h| h.key.project.as_ref().is_none_or(|own| own == p));
        }
        let me = self.me.clone();
        // Its own task, as a stop is: a caller that is dropped does not lose the start after the stop.
        let task = tokio::spawn(async move {
            let Some(me) = me.upgrade() else { return };
            futures_util::future::join_all(hosts.iter().cloned().map(|h| me.stop_one(h, reason))).await;
            for host in hosts {
                let held = {
                    let mut inner = host.lock();
                    // A restart asked for by the person clears a failure and its count.
                    if inner.state() == HostState::Failed {
                        me.set_state(&host, &mut inner, HostState::Absent);
                        me.launch.note(&host.key, "restart asked: the failure is cleared");
                    }
                    inner.crashes.clear();
                    !inner.holds.is_empty()
                };
                if held {
                    let _ = me.start_fresh(&host, "restarted", false).await;
                }
            }
        });
        async move {
            let _ = task.await;
        }
        .boxed()
    }

    fn keep_running(&self) {
        let (me, look, mut changes) = (self.me.clone(), self.look.clone(), self.registry.changes());
        tokio::spawn(async move {
            loop {
                let Some(sup) = me.upgrade() else { return };
                sup.look_after_kept().await;
                drop(sup);
                tokio::select! {
                    changed = changes.changed() => if changed.is_err() { return },
                    () = look.notified() => {}
                }
            }
        });
    }

    fn stop_all(&self, by: Instant) -> BoxFuture<'static, ()> {
        // First, under no lock: a start under way holds its host's lock, so the stop below finds it running.
        self.exiting.store(true, std::sync::atomic::Ordering::SeqCst);
        let hosts: Vec<Arc<Host>> = self.hosts.lock().expect("hosts lock").values().cloned().collect();
        let me = self.me.clone();
        async move {
            let Some(me) = me.upgrade() else { return };
            let all =
                futures_util::future::join_all(hosts.iter().cloned().map(|h| me.stop_one(h, StopReason::DaemonStop)));
            if tokio::time::timeout_at(on_tokio(by), all).await.is_err() {
                for host in &hosts {
                    if let Some(p) = host.lock().process.clone() {
                        p.signal(true);
                    }
                }
            }
        }
        .boxed()
    }

    /// `host.ready`: the backend is up; its answer says who it is (the handler adds a project host's project).
    fn ready(&self, key: &HostKey) -> Result<HostReadyResult, WireError> {
        let host = self.existing(key).ok_or_else(|| refused("no such backend"))?;
        let record = self.registry.record(&key.plugin).ok_or_else(|| refused("no such plugin"))?;
        let data_dir =
            self.registry.data_dir(&key.plugin, key.project.as_ref()).ok_or_else(|| refused("no data folder"))?;
        {
            let mut inner = host.lock();
            if inner.state() != HostState::Starting {
                return Err(refused("host.ready comes once, first"));
            }
            self.set_state(&host, &mut inner, HostState::Ready);
            self.maybe_idle(&host, &mut inner);
        }
        Ok(HostReadyResult {
            plugin: HostPlugin {
                id: key.plugin.clone(),
                version: record.manifest.version.clone(),
                data_dir: data_dir.to_string_lossy().into_owned(),
            },
            project: None,
            commands: record.manifest.contributes.commands.iter().map(|c| c.name.clone()).collect(),
        })
    }

    /// `host.reply`: the answer to a pending call.
    fn reply(
        &self,
        key: &HostKey,
        call: CallId,
        answer: Result<serde_json::Value, WireError>,
    ) -> Result<(), WireError> {
        let host = self.existing(key).ok_or_else(|| refused("no such backend"))?;
        let pending = {
            let mut inner = host.lock();
            let p = inner.pending.remove(&call.0);
            if p.is_some() {
                inner.idle_epoch += 1;
                self.maybe_idle(&host, &mut inner);
            }
            p
        };
        let p = pending.ok_or_else(|| refused("no such call pending"))?;
        // Too big: the call is answered with the refusal, never left to wait for its deadline.
        if let Ok(v) = &answer
            && let Err(e) = super::ports::within_cap(v, p.max)
        {
            let _ = p.answer.send(Err(e.clone()));
            return Err(e);
        }
        let _ = p.answer.send(answer);
        Ok(())
    }

    /// `host.hold`: an explicit hold until `host.release` or the backend's end. The cap is the plugin's, across
    /// every backend it runs (one per project for a project-scope plugin).
    fn hold_asked(&self, key: &HostKey, why: String) -> Result<HoldId, WireError> {
        let _gate = self.hold_gate.lock().expect("hold gate");
        let host = self.existing(key).ok_or_else(|| refused("no such backend"))?;
        let asked_of = |inner: &Inner| inner.holds.values().filter(|(k, _)| matches!(k, HoldKind::Asked(_))).count();
        // One host's lock at a time; a hold elsewhere meanwhile only ends (the gate keeps out a new one).
        let elsewhere: usize = self
            .keys_of(&key.plugin, None)
            .iter()
            .filter(|h| !Arc::ptr_eq(h, &host))
            .map(|h| asked_of(&h.lock()))
            .sum();
        let mut inner = host.lock();
        if !inner.running() {
            return Err(backend_down("the backend is not running"));
        }
        if asked_of(&inner) + elsewhere >= MAX_ASKED_HOLDS {
            let mut e = WireError::new(ErrorCode::Limited, format!("at most {MAX_ASKED_HOLDS} holds"));
            e.retry_ms = None;
            return Err(e);
        }
        inner.next_hold += 1;
        let id = inner.next_hold;
        let hold = HoldId(u32::try_from(id).unwrap_or(u32::MAX));
        inner.holds.insert(id, (HoldKind::Asked(hold), Some(why)));
        inner.idle_epoch += 1;
        Ok(hold)
    }

    /// `host.release`.
    fn release(&self, key: &HostKey, hold: HoldId) -> Result<(), WireError> {
        let host = self.existing(key).ok_or_else(|| refused("no such backend"))?;
        let mut inner = host.lock();
        let before = inner.holds.len();
        inner.holds.retain(|_, (k, _)| *k != HoldKind::Asked(hold));
        if inner.holds.len() == before {
            return Err(refused("no such hold"));
        }
        inner.idle_epoch += 1;
        self.maybe_idle(&host, &mut inner);
        Ok(())
    }

    fn subs(&self, key: &HostKey) -> Option<Arc<Subs>> {
        let host = self.existing(key)?;
        let inner = host.lock();
        inner.running().then(|| inner.subs.clone())
    }
}

/// A call still pending when its future ends without an answer: forgotten, and its backend told `abort`.
/// A call on its way to its backend; dropped when the call ends, which lets the idle stop be armed again.
struct Waiting {
    sup: Arc<Supervisor>,
    host: Arc<Host>,
}

impl Waiting {
    fn new(sup: &Arc<Supervisor>, host: &Arc<Host>) -> Waiting {
        let mut inner = host.lock();
        inner.waiting += 1;
        inner.idle_epoch += 1;
        Waiting { sup: sup.clone(), host: host.clone() }
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        let mut inner = self.host.lock();
        inner.waiting -= 1;
        inner.idle_epoch += 1;
        self.sup.maybe_idle(&self.host, &mut inner);
    }
}

struct GiveUp<'a> {
    sup: &'a Supervisor,
    host: &'a Arc<Host>,
    call: u32,
    armed: bool,
}

impl Drop for GiveUp<'_> {
    fn drop(&mut self) {
        if self.armed && self.sup.forget(self.host, self.call) {
            self.sup.notify(&self.host.key, CallPayload::Abort { call: CallId(self.call) }, None);
        }
    }
}

/// The daemon's hosts: backends in the pinned Deno, their links served by the daemon, their streams in `links`.
/// Each backend's change to the owners' clients (`plugin.host`), and one notice when a backend fails (design §4:
/// "a notice, Restart").
pub fn announce(
    changes: broadcast::Receiver<agentloft_protocol::HostChangedData>,
    fanout: Arc<dyn crate::ports::Fanout>,
) {
    use agentloft_protocol::{HostChanged, NoticeLevel, NoticeShow, NoticeShowData};
    let mut changes = changes;
    tokio::spawn(async move {
        loop {
            let change = match changes.recv().await {
                Ok(c) => c,
                // Missed changes: the next one is the state now.
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return,
            };
            crate::ports::broadcast::<HostChanged>(fanout.as_ref(), &change);
            if change.host.state == HostState::Failed {
                let text = format!(
                    "Its backend stopped after {} crashes within 5 minutes. Restart it from its page.",
                    MAX_CRASHES + 1
                );
                let notice = NoticeShowData {
                    plugin: change.plugin.clone(),
                    text,
                    level: NoticeLevel::Error,
                    placement: None,
                    project: None,
                };
                crate::ports::broadcast::<NoticeShow>(fanout.as_ref(), &notice);
            }
        }
    });
}

pub fn build(
    deps: &Deps,
    registry: Arc<dyn Registry>,
    links: Arc<super::link::Links>,
    children: Option<Arc<super::procs::children::Children>>,
) -> Arc<dyn Hosts> {
    let port = deps.port;
    let mut launch =
        super::deno::launch::DenoLaunch::new(deps.data.clone(), registry.clone(), deps.clock.clone(), port);
    launch.deno_path = deps.knobs.deno_path.clone();
    launch.heap_mb = deps.knobs.heap_mb;
    let wire = wire::DaemonWire { daemon: deps.daemon.clone(), links };
    let sup = Supervisor::new(
        registry,
        Arc::new(launch),
        Arc::new(wire),
        deps.clock.clone(),
        Timings::from_knobs(&deps.knobs),
    );
    if let Some(children) = children {
        sup.kill_children_with(children);
    }
    announce(sup.changes(), deps.fanout.clone());
    sup
}

pub mod wire;

#[cfg(test)]
mod tests;
