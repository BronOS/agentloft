//! `aloft hook`'s way in. Each agent terminal's hooks go to its adapter one at a time, in the order they came, and
//! `aloft hook` is answered as soon as its hook is queued: a slow adapter never holds up the agent. While the adapter
//! restarts its hooks wait, and are replayed when it is back; while it is off they are dropped. Each hook is sent at
//! least once, and tried once more if its call fails. A terminal's queue is capped in hooks and bytes: past a cap the
//! oldest payload is dropped first (its hook still goes, as `cut`), then the oldest hook.

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Instant;

use agentloft_protocol::{
    AgentStatus, CallPayload, HookAnswer, HookInput, MAX_HOOK_PAYLOAD, PluginId, SessionId, TerminalId,
};
use serde_json::Value;

use super::{Agents, Effective, precedence};

/// Hooks waiting per terminal.
pub const MAX_HOOKS: usize = 64;
/// Their payloads' bytes per terminal.
pub const MAX_QUEUED_BYTES: usize = 2 * 1024 * 1024;
/// What one hook counts besides its payload.
const HOOK_OVERHEAD: usize = 128;
/// The longest title kept from a hook's answer.
const MAX_TITLE: usize = 256;

/// The command line an agent's CLI runs for a hook, before the event's name: the `aloft` beside the daemon, then
/// `hook`. Empty when the daemon cannot tell where it runs from.
pub fn argv() -> Vec<String> {
    let Ok(exe) = std::env::current_exe() else { return Vec::new() };
    let Some(mut dir) = exe.parent().map(std::path::Path::to_path_buf) else { return Vec::new() };
    // A test binary runs from Cargo's `deps` folder; the programs are one up.
    if dir.ends_with("deps") {
        dir.pop();
    }
    vec![dir.join("aloft").to_string_lossy().into_owned(), "hook".into()]
}

/// A hook's event name: `^[A-Za-z][A-Za-z0-9_.-]{0,63}$`.
pub fn event_ok(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// One hook as it reached the daemon, checked.
#[derive(Debug, Clone, PartialEq)]
pub struct HookIn {
    pub event: String,
    pub payload: Option<Value>,
    pub cut: bool,
    /// The payload's bytes as JSON.
    size: usize,
}

impl HookIn {
    /// `None` for an event name outside the rule. A payload over [`MAX_HOOK_PAYLOAD`] is left out, as `cut`.
    pub fn new(event: String, payload: Option<Value>, cut: bool) -> Option<HookIn> {
        if !event_ok(&event) {
            return None;
        }
        let size = payload.as_ref().map_or(0, |p| serde_json::to_vec(p).map_or(usize::MAX, |b| b.len()));
        Some(if size > MAX_HOOK_PAYLOAD {
            HookIn { event, payload: None, cut: true, size: 0 }
        } else {
            HookIn { event, payload, cut, size }
        })
    }
}

/// Hook numbers, unique across every queue and run: an answer can never be taken for another run's hook.
static NEXT_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub(super) struct Queued {
    seq: u64,
    run: u32,
    hook: HookIn,
    tries: u8,
    /// When it reached the daemon: its answer's report counts from then, however late it is applied or replayed.
    at: Instant,
}

/// One terminal's hooks waiting for its adapter.
#[derive(Default)]
pub(super) struct Queue {
    items: VecDeque<Queued>,
    bytes: usize,
    /// The hook whose call is out: never dropped or cut under it.
    in_flight: Option<u64>,
    /// A worker is sending.
    working: bool,
    /// This spell over a cap was logged.
    overflowed: bool,
}

fn cost(h: &HookIn) -> usize {
    h.size + h.event.len() + HOOK_OVERHEAD
}

impl Queue {
    pub(super) fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub(super) fn clear(&mut self) {
        self.items.clear();
        self.bytes = 0;
        self.overflowed = false;
    }

    /// Adds a hook; past a cap, cuts the oldest payload, then drops the oldest hook. True when this spell over a cap
    /// is new (to be logged).
    pub(super) fn push(&mut self, run: u32, hook: HookIn) -> bool {
        self.bytes += cost(&hook);
        let seq = NEXT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.items.push_back(Queued { seq, run, hook, tries: 0, at: Instant::now() });
        let mut over = false;
        while self.items.len() > MAX_HOOKS || self.bytes > MAX_QUEUED_BYTES {
            over = true;
            let in_flight = self.in_flight;
            let fat = self.items.iter_mut().find(|q| Some(q.seq) != in_flight && q.hook.payload.is_some());
            if let Some(q) = fat.filter(|_| self.bytes > MAX_QUEUED_BYTES) {
                self.bytes -= q.hook.size;
                q.hook = HookIn { event: std::mem::take(&mut q.hook.event), payload: None, cut: true, size: 0 };
                continue;
            }
            let Some(at) = self.items.iter().position(|q| Some(q.seq) != in_flight) else { break };
            if let Some(q) = self.items.remove(at) {
                self.bytes -= cost(&q.hook);
            }
        }
        let first = over && !self.overflowed;
        self.overflowed |= over;
        first
    }

    fn remove(&mut self, seq: u64) -> Option<Queued> {
        let at = self.items.iter().position(|q| q.seq == seq)?;
        let q = self.items.remove(at)?;
        self.bytes -= cost(&q.hook);
        if self.items.is_empty() {
            self.overflowed = false;
        }
        Some(q)
    }
}

/// A word from an adapter, as a log line may show it: printable, short.
fn shown(word: &str) -> String {
    let mut s: String = word.chars().filter(|c| !c.is_control()).take(32).collect();
    if word.chars().count() > 32 {
        s.push('…');
    }
    s
}

/// What to do once a hook's answer is applied, outside the lock.
#[derive(Default)]
struct Applied {
    session: Option<SessionId>,
    title: Option<String>,
    notes: Vec<String>,
    /// The run the answer was applied to.
    run: Option<u32>,
    /// The run, the status for the gate, and when the hook arrived.
    report: Option<(u32, Effective, Instant)>,
    changed: bool,
}

impl Agents {
    /// One hook of a terminal's agent (`run`: the caller's; none, the tab's current run). It is queued, and the
    /// caller answered, at once; its adapter gets it in order. A hook of an old run, of a tab no adapter claims or of
    /// an adapter that is off changes nothing. One that comes while its run is starting waits for the tab.
    pub fn hook(&self, id: TerminalId, run: Option<u32>, hook: HookIn) {
        let Some(w) = self.w() else { return };
        let (log, adapter) = {
            let mut inner = self.lock();
            // Its program runs but its start is still being recorded: kept until the tab is known as running.
            if let Some((starting, early)) = inner.starting.get_mut(&id) {
                let starting = *starting;
                if run.is_none_or(|run| run == starting) {
                    early.push(starting, hook);
                }
                return;
            }
            let Some(tab) = inner.tabs.get(&id) else { return };
            if inner.readiness(&tab.key, &tab.project) == super::Readiness::Off {
                return;
            }
            let Some(tab) = inner.tabs.get_mut(&id) else { return };
            let run = run.unwrap_or(tab.run);
            if tab.run != run || tab.ended {
                return;
            }
            (tab.queue.push(run, hook), tab.claim.adapter.clone())
        };
        if log {
            (w.note)(&adapter, &format!("terminal {}: too many hooks waiting; the oldest are dropped", id.0));
        }
        self.kick(id);
    }

    /// Starts the terminal's worker unless one is sending.
    pub(super) fn kick(&self, id: TerminalId) {
        let Some(me) = self.wired.get().and_then(|w| w.me.upgrade()) else { return };
        {
            let mut inner = self.lock();
            let Some(tab) = inner.tabs.get_mut(&id) else { return };
            if tab.queue.working || tab.queue.is_empty() {
                return;
            }
            tab.queue.working = true;
        }
        let Some(run) = self.lock().tabs.get(&id).map(|t| t.run) else { return };
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::spawn(me.work(id, run));
        } else if let Some(t) = self.lock().tabs.get_mut(&id) {
            t.queue.working = false;
        }
    }

    /// Sends the terminal's hooks one at a time while its adapter is ready, for as long as `run` is the tab's: a new
    /// run has a worker of its own.
    async fn work(self: Arc<Self>, id: TerminalId, run: u32) {
        let Some(w) = self.w() else { return };
        let (hosts, wait) = (w.hosts.clone(), w.hook_wait);
        loop {
            let next = {
                let mut inner = self.lock();
                let Some(tab) = inner.tabs.get(&id).filter(|t| t.run == run) else { return };
                let ready = inner.readiness(&tab.key, &tab.project) == super::Readiness::Ready;
                let Some(tab) = inner.tabs.get_mut(&id) else { return };
                match tab.queue.items.front() {
                    Some(q) if ready && !tab.ended => {
                        let call = HookInput {
                            event: q.hook.event.clone(),
                            payload: q.hook.payload.clone(),
                            cut: q.hook.cut,
                            terminal: id,
                            session_id: tab.claim.session.clone(),
                            project: tab.project.clone(),
                        };
                        let seq = q.seq;
                        tab.queue.in_flight = Some(seq);
                        Ok((tab.key.clone(), seq, call))
                    }
                    _ => {
                        // Drained: a replay is over. The worker keeps the terminal until the replay is reported, so a
                        // live hook's report never lands between the replay's facts and their report.
                        let replayed = tab.queue.is_empty() && std::mem::take(&mut tab.replaying);
                        tab.queue.working = replayed;
                        Err(replayed.then(|| (tab.run, std::mem::take(&mut tab.replay_busy), tab.report_at)))
                    }
                }
            };
            let (key, seq, call) = match next {
                Ok(next) => next,
                Err(replayed) => {
                    let Some((run, busy, last)) = replayed else { return };
                    self.replayed(id, run, busy, last);
                    self.changed(id);
                    // Hooks that came meanwhile are sent next, in order; with none, the worker stops.
                    continue;
                }
            };
            let project = call.project.clone();
            let answer = hosts.call(key.clone(), CallPayload::AgentHook(call), None, Instant::now() + wait).await;
            let failed = answer.is_err();
            let applied = self.apply(id, &key.plugin, seq, answer);
            self.after(id, &key.plugin, applied);
            if failed {
                // The backend may have crashed under the call: its state is read again now, so its retry waits for
                // its restart rather than starting it out of turn.
                let ready = super::readiness(&*w.registry, &*w.hosts, &key, &project);
                self.adapter(&key, &project, ready);
            }
        }
    }

    /// The answer to the hook `seq`, applied under the lock: its status, if its run is still the tab's and its
    /// adapter still claims it.
    fn apply(
        &self,
        id: TerminalId,
        adapter: &PluginId,
        seq: u64,
        answer: Result<Value, agentloft_protocol::WireError>,
    ) -> Applied {
        let mut out = Applied::default();
        let mut inner = self.lock();
        let inner = &mut *inner;
        let Some(tab) = inner.tabs.get_mut(&id) else { return out };
        if tab.queue.in_flight == Some(seq) {
            tab.queue.in_flight = None;
        }
        let answer = match answer {
            Ok(answer) => answer,
            Err(e) => {
                let Some(q) = tab.queue.items.iter_mut().find(|q| q.seq == seq) else { return out };
                q.tries += 1;
                if q.tries >= 2 {
                    let q = tab.queue.remove(seq);
                    if let Some(q) = &q {
                        // As a wall time: a reply's own time is one.
                        let now = crate::ports::Clock::now(&crate::ports::SystemClock);
                        let came = now.plus_ms(-i64::try_from(q.at.elapsed().as_millis()).unwrap_or(i64::MAX));
                        tab.reply_stale = tab.reply_stale.max(Some(came));
                    }
                    let event = q.map(|q| q.hook.event).unwrap_or_default();
                    out.notes.push(format!("terminal {}: hook {event} dropped after a retry: {}", id.0, e.message));
                }
                return out;
            }
        };
        let Some(q) = tab.queue.remove(seq) else { return out };
        // A hook of an earlier run is not in this queue (each run's tab starts a new one, and numbers are never reused).
        if tab.ended || &tab.claim.adapter != adapter {
            return out;
        }
        out.run = Some(q.run);
        let answer: HookAnswer = serde_json::from_value(answer).unwrap_or_default();
        let mut reported = false;
        if let Some(word) = answer.status.as_deref() {
            match AgentStatus::reported(word) {
                Some(status) => {
                    out.changed |= tab.report != Some(status) || tab.core_busy;
                    tab.report = Some(status);
                    tab.core_busy = false;
                    tab.report_at = Some(q.at);
                    if tab.replaying && status == AgentStatus::Busy {
                        tab.replay_busy = Some(q.at);
                    }
                    reported = true;
                }
                None => {
                    let word = shown(word);
                    if inner.once.first(adapter, &format!("status {word}")) {
                        out.notes.push(format!("a hook's answer named the status {word:?}, which is not one; ignored"));
                    }
                }
            }
        }
        let Some(tab) = inner.tabs.get_mut(&id) else { return out };
        if let Some(text) = answer.session_id.as_deref() {
            match SessionId::parse(text) {
                Some(s) if tab.claim.session.as_ref() != Some(&s) => {
                    tab.claim.session = Some(s.clone());
                    out.session = Some(s);
                }
                Some(_) => {}
                None => {
                    if inner.once.first(adapter, "session") {
                        out.notes.push("a hook's answer gave a session id that is not one; ignored".into());
                    }
                }
            }
        }
        if let Some(title) = answer.title {
            let title: String = title.chars().filter(|c| !c.is_control()).take(MAX_TITLE).collect();
            out.title = Some(title);
        }
        if reported && let Some(facts) = inner.facts(id) {
            let shown = precedence(&facts);
            let eff = Effective { status: shown.status, adapter_report: shown.adapter_report };
            out.report = Some((q.run, eff, q.at));
        }
        out
    }

    /// What an applied answer tells the others, outside the lock: the records, then the gate, then the viewers.
    fn after(&self, id: TerminalId, adapter: &PluginId, applied: Applied) {
        let Some(w) = self.w() else { return };
        for note in &applied.notes {
            (w.note)(adapter, note);
        }
        if let (Some(session), Some(run)) = (applied.session, applied.run) {
            w.tabs.set_session(id, run, session);
        }
        if let Some(title) = applied.title {
            w.tabs.set_title(id, title);
        }
        if let Some((run, eff, at)) = applied.report {
            w.gate.report_at(id, run, eff, Some(at));
        }
        if applied.changed || applied.report.is_some() {
            self.changed(id);
        }
    }

    /// A replay is over: tells the gate what the tab shows now. Answers replayed reached it as `Replaying`, so when the
    /// tab shows the adapter's own report the gate hears it as one, after a busy when the replay had one (`busy`, when
    /// its hook arrived): it re-arms on that order, as on answers that came live, and never from mid-replay. Each counts
    /// from when its hook arrived (`last`: the one that gave the tab's report), not from the drain.
    fn replayed(&self, id: TerminalId, run: u32, busy: Option<Instant>, last: Option<Instant>) {
        let Some(w) = self.w() else { return };
        let facts = {
            let inner = self.lock();
            match inner.tabs.get(&id) {
                Some(tab) if tab.run == run => inner.facts(id),
                _ => None,
            }
        };
        if let Some(facts) = facts {
            let shown = precedence(&facts);
            if let Some(busy) = busy
                && shown.adapter_report
                && shown.status != AgentStatus::Busy
            {
                w.gate.report_at(id, run, Effective { status: AgentStatus::Busy, adapter_report: true }, Some(busy));
            }
            let eff = Effective { status: shown.status, adapter_report: shown.adapter_report };
            w.gate.report_at(id, run, eff, if shown.adapter_report { last } else { None });
        }
    }
}

#[cfg(test)]
#[path = "hook_tests.rs"]
mod tests;
