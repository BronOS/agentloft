//! The send gate. A text for an agent is refused at once, or waits in its tab's queue until the agent waits for the
//! person, the gate is armed, the program has bracketed paste on and the prompt line holds no draft; then it is
//! written under the viewers lock in one step. Every send settles once (delivered, refused or dropped, with its
//! reason) and its outcome reaches whoever sent it.
//!
//! The gate re-arms only when the adapter reports busy and then waiting after the last delivery (or at a run's
//! start): a late second "waiting" cannot let a second text into one turn.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant};

use agentloft_protocol::{
    AgentStatus, AgentsOutcomeData, DropReason, PlacementId, PluginId, ProjectId, QueuedFrom, QueuedSend, SendId,
    SendOutcomeData, SendOutcomeKind, SendReason, SendRefusal, TerminalId,
};

use super::{Busy, Effective, GateView, SendOrigin, SendRequest};
use crate::plugins::ports::HostKey;
use crate::router::ConnectionId;

/// The most a text may hold, in bytes of UTF-8, measured before a CR becomes LF.
pub const MAX_TEXT: usize = 64 * 1024;
/// Texts waiting for one agent, from every sender together.
pub const MAX_QUEUED: usize = 16;
/// Sends a minute from one plugin, across its backends, refused ones included.
pub const SENDS_PER_MINUTE: u32 = 30;
const MINUTE: Duration = Duration::from_secs(60);
/// A waiting text is tried again this often, besides at each report and draft change.
pub const TICK: Duration = Duration::from_secs(1);
/// The characters of a queued text the queue's list shows.
pub const PREVIEW: usize = 80;
/// First signs core refuses for every agent: a CLI's commands, shell escapes, comments, background runs.
pub const CORE_PREFIXES: [char; 4] = ['/', '!', '#', '&'];
/// Ids minted for a view's text, waiting for the person's Send.
const MINTED_MAX: usize = 64;
const MINTED_FOR: Duration = Duration::from_secs(600);

/// A text that is nothing but spaces: bad params, not a refusal.
pub fn is_blank(text: &str) -> bool {
    text.trim().is_empty()
}

/// The checks a text passes whatever its agent's state: its size, no control character, no refused first sign.
pub fn check_text(text: &str, refuses: &[String]) -> Result<(), SendRefusal> {
    if text.len() > MAX_TEXT {
        return Err(SendRefusal::Limited);
    }
    if text.chars().any(is_control) {
        return Err(SendRefusal::Control);
    }
    let start = text.trim_start();
    let core = start.chars().next().is_some_and(|c| CORE_PREFIXES.contains(&c));
    if core || refuses.iter().any(|r| !r.is_empty() && start.starts_with(r.as_str())) {
        return Err(SendRefusal::Prefix);
    }
    Ok(())
}

/// ESC, DEL, C1, and C0 other than newline, tab and CR.
fn is_control(c: char) -> bool {
    !matches!(c, '\n' | '\t' | '\r') && (c <= '\u{1f}' || ('\u{7f}'..='\u{9f}').contains(&c))
}

/// The bytes one delivery writes: the text as a bracketed paste (a CR, or a CR LF, becomes LF), then one Enter.
pub fn paste(text: &str) -> Vec<u8> {
    let body = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = Vec::with_capacity(body.len() + 13);
    out.extend_from_slice(b"\x1b[200~");
    out.extend_from_slice(body.as_bytes());
    out.extend_from_slice(b"\x1b[201~\r");
    out
}

/// The person's input as the draft bit reads it, chunk after chunk. A terminal's reply (focus, a mouse report, the
/// cursor's position, device attributes, an OSC or DCS answer) changes nothing; a last key of Enter or Ctrl-C clears
/// the draft; any other key sets it. A reply cut across two chunks is kept until it ends.
#[derive(Debug, Default)]
pub struct Keys {
    partial: Vec<u8>,
}

/// An unfinished escape sequence longer than this is taken as keys.
const PARTIAL_MAX: usize = 4096;

impl Keys {
    /// The draft after `data`: `Some(false)` when its last key is Enter or Ctrl-C, `Some(true)` after any other key,
    /// `None` when it holds no key.
    pub fn feed(&mut self, data: &[u8]) -> Option<bool> {
        let mut buf = std::mem::take(&mut self.partial);
        buf.extend_from_slice(data);
        let mut last = None;
        let mut i = 0;
        while i < buf.len() {
            match token(&buf[i..]) {
                Token::Reply(n) => i += n,
                Token::Key(n) => {
                    let key = &buf[i..i + n];
                    last = Some(!(key == b"\r" || key == b"\x03"));
                    i += n;
                }
                Token::Partial if buf.len() - i > PARTIAL_MAX => {
                    last = Some(true);
                    i = buf.len();
                }
                Token::Partial => {
                    self.partial = buf[i..].to_vec();
                    break;
                }
            }
        }
        last
    }
}

enum Token {
    Reply(usize),
    Key(usize),
    Partial,
}

fn token(b: &[u8]) -> Token {
    if b[0] != 0x1b || b.len() == 1 {
        // A plain byte, or a lone Esc.
        return Token::Key(1);
    }
    match b[1] {
        b'[' => csi(b),
        b']' => until_end(b, true),
        b'P' => until_end(b, false),
        b'O' if b.len() >= 3 => Token::Key(3),
        b'O' => Token::Partial,
        _ => Token::Key(2),
    }
}

/// An OSC (ended by BEL or ST) or a DCS (ended by ST): a reply once ended.
fn until_end(b: &[u8], bel: bool) -> Token {
    for j in 2..b.len() {
        if bel && b[j] == 0x07 {
            return Token::Reply(j + 1);
        }
        if b[j] == 0x1b && b.get(j + 1) == Some(&b'\\') {
            return Token::Reply(j + 2);
        }
    }
    Token::Partial
}

fn csi(b: &[u8]) -> Token {
    // ESC [ M and three bytes: an X10 mouse report.
    if b.get(2) == Some(&b'M') {
        return if b.len() >= 6 { Token::Reply(6) } else { Token::Partial };
    }
    let mut j = 2;
    while j < b.len() && (0x20..=0x3f).contains(&b[j]) {
        j += 1;
    }
    let Some(&end) = b.get(j) else { return Token::Partial };
    if !(0x40..=0x7e).contains(&end) {
        return Token::Key(j);
    }
    let params = &b[2..j];
    let numbers = |p: &[u8]| !p.is_empty() && p.iter().all(|c| c.is_ascii_digit() || *c == b';');
    let reply = match end {
        // Focus in and out.
        b'I' | b'O' => params.is_empty(),
        // An SGR mouse report.
        b'M' | b'm' => params.first() == Some(&b'<') && numbers(&params[1..]),
        // The cursor's position: row;column.
        b'R' => numbers(params) && params.iter().filter(|c| **c == b';').count() == 1,
        // Device attributes, primary and secondary.
        b'c' => matches!(params.first(), Some(b'?' | b'>')),
        _ => false,
    };
    if reply { Token::Reply(j + 1) } else { Token::Key(j + 1) }
}

// ---- the queue -------------------------------------------------------------------------------------------------

/// One agent as the gate reaches it: its project, the adapter's refused first signs, and its terminal.
#[derive(Clone)]
pub struct AgentLine {
    pub project: ProjectId,
    pub refuses: Vec<String>,
    pub line: Arc<dyn Line>,
}

/// The terminal side of a delivery.
pub trait Line: Send + Sync {
    /// Writes `bytes` when `ok` says so of what the terminal shows, in one step under the viewers lock.
    fn deliver(&self, bytes: &[u8], ok: &mut dyn FnMut(&GateView) -> bool) -> Result<(), Busy>;
    /// Signalled when the person's draft changes.
    fn draft_changed(&self) -> Arc<tokio::sync::Notify>;
}

/// What the gate reaches outside itself.
pub trait GatePorts: Send + Sync {
    /// The agent of terminal `id`: `None` when it is not an agent's (no claim, no project, its run ended, its adapter
    /// missing or off).
    fn agent(&self, id: TerminalId) -> Option<AgentLine>;
    /// A delivery was written: core's own `busy` until the adapter reports again.
    fn delivered(&self, id: TerminalId, run: u32);
    /// The tab's queue changed.
    fn touch(&self, id: TerminalId);
    /// The outcome to a plugin's backend, by an answered call that starts it; never to a plugin that is off.
    fn to_plugin(&self, key: &HostKey, data: SendOutcomeData);
    /// The outcome to the person's connection that sent it, if it is still open.
    fn to_person(&self, connection: ConnectionId, data: AgentsOutcomeData);
    /// A placement's backend and view, for the outcome of a send from its popover.
    fn view_of(&self, placement: PlacementId) -> Option<(HostKey, String)>;
    /// A plugin's name, as the queue's list shows it.
    fn plugin_name(&self, plugin: &PluginId) -> String;
    /// Sends a minute from one plugin.
    fn sends_per_minute(&self) -> u32 {
        SENDS_PER_MINUTE
    }
    fn now(&self) -> Instant;
}

/// A send's answer: its id, and its refusal when it was refused (its outcome follows the same way).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sent {
    pub id: SendId,
    pub refused: Option<SendRefusal>,
}

/// A send the gate cannot take as given: bad params, not a refusal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadSend {
    Blank,
    /// A send id the gate did not mint for this connection and placement, or one already used.
    UnknownSend,
}

struct Waiting {
    id: SendId,
    text: String,
    origin: SendOrigin,
    placement: Option<PlacementId>,
}

#[derive(Default)]
struct Tab {
    /// The run the latest report was of; 0 before the first.
    run: u32,
    /// The status the gate acts on; none before the first report.
    status: Option<AgentStatus>,
    armed: bool,
    /// The adapter reported busy since the last delivery.
    busy_seen: bool,
    queue: VecDeque<Waiting>,
    /// A tick is running for this tab.
    ticking: bool,
}

struct Minted {
    id: SendId,
    connection: ConnectionId,
    placement: PlacementId,
    at: Instant,
}

#[derive(Default)]
struct Core {
    tabs: HashMap<TerminalId, Tab>,
    rates: HashMap<PluginId, VecDeque<Instant>>,
    minted: VecDeque<Minted>,
    next: u64,
}

impl Core {
    fn mint(&mut self) -> SendId {
        self.next += 1;
        SendId(format!("send-{}", self.next))
    }

    /// Counts a call of `plugin` at `now`; false when it is over the minute's cap.
    fn count(&mut self, plugin: &PluginId, now: Instant, cap: u32) -> bool {
        let calls = self.rates.entry(plugin.clone()).or_default();
        while calls.front().is_some_and(|t| now.saturating_duration_since(*t) >= MINUTE) {
            calls.pop_front();
        }
        calls.push_back(now);
        calls.len() <= cap as usize
    }

    fn take_minted(
        &mut self,
        id: &SendId,
        connection: ConnectionId,
        placement: Option<PlacementId>,
        now: Instant,
    ) -> bool {
        self.minted.retain(|m| now.saturating_duration_since(m.at) < MINTED_FOR);
        let at = self
            .minted
            .iter()
            .position(|m| &m.id == id && m.connection == connection && Some(m.placement) == placement);
        at.and_then(|at| self.minted.remove(at)).is_some()
    }
}

/// What the gate does once its lock is released.
enum Effect {
    Outcome {
        terminal: TerminalId,
        send: Waiting,
        outcome: SendOutcomeKind,
        reason: Option<SendReason>,
        to_sender: bool,
    },
    Delivered(TerminalId, u32),
    Touch(TerminalId),
    Tick(TerminalId),
}

fn settle(terminal: TerminalId, send: Waiting, why: DropReason, to_sender: bool) -> Effect {
    let reason = Some(SendReason::Dropped(why));
    Effect::Outcome { terminal, send, outcome: SendOutcomeKind::Dropped, reason, to_sender }
}

/// Texts waiting for their agents, one locked step per tab.
#[derive(Default)]
pub struct Gate {
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    core: Mutex<Core>,
    ports: OnceLock<Arc<dyn GatePorts>>,
}

impl Gate {
    /// A gate with its ports.
    pub fn with(ports: Arc<dyn GatePorts>) -> Gate {
        let gate = Gate::default();
        gate.wire(|| ports);
        gate
    }

    /// Sets the gate's ports, once: nothing queues before the first send, which wires them.
    pub fn wire(&self, ports: impl FnOnce() -> Arc<dyn GatePorts>) {
        let _ = self.inner.ports.get_or_init(ports);
    }

    fn lock(&self) -> MutexGuard<'_, Core> {
        self.inner.core.lock().expect("gate lock")
    }

    fn ports(&self) -> Option<Arc<dyn GatePorts>> {
        self.inner.ports.get().cloned()
    }

    /// A send. Refused at once with its reason (and its outcome follows), or queued for its agent. `may` says whether
    /// the sender reaches a project; an agent it does not reach is refused as not an agent, like an unknown one.
    pub fn send(&self, s: SendRequest, may: &dyn Fn(&ProjectId) -> bool) -> Result<Sent, BadSend> {
        if is_blank(&s.text) {
            return Err(BadSend::Blank);
        }
        let Some(ports) = self.ports() else { return Err(BadSend::UnknownSend) };
        let now = ports.now();
        let cap = ports.sends_per_minute();
        let agent = ports.agent(s.terminal);
        let SendRequest { terminal, text, origin, send, placement } = s;
        let mut effects = Vec::new();
        let sent = {
            let mut core = self.lock();
            let id = match send {
                Some(id) => {
                    let SendOrigin::Person { conn } = &origin else { return Err(BadSend::UnknownSend) };
                    if !core.take_minted(&id, *conn, placement, now) {
                        return Err(BadSend::UnknownSend);
                    }
                    id
                }
                None => core.mint(),
            };
            let over = match &origin {
                SendOrigin::Plugin(key) => !core.count(&key.plugin, now, cap),
                SendOrigin::Person { .. } => false,
            };
            let mut refused = if over {
                Some(SendRefusal::Limited)
            } else {
                match agent.filter(|a| may(&a.project)) {
                    None => Some(SendRefusal::NotAnAgent),
                    Some(a) => check_text(&text, &a.refuses).err(),
                }
            };
            if refused.is_none() {
                let tab = core.tabs.entry(terminal).or_default();
                if tab.queue.len() >= MAX_QUEUED {
                    refused = Some(SendRefusal::Limited);
                } else {
                    tab.queue.push_back(Waiting { id: id.clone(), text, origin: origin.clone(), placement });
                    effects.push(Effect::Touch(terminal));
                    if !tab.ticking {
                        tab.ticking = true;
                        effects.push(Effect::Tick(terminal));
                    }
                }
            }
            if let Some(r) = refused {
                effects.push(Effect::Outcome {
                    terminal,
                    send: Waiting { id: id.clone(), text: String::new(), origin, placement },
                    outcome: SendOutcomeKind::Refused,
                    reason: Some(SendReason::Refused(r)),
                    to_sender: true,
                });
            }
            Sent { id, refused }
        };
        self.run(&ports, effects);
        if sent.refused.is_none() {
            self.try_deliver(terminal);
        }
        Ok(sent)
    }

    /// Mints the id of a view's text before the person sends it: only `connection` may send under it, from
    /// `placement`, once.
    pub fn mint(&self, connection: ConnectionId, placement: PlacementId) -> SendId {
        let now = self.ports().map_or_else(Instant::now, |p| p.now());
        let mut core = self.lock();
        let id = core.mint();
        if core.minted.len() >= MINTED_MAX {
            core.minted.pop_front();
        }
        core.minted.push_back(Minted { id: id.clone(), connection, placement, at: now });
        id
    }

    /// The status the gate acts on changed. An adapter's own busy then waiting re-arms it; core's own status never
    /// does. A later run starts armed, and its predecessor's texts drop as closed.
    pub fn report(&self, id: TerminalId, run: u32, eff: Effective) {
        let mut effects = Vec::new();
        let queued = {
            let mut core = self.lock();
            let tab = core.tabs.entry(id).or_default();
            if run < tab.run {
                return;
            }
            if run > tab.run {
                // Run 0 is no report yet: texts sent before the first report wait for this run.
                if tab.run > 0 {
                    effects.extend(tab.queue.drain(..).map(|w| settle(id, w, DropReason::Closed, true)));
                }
                if !effects.is_empty() {
                    effects.push(Effect::Touch(id));
                }
                (tab.run, tab.armed, tab.busy_seen) = (run, true, false);
            }
            tab.status = Some(eff.status);
            if eff.adapter_report {
                match eff.status {
                    AgentStatus::Busy => tab.busy_seen = true,
                    AgentStatus::Waiting if tab.busy_seen => (tab.armed, tab.busy_seen) = (true, false),
                    _ => {}
                }
            }
            !tab.queue.is_empty()
        };
        if let Some(ports) = self.ports() {
            self.run(&ports, effects);
        }
        if queued {
            self.try_deliver(id);
        }
    }

    /// Writes the tab's oldest text if everything lets it: waiting, armed, paste on, no draft.
    pub fn try_deliver(&self, id: TerminalId) {
        let Some(ports) = self.ports() else { return };
        // Looked up before the gate's lock: under it, only the viewers lock is taken.
        let Some(agent) = ports.agent(id) else { return };
        let mut effects = Vec::new();
        {
            let mut core = self.lock();
            let Some(tab) = core.tabs.get_mut(&id) else { return };
            let Some(next) = tab.queue.front() else { return };
            if tab.status != Some(AgentStatus::Waiting) || !tab.armed {
                return;
            }
            let bytes = paste(&next.text);
            if agent.line.deliver(&bytes, &mut |v| v.bracketed_paste && !v.draft).is_err() {
                return;
            }
            let sent = tab.queue.pop_front().expect("a front");
            (tab.armed, tab.busy_seen) = (false, false);
            effects.push(Effect::Outcome {
                terminal: id,
                send: sent,
                outcome: SendOutcomeKind::Delivered,
                reason: None,
                to_sender: true,
            });
            effects.push(Effect::Delivered(id, tab.run));
            effects.push(Effect::Touch(id));
        }
        self.run(&ports, effects);
    }

    /// Drops every text queued for terminal `id`. When its program ended, the gate forgets the tab.
    pub fn drop_all(&self, id: TerminalId, why: DropReason) {
        let effects = {
            let mut core = self.lock();
            let queue = if why == DropReason::Closed {
                core.tabs.remove(&id).map(|t| t.queue).unwrap_or_default()
            } else {
                core.tabs.get_mut(&id).map(|t| std::mem::take(&mut t.queue)).unwrap_or_default()
            };
            let mut effects: Vec<Effect> = queue.into_iter().map(|w| settle(id, w, why, true)).collect();
            if !effects.is_empty() {
                effects.push(Effect::Touch(id));
            }
            effects
        };
        if let Some(ports) = self.ports() {
            self.run(&ports, effects);
        }
    }

    /// Drops every text of one plugin, everywhere. The plugin is off or lost its right: its outcomes go nowhere.
    pub fn drop_sender(&self, plugin: &PluginId, why: DropReason) {
        let effects = {
            let mut core = self.lock();
            core.rates.remove(plugin);
            let mut effects = Vec::new();
            for (id, tab) in core.tabs.iter_mut() {
                let theirs = |w: &Waiting| matches!(&w.origin, SendOrigin::Plugin(k) if &k.plugin == plugin);
                let (gone, kept): (VecDeque<Waiting>, VecDeque<Waiting>) =
                    std::mem::take(&mut tab.queue).into_iter().partition(theirs);
                tab.queue = kept;
                if !gone.is_empty() {
                    effects.extend(gone.into_iter().map(|w| settle(*id, w, why, false)));
                    effects.push(Effect::Touch(*id));
                }
            }
            effects
        };
        if let Some(ports) = self.ports() {
            self.run(&ports, effects);
        }
    }

    /// Cancels one queued send: by the person (`by` none) any of them, by a plugin only its own. Unknown, settled or
    /// another's: nothing happens, and the answer is the same.
    pub fn cancel(&self, send: &SendId, by: Option<&PluginId>) {
        let effects = {
            let mut core = self.lock();
            let mine = |w: &Waiting| {
                &w.id == send && by.is_none_or(|p| matches!(&w.origin, SendOrigin::Plugin(k) if &k.plugin == p))
            };
            let found = core.tabs.iter_mut().find_map(|(id, tab)| {
                let at = tab.queue.iter().position(mine)?;
                tab.queue.remove(at).map(|w| (*id, w))
            });
            found.map(|(id, w)| vec![settle(id, w, DropReason::Cancelled, true), Effect::Touch(id)])
        };
        if let (Some(effects), Some(ports)) = (effects, self.ports()) {
            self.run(&ports, effects);
        }
    }

    /// How many texts wait for terminal `id`.
    pub fn queued(&self, id: TerminalId) -> u16 {
        self.lock().tabs.get(&id).map_or(0, |t| u16::try_from(t.queue.len()).unwrap_or(u16::MAX))
    }

    /// The texts waiting for terminal `id`, oldest first, with their senders.
    pub fn queue(&self, id: TerminalId) -> Vec<QueuedSend> {
        let listed: Vec<(SendId, SendOrigin, String)> = {
            let core = self.lock();
            let Some(tab) = core.tabs.get(&id) else { return Vec::new() };
            tab.queue.iter().map(|w| (w.id.clone(), w.origin.clone(), w.text.chars().take(PREVIEW).collect())).collect()
        };
        let ports = self.ports();
        let name = |p: &PluginId| ports.as_ref().map_or_else(|| p.0.clone(), |ports| ports.plugin_name(p));
        listed
            .into_iter()
            .map(|(send, origin, preview)| {
                let from = match origin {
                    SendOrigin::Person { .. } => QueuedFrom::You,
                    SendOrigin::Plugin(key) => QueuedFrom::Plugin { name: name(&key.plugin), plugin: key.plugin },
                };
                QueuedSend { send, from, preview }
            })
            .collect()
    }

    /// Ends a tab's tick when nothing waits there any more.
    fn still_ticking(&self, id: TerminalId) -> bool {
        let mut core = self.lock();
        match core.tabs.get_mut(&id) {
            Some(tab) if !tab.queue.is_empty() => true,
            Some(tab) => {
                tab.ticking = false;
                false
            }
            None => false,
        }
    }

    fn run(&self, ports: &Arc<dyn GatePorts>, effects: Vec<Effect>) {
        for e in effects {
            match e {
                Effect::Outcome { terminal, send, outcome, reason, to_sender } => {
                    let Waiting { id, origin, placement, .. } = send;
                    match origin {
                        SendOrigin::Person { conn } => {
                            ports.to_person(conn, AgentsOutcomeData { send: id.clone(), terminal, outcome, reason });
                            if let Some((key, view)) = placement.and_then(|p| ports.view_of(p)) {
                                let data =
                                    SendOutcomeData { id, terminal, outcome, reason, placement, view: Some(view) };
                                ports.to_plugin(&key, data);
                            }
                        }
                        SendOrigin::Plugin(key) if to_sender => {
                            let data = SendOutcomeData { id, terminal, outcome, reason, placement: None, view: None };
                            ports.to_plugin(&key, data);
                        }
                        SendOrigin::Plugin(_) => {}
                    }
                }
                Effect::Delivered(id, run) => ports.delivered(id, run),
                Effect::Touch(id) => ports.touch(id),
                Effect::Tick(id) => self.tick(ports, id),
            }
        }
    }

    /// Tries a tab's oldest text again every second and at each draft change, while something waits there.
    fn tick(&self, ports: &Arc<dyn GatePorts>, id: TerminalId) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            if let Some(t) = self.lock().tabs.get_mut(&id) {
                t.ticking = false;
            }
            return;
        };
        let changed = ports.agent(id).map(|a| a.line.draft_changed());
        let inner: Weak<Inner> = Arc::downgrade(&self.inner);
        rt.spawn(async move {
            loop {
                match &changed {
                    Some(changed) => {
                        let _ = tokio::time::timeout(TICK, changed.notified()).await;
                    }
                    None => tokio::time::sleep(TICK).await,
                }
                let Some(inner) = inner.upgrade() else { return };
                let gate = Gate { inner };
                gate.try_deliver(id);
                if !gate.still_ticking(id) {
                    return;
                }
            }
        });
    }
}

#[cfg(test)]
#[path = "gate_tests.rs"]
mod tests;
