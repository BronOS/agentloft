//! A terminal's viewers (foundations §4): the connections that attached, each fed a snapshot frame and then the
//! numbered output frames, and the one connection that owns the terminal's size.
//!
//! - A viewer that falls behind (its subscription lagged, or its outbox refused a frame) is resynced: its frames are
//!   dropped until its outbox drains, then it gets a fresh snapshot. Nothing waits for a slow viewer: not the pty
//!   reader, not the other viewers.
//! - The size owner is the connection that last typed or asked for "fit"; a reported viewport never takes it. When the
//!   owner detaches or disconnects, the size stays and nobody owns it until the next gesture. Whether a terminal that is
//!   shown is one is for the client to say, which alone knows where the person is: it asks for "fit" then (ADR 0071).
//! - Size changes reach every viewer as `terminal.size` in order with its output frames: a resize is an item in the
//!   terminal's subscription stream, so the forwarding task sends the event between the right chunks.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::io;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use agentloft_protocol::frames::{Frame, encode};
use agentloft_protocol::{
    Capability, ErrorCode, ProjectId, Target, TerminalAttach, TerminalAttachResult, TerminalId, TerminalSize,
    TerminalSizeData, WireError,
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::AbortHandle;
use tokio::time::Instant;

use crate::access::Identity;
use crate::outbox::{Outbox, SendError};
use crate::router::{Caller, ConnectionId, HandlerError};
use crate::state::Terminals;
use crate::terminal::osc_filter::OscFilter;
use crate::terminal::queries::Colours;
use crate::terminal::snapshot::BUDGET;
use crate::terminal::{Next, Pending, Snapshot, Subscription, Terminal};

/// The attaches a connection may make at once, and how often it earns one more: a person flipping tabs never runs
/// out, a loop re-attaching for snapshots does.
pub const ATTACH_BURST: u32 = 20;
pub const ATTACH_EVERY: Duration = Duration::from_millis(200);

/// A connection's attach tokens: [`ATTACH_BURST`] of them, one more every [`ATTACH_EVERY`] up to that.
#[derive(Debug)]
pub struct AttachBucket {
    tokens: u32,
    /// When the token being earned now started to accrue (a full bucket earns nothing).
    since: Instant,
}

impl AttachBucket {
    pub fn new(now: Instant) -> AttachBucket {
        AttachBucket { tokens: ATTACH_BURST, since: now }
    }

    /// Takes a token, or answers the milliseconds until the next one (1 to the refill period).
    pub fn take(&mut self, now: Instant) -> Result<(), u32> {
        let period = ATTACH_EVERY.as_millis();
        let earned = u32::try_from(now.saturating_duration_since(self.since).as_millis() / period).unwrap_or(u32::MAX);
        if earned > 0 {
            self.tokens = self.tokens.saturating_add(earned).min(ATTACH_BURST);
            // Exact while the bucket is not full again; a full one starts over just below.
            self.since += ATTACH_EVERY * earned.min(ATTACH_BURST);
        }
        if self.tokens == ATTACH_BURST {
            self.since = now;
        }
        if self.tokens > 0 {
            self.tokens -= 1;
            return Ok(());
        }
        let waited = now.saturating_duration_since(self.since).as_millis();
        Err(u32::try_from(period - waited).unwrap_or(1).max(1))
    }
}

/// An open terminal with its viewers.
pub struct Live {
    pub id: TerminalId,
    pub project: ProjectId,
    pub terminal: Arc<Terminal>,
    /// Which run of its tab this is: 1 for the first process since the daemon started, one more for each "Run again".
    pub run: u32,
    inner: Mutex<Inner>,
    /// Signalled when a viewer's snapshot is queued or a viewer goes: a close waits for the ones being built.
    started: tokio::sync::Notify,
    /// The exit status as [`Inner::exited`] has it, set at the same moment, for readers that must not wait on the
    /// viewers' lock: `state.sync` reads every tab's state, and a viewer can hold that lock while it waits for a
    /// terminal digesting output. With it, whether a close had begun when the program ended (`closed`).
    exit: std::sync::OnceLock<(Option<i32>, bool)>,
    /// Where an owner viewer counts its project as shown; set once the run is registered.
    shown: std::sync::OnceLock<Arc<ShownProjects>>,
    /// Signalled when the person's draft changes: a text waiting for this agent is tried again.
    draft_changed: Arc<tokio::sync::Notify>,
}

/// The person's answer while the agent needs them: the first burst of keys, until its Enter or a pause of
/// [`ANSWER_GAP`](crate::agents::gate::ANSWER_GAP) with no key. Keys after it are typed ahead, and a draft.
#[derive(Default)]
struct Answer {
    /// When its latest key came; none before the first.
    last: Option<std::time::Instant>,
    /// Its Enter came, or a pause ended it.
    done: bool,
    /// Its Enter came.
    entered: bool,
    /// How many of its keys were text, and the draft its last key that counts would have made.
    texts: usize,
    draft: Option<bool>,
}

impl Answer {
    /// Whether a key at `now` is still the answer's; a key after a pause ends it.
    fn takes(&mut self, now: std::time::Instant) -> bool {
        if self.done || self.ended(now) {
            self.done = true;
            return false;
        }
        self.last = Some(now);
        true
    }

    /// A pause after its last key ended it.
    fn ended(&self, now: std::time::Instant) -> bool {
        self.last.is_some_and(|t| now.saturating_duration_since(t) >= crate::agents::gate::ANSWER_GAP)
    }

    /// It ended without its Enter after more than one text key, leaving them on the line: a draft (a `1` answer, then
    /// a phrase not sent). `over`: the agent no longer needs the person.
    fn left_a_draft(&self, now: std::time::Instant, over: bool) -> bool {
        !self.entered && self.texts > 1 && self.draft == Some(true) && (over || self.done || self.ended(now))
    }
}

impl Inner {
    /// What the terminal shows the gate now.
    fn gate_view(&self, terminal: &Terminal) -> crate::agents::GateView {
        crate::agents::GateView {
            bracketed_paste: terminal.bracketed_paste(),
            draft: self.draft_now(),
            submit: self.submit,
            cleared: self.cleared,
        }
    }

    /// The draft as it is now: an answer a pause ended, leaving text on the line, is one before the next key says so.
    fn draft_now(&self) -> bool {
        self.draft || self.answer.as_ref().is_some_and(|a| a.left_a_draft(std::time::Instant::now(), false))
    }
}

#[derive(Default)]
struct Inner {
    viewers: HashMap<ConnectionId, Viewer>,
    owner: Option<ConnectionId>,
    /// A person typed here (owner or write guest). Sticky for the terminal's life.
    typed: bool,
    /// The person's prompt line holds keys typed since their last Enter or Ctrl-C; this run's only.
    draft: bool,
    /// The person's keys as the draft reads them, a terminal's reply cut across two inputs included.
    keys: crate::agents::Keys,
    /// The agent needs the person; their answer (the first burst of keys) leaves the draft as it was.
    answer: Option<Answer>,
    /// How often somebody typed here in this run: an input with a key in it, not only a terminal's replies.
    keyed: u64,
    /// That somebody typed here is kept with the tab.
    keys_kept: bool,
    /// A plugin closes this tab, where nobody typed: no key goes in any more.
    barred: bool,
    /// The person's latest submit in this run.
    submit: Option<crate::agents::Submit>,
    /// When the person last pressed Enter or Ctrl-C in this run.
    cleared: Option<std::time::Instant>,
    /// The program's exit status, once its end was recorded.
    exited: Option<Option<i32>>,
    /// `terminal.close` was called: the terminal is on its way out.
    closing: bool,
    /// Resizes made so far (every one goes through [`Live`], under this lock), and the owner at each of the latest:
    /// a forwarder reports a resize with the owner of that moment, not of the moment it got to it.
    resizes: u32,
    owners: VecDeque<(u32, Option<ConnectionId>)>,
}

/// How many resizes' owners are kept; a viewer further behind than that is resynced anyway.
const OWNER_LOG: usize = 256;

impl Inner {
    fn owner_at(&self, resize: u32) -> Option<Option<ConnectionId>> {
        self.owners.iter().find(|(n, _)| *n == resize).map(|(_, o)| *o)
    }
}

struct Viewer {
    outbox: Outbox,
    /// The viewer's own size; the terminal takes it when this connection takes the size.
    viewport: (u16, u16),
    forwarder: Option<AbortHandle>,
    /// Counts this viewer's attachments, so a forwarder of an earlier one never lands in a later one.
    generation: u32,
    resyncs: Arc<AtomicU32>,
    /// Its snapshot is queued: events go to it from here on, after the snapshot.
    started: bool,
    /// An owner's viewer counts its project as shown while it exists.
    _shown: Option<ShownGuard>,
}

/// The projects where an owner connection watches a terminal, published on a watch (the plugin backends' idle rules
/// read it). Each owner viewer counts while it exists, so every way a viewer goes (a detach, a disconnect, a close,
/// a fresh attach replacing it) takes its project out when it was the last.
pub struct ShownProjects {
    counts: Mutex<BTreeMap<ProjectId, u32>>,
    tx: tokio::sync::watch::Sender<BTreeSet<ProjectId>>,
}

impl ShownProjects {
    pub fn new() -> Arc<ShownProjects> {
        Arc::new(ShownProjects { counts: Mutex::default(), tx: tokio::sync::watch::Sender::new(BTreeSet::new()) })
    }

    pub fn watch(&self) -> tokio::sync::watch::Receiver<BTreeSet<ProjectId>> {
        self.tx.subscribe()
    }

    fn enter(self: &Arc<Self>, project: &ProjectId) -> ShownGuard {
        let mut counts = self.counts.lock().expect("shown lock");
        let n = counts.entry(project.clone()).or_default();
        *n += 1;
        if *n == 1 {
            // Under the counts lock: the watch sees enters and leaves in their order.
            self.tx.send_modify(|set| {
                set.insert(project.clone());
            });
        }
        ShownGuard { shown: self.clone(), project: project.clone() }
    }
}

/// One owner viewer's count in [`ShownProjects`].
struct ShownGuard {
    shown: Arc<ShownProjects>,
    project: ProjectId,
}

impl Drop for ShownGuard {
    fn drop(&mut self) {
        let mut counts = self.shown.counts.lock().expect("shown lock");
        let last = counts.get_mut(&self.project).is_some_and(|n| {
            *n -= 1;
            *n == 0
        });
        if last {
            counts.remove(&self.project);
            self.shown.tx.send_modify(|set| {
                set.remove(&self.project);
            });
        }
    }
}

impl Drop for Viewer {
    fn drop(&mut self) {
        if let Some(task) = &self.forwarder {
            task.abort();
        }
    }
}

/// Why a viewer was resynced, for the stderr line.
#[derive(Debug, Clone, Copy)]
enum Behind {
    /// Its subscription fell more than the terminal's capacity behind.
    Lagged,
    /// Its outbox refused a frame.
    Full,
}

fn not_attached() -> HandlerError {
    HandlerError::failed("attach first")
}

/// Whether `connection` may act on the terminal: attached to it, and the terminal not closing.
fn open_to(inner: &Inner, connection: ConnectionId) -> Result<(), HandlerError> {
    if !inner.viewers.contains_key(&connection) {
        return Err(not_attached());
    }
    if inner.closing {
        return Err(HandlerError::failed("terminal closed"));
    }
    Ok(())
}

/// Builds a snapshot within the budget on a blocking thread, holding the connection's build slot until it is done.
async fn build(pending: Pending, permit: OwnedSemaphorePermit) -> Option<Snapshot> {
    tokio::task::spawn_blocking(move || {
        let snapshot = pending.build(BUDGET);
        drop(permit);
        snapshot
    })
    .await
    .ok()
}

/// A guest's snapshot: its bytes through the guest's OSC filter, which carries what a cut sequence left on to the
/// output that follows.
fn without_titles(titles: &mut Option<OscFilter>, snapshot: Snapshot) -> Snapshot {
    match titles {
        Some(titles) => Snapshot { bytes: titles.filter(&snapshot.bytes), ..snapshot },
        None => snapshot,
    }
}

impl crate::agents::Line for Live {
    fn view(&self) -> crate::agents::GateView {
        self.lock().gate_view(&self.terminal)
    }

    fn deliver(
        &self,
        writes: &[Vec<u8>],
        wait: crate::terminal::AfterOutput,
        ok: &mut dyn FnMut(&crate::agents::GateView) -> bool,
    ) -> Result<(), crate::agents::Busy> {
        Live::deliver(self, writes, wait, ok)
    }

    fn draft_changed(&self) -> Arc<tokio::sync::Notify> {
        self.draft_changed.clone()
    }

    fn answering(&self, on: bool) {
        let mut inner = self.lock();
        match on {
            // The same prompt reported again opens no second answer.
            true => {
                inner.answer.get_or_insert_with(Answer::default);
            }
            false => {
                if inner.answer.take().is_some_and(|a| a.left_a_draft(std::time::Instant::now(), true)) {
                    inner.draft = true;
                }
            }
        }
    }
}

fn snapshot_frame(id: TerminalId, s: &Snapshot) -> Vec<u8> {
    encode(&Frame::Snapshot { terminal: id, chunk: s.chunk, cols: s.cols, rows: s.rows, bytes: &s.bytes })
}

impl Live {
    pub fn new(id: TerminalId, project: ProjectId, terminal: Arc<Terminal>) -> Live {
        Live::of_run(id, project, terminal, 1)
    }

    pub fn of_run(id: TerminalId, project: ProjectId, terminal: Arc<Terminal>, run: u32) -> Live {
        Live {
            id,
            project,
            terminal,
            run,
            inner: Mutex::default(),
            started: tokio::sync::Notify::new(),
            exit: std::sync::OnceLock::new(),
            shown: std::sync::OnceLock::new(),
            draft_changed: Arc::default(),
        }
    }

    /// From now on an owner viewer counts this terminal's project in `shown`.
    pub fn report_shown(&self, shown: Arc<ShownProjects>) {
        let _ = self.shown.set(shown);
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().expect("viewers lock")
    }

    /// Watches for the program's exit and tells the viewers. The terminal stays attachable until it is closed.
    pub fn watch_exit(self: &Arc<Self>) {
        self.watch_exit_then(|| {});
    }

    /// [`Live::watch_exit`], then `then` (outside every lock), once the exit is recorded. `then` tells the clients.
    pub fn watch_exit_then(self: &Arc<Self>, then: impl FnOnce() + Send + 'static) {
        let live = self.clone();
        let mut exit = self.terminal.on_exit();
        tokio::spawn(async move {
            if let Ok(code) = exit.wait_for(Option::is_some).await {
                let code = code.expect("waited for some");
                live.announce_exit(code);
                then();
            }
        });
    }

    /// Every viewer stops watching this run, without an event: their tasks end. For "Run again", whose new run the
    /// clients attach to when they see its number.
    pub fn drop_viewers(&self) {
        let viewers = std::mem::take(&mut self.lock().viewers);
        self.started.notify_waiters();
        drop(viewers);
    }

    /// Records the program's end, once, and whether a close had begun by then. Nothing is sent from here: the end
    /// reaches every client as `terminal.changed`, which the caller sends once this returns.
    fn announce_exit(&self, code: Option<i32>) {
        let mut inner = self.lock();
        if inner.exited.is_some() {
            return;
        }
        inner.exited = Some(code);
        let _ = self.exit.set((code, inner.closing));
    }

    pub fn owner(&self) -> Option<ConnectionId> {
        self.lock().owner
    }

    /// The program's exit status once its exit was announced (`Some(None)`: killed by a signal or unknown).
    pub fn exited(&self) -> Option<Option<i32>> {
        self.exit.get().map(|(code, _)| *code)
    }

    /// The program's exit status and whether it was closed (rather than ending by itself), once its end was recorded.
    pub fn ended(&self) -> Option<(Option<i32>, bool)> {
        self.exit.get().copied()
    }

    /// The terminal left the main area: every guest watching it stops, its forwarding with it; a guest that owned the
    /// size gives it up, as on detach. Called by the domain after the layout that hides it is in place.
    pub fn cut_guests(&self) {
        let lost_owner = {
            let mut inner = self.lock();
            let guests: Vec<ConnectionId> = inner
                .viewers
                .iter()
                .filter(|(_, v)| matches!(v.outbox.identity(), Identity::Guest { .. }))
                .map(|(c, _)| *c)
                .collect();
            guests.into_iter().fold(false, |lost, c| Live::cut_locked(&mut inner, c) | lost)
        };
        self.started.notify_waiters();
        if lost_owner {
            self.broadcast_size();
        }
    }

    /// Takes `connection`'s viewer out (dropping it stops its forwarding); answers whether it owned the size.
    fn cut_locked(inner: &mut Inner, connection: ConnectionId) -> bool {
        drop(inner.viewers.remove(&connection));
        let was_owner = inner.owner == Some(connection);
        if was_owner {
            inner.owner = None;
        }
        was_owner
    }

    /// For a guest's viewer, before each frame: whether it may still watch. A guest that may not is cut here, so no
    /// frame follows the layout that hid the terminal, whenever the domain's cut runs.
    fn still_watching(&self, inner: &mut Inner, connection: ConnectionId, outbox: &Outbox) -> bool {
        if !matches!(outbox.identity(), Identity::Guest { .. }) {
            return true;
        }
        if outbox.may(Capability::TerminalRead, &Target::Terminal(self.id)) {
            return true;
        }
        // A guest never owns the size (it may not fit), so nothing is broadcast.
        Live::cut_locked(inner, connection);
        false
    }

    pub fn typed(&self) -> bool {
        self.lock().typed
    }

    /// Binary bytes and frames queued in this connection's outbox, for tests of the cap.
    #[cfg(test)]
    pub(crate) fn queued_binary(&self, connection: ConnectionId) -> Option<(usize, usize)> {
        self.lock().viewers.get(&connection).map(|v| v.outbox.queued_binary())
    }

    /// How many times this connection's viewer was resynced (tests read it beside the stderr line).
    pub fn resyncs(&self, connection: ConnectionId) -> Option<u32> {
        self.lock().viewers.get(&connection).map(|v| v.resyncs.load(Ordering::SeqCst))
    }

    fn size_data(&self, owner: Option<ConnectionId>) -> TerminalSizeData {
        let (cols, rows) = self.terminal.size();
        TerminalSizeData { terminal: self.id, cols, rows, owner: owner.map(|c| c.0) }
    }

    /// Sends `terminal.size` (the current size and owner) to every viewer, under the viewers' lock: an owner change
    /// and a resize's event reach each viewer in the order they happened.
    fn broadcast_size(&self) {
        let inner = self.lock();
        let data = self.size_data(inner.owner);
        // A viewer not started yet is told by its snapshot's queueing, if the owner moved since its attach.
        for viewer in inner.viewers.values().filter(|v| v.started) {
            viewer.outbox.send_event::<TerminalSize>(&data);
        }
    }

    /// Makes `caller` a viewer (again: a fresh snapshot). The answer names the snapshot's chunk and size; the snapshot
    /// frame follows it, built off the runtime once `slot` (the connection's one snapshot build at a time) is free.
    pub fn attach(
        self: &Arc<Self>,
        caller: &Caller,
        viewport: (u16, u16),
        slot: Arc<Semaphore>,
    ) -> Result<TerminalAttachResult, HandlerError> {
        let (pending, subscription, resizes, owner, generation) = {
            let mut inner = self.lock();
            if inner.closing {
                return Err(HandlerError::failed("terminal closed"));
            }
            // Under this lock, which every resize holds, so the resize count matches the subscription's start.
            let (pending, subscription) = self.terminal.subscribe_pending();
            let generation = inner.viewers.get(&caller.connection).map_or(0, |v| v.generation.wrapping_add(1));
            // Replacing the viewer drops the earlier one, which stops its task.
            let viewer = Viewer {
                outbox: caller.outbox.clone(),
                viewport,
                forwarder: None,
                generation,
                resyncs: Arc::default(),
                started: false,
                _shown: match caller.identity {
                    Identity::Owner { .. } => self.shown.get().map(|s| s.enter(&self.project)),
                    _ => None,
                },
            };
            inner.viewers.insert(caller.connection, viewer);
            // Checked after the insert, under the same lock: a revoke closes the outbox first and detaches after, so
            // either the detach finds this viewer or this finds the outbox closed. Never a viewer left behind.
            if caller.outbox.is_closed() {
                inner.viewers.remove(&caller.connection);
                return Err(HandlerError::failed("connection closed"));
            }
            // The grant again, after the insert and under the same lock: a dock (or a revoke) that the router's check
            // ran before either finds this viewer when it cuts, or is seen here. Refused as the router refuses.
            if !caller.outbox.may(Capability::TerminalRead, &Target::Terminal(self.id)) {
                inner.viewers.remove(&caller.connection);
                return Err(HandlerError::refused::<TerminalAttach>());
            }
            (pending, subscription, inner.resizes, inner.owner, generation)
        };
        let result = TerminalAttachResult {
            cols: pending.cols,
            rows: pending.rows,
            chunk: pending.chunk,
            owner: owner.map(|c| c.0),
        };
        let live = self.clone();
        let (connection, outbox) = (caller.connection, caller.outbox.clone());
        // A guest never sees a program's title or folder (v1 invariant), nor what other OSCs carry (the clipboard,
        // paths): on the wire either. The palette ones pass.
        let titles = matches!(caller.identity, Identity::Guest { .. }).then(OscFilter::default);
        caller.after_response(move || {
            let sub = (subscription, resizes);
            let run = live.clone().run(connection, generation, outbox, pending, sub, owner, slot, titles);
            let task = tokio::spawn(run);
            let mut inner = live.lock();
            match inner.viewers.get_mut(&connection) {
                Some(v) if v.generation == generation => v.forwarder = Some(task.abort_handle()),
                _ => task.abort(),
            }
        });
        Ok(result)
    }

    /// Whether this attachment of `connection` is still the current one.
    fn current(inner: &Inner, connection: ConnectionId, generation: u32) -> bool {
        inner.viewers.get(&connection).is_some_and(|v| v.generation == generation)
    }

    /// A viewer's task: its snapshot built and queued, then its subscription forwarded.
    #[allow(clippy::too_many_arguments)]
    async fn run(
        self: Arc<Self>,
        connection: ConnectionId,
        generation: u32,
        outbox: Outbox,
        pending: Pending,
        sub: (Subscription, u32),
        owner_at_attach: Option<ConnectionId>,
        slot: Arc<Semaphore>,
        mut titles: Option<OscFilter>,
    ) {
        let Ok(permit) = slot.clone().acquire_owned().await else { return };
        // Detached or attached again while it waited: nothing to build.
        if !Live::current(&self.lock(), connection, generation) {
            return;
        }
        let Some(snapshot) = build(pending, permit).await else { return };
        let snapshot = without_titles(&mut titles, snapshot);
        let Some(resyncs) = self.queue_first(connection, generation, &outbox, &snapshot, sub.1, owner_at_attach).await
        else {
            return;
        };
        self.forward(connection, generation, outbox, sub, resyncs, slot, titles).await;
    }

    /// Queues the attach's snapshot frame, the one the answer named: when the queue is full, the same frame once it
    /// has room (alone, if it is larger than the room). Under the viewers' lock, so an exit announced at any moment
    /// reaches this viewer once, after its snapshot: from `announce_exit` if it comes later, from here if it came
    /// first. `None`: the connection closed, or this attachment was replaced.
    async fn queue_first(
        &self,
        connection: ConnectionId,
        generation: u32,
        outbox: &Outbox,
        snapshot: &Snapshot,
        resizes_at_attach: u32,
        owner_at_attach: Option<ConnectionId>,
    ) -> Option<Arc<AtomicU32>> {
        let frame = snapshot_frame(self.id, snapshot);
        let mut room = outbox.limits().resume_below();
        loop {
            {
                let mut inner = self.lock();
                if Live::current(&inner, connection, generation) && !self.still_watching(&mut inner, connection, outbox)
                {
                    return None;
                }
                let (owner, resizes) = (inner.owner, inner.resizes);
                let v = inner.viewers.get_mut(&connection).filter(|v| v.generation == generation)?;
                match outbox.send_binary(frame.clone()) {
                    Ok(()) => {
                        v.started = true;
                        self.started.notify_waiters();
                        let resyncs = v.resyncs.clone();
                        // An owner change alone since the attach answered was not sent to this viewer (not started
                        // then); a resize since then reaches it through the subscription, naming the owner.
                        if owner != owner_at_attach && resizes == resizes_at_attach {
                            outbox.send_event::<TerminalSize>(&self.size_data(owner));
                        }
                        return Some(resyncs);
                    }
                    Err(SendError::Closed) => return None,
                    Err(SendError::Full) => {}
                }
            }
            if !outbox.wait_below(room).await {
                return None;
            }
            room = 1;
        }
    }

    /// A fresh capture and subscription, with the resize count they start from (taken under the viewers' lock,
    /// which every resize holds).
    fn subscribe(&self) -> (Pending, Subscription, u32) {
        let inner = self.lock();
        let (pending, sub) = self.terminal.subscribe_pending();
        (pending, sub, inner.resizes)
    }

    /// The viewer's forwarding: output frames and size events in the terminal's order, resyncs when behind. Every
    /// send happens under the viewers' lock, for this attachment only: a replaced one's task, however far it got
    /// before its abort lands, queues nothing after the new attachment's snapshot.
    #[allow(clippy::too_many_arguments)]
    async fn forward(
        self: Arc<Self>,
        connection: ConnectionId,
        generation: u32,
        outbox: Outbox,
        sub: (Subscription, u32),
        resyncs: Arc<AtomicU32>,
        slot: Arc<Semaphore>,
        mut titles: Option<OscFilter>,
    ) {
        // `seen`: the terminal's resize count as of the last item taken from `sub`.
        let (mut sub, mut seen) = sub;
        let mut behind = None;
        loop {
            if let Some(why) = behind.take() {
                resyncs.fetch_add(1, Ordering::SeqCst);
                let reason = match why {
                    Behind::Lagged => "lagged",
                    Behind::Full => "full",
                };
                eprintln!("resync terminal={} connection={} reason={reason}", self.id.0, connection.0);
                drop(sub);
                // Frames are dropped until the outbox drains; each wait ends when the connection closes. A snapshot
                // too large for the queue's room goes only into an empty queue, so then the wait is for empty.
                let mut room = outbox.limits().resume_below();
                loop {
                    if !outbox.wait_below(room).await {
                        return;
                    }
                    let Ok(permit) = slot.clone().acquire_owned().await else { return };
                    let (pending, fresh, at) = self.subscribe();
                    let Some(snapshot) = build(pending, permit).await else { return };
                    // A fresh start: whatever the filter held belonged to the frames this snapshot replaces.
                    titles = titles.map(|_| OscFilter::default());
                    let snapshot = without_titles(&mut titles, snapshot);
                    let mut inner = self.lock();
                    if !Live::current(&inner, connection, generation) {
                        return;
                    }
                    if !self.still_watching(&mut inner, connection, &outbox) {
                        return;
                    }
                    match outbox.send_binary(snapshot_frame(self.id, &snapshot)) {
                        Ok(()) => {
                            // The owner may have changed while this viewer missed events.
                            outbox.send_event::<TerminalSize>(&self.size_data(inner.owner));
                            (sub, seen) = (fresh, at);
                            break;
                        }
                        Err(SendError::Closed) => return,
                        Err(SendError::Full) => room = 1,
                    }
                }
            }
            match sub.next().await {
                Next::Chunk { chunk, bytes } => {
                    let bytes = match titles.as_mut() {
                        Some(titles) => bytes::Bytes::from(titles.filter(&bytes)),
                        None => bytes,
                    };
                    let frame = encode(&Frame::Output { terminal: self.id, chunk, bytes: &bytes });
                    let mut inner = self.lock();
                    if !Live::current(&inner, connection, generation) {
                        return;
                    }
                    if !self.still_watching(&mut inner, connection, &outbox) {
                        return;
                    }
                    match outbox.send_binary(frame) {
                        Ok(()) => {}
                        Err(SendError::Full) => behind = Some(Behind::Full),
                        Err(SendError::Closed) => return,
                    }
                }
                Next::Resized { cols, rows } => {
                    seen = seen.wrapping_add(1);
                    // The latest resize names the owner now: an owner change sent on its own may have overtaken it in
                    // this viewer's queue, and the last word must be right. An older one names its own moment's. Sent
                    // under the lock an owner change is sent under, so the two reach the viewer in the order they
                    // happened.
                    let inner = self.lock();
                    if !Live::current(&inner, connection, generation) {
                        return;
                    }
                    let owner =
                        if seen == inner.resizes { inner.owner } else { inner.owner_at(seen).unwrap_or(inner.owner) };
                    let data = TerminalSizeData { terminal: self.id, cols, rows, owner: owner.map(|c| c.0) };
                    outbox.send_event::<TerminalSize>(&data);
                }
                Next::Lagged => behind = Some(Behind::Lagged),
                Next::Closed => return,
            }
        }
    }

    /// Resizes the terminal, under the viewers' lock, and records who owned the size at that resize.
    fn resize_locked(&self, inner: &mut Inner, (cols, rows): (u16, u16)) -> bool {
        // Compared after the terminal's own clamp (a viewport narrower than its minimum is no change at the minimum):
        // every resize holds this lock, so nothing else moves the size in between.
        let before = self.terminal.size();
        self.terminal.resize(cols, rows);
        if self.terminal.size() == before {
            return false;
        }
        inner.resizes = inner.resizes.wrapping_add(1);
        let entry = (inner.resizes, inner.owner);
        inner.owners.push_back(entry);
        if inner.owners.len() > OWNER_LOG {
            inner.owners.pop_front();
        }
        // Once the output ended (an exited tab), no viewer's forwarding is left to carry the resize: told here, under
        // the lock an owner change is sent under.
        if self.terminal.output_ended() {
            let data = self.size_data(inner.owner);
            for viewer in inner.viewers.values().filter(|v| v.started) {
                viewer.outbox.send_event::<TerminalSize>(&data);
            }
        }
        true
    }

    /// Stops `connection` watching; if it owned the size, nobody does now.
    pub fn detach(&self, connection: ConnectionId) {
        let lost_owner = {
            let mut inner = self.lock();
            let removed = inner.viewers.remove(&connection);
            self.started.notify_waiters();
            let was_owner = inner.owner == Some(connection);
            if was_owner {
                inner.owner = None;
            }
            drop(removed);
            was_owner
        };
        if lost_owner {
            self.broadcast_size();
        }
    }

    /// Records this viewer's viewport; resizes the terminal only if this connection owns the size.
    pub fn viewport(&self, connection: ConnectionId, viewport: (u16, u16)) -> Result<(), HandlerError> {
        let mut inner = self.lock();
        open_to(&inner, connection)?;
        let viewer = inner.viewers.get_mut(&connection).ok_or_else(not_attached)?;
        viewer.viewport = viewport;
        if inner.owner == Some(connection) {
            self.resize_locked(&mut inner, viewport);
        }
        Ok(())
    }

    /// A person's keys: the size taken, then the keys written to the program and the terminal marked typed.
    pub fn input(&self, connection: ConnectionId, data: &[u8]) -> Result<(), HandlerError> {
        self.input_coloured(connection, data, None)
    }

    /// [`Live::input`] by a connection that reported `colours`: a typist who takes the size gives the terminal its
    /// colours before the keys reach the program, so an answer to a query they cause uses them.
    pub fn input_coloured(
        &self,
        connection: ConnectionId,
        data: &[u8],
        colours: Option<Colours>,
    ) -> Result<(), HandlerError> {
        self.about_to_type(connection, colours)?;
        self.type_in(|_, _| Some(data.into())).map(drop)
    }

    /// How often somebody typed here in this run.
    pub fn keyed(&self) -> u64 {
        self.lock().keyed
    }

    /// Whether somebody typed here in this run and it is not kept yet ([`Live::keys_kept`]).
    pub fn keys_to_keep(&self) -> bool {
        let inner = self.lock();
        inner.keyed > 0 && !inner.keys_kept
    }

    pub fn keys_kept(&self) {
        self.lock().keys_kept = true;
    }

    /// Lets nobody type here from now on, when nobody has in this run: a plugin closes the tab. False: somebody typed.
    pub fn bar_keys(&self) -> bool {
        let mut inner = self.lock();
        inner.barred |= inner.keyed == 0;
        inner.barred
    }

    /// The close failed: the tab is the person's again.
    pub fn unbar_keys(&self) {
        self.lock().barred = false;
    }

    /// The size, and the colours, are the typist's: before what they type.
    pub fn about_to_type(&self, connection: ConnectionId, colours: Option<Colours>) -> Result<(), HandlerError> {
        {
            let inner = self.lock();
            open_to(&inner, connection)?;
            if inner.exited.is_some() {
                return Err(HandlerError::failed("terminal exited"));
            }
        }
        // The size first, so the program's echo is drawn at the typist's size; a write the program refuses has still
        // been a person's gesture.
        self.take_size(connection, false)?;
        if let Some(colours) = colours
            && self.terminal.colours() != colours
        {
            self.terminal.set_colours(colours);
        }
        Ok(())
    }

    /// Writes what `keys` says as a person's keys. It is asked under the lock of the write, with what the terminal shows
    /// the gate and how often somebody typed here. False: it had nothing to write.
    pub fn type_in<'a>(
        &self,
        keys: impl FnOnce(&crate::agents::GateView, u64) -> Option<std::borrow::Cow<'a, [u8]>>,
    ) -> Result<bool, HandlerError> {
        // The keys and the draft they make in one step under the lock, as a delivery checks the draft and writes: a
        // key never lands between a delivery's check and its write.
        let changed = {
            let mut inner = self.lock();
            if inner.exited.is_some() {
                return Err(HandlerError::failed("terminal exited"));
            }
            if inner.barred {
                return Err(HandlerError::failed("terminal closed"));
            }
            let Some(data) = keys(&inner.gate_view(&self.terminal), inner.keyed) else { return Ok(false) };
            let data = &*data;
            self.terminal.write(data).map_err(|e| match e.kind() {
                io::ErrorKind::WouldBlock => {
                    HandlerError(WireError::new(ErrorCode::InputFull, "the program is not reading its input"))
                }
                _ => HandlerError::failed("terminal exited"),
            })?;
            inner.typed = true;
            let before = inner.draft;
            // Keys answering the agent still go through the reader, so a paste or a reply cut across inputs stays whole.
            let fed = inner.keys.feed(data);
            inner.keyed += u64::from(inner.keys.keyed());
            let now = std::time::Instant::now();
            // An answer a pause ended, with text left on the line, is a draft before this key counts.
            if inner.keys.keyed()
                && let Some(a) = inner.answer.as_mut()
                && a.left_a_draft(now, false)
            {
                // Once: from here the draft bit holds it, and this key may clear it.
                a.texts = 0;
                inner.draft = true;
            }
            let answering = inner.keys.keyed() && inner.answer.as_mut().is_some_and(|a| a.takes(now));
            let texts = inner.keys.texts();
            if answering && let Some(a) = inner.answer.as_mut() {
                a.texts += texts;
                a.draft = fed.or(a.draft);
            }
            if let Some(draft) = fed
                && !answering
            {
                inner.draft = draft;
            }
            if fed == Some(false) {
                inner.cleared = Some(now);
            }
            // The person's own turn begins here, before the adapter says busy: the gate waits for a turn of theirs.
            if inner.keys.submitted() {
                inner.submit = Some(crate::agents::Submit { at: now });
                if answering && let Some(a) = inner.answer.as_mut() {
                    (a.done, a.entered) = (true, true);
                }
                // Keys after the answer's Enter in the same input (a paste of `1\rnext`) are typed ahead, as they
                // are in an input of their own.
                if answering && let Some(draft) = inner.keys.after_enter() {
                    inner.draft = draft;
                }
            }
            inner.draft != before
        };
        if changed {
            self.draft_changed.notify_waiters();
        }
        Ok(true)
    }

    /// Whether the person's prompt line holds a draft: keys typed since their last Enter or Ctrl-C.
    pub fn draft(&self) -> bool {
        self.lock().draft_now()
    }

    /// Writes a send's `writes`, `pause` apart, when `ok` says so of the terminal, in one step under the viewers lock:
    /// no key of the person's lands between the check and the writes, nor between the writes (they are queued together,
    /// and the terminal's own writer waits the pause). The gate's own delivery never sets the draft.
    pub fn deliver(
        &self,
        writes: &[Vec<u8>],
        wait: crate::terminal::AfterOutput,
        ok: impl FnOnce(&crate::agents::GateView) -> bool,
    ) -> Result<(), crate::agents::Busy> {
        let inner = self.lock();
        if inner.exited.is_some() || inner.closing {
            return Err(crate::agents::Busy);
        }
        if !ok(&inner.gate_view(&self.terminal)) {
            return Err(crate::agents::Busy);
        }
        // Queued together under the lock: the terminal's writer waits the pause, so no key lands between the parts
        // and no caller waits.
        self.terminal.write_parts(writes, wait).map_err(|_| crate::agents::Busy)
    }

    /// "Fit to this screen": this connection takes the size; `if_unowned`: only while nobody else has it. Answers the
    /// terminal's size after.
    pub fn fit(&self, connection: ConnectionId, if_unowned: bool) -> Result<(u16, u16), HandlerError> {
        open_to(&self.lock(), connection)?;
        self.take_size(connection, if_unowned)?;
        Ok(self.terminal.size())
    }

    /// Makes `connection` the size owner and the terminal its viewport. A resize reaches the viewers through the
    /// subscription (in order with the chunks); an owner change alone is sent at once. `if_unowned`: not from another.
    fn take_size(&self, connection: ConnectionId, if_unowned: bool) -> Result<(), HandlerError> {
        let announce = {
            let mut inner = self.lock();
            let viewport = inner.viewers.get(&connection).map(|v| v.viewport).ok_or_else(not_attached)?;
            let new_owner = inner.owner != Some(connection);
            if if_unowned && new_owner && inner.owner.is_some() {
                return Ok(());
            }
            inner.owner = Some(connection);
            let resized = self.resize_locked(&mut inner, viewport);
            new_owner && !resized
        };
        if announce {
            self.broadcast_size();
        }
        Ok(())
    }

    /// A close has started.
    pub fn is_closing(&self) -> bool {
        self.lock().closing
    }

    /// Starts closing: kills the process group. Returns `false` if it was already closing.
    pub fn close(&self) -> bool {
        {
            let mut inner = self.lock();
            if inner.closing {
                return false;
            }
            inner.closing = true;
        }
        self.terminal.close();
        true
    }

    /// The end of a close: waits for the program until `deadline`, records its end and calls `told` (while the
    /// terminal still resolves and reads as exited, so `terminal.changed` passes the grant check and says so), then
    /// removes it and stops its viewers.
    pub async fn finish_close(&self, terminals: &Terminals, deadline: tokio::time::Instant, told: impl FnOnce()) {
        let mut exit = self.terminal.on_exit();
        let code = match tokio::time::timeout_at(deadline, exit.wait_for(Option::is_some)).await {
            Ok(Ok(code)) => code.expect("waited for some"),
            _ => None,
        };
        self.announce_exit(code);
        told();
        // A viewer whose snapshot is still being built: wait for it (until the same deadline), so it is not removed
        // while it starts.
        loop {
            let started = self.started.notified();
            tokio::pin!(started);
            started.as_mut().enable();
            if self.lock().viewers.values().all(|v| v.started) {
                break;
            }
            if tokio::time::timeout_at(deadline, started).await.is_err() {
                break;
            }
        }
        // Removed under the viewers' lock, with the viewers: a viewer starting now either starts while the terminal
        // is still there, or finds itself gone.
        let viewers = {
            let mut inner = self.lock();
            let mut terminals = terminals.lock().expect("terminals lock");
            // Only this run: a newer one under the same id is not closing.
            if terminals.get(&self.id).is_some_and(|l| std::ptr::eq(l.as_ref(), self)) {
                terminals.remove(&self.id);
            }
            std::mem::take(&mut inner.viewers)
        };
        drop(viewers);
    }
}

/// A connection without a socket, for handler tests: calls go through the real router, and what its outbox sends is
/// read back decoded.
#[cfg(test)]
pub(crate) mod testing {
    use std::sync::Arc;
    use std::time::Duration;

    use agentloft_protocol::WireError;
    use agentloft_protocol::frames::{Frame, decode};
    use futures_util::sink;
    use serde_json::Value;
    use tokio::sync::{Semaphore, mpsc};
    use tokio_tungstenite::tungstenite::Message;

    use crate::access::Identity;
    use crate::outbox::{Limits, Outbox};
    use crate::router::{Caller, ConnectionId, Router};
    use crate::state::State;

    /// What a connection received, decoded.
    #[derive(Debug, Clone, PartialEq)]
    pub enum Got {
        Output { terminal: u32, chunk: u32, bytes: Vec<u8> },
        Snapshot { terminal: u32, chunk: u32, cols: u16, rows: u16, bytes: Vec<u8> },
        Event { topic: String, seq: u32, data: Value },
        Text(Value),
        Close,
    }

    pub fn got(msg: Message) -> Got {
        match msg {
            Message::Binary(b) => match decode(&b).expect("a valid frame") {
                Frame::Output { terminal, chunk, bytes } => {
                    Got::Output { terminal: terminal.0, chunk, bytes: bytes.to_vec() }
                }
                Frame::Snapshot { terminal, chunk, cols, rows, bytes } => {
                    Got::Snapshot { terminal: terminal.0, chunk, cols, rows, bytes: bytes.to_vec() }
                }
            },
            Message::Text(t) => {
                let v: Value = serde_json::from_str(t.as_str()).unwrap();
                if v["type"] == "event" {
                    Got::Event {
                        topic: v["topic"].as_str().unwrap().to_string(),
                        seq: v["seq"].as_u64().unwrap() as u32,
                        data: v["data"].clone(),
                    }
                } else {
                    Got::Text(v)
                }
            }
            Message::Close(_) => Got::Close,
            other => panic!("unexpected {other:?}"),
        }
    }

    pub struct Conn {
        pub caller: Caller,
        rx: mpsc::UnboundedReceiver<Message>,
    }

    impl Conn {
        pub fn new(state: &Arc<State>, who: Identity, id: u32) -> Conn {
            Conn::looking(state.clone(), who, id)
        }

        /// A connection whose outbox asks `lookup` for its grant and targets (the router still asks the state).
        pub fn looking(lookup: Arc<dyn crate::access::Lookup>, who: Identity, id: u32) -> Conn {
            Conn::gated(lookup, who, id, Limits::default(), Arc::new(Semaphore::new(Semaphore::MAX_PERMITS))).0
        }

        /// A connection whose socket takes a message only for a permit of the returned gate (none at first): its
        /// outbox fills up until the test adds permits.
        pub fn stalled(state: &Arc<State>, who: Identity, id: u32, limits: Limits) -> (Conn, Arc<Semaphore>) {
            Conn::gated(state.clone(), who, id, limits, Arc::new(Semaphore::new(0)))
        }

        fn gated(
            lookup: Arc<dyn crate::access::Lookup>,
            who: Identity,
            id: u32,
            limits: Limits,
            gate: Arc<Semaphore>,
        ) -> (Conn, Arc<Semaphore>) {
            let outbox = Outbox::new(who.clone(), lookup, limits);
            let (tx, rx) = mpsc::unbounded_channel();
            let writer = outbox.clone();
            let permits = gate.clone();
            tokio::spawn(async move {
                let sink = sink::unfold((tx, permits), |(tx, permits), msg: Message| async move {
                    permits.acquire().await.expect("the gate stays open").forget();
                    let _ = tx.send(msg);
                    Ok::<_, String>((tx, permits))
                });
                writer.drain(Box::pin(sink)).await
            });
            (Conn { caller: Caller::new(who, ConnectionId(id), outbox), rx }, gate)
        }

        pub fn id(&self) -> ConnectionId {
            self.caller.connection
        }

        /// Signed in as a window of the desktop app here.
        pub fn by_ticket(self) -> Conn {
            Conn { caller: self.caller.by_ticket(), ..self }
        }

        /// Its window is on another computer.
        pub fn elsewhere(self) -> Conn {
            let _ = self.caller.outbox.clone().from_elsewhere();
            self
        }

        /// Offers it every event the fake fan-out sends, as the server does for a connection after `hello`.
        pub fn join(self, fanout: &crate::ports::fake::RecordingFanout) -> Conn {
            fanout.add(self.caller.identity.clone(), self.caller.outbox.clone());
            self
        }

        /// Calls a method as the server does: work left for after a successful response runs then.
        pub fn call(&self, r: &Router<State>, state: &State, method: &str, params: Value) -> Result<Value, WireError> {
            let out = r.dispatch(state, &self.caller, method, params);
            if out.is_ok() {
                self.caller.run_after_response();
            } else {
                self.caller.drop_after_response();
            }
            out
        }

        /// The next thing received; fails the test after 5 s.
        pub async fn next(&mut self) -> Got {
            let msg = tokio::time::timeout(Duration::from_secs(5), self.rx.recv()).await.expect("something within 5 s");
            got(msg.expect("the outbox is open"))
        }

        /// The data of the next event of this topic.
        pub async fn event(&mut self, topic: &str) -> Value {
            match self.until(|g| matches!(g, Got::Event { topic: t, .. } if t == topic)).await {
                Got::Event { data, .. } => data,
                _ => unreachable!("an event was waited for"),
            }
        }

        /// The next message, if one comes within `ms`.
        pub async fn within(&mut self, ms: u64) -> Option<Got> {
            match tokio::time::timeout(Duration::from_millis(ms), self.rx.recv()).await {
                Ok(Some(msg)) => Some(got(msg)),
                _ => None,
            }
        }

        /// Skips until `pred` holds.
        pub async fn until(&mut self, pred: impl Fn(&Got) -> bool) -> Got {
            loop {
                let g = self.next().await;
                if pred(&g) {
                    return g;
                }
            }
        }

        /// Everything received, in order, until terminal bytes (snapshots and output) contain `needle`.
        pub async fn until_bytes(&mut self, needle: &[u8]) -> Vec<Got> {
            let mut seen = Vec::new();
            let mut bytes = Vec::new();
            loop {
                let g = self.next().await;
                match &g {
                    Got::Output { bytes: b, .. } => bytes.extend_from_slice(b),
                    Got::Snapshot { bytes: b, .. } => bytes = b.clone(),
                    _ => {}
                }
                seen.push(g);
                if bytes.windows(needle.len()).any(|w| w == needle) {
                    return seen;
                }
            }
        }
    }
}

/// The real server on a loopback port, with fake programs behind it, and clients speaking the wire protocol.
#[cfg(test)]
mod socket_tests {
    use std::collections::HashMap;
    use std::net::SocketAddr;
    use std::sync::Arc;
    use std::time::Duration;

    use agentloft_protocol::TerminalId;
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{Value, json};
    use tokio::net::{TcpSocket, TcpStream};
    use tokio_tungstenite::WebSocketStream;
    use tokio_tungstenite::tungstenite::Message;

    use super::testing::{Got, got};
    use crate::outbox::Limits;
    use crate::router::ConnectionId;
    use crate::server::{Daemon, Open, serve};
    use crate::state::{State, fake_state, guest, owner};
    use crate::terminal::fake::FakeScript;

    type Ws = WebSocketStream<TcpStream>;

    async fn start(script: FakeScript, limits: Limits) -> (SocketAddr, Arc<State>) {
        let (state, _) = fake_state(&["p1", "p2"], script);
        let tokens = HashMap::from([
            ("owner".to_string(), owner()),
            ("reader".to_string(), guest(1)),
            ("stranger".to_string(), guest(2)),
        ]);
        let daemon = Arc::new(Daemon::new(crate::router(), state.clone(), tokens, limits, Arc::new(Open::default())));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(serve(listener, daemon));
        (addr, state)
    }

    /// Connects and says hello; a small receive buffer makes a client that stops reading back up quickly.
    async fn connect(addr: SocketAddr, token: &str) -> (Ws, u32) {
        let socket = TcpSocket::new_v4().unwrap();
        socket.set_recv_buffer_size(16 * 1024).unwrap();
        let stream = socket.connect(addr).await.unwrap();
        let (mut ws, _) = tokio_tungstenite::client_async(format!("ws://{addr}"), stream).await.unwrap();
        ws.send(Message::text(
            json!({"type": "hello", "token": token, "protocol": agentloft_protocol::PROTOCOL_VERSION}).to_string(),
        ))
        .await
        .unwrap();
        let Got::Text(welcome) = recv(&mut ws).await else { panic!("no welcome") };
        assert_eq!(welcome["type"], "welcome");
        (ws, welcome["connection"].as_u64().unwrap() as u32)
    }

    async fn recv(ws: &mut Ws) -> Got {
        let msg = tokio::time::timeout(Duration::from_secs(10), ws.next()).await.expect("a frame within 10 s");
        got(msg.expect("open").expect("readable"))
    }

    async fn request(ws: &mut Ws, id: u32, method: &str, params: Value) {
        let req = json!({"type": "request", "id": id, "method": method, "params": params});
        ws.send(Message::text(req.to_string())).await.unwrap();
    }

    /// Sends a request and reads until its answer, returning it and what came before it.
    async fn call(ws: &mut Ws, id: u32, method: &str, params: Value) -> (Value, Vec<Got>) {
        request(ws, id, method, params).await;
        let mut before = Vec::new();
        loop {
            match recv(ws).await {
                Got::Text(v) if v["id"] == id => return (v, before),
                other => before.push(other),
            }
        }
    }

    async fn open(ws: &mut Ws) -> u32 {
        let (answer, _) = call(
            ws,
            1,
            "terminal.open",
            json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}, "cols": 80, "rows": 24}),
        )
        .await;
        answer["result"]["terminal"].as_u64().unwrap() as u32
    }

    fn echo() -> FakeScript {
        FakeScript { echo: true, ..FakeScript::default() }
    }

    #[tokio::test]
    async fn the_attach_response_precedes_its_snapshot_frame() {
        let (addr, _) = start(echo(), Limits::default()).await;
        let (mut a, first) = connect(addr, "owner").await;
        let (_b, second) = connect(addr, "owner").await;
        assert!(first >= 1 && second > first, "connection ids count up: {first}, {second}");
        let t = open(&mut a).await;
        request(&mut a, 2, "terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).await;
        let Got::Text(response) = recv(&mut a).await else { panic!("the response first") };
        assert_eq!(response["result"], json!({"cols": 80, "rows": 24, "chunk": 0, "owner": null}));
        assert!(
            matches!(recv(&mut a).await, Got::Snapshot { terminal, chunk: 0, cols: 80, rows: 24, .. } if terminal == t)
        );
    }

    #[tokio::test]
    async fn another_projects_guest_is_refused_attach_like_an_unknown_terminal() {
        let (addr, _) = start(echo(), Limits::default()).await;
        let (mut owner, _) = connect(addr, "owner").await;
        let t = open(&mut owner).await;
        let (mut stranger, _) = connect(addr, "stranger").await;
        let (foreign, _) =
            call(&mut stranger, 7, "terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).await;
        let (unknown, _) =
            call(&mut stranger, 7, "terminal.attach", json!({"terminal": 999, "cols": 80, "rows": 24})).await;
        assert_eq!(foreign["error"]["code"], "refused");
        assert_eq!(foreign.to_string(), unknown.to_string(), "the same bytes");
        let methods = [
            ("terminal.detach", json!({})),
            ("terminal.viewport", json!({"cols": 80, "rows": 24})),
            ("terminal.fit", json!({})),
        ];
        for (method, extra) in methods {
            let with = |terminal: u32| {
                let mut params = extra.clone();
                params["terminal"] = json!(terminal);
                params
            };
            let (foreign, _) = call(&mut stranger, 8, method, with(t)).await;
            let (unknown, _) = call(&mut stranger, 8, method, with(999)).await;
            assert_eq!(foreign["error"]["code"], "refused", "{method}");
            assert_eq!(foreign.to_string(), unknown.to_string(), "{method}: the same bytes");
        }
    }

    /// Before hello, a frame past the largest request's size is refused, not read and buffered.
    #[tokio::test]
    async fn an_oversized_frame_before_hello_is_refused() {
        let (addr, _) = start(echo(), Limits::default()).await;
        let stream = TcpStream::connect(addr).await.unwrap();
        let (mut ws, _) = tokio_tungstenite::client_async(format!("ws://{addr}"), stream).await.unwrap();
        // A valid hello, padded past the limit: read whole, it would be welcomed.
        let hello =
            json!({"type": "hello", "token": "owner", "protocol": agentloft_protocol::PROTOCOL_VERSION}).to_string();
        let padded = format!("{hello}{}", " ".repeat(crate::server::MAX_CLIENT_MESSAGE));
        let _ = ws.send(Message::text(padded)).await;
        // The connection ends with no welcome, whatever comes before the end.
        loop {
            match tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("ended within 5 s") {
                Some(Ok(Message::Text(t))) => assert!(!t.contains("welcome"), "{t}"),
                Some(Ok(_)) => {}
                Some(Err(_)) | None => break,
            }
        }
    }

    /// The largest request a client may send still fits: 64 KiB of control characters, six bytes each in JSON.
    #[tokio::test]
    async fn the_largest_input_fits_the_message_limit() {
        let (addr, _) = start(echo(), Limits::default()).await;
        let (mut ws, _) = connect(addr, "owner").await;
        let t = open(&mut ws).await;
        call(&mut ws, 2, "terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).await;
        let data = "\u{1}".repeat(crate::handlers::terminal::MAX_INPUT);
        let (answer, _) = call(&mut ws, 3, "terminal.input", json!({"terminal": t, "data": data})).await;
        assert_eq!(answer["result"], json!({}), "{answer}");
    }

    #[tokio::test]
    async fn a_client_binary_frame_closes_the_connection() {
        let (addr, _) = start(echo(), Limits::default()).await;
        let (mut ws, _) = connect(addr, "owner").await;
        ws.send(Message::binary(vec![0u8; 12])).await.unwrap();
        match tokio::time::timeout(Duration::from_secs(5), ws.next()).await.unwrap() {
            Some(Ok(Message::Close(Some(frame)))) => assert_eq!(u16::from(frame.code), 1003),
            other => panic!("expected a close frame, got {other:?}"),
        }
    }

    /// A viewer that stops reading is resynced (dropped frames, then a fresh snapshot once it drains) while another
    /// viewer gets every byte and the program's output keeps flowing; its outbox stays within the cap.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_slow_viewer_is_resynced_without_stalling_the_others() {
        let cap = 64 * 1024;
        let limits = Limits { cap, stall: Duration::from_secs(120), ..Limits::default() };
        let (addr, state) = start(echo(), limits).await;
        let (mut fast, fast_id) = connect(addr, "owner").await;
        let t = open(&mut fast).await;
        let (mut slow, slow_id) = connect(addr, "reader").await;
        call(&mut slow, 1, "terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).await;
        assert!(matches!(recv(&mut slow).await, Got::Snapshot { .. }));
        // From here on `slow` is never read again.
        call(&mut fast, 2, "terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).await;

        let (mut tx, mut rx) = fast.split();
        let total: usize = 8 << 20;
        // The sender waits until the reading viewer has every byte sent so far, so at most one input (32 KiB) is in
        // flight: within the 64 KiB cap, so the reading viewer can never fall behind, however loaded the machine.
        // (Paced by time instead, a loaded machine let the reading viewer's queue pass the cap; it was resynced, the
        // snapshot replaced bytes it then never counted, and it waited for them until the timeout.)
        const WINDOW: usize = 0;
        let received = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let reader = tokio::spawn({
            let received = received.clone();
            async move {
                let (mut bytes, mut snapshots) = (0usize, 0usize);
                while bytes < total {
                    let msg = tokio::time::timeout(Duration::from_secs(20), rx.next())
                        .await
                        .unwrap_or_else(|_| panic!("output stopped at {bytes} of {total} bytes"));
                    match got(msg.unwrap().unwrap()) {
                        Got::Output { bytes: b, .. } => bytes += b.len(),
                        Got::Snapshot { .. } => snapshots += 1,
                        Got::Text(v) => assert!(v.get("error").is_none(), "an input was refused: {v}"),
                        _ => {}
                    }
                    received.store(bytes, std::sync::atomic::Ordering::SeqCst);
                }
                (bytes, snapshots)
            }
        });
        let chunk = "z".repeat(32 * 1024);
        let mut id = 10;
        let mut sent = 0;
        while sent < total {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
            while sent - received.load(std::sync::atomic::Ordering::SeqCst) > WINDOW {
                assert!(tokio::time::Instant::now() < deadline, "the echo stopped");
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
            id += 1;
            let req = json!({"type": "request", "id": id, "method": "terminal.input", "params": {"terminal": t, "data": chunk}});
            tx.send(Message::text(req.to_string())).await.unwrap();
            sent += chunk.len();
        }
        let (bytes, snapshots) = tokio::time::timeout(Duration::from_secs(60), reader).await.unwrap().unwrap();
        assert_eq!(bytes, total, "the reading viewer got every byte");
        assert_eq!(snapshots, 1, "its attach snapshot only: never resynced");

        let live = state.terminal(TerminalId(t)).unwrap();
        assert_eq!(live.resyncs(ConnectionId(fast_id)), Some(0));
        let behind = live.resyncs(ConnectionId(slow_id)).unwrap();
        // Each resync waits for room before it snapshots again: a handful while the socket buffers fill, never a spin.
        assert!((1..=8).contains(&behind), "the slow viewer was resynced, without spinning: {behind}");
        // The cap holds while it is stuck: binary within the cap, or one frame too large for it, queued alone.
        let (binary, frames) = live.queued_binary(ConnectionId(slow_id)).unwrap();
        assert!(binary <= cap || frames <= 1, "{binary} bytes in {frames} frames queued");

        // The slow viewer reads again: everything still queued (a fresh snapshot among it, larger than the cap, so it
        // waited for an empty queue), until nothing more comes. Every run of output is contiguous from its snapshot.
        #[derive(Default)]
        struct Drawn {
            /// The chunk the next output frame must carry.
            expect: Option<u32>,
            snapshots: usize,
            bytes: Vec<u8>,
        }
        impl Drawn {
            fn take(&mut self, g: Got) {
                match g {
                    Got::Snapshot { chunk, bytes, .. } => {
                        self.snapshots += 1;
                        self.expect = Some(chunk.wrapping_add(1));
                        self.bytes = bytes;
                    }
                    Got::Output { chunk, bytes, .. } => {
                        if let Some(e) = self.expect {
                            assert_eq!(chunk, e, "contiguous after the snapshot");
                        }
                        self.expect = Some(chunk.wrapping_add(1));
                        self.bytes.extend(bytes);
                    }
                    _ => {}
                }
            }
        }
        let mut drawn = Drawn::default();
        // Caught up once it has drawn the terminal's latest chunk and nothing is queued for it. Silence is not that:
        // its fresh snapshot waits for an empty queue and is built after, which a slow runner can take longer than
        // any pause to do. With the latest chunk drawn, no resync can be pending: one follows only a frame it lost.
        let latest = live.terminal.subscribe_pending().0.chunk;
        while !(drawn.expect == Some(latest.wrapping_add(1))
            && live.queued_binary(ConnectionId(slow_id)) == Some((0, 0)))
        {
            let msg = tokio::time::timeout(Duration::from_secs(20), slow.next()).await;
            let msg = msg.unwrap_or_else(|_| panic!("the slow viewer never caught up: {:?} of {latest}", drawn.expect));
            drawn.take(got(msg.unwrap().unwrap()));
        }
        // Caught up, it stays in step: new output arrives live, with no further resync.
        let caught_up = live.resyncs(ConnectionId(slow_id)).unwrap();
        let req = json!({"type": "request", "id": 999, "method": "terminal.input", "params": {"terminal": t, "data": "tail"}});
        tx.send(Message::text(req.to_string())).await.unwrap();
        while !drawn.bytes.ends_with(b"tail") {
            drawn.take(recv(&mut slow).await);
        }
        assert!(drawn.snapshots >= 1, "a fresh snapshot after falling behind");
        assert_eq!(live.resyncs(ConnectionId(slow_id)), Some(caught_up), "no resync once it has caught up");
    }

    /// A client that disconnects mid-stream and attaches again draws what a client that stayed attached shows. The
    /// fake grid's snapshot is the stream itself, so here "draws the same" is "the same bytes".
    #[tokio::test]
    async fn a_reconnecting_client_gets_what_the_stayed_client_shows() {
        let (addr, _) = start(echo(), Limits::default()).await;
        let (mut stay, _) = connect(addr, "owner").await;
        let t = open(&mut stay).await;
        // Everything the stayed client receives, in order.
        let mut seen = Vec::new();
        seen.extend(call(&mut stay, 2, "terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).await.1);
        let (mut leave, _) = connect(addr, "owner").await;
        call(&mut leave, 1, "terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).await;
        let words = ["one ", "two ", "three ", "four ", "five"];
        for (i, word) in words.iter().enumerate() {
            if i == 3 {
                drop(leave.close(None).await); // gone mid-stream
            }
            seen.extend(call(&mut stay, 10 + i as u32, "terminal.input", json!({"terminal": t, "data": word})).await.1);
        }
        let drawn = |seen: &[Got]| {
            let mut drawn = Vec::new();
            for g in seen {
                match g {
                    Got::Snapshot { bytes, .. } => drawn = bytes.clone(),
                    Got::Output { bytes, .. } => drawn.extend(bytes),
                    _ => {}
                }
            }
            drawn
        };
        while !drawn(&seen).ends_with(b"five") {
            seen.push(recv(&mut stay).await);
        }
        let (mut back, _) = connect(addr, "owner").await;
        call(&mut back, 1, "terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).await;
        let Got::Snapshot { bytes, .. } = recv(&mut back).await else { panic!("a snapshot") };
        assert_eq!(String::from_utf8_lossy(&bytes), String::from_utf8_lossy(&drawn(&seen)));
        assert_eq!(bytes, b"one two three four five");
    }
}

#[cfg(test)]
mod bucket_tests {
    use std::time::Duration;

    use tokio::time::Instant;

    use super::{ATTACH_BURST, AttachBucket};

    #[test]
    fn a_burst_of_twenty_then_the_wait_for_the_next() {
        let start = Instant::now();
        let mut b = AttachBucket::new(start);
        for i in 0..ATTACH_BURST {
            assert_eq!(b.take(start), Ok(()), "attach {}", i + 1);
        }
        assert_eq!(b.take(start), Err(200), "the 21st waits a whole period");
        assert_eq!(b.take(start + Duration::from_millis(150)), Err(50));
        assert_eq!(b.take(start + Duration::from_micros(199_900)), Err(1), "never 0");
        assert_eq!(b.take(start + Duration::from_millis(200)), Ok(()));
        assert!(b.take(start + Duration::from_millis(200)).is_err());
    }

    #[test]
    fn five_a_second_pass_forever() {
        let start = Instant::now();
        let mut b = AttachBucket::new(start);
        for i in 0..ATTACH_BURST {
            b.take(start).unwrap_or_else(|_| panic!("attach {i}"));
        }
        // Empty from here on: one every 200 ms passes, and the one between them waits.
        for i in 1..=100u32 {
            let at = start + Duration::from_millis(200) * i;
            assert_eq!(b.take(at), Ok(()), "attach at {} ms", 200 * i);
            assert_eq!(b.take(at + Duration::from_millis(100)), Err(100));
        }
    }

    #[test]
    fn a_rested_bucket_holds_twenty_not_more() {
        let start = Instant::now();
        let mut b = AttachBucket::new(start);
        for _ in 0..ATTACH_BURST {
            b.take(start).unwrap();
        }
        let later = start + Duration::from_secs(3600);
        for i in 0..ATTACH_BURST {
            assert_eq!(b.take(later), Ok(()), "attach {}", i + 1);
        }
        assert_eq!(b.take(later), Err(200));
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    /// A delivery's parts with no wait for the program: these tests look only at their order.
    const NO_WAIT: crate::terminal::AfterOutput =
        crate::terminal::AfterOutput { quiet: Duration::ZERO, cap: Duration::ZERO };

    use std::sync::atomic::Ordering::SeqCst;
    use std::sync::atomic::{AtomicBool, AtomicUsize};

    use agentloft_protocol::TerminalId;
    use serde_json::{Value, json};

    use super::testing::{Conn, Got};
    use crate::outbox::Limits;
    use crate::router::Router;
    use crate::server::Connections;
    use crate::state::{State, fake_state, guest, owner};
    use crate::terminal::fake::FakeScript;

    /// Project p1 with an echoing program open in it (terminal 1) at 80x24.
    fn setup() -> (Arc<State>, Router<State>) {
        let (state, _) = fake_state(&["p1"], FakeScript { echo: true, ..FakeScript::default() });
        let r = crate::router();
        let owner = Conn::new(&state, owner(), 99);
        let opened = owner.call(
            &r,
            &state,
            "terminal.open",
            json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}, "cols": 80, "rows": 24}),
        );
        assert_eq!(opened.unwrap(), json!({"terminal": 1}));
        (state, r)
    }

    fn attach(c: &Conn, r: &Router<State>, state: &State) -> Value {
        c.call(r, state, "terminal.attach", json!({"terminal": 1, "cols": 80, "rows": 24})).unwrap()
    }

    fn input(c: &Conn, r: &Router<State>, state: &State, data: &str) {
        c.call(r, state, "terminal.input", json!({"terminal": 1, "data": data})).unwrap();
    }

    /// A person's key and a delivery never interleave: a key sets the draft in the same locked step as its write, so a
    /// delivery that waits for no draft never lands between a key and the Enter after it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_key_and_a_delivery_never_interleave() {
        const KEYS: usize = 3000;
        const DELIVERED: usize = 50;
        let (state, log) = fake_state(&["p1"], FakeScript::default());
        let r = crate::router();
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}, "cols": 80, "rows": 24});
        Conn::new(&state, owner(), 99).call(&r, &state, "terminal.open", open).unwrap();
        let o = Conn::new(&state, owner(), 1);
        attach(&o, &r, &state);
        let live = state.terminal(TerminalId(1)).expect("open");
        // Each goes on until the other has had its turns, however few of them the machine gives: at least so many keys and
        // so many deliveries, side by side.
        let (landed, typed) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicBool::new(false)));
        let typist = {
            let (live, c, landed, typed) = (live.clone(), o.id(), landed.clone(), typed.clone());
            std::thread::spawn(move || {
                let until = std::time::Instant::now() + Duration::from_secs(20);
                let mut keys = 0;
                while keys < KEYS || (landed.load(SeqCst) < DELIVERED && std::time::Instant::now() < until) {
                    live.input(c, b"x").unwrap();
                    live.input(c, b"\r").unwrap();
                    keys += 1;
                }
                typed.store(true, SeqCst);
                keys
            })
        };
        let gate = {
            let live = live.clone();
            std::thread::spawn(move || {
                // A delivery in two writes, its Enter apart: no key of the person's lands between them either.
                let parts = [b"P".to_vec(), b"Q".to_vec()];
                while !typed.load(SeqCst) {
                    if live.deliver(&parts, NO_WAIT, |v| !v.draft).is_ok() {
                        landed.fetch_add(1, SeqCst);
                    }
                }
                landed.load(SeqCst)
            })
        };
        let keys = typist.join().unwrap();
        let delivered = gate.join().unwrap();
        let total = keys * 2 + delivered * 2;
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while log.writes().len() < total {
            assert!(std::time::Instant::now() < deadline, "every write reaches the program within 10 s");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(delivered >= DELIVERED, "the gate got its turns: {delivered}");
        let mut draft = false;
        let writes = log.writes();
        for (i, b) in writes.iter().copied().enumerate() {
            if b == b'P' {
                assert_eq!(writes.get(i + 1), Some(&b'Q'), "a key landed inside a delivery (byte {i})");
            }
            match b {
                b'x' => draft = true,
                b'\r' => draft = false,
                b'P' => assert!(!draft, "a delivery landed after a key, before its Enter (byte {i})"),
                _ => {}
            }
        }
    }

    /// The draft is this run's: a terminal's reply leaves it, a key sets it, Enter clears it.
    #[tokio::test]
    async fn the_draft_follows_the_person_s_keys() {
        let (state, r) = setup();
        let o = Conn::new(&state, owner(), 1);
        attach(&o, &r, &state);
        let live = state.terminal(TerminalId(1)).expect("open");
        input(&o, &r, &state, "\u{1b}[I\u{1b}[12;4R");
        assert!(!live.draft(), "replies change nothing");
        input(&o, &r, &state, "half a line");
        assert!(live.draft());
        assert_eq!(live.deliver(&[b"P".to_vec()], NO_WAIT, |v| !v.draft), Err(crate::agents::Busy));
        input(&o, &r, &state, "\r");
        assert!(!live.draft());
        assert_eq!(live.deliver(&[b"P".to_vec()], NO_WAIT, |v| !v.draft), Ok(()));
        assert!(!live.draft(), "the gate's own delivery never sets it");
    }

    /// The gate sees the person's latest Enter or Ctrl-C (what clears a delivery the agent did not start on); text alone
    /// is neither.
    #[tokio::test]
    async fn the_gate_sees_the_person_s_enter_or_ctrl_c() {
        let (state, r) = setup();
        let o = Conn::new(&state, owner(), 1);
        attach(&o, &r, &state);
        let live = state.terminal(TerminalId(1)).expect("open");
        let cleared = || crate::agents::Line::view(&*live).cleared;
        assert_eq!(cleared(), None);
        input(&o, &r, &state, "text");
        assert_eq!(cleared(), None, "text alone");
        input(&o, &r, &state, "\u{3}");
        let first = cleared().expect("Ctrl-C");
        input(&o, &r, &state, "more");
        assert_eq!(cleared(), Some(first), "text again");
        input(&o, &r, &state, "\r");
        assert!(cleared().expect("Enter") > first);
    }

    /// The person's Enter is a submit the gate sees, a later one replacing it; text alone is not.
    #[tokio::test]
    async fn the_person_s_enter_is_a_submit() {
        let (state, r) = setup();
        let o = Conn::new(&state, owner(), 1);
        attach(&o, &r, &state);
        let live = state.terminal(TerminalId(1)).expect("open");
        let submit = || {
            let mut got = None;
            let _ = live.deliver(&[Vec::new()], NO_WAIT, |v| {
                got = v.submit;
                false
            });
            got.map(|s| s.at)
        };
        input(&o, &r, &state, "half");
        assert_eq!(submit(), None);
        input(&o, &r, &state, " a line\r");
        let first = submit().expect("a submit");
        input(&o, &r, &state, "more");
        assert_eq!(submit(), Some(first), "text alone");
        input(&o, &r, &state, "\r");
        assert!(submit().expect("a submit") > first, "the later Enter");
    }

    /// While the agent needs the person, their keys answer it: a lone number key makes no draft, and neither key nor
    /// Enter changes one already there. Once it waits again, the same key is a draft.
    #[tokio::test]
    async fn keys_that_answer_the_agent_make_no_draft() {
        use crate::agents::Line;
        let (state, r) = setup();
        let o = Conn::new(&state, owner(), 1);
        attach(&o, &r, &state);
        let live = state.terminal(TerminalId(1)).expect("open");
        live.answering(true);
        input(&o, &r, &state, "1");
        assert!(!live.draft(), "the key answered the agent");
        input(&o, &r, &state, "\r");
        live.answering(false);
        input(&o, &r, &state, "1");
        assert!(live.draft(), "a key while waiting is a draft");
        live.answering(true);
        input(&o, &r, &state, "y\r");
        assert!(live.draft(), "an answer leaves the draft as it was");
    }

    /// Only the answer is exempt: after its Enter, or after a pause with no key, what the person types while the agent
    /// still needs them is typed ahead into its input, and a draft. A terminal's reply starts no answer, and the same
    /// prompt reported again opens none.
    #[tokio::test]
    async fn keys_after_the_answer_make_a_draft() {
        use crate::agents::Line;
        let pause = crate::agents::gate::ANSWER_GAP + Duration::from_millis(100);
        let (state, r) = setup();
        let o = Conn::new(&state, owner(), 1);
        attach(&o, &r, &state);
        let live = state.terminal(TerminalId(1)).expect("open");
        live.answering(true);
        input(&o, &r, &state, "1");
        input(&o, &r, &state, "\r");
        assert!(!live.draft(), "the answer and its Enter");
        input(&o, &r, &state, "ls -la");
        assert!(live.draft(), "typed ahead after the answer's Enter");
        live.answering(false);
        input(&o, &r, &state, "\u{3}");
        assert!(!live.draft());

        live.answering(true);
        input(&o, &r, &state, "\u{1b}[I");
        tokio::time::sleep(pause).await;
        input(&o, &r, &state, "2");
        assert!(!live.draft(), "the answer, however long after a reply");
        tokio::time::sleep(pause).await;
        input(&o, &r, &state, "next");
        assert!(live.draft(), "a pause after the answer's last key ends it");
        input(&o, &r, &state, "\u{3}");
        live.answering(true);
        input(&o, &r, &state, "y");
        assert!(live.draft(), "the same prompt reported again opens no second answer");

        input(&o, &r, &state, "\u{3}");
        live.answering(false);
        live.answering(true);
        input(&o, &r, &state, "1\rnext");
        assert!(live.draft(), "the keys after the answer's Enter in one input are typed ahead");
        input(&o, &r, &state, "\u{3}");
        live.answering(false);
        live.answering(true);
        input(&o, &r, &state, "1\r");
        assert!(!live.draft(), "an answer and its Enter in one input");
    }

    /// An answer that ends without its Enter after more than one text key left text on the line: a draft once a pause
    /// ends it, or once the agent no longer needs the person. A lone answer key never is.
    #[tokio::test]
    async fn an_answer_with_text_after_it_and_no_enter_is_a_draft() {
        use crate::agents::Line;
        let pause = crate::agents::gate::ANSWER_GAP + Duration::from_millis(100);
        let (state, r) = setup();
        let o = Conn::new(&state, owner(), 1);
        attach(&o, &r, &state);
        let live = state.terminal(TerminalId(1)).expect("open");
        live.answering(true);
        input(&o, &r, &state, "1");
        tokio::time::sleep(pause).await;
        assert!(!live.draft(), "a lone answer key");
        live.answering(false);
        assert!(!live.draft());

        live.answering(true);
        input(&o, &r, &state, "1");
        input(&o, &r, &state, "and then");
        assert!(!live.draft(), "still the answer's burst");
        tokio::time::sleep(pause).await;
        assert!(live.draft(), "a pause ended it with text left unsent");
        assert_eq!(live.deliver(&[b"P".to_vec()], NO_WAIT, |v| !v.draft), Err(crate::agents::Busy), "the gate sees it");
        input(&o, &r, &state, "\u{15}");
        assert!(live.draft(), "Ctrl-U may leave text: it clears nothing");
        input(&o, &r, &state, "\u{3}");
        assert!(!live.draft(), "Ctrl-C clears it");

        live.answering(false);
        live.answering(true);
        input(&o, &r, &state, "2 more");
        live.answering(false);
        assert!(live.draft(), "the agent went on: the text is left on the line");
    }

    #[tokio::test]
    async fn a_connection_builds_one_snapshot_at_a_time_and_skips_a_replaced_one() {
        let (state, r) = setup();
        let mut c = Conn::new(&state, owner(), 1);
        let busy = state.snapshot_slot(c.id()).try_acquire_owned().expect("the slot is free");
        attach(&c, &r, &state);
        assert_eq!(c.within(200).await, None, "no snapshot while the connection's slot is taken");
        let again = attach(&c, &r, &state);
        drop(busy);
        let Got::Snapshot { chunk, .. } = c.until(|g| matches!(g, Got::Snapshot { .. })).await else { unreachable!() };
        assert_eq!(serde_json::json!(chunk), again["chunk"], "the current attachment's snapshot");
        assert_eq!(c.within(200).await, None, "the replaced attachment's snapshot was never built");
    }

    /// A first snapshot that finds the queue full waits for room and goes out as the one the attach answer named,
    /// not as a fresh one at a later chunk.
    #[tokio::test]
    async fn a_first_snapshot_meeting_a_full_queue_keeps_the_answers_chunk() {
        let (state, r) = setup();
        let mut typist = Conn::new(&state, owner(), 1);
        attach(&typist, &r, &state);
        input(&typist, &r, &state, &"x".repeat(2000));
        typist.until_bytes(&[b'x'; 2000]).await;
        let limits = Limits { cap: 1024, ..Limits::default() };
        let (mut slow, gate) = Conn::stalled(&state, owner(), 2, limits);
        // Its first snapshot (2,000 bytes) goes alone into the empty queue and sticks in the socket.
        attach(&slow, &r, &state);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let answer = attach(&slow, &r, &state);
        tokio::time::sleep(Duration::from_millis(100)).await;
        // Output after the answer: a snapshot built later would carry a later chunk.
        input(&typist, &r, &state, "later");
        typist.until_bytes(b"later").await;
        gate.add_permits(1000);
        // The first attachment's snapshot, then the second's: the one its answer named.
        slow.until(|g| matches!(g, Got::Snapshot { .. })).await;
        let Got::Snapshot { chunk, .. } = slow.until(|g| matches!(g, Got::Snapshot { .. })).await else {
            unreachable!()
        };
        assert_eq!(json!(chunk), answer["chunk"], "the snapshot the answer named");
    }

    /// Answers as the state does, except that terminal 1 is in a panel once `docked` is set: a dock the router's check
    /// did not see.
    struct Docking {
        state: Arc<State>,
        docked: std::sync::atomic::AtomicBool,
    }

    impl crate::access::Resolve for Docking {
        fn resolve(&self, target: &agentloft_protocol::Target) -> Option<crate::access::Resolved> {
            use crate::access::{Place, Resolved};
            match self.state.resolve(target)? {
                Resolved::Terminal { id, project, opener, .. } if self.docked.load(Ordering::SeqCst) => {
                    Some(Resolved::Terminal { id, project, opener, place: Place::Panel, private: false })
                }
                other => Some(other),
            }
        }
    }

    impl crate::access::Lookup for Docking {
        fn grant(&self, who: &crate::access::Identity) -> Option<crate::access::Grant> {
            crate::access::Lookup::grant(self.state.as_ref(), who)
        }
    }

    /// Waits (at most 5 s) until `connection` no longer watches terminal 1.
    async fn cut(live: &crate::viewers::Live, connection: crate::router::ConnectionId) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while live.resyncs(connection).is_some() {
            if tokio::time::Instant::now() > deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        true
    }

    /// A guest's attach and a dock of its terminal, in both orders. The dock first (after the router's check): the
    /// attach's own check refuses it and leaves no viewer. The attach first: the cut takes the guest out, and so does
    /// the next frame when the cut has not run yet; the owner keeps watching, and the guest gets nothing more.
    #[tokio::test]
    async fn an_attach_behind_a_dock_is_undone() {
        let (state, r) = setup();
        let live = state.terminal(TerminalId(1)).unwrap();
        let docking = Arc::new(Docking { state: state.clone(), docked: true.into() });
        let late = Conn::looking(docking.clone(), guest(1), 5);
        let err = live.attach(&late.caller, (80, 24), state.snapshot_slot(late.id())).unwrap_err();
        assert_eq!(err.0.code, agentloft_protocol::ErrorCode::Refused);
        assert_eq!(live.resyncs(late.id()), None, "no viewer left behind");

        let mut watcher = Conn::new(&state, owner(), 7);
        attach(&watcher, &r, &state);
        watcher.until(|g| matches!(g, Got::Snapshot { .. })).await;
        for (id, by_cut) in [(6, true), (8, false)] {
            docking.docked.store(false, Ordering::SeqCst);
            let mut guest = Conn::looking(docking.clone(), guest(1), id);
            attach(&guest, &r, &state);
            guest.until(|g| matches!(g, Got::Snapshot { .. })).await;
            docking.docked.store(true, Ordering::SeqCst);
            if by_cut {
                live.cut_guests();
                assert_eq!(live.resyncs(guest.id()), None, "cut at once");
            }
            let text = format!("after-{id}");
            input(&watcher, &r, &state, &text);
            watcher.until_bytes(text.as_bytes()).await;
            assert!(cut(&live, guest.id()).await, "the guest stopped watching (cut: {by_cut})");
            assert_eq!(guest.within(200).await, None, "nothing after the dock (cut: {by_cut})");
            assert!(live.resyncs(watcher.id()).is_some(), "the owner still watches");
        }
    }

    /// A connection revoked while it attaches: whichever wins, no viewer is left behind for the closed connection.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_attach_racing_a_revoke_leaves_no_viewer() {
        use crate::server::Connections;
        use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
        let (state, r) = setup();
        let r = Arc::new(r);
        let live = state.terminal(TerminalId(1)).unwrap();
        for round in 0..1000u32 {
            let c = Arc::new(Conn::new(&state, owner(), 100 + round));
            let attaching = tokio::spawn({
                let (state, r, c) = (state.clone(), r.clone(), c.clone());
                async move {
                    let _ = c.call(&r, &state, "terminal.attach", json!({"terminal": 1, "cols": 80, "rows": 24}));
                }
            });
            let revoking = tokio::spawn({
                let (state, c) = (state.clone(), c.clone());
                async move {
                    c.caller.outbox.close(CloseCode::from(4403), "access removed");
                    state.disconnected(c.id());
                }
            });
            attaching.await.unwrap();
            revoking.await.unwrap();
            assert_eq!(live.resyncs(c.id()), None, "round {round}: a viewer was left for a closed connection");
        }
    }

    /// Re-attaching while output streams: after each answer, nothing of the earlier attachment arrives, and output
    /// after each snapshot continues from its chunk.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_replaced_attachment_sends_nothing_after_the_new_snapshot() {
        let (state, r) = setup();
        let writer = Conn::new(&state, owner(), 1);
        attach(&writer, &r, &state);
        let mut viewer = Conn::new(&state, owner(), 2);
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flood = tokio::spawn({
            let (state, stop) = (state.clone(), stop.clone());
            async move {
                let r = crate::router();
                while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                    input(&writer, &r, &state, "0123456789");
                    tokio::task::yield_now().await;
                }
            }
        });
        // As fast as the attach bucket lets one connection: answers past it are `limited` and change nothing.
        for _ in 0..200 {
            let _ = viewer.call(&r, &state, "terminal.attach", json!({"terminal": 1, "cols": 80, "rows": 24}));
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        stop.store(true, std::sync::atomic::Ordering::SeqCst);
        flood.await.unwrap();
        // Everything the viewer got, in order: after a snapshot, chunks count up from it.
        let mut next = None;
        while let Some(g) = viewer.within(300).await {
            match g {
                Got::Snapshot { chunk, .. } => next = Some(chunk.wrapping_add(1)),
                Got::Output { chunk, .. } => {
                    if let Some(want) = next {
                        assert_eq!(chunk, want, "output continues from the last snapshot");
                    }
                    next = Some(chunk.wrapping_add(1));
                }
                _ => {}
            }
        }
    }

    /// The size owner resizing and then leaving, at the same moment, over and over: the last size event every viewer
    /// gets names nobody.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_last_size_event_names_the_current_owner() {
        let (state, r) = setup();
        let mut viewer = Conn::new(&state, owner(), 2);
        attach(&viewer, &r, &state);
        let live = state.terminal(TerminalId(1)).unwrap();
        for round in 0..200u16 {
            let owner = Conn::new(&state, owner(), 10 + u32::from(round));
            attach(&owner, &r, &state);
            input(&owner, &r, &state, "k");
            let (s1, s2) = (state.clone(), state.clone());
            let owner = Arc::new(owner);
            let o2 = owner.clone();
            let resize = tokio::spawn(async move {
                let r = crate::router();
                let _ =
                    o2.call(&r, &s1, "terminal.viewport", json!({"terminal": 1, "cols": 81 + round % 2, "rows": 24}));
            });
            let leave = tokio::spawn(async move {
                let r = crate::router();
                let _ = owner.call(&r, &s2, "terminal.detach", json!({"terminal": 1}));
            });
            resize.await.unwrap();
            leave.await.unwrap();
            assert_eq!(live.owner(), None);
            let mut last = None;
            while let Some(g) = viewer.within(50).await {
                if let Got::Event { topic, data, .. } = g
                    && topic == "terminal.size"
                {
                    last = Some(data);
                }
            }
            if let Some(last) = last {
                assert_eq!(last["owner"], Value::Null, "round {round}: {last}");
            }
        }
    }

    /// Every terminal byte a viewer received: its snapshots' and its output frames'.
    fn terminal_bytes(seen: &[Got]) -> Vec<u8> {
        seen.iter()
            .flat_map(|g| match g {
                Got::Output { bytes, .. } | Got::Snapshot { bytes, .. } => bytes.clone(),
                _ => Vec::new(),
            })
            .collect()
    }

    fn has(haystack: &[u8], needle: &[u8]) -> bool {
        haystack.windows(needle.len()).any(|w| w == needle)
    }

    /// A guest's stream carries no OSC string but the palette's: no title or working folder (OSC 0, 1, 2, 7), no
    /// clipboard (52), no link target (8): not in its snapshot, not in its output, not when a title is cut by its attach.
    /// The owner's stream keeps them all.
    #[tokio::test]
    async fn a_guest_never_receives_a_program_title() {
        // The real grid: its snapshot carries the start of a sequence cut at its end, as a guest's attach can cut one.
        let state =
            crate::state::fake_with(&["p1"], FakeScript { echo: true, ..FakeScript::default() }, |_, spawner| {
                spawner.grid = Arc::new(|c, r| Box::new(crate::terminal::grid::AlacrittyGrid::new(c, r)) as Box<_>);
            })
            .state;
        let r = crate::router();
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}, "cols": 80, "rows": 24});
        Conn::new(&state, owner(), 99).call(&r, &state, "terminal.open", open).unwrap();
        let mut o = Conn::new(&state, owner(), 1);
        attach(&o, &r, &state);
        input(&o, &r, &state, "\x1b]0;/Users/owner/leak\x07one\x1b]7;file://host/Users/own");
        let mut owner_seen = o.until_bytes(b"/Users/own").await;
        let mut g = Conn::new(&state, guest(1), 2);
        attach(&g, &r, &state);
        let snapshot = g.until(|got| matches!(got, Got::Snapshot { .. })).await;
        input(&o, &r, &state, "er/secret\x07two\x1b]2;again\x1b\\\x1b]52;c;c2VjcmV0\x07\x1b]11;rgb:1/2/3\x07");
        input(&o, &r, &state, "\x1b]8;;file://host/Users/owner/x\x1b\\link\x1b]8;;\x1b\\three");
        let mut seen = vec![snapshot];
        seen.extend(g.until_bytes(b"three").await);
        let guest = terminal_bytes(&seen);
        owner_seen.extend(o.until_bytes(b"three").await);
        let owner = terminal_bytes(&owner_seen);
        let leaks =
            [&b"leak"[..], b"/Users", b"secret", b"again", b"c2VjcmV0", b"\x1b]0;", b"\x1b]7;", b"\x1b]2;", b"\x1b]8;"];
        for leak in leaks {
            assert!(
                !has(&guest, leak),
                "the guest got {:?}: {:?}",
                String::from_utf8_lossy(leak),
                String::from_utf8_lossy(&guest)
            );
        }
        assert!(
            has(&guest, b"one") && has(&guest, b"two") && has(&guest, b"link"),
            "{:?}",
            String::from_utf8_lossy(&guest)
        );
        assert!(has(&guest, b"\x1b]11;rgb:1/2/3\x07"), "the palette reaches the guest");
        for kept in [&b"\x1b]7;"[..], b"secret", b"again", b"c2VjcmV0", b"\x1b]8;;file://"] {
            assert!(has(&owner, kept), "the owner keeps {:?}", String::from_utf8_lossy(kept));
        }
    }

    #[tokio::test]
    async fn a_guest_viewport_never_resizes() {
        let (state, log) = fake_state(&["p1"], FakeScript { echo: true, ..FakeScript::default() });
        let r = crate::router();
        let opener = Conn::new(&state, owner(), 99);
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        opener.call(&r, &state, "terminal.open", open).unwrap();
        let g = Conn::new(&state, guest(1), 1);
        g.call(&r, &state, "terminal.attach", json!({"terminal": 1, "cols": 50, "rows": 10})).unwrap();
        for (cols, rows) in [(60, 20), (200, 60), (20, 5)] {
            let _ = g.call(&r, &state, "terminal.viewport", json!({"terminal": 1, "cols": cols, "rows": rows}));
            let _ = g.call(&r, &state, "terminal.fit", json!({"terminal": 1}));
            let _ = g.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "x"}));
        }
        let live = state.terminal(TerminalId(1)).unwrap();
        assert_eq!(live.terminal.size(), (80, 24), "the opener's size stays");
        assert_eq!(live.owner(), None, "a guest never owns the size");
        assert!(log.resizes().is_empty(), "{:?}", log.resizes());
        assert!(log.writes().is_empty(), "nothing typed");
    }

    #[tokio::test]
    async fn a_terminal_outlives_all_its_viewers_and_reattaches() {
        let (state, r) = setup();
        let mut a = Conn::new(&state, owner(), 1);
        attach(&a, &r, &state);
        input(&a, &r, &state, "kept");
        a.until(|g| matches!(g, Got::Output { bytes, .. } if bytes == b"kept")).await;
        a.call(&r, &state, "terminal.detach", json!({"terminal": 1})).unwrap();
        state.disconnected(a.id());
        let live = state.terminal(TerminalId(1)).expect("still there with no viewer");
        assert_eq!(live.exited(), None, "still running");
        // Later, from another connection: the snapshot has what was written while it was watched.
        let mut b = Conn::new(&state, owner(), 2);
        attach(&b, &r, &state);
        let snapshot = b.until(|g| matches!(g, Got::Snapshot { .. })).await;
        let Got::Snapshot { bytes, .. } = snapshot else { unreachable!() };
        assert!(String::from_utf8_lossy(&bytes).contains("kept"), "{:?}", String::from_utf8_lossy(&bytes));
        input(&b, &r, &state, "more");
        b.until(|g| matches!(g, Got::Output { bytes, .. } if bytes == b"more")).await;
    }
}
