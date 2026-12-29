//! The send gate. A text for an agent is refused at once, or waits in its tab's queue until the agent waits for the
//! person, the gate is armed, the program has bracketed paste on and the prompt line holds no draft; then it is
//! written under the viewers lock in one step. Every send settles once (delivered, refused or dropped, with its
//! reason) and its outcome reaches whoever sent it.
//!
//! The gate re-arms only when the adapter reports busy and then waiting after the last delivery (or at a run's
//! start): a late second "waiting" cannot let a second text into one turn.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant};

use agentloft_protocol::{
    AgentNote, AgentStatus, AgentsOutcomeData, DropReason, PlacementId, PluginId, ProjectId, QueuedFrom, QueuedSend,
    SendId, SendOutcomeData, SendOutcomeKind, SendReason, SendRefusal, TerminalId,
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
/// While the agent needs the person, their answer is the first burst of keys: it ends at its Enter, or after this long
/// with no key.
pub const ANSWER_GAP: Duration = Duration::from_millis(500);
/// How long a person's submit holds the gate when no turn of theirs begins (an Enter on an empty prompt, a command the
/// agent's CLI runs itself, a pasted newline it only inserts), counted from the submit or a later waiting.
pub const PERSON_TURN: Duration = Duration::from_secs(3);
/// A waiting text is tried again this often, besides at each report and draft change.
pub const TICK: Duration = Duration::from_secs(1);
/// How many times one try checks a new front that a cancel brought up meanwhile, before it leaves it to the tick.
const FRONT_TRIES: usize = 4;
/// The characters of a queued text the queue's list shows.
pub const PREVIEW: usize = 80;
/// How many outcomes of persons' sends are kept, for windows whose connection was away.
const SETTLED: usize = 64;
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

/// A send's text and its typed line, if any: a refusal of either refuses the send.
pub fn check_send(text: &str, typed: Option<&str>, refuses: &[String]) -> Result<(), SendRefusal> {
    check_text(text, refuses)?;
    typed.map_or(Ok(()), |line| check_typed(line, refuses))
}

/// ESC, DEL, C1, and C0 other than newline, tab and CR.
fn is_control(c: char) -> bool {
    !matches!(c, '\n' | '\t' | '\r') && (c <= '\u{1f}' || ('\u{7f}'..='\u{9f}').contains(&c))
}

/// The most characters a typed line holds.
pub const MAX_TYPED: usize = 200;

/// The checks a send's typed line passes whatever its agent's state. It is typed, not pasted, so each key acts: it
/// is one line of at most [`MAX_TYPED`] characters (counted, never cut), with no control, line or paragraph separator
/// or format character (bidi, zero-width; [`Control`](SendRefusal::Control)), no `@` anywhere (a CLI's file
/// picker), and no first sign a text may not have, nor a space ([`Prefix`](SendRefusal::Prefix)).
pub fn check_typed(line: &str, refuses: &[String]) -> Result<(), SendRefusal> {
    if line.chars().count() > MAX_TYPED {
        return Err(SendRefusal::Limited);
    }
    let unseen = |c: char| c <= '\u{1f}' || ('\u{7f}'..='\u{9f}').contains(&c) || matches!(c, '\u{2028}' | '\u{2029}');
    if line.chars().any(|c| unseen(c) || is_format(c)) {
        return Err(SendRefusal::Control);
    }
    let first = line.chars().next();
    let core = first.is_some_and(|c| c.is_whitespace() || CORE_PREFIXES.contains(&c));
    if core || line.contains('@') || refuses.iter().any(|r| !r.is_empty() && line.starts_with(r.as_str())) {
        return Err(SendRefusal::Prefix);
    }
    Ok(())
}

/// Why a typed line breaks the rules every agent holds to (an empty one too), in words, or none.
pub fn typed_fault(line: &str) -> Option<&'static str> {
    if line.is_empty() {
        return Some("the typed line is empty");
    }
    match check_typed(line, &[]) {
        Ok(()) => None,
        Err(SendRefusal::Limited) => Some("the typed line is over 200 characters"),
        Err(SendRefusal::Control) => Some("the typed line holds a control, line break or format character"),
        Err(_) if line.contains('@') => Some("the typed line holds an @"),
        Err(_) => Some("the typed line starts with a space or a refused sign"),
    }
}

/// Unicode's format characters (category Cf): bidi marks, embeddings, overrides and isolates, zero-width ones, the
/// BOM, tags. Std has no table of categories; `the_format_table_is_unicode_s` checks this one against Unicode's.
const FORMAT: [(char, char); 21] = [
    ('\u{ad}', '\u{ad}'),
    ('\u{600}', '\u{605}'),
    ('\u{61c}', '\u{61c}'),
    ('\u{6dd}', '\u{6dd}'),
    ('\u{70f}', '\u{70f}'),
    ('\u{890}', '\u{891}'),
    ('\u{8e2}', '\u{8e2}'),
    ('\u{180e}', '\u{180e}'),
    ('\u{200b}', '\u{200f}'),
    ('\u{202a}', '\u{202e}'),
    ('\u{2060}', '\u{2064}'),
    ('\u{2066}', '\u{206f}'),
    ('\u{feff}', '\u{feff}'),
    ('\u{fff9}', '\u{fffb}'),
    ('\u{110bd}', '\u{110bd}'),
    ('\u{110cd}', '\u{110cd}'),
    ('\u{13430}', '\u{1343f}'),
    ('\u{1bca0}', '\u{1bca3}'),
    ('\u{1d173}', '\u{1d17a}'),
    ('\u{e0001}', '\u{e0001}'),
    ('\u{e0020}', '\u{e007f}'),
];

fn is_format(c: char) -> bool {
    FORMAT.iter().any(|&(a, b)| (a..=b).contains(&c))
}

/// The bytes one delivery writes: the text as a bracketed paste (a CR, or a CR LF, becomes LF), then the typed line
/// if any, then one Enter, so the agent reads the line as the person's own words about the text. With a line, the
/// paste ends with a blank line (added unless the text ends so), so the line starts on its own, not glued to the text.
pub fn delivery(text: &str, typed: Option<&str>) -> Vec<Vec<u8>> {
    let mut body = text.replace("\r\n", "\n").replace('\r', "\n");
    if typed.is_some() {
        while !body.ends_with("\n\n") {
            body.push('\n');
        }
    }
    let typed = typed.unwrap_or_default();
    let mut out = Vec::with_capacity(body.len() + typed.len() + 13);
    out.extend_from_slice(b"\x1b[200~");
    out.extend_from_slice(body.as_bytes());
    out.extend_from_slice(b"\x1b[201~");
    if typed.is_empty() {
        out.push(b'\r');
        return vec![out];
    }
    out.extend_from_slice(typed.as_bytes());
    // Claude Code's input takes the keys after a paste's end, in one read, as typed text, a CR in them as a newline:
    // the Enter goes alone, once the CLI has read the rest (`ENTER_WAIT`).
    vec![out, b"\r".to_vec()]
}

/// A delivery with no typed line: one write.
pub fn paste(text: &str) -> Vec<u8> {
    delivery(text, None).concat()
}

/// Before a delivery's Enter, so the CLI reads it as a key of its own: its output shows it read the paste and the
/// typed line, then 50 ms with none (it settled); at most 1 s after them, when it shows nothing (it is not reading).
pub const ENTER_WAIT: crate::terminal::AfterOutput =
    crate::terminal::AfterOutput { quiet: Duration::from_millis(50), cap: Duration::from_secs(1) };

/// How long after a delivery the adapter has to report the agent busy before the tab says it did not start on it.
pub const STARTED_WITHIN: Duration = Duration::from_secs(10);

/// The person's input as the draft bit reads it, chunk after chunk. Text and a paste set the draft; Enter and Ctrl-C
/// clear it; a key that inserts nothing (Esc, an arrow, a function key, backspace, Ctrl-U, another control, Alt with a
/// key) leaves it as it was, as does a terminal's reply (focus, a mouse report, the cursor's position, device
/// attributes, an OSC or DCS answer). A reply cut across two chunks is kept until it ends; inside a paste every byte
/// is text. Enter, and a paste with a newline, submit (see [`Keys::submitted`]).
#[derive(Debug, Default)]
pub struct Keys {
    partial: Vec<u8>,
    in_paste: bool,
    /// The latest chunk submitted.
    submit: bool,
    /// The latest chunk held a key of the person's, not only a terminal's replies.
    keyed: bool,
    /// How many keys of the latest chunk were text (a paste's every key too).
    texts: usize,
    /// The draft the latest chunk's keys after its first Enter made (outside a paste), as `feed` gives it for all.
    after_enter: Option<bool>,
}

const PASTE_START: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";

/// What one key does to the draft: set it, clear it, or nothing.
fn key_effect(key: &[u8]) -> Option<bool> {
    match key {
        // Ctrl-U clears nothing: a CLI deletes only to the start of the cursor's line, and text may be left.
        b"\r" | b"\x03" => Some(false),
        [b] if *b >= 0x20 && *b != 0x7f => Some(true),
        k if k == PASTE_START => Some(true),
        _ => None,
    }
}

/// An unfinished escape sequence longer than this is taken as keys.
const PARTIAL_MAX: usize = 4096;

impl Keys {
    /// The draft after `data`: `Some(true)` or `Some(false)` when a key in it set or cleared it (the last such key
    /// wins), `None` when nothing in it changes the draft.
    pub fn feed(&mut self, data: &[u8]) -> Option<bool> {
        self.submit = false;
        self.keyed = false;
        self.texts = 0;
        self.after_enter = None;
        // Alt with ] or P where Alt sends Esc: a key, though it also begins a reply. One cut just there counts as a key too.
        self.keyed |= self.partial.is_empty() && matches!(data, b"\x1b]" | b"\x1bP");
        let mut entered = false;
        let mut buf = std::mem::take(&mut self.partial);
        buf.extend_from_slice(data);
        let mut last = None;
        let mut i = 0;
        while i < buf.len() {
            match token(&buf[i..]) {
                Token::Reply(n) => i += n,
                Token::Key(n) => {
                    self.keyed = true;
                    let key = &buf[i..i + n];
                    let submits = if self.in_paste {
                        key != PASTE_END && key.iter().any(|b| matches!(b, b'\r' | b'\n'))
                    } else {
                        key == b"\r"
                    };
                    self.submit |= submits;
                    if (self.in_paste && key != PASTE_END) || key_effect(key) == Some(true) {
                        self.texts += 1;
                    }
                    let effect = if self.in_paste { Some(true) } else { key_effect(key) };
                    if entered {
                        self.after_enter = effect.or(self.after_enter);
                    }
                    entered |= !self.in_paste && key == b"\r";
                    if self.in_paste {
                        self.in_paste = key != PASTE_END;
                        last = Some(true);
                    } else {
                        self.in_paste = key == PASTE_START;
                        last = key_effect(key).or(last);
                    }
                    i += n;
                }
                Token::Partial if buf.len() - i > PARTIAL_MAX => {
                    self.keyed = true;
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

/// Whether the person's own turn holds the gate. After their submit, until a turn begun after it (an adapter's busy
/// whose hook arrived later) has ended (a waiting reported after that busy); while no such turn has begun, until
/// [`PERSON_TURN`] has passed since the submit or since a waiting that arrived after it, whichever came last. A report
/// of an earlier turn (its Stop, replayed or late) never ends it.
fn persons_turn(
    submit: Option<crate::agents::Submit>,
    turns: Turns,
    waiting_at: Option<Instant>,
    now: Instant,
) -> bool {
    let Some(s) = submit else { return false };
    match turns.latest.filter(|(began, _)| *began >= s.at) {
        // The person's turn is the first begun after the submit: a later one means it ended.
        Some((_, ended)) => !ended && turns.before.is_none_or(|b| b < s.at),
        None => now.saturating_duration_since(waiting_at.map_or(s.at, |w| w.max(s.at))) < PERSON_TURN,
    }
}

/// The adapter's turns as the person's turn reads them: the latest (when its first busy's hook arrived, and whether a
/// waiting was reported after it), and when the one before it began.
#[derive(Debug, Clone, Copy, Default)]
struct Turns {
    latest: Option<(Instant, bool)>,
    before: Option<Instant>,
}

impl Keys {
    /// How many keys of the latest chunk were text.
    pub fn texts(&self) -> usize {
        self.texts
    }

    /// The draft the latest chunk's keys after its first Enter made (outside a paste): `None` when no key after one
    /// changed it.
    pub fn after_enter(&self) -> Option<bool> {
        self.after_enter
    }

    /// Whether the latest chunk held a key of the person's (a terminal's replies alone are none).
    pub fn keyed(&self) -> bool {
        self.keyed
    }

    /// Whether the latest chunk submitted: an Enter, or a paste with a newline.
    pub fn submitted(&self) -> bool {
        self.submit
    }
}

// ---- the queue -------------------------------------------------------------------------------------------------

/// One agent as the gate reaches it: its project, the adapter's refused first signs, and its terminal.
#[derive(Clone)]
pub struct AgentLine {
    pub project: ProjectId,
    /// The run the terminal is on: a status of another run never lets a text into this one.
    pub run: u32,
    pub refuses: Vec<String>,
    pub line: Arc<dyn Line>,
}

/// The terminal side of a delivery.
pub trait Line: Send + Sync {
    /// Writes `writes` in order, each after the first as `wait` says, when `ok` says so of what the terminal shows, in
    /// one step under the viewers lock: no key of the person's lands between them, and the caller does not wait.
    fn deliver(
        &self,
        writes: &[Vec<u8>],
        wait: crate::terminal::AfterOutput,
        ok: &mut dyn FnMut(&GateView) -> bool,
    ) -> Result<(), Busy>;
    /// What the terminal shows the gate now, read under the viewers lock.
    fn view(&self) -> GateView;
    /// Signalled when the person's draft changes.
    fn draft_changed(&self) -> Arc<tokio::sync::Notify>;
    /// Whether the agent needs the person (a permission prompt, a question): what they type then answers it and makes
    /// no draft.
    fn answering(&self, on: bool);
}

/// What the gate reaches outside itself.
pub trait GatePorts: Send + Sync {
    /// The agent of terminal `id`: `None` when it is not an agent's (no claim, no project, its run ended, its adapter
    /// missing or off).
    fn agent(&self, id: TerminalId) -> Option<AgentLine>;
    /// A delivery was written: core's own `busy` until the adapter reports again.
    fn delivered(&self, id: TerminalId, run: u32);
    /// The agent did not start on a delivery in time: core's own `busy` ends.
    fn not_started(&self, id: TerminalId, run: u32);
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
    /// Runs the gate's own work (the tick) on the daemon's runtime.
    fn spawn(&self, work: futures_util::future::BoxFuture<'static, ()>);
    /// Sends a minute from one plugin.
    fn sends_per_minute(&self) -> u32 {
        SENDS_PER_MINUTE
    }
    /// A room's line went in, or was dropped (not because the agent ended).
    fn room_line(&self, _id: TerminalId, _typed: bool) {}
    /// The agent's first report of a run: its room's line may wait for it.
    fn room_sync(&self, _id: TerminalId) {}
    /// Whether a plugin's backend may send to an agent of `project` now: on there, with the right.
    fn may_send(&self, key: &HostKey, project: &ProjectId) -> bool;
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
    /// A typed line on a send that is not a view's (no placement).
    TypedWithoutView,
    /// An empty typed line.
    BlankTyped,
    /// A minted send whose typed line is not the one its view's backend gave with it (or one where it gave none).
    TypedNotGiven,
    /// A send id the gate did not mint for this connection and placement, or one already used.
    UnknownSend,
}

struct Waiting {
    id: SendId,
    /// The run its agent was on when it was sent.
    run: u32,
    text: String,
    /// The line typed after the text, if any.
    typed: Option<String>,
    origin: SendOrigin,
    placement: Option<PlacementId>,
    /// The backend and view of the placement it came from, taken when it was sent: its outcome reaches that plugin
    /// whatever became of the view.
    view: Option<(HostKey, String)>,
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
    /// The adapter's turns, by their hooks' arrival (by the gate's clock when none is given). Hooks are reported in the
    /// order they arrived.
    turns: Turns,
    /// When the hook of the adapter's latest waiting arrived.
    waiting_at: Option<Instant>,
    queue: VecDeque<Waiting>,
    /// A tick is running for this tab.
    ticking: bool,
    /// Deliveries so far: the watch after one knows whether another came since.
    deliveries: u64,
    /// When the latest delivery went in (the gate's clock): a key of the person's after it cleared it.
    delivered_at: Option<Instant>,
    /// Since when the agent has not started on the latest delivery (none within [`STARTED_WITHIN`]): the queue
    /// holds until the person's Enter or Ctrl-C after it, or the adapter's busy.
    stalled: Option<Instant>,
}

struct Minted {
    id: SendId,
    connection: ConnectionId,
    placement: PlacementId,
    at: Instant,
    /// The line the view's backend gave to type with this text: the send must carry this one, or none if none.
    typed: Option<String>,
    /// Set once the view's backend has answered with the text: no send may spend the id before.
    ready: bool,
}

/// What the tabs share: which tabs the gate knows, each plugin's count, the minted ids. Taken briefly and never while
/// a tab's own lock is held, so a delivery waiting on one terminal holds up no other tab.
#[derive(Default)]
struct Core {
    tabs: HashMap<TerminalId, Arc<Mutex<Tab>>>,
    rates: HashMap<PluginId, VecDeque<Instant>>,
    minted: VecDeque<Minted>,
    next: u64,
}

impl Core {
    fn mint(&mut self) -> SendId {
        self.next += 1;
        SendId(format!("send-{}", self.next))
    }

    fn tab(&mut self, id: TerminalId) -> Arc<Mutex<Tab>> {
        self.tabs.entry(id).or_default().clone()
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

    /// Takes the ids minted longer ago than they may be used.
    fn expired(&mut self, now: Instant) -> Vec<Minted> {
        let (gone, kept) = std::mem::take(&mut self.minted)
            .into_iter()
            .partition(|m| now.saturating_duration_since(m.at) >= MINTED_FOR);
        self.minted = kept;
        gone.into()
    }

    /// Takes a minted id for its send: its backend has answered, its connection's, from its placement, in time, and
    /// carrying the line its
    /// view's backend gave (or none when it gave none). A wrong line keeps the id for the right send.
    fn take_minted(
        &mut self,
        id: &SendId,
        connection: ConnectionId,
        placement: Option<PlacementId>,
        typed: Option<&str>,
        now: Instant,
    ) -> Result<(), BadSend> {
        let at = self.minted.iter().position(|m| {
            &m.id == id
                && m.ready
                && m.connection == connection
                && Some(m.placement) == placement
                && now.saturating_duration_since(m.at) < MINTED_FOR
        });
        let at = at.ok_or(BadSend::UnknownSend)?;
        if self.minted[at].typed.as_deref() != typed {
            return Err(BadSend::TypedNotGiven);
        }
        self.minted.remove(at);
        Ok(())
    }
}

/// What the gate does once its locks are released.
enum Effect {
    Outcome {
        terminal: TerminalId,
        send: Waiting,
        outcome: SendOutcomeKind,
        reason: Option<SendReason>,
    },
    Delivered(TerminalId, u32),
    /// Watches a delivery (the tab's count of them) for the agent starting on it.
    Watch(TerminalId, u32, u64),
    Touch(TerminalId),
    Tick(TerminalId),
    /// A new run: the room's line, if one should wait here, is queued for it.
    RoomSync(TerminalId),
    /// An id minted for a view's popover went unsent: its placement's plugin hears it dropped, `cancelled`.
    Unsent(Minted),
}

fn settle(terminal: TerminalId, send: Waiting, why: DropReason) -> Effect {
    let reason = Some(SendReason::Dropped(why));
    Effect::Outcome { terminal, send, outcome: SendOutcomeKind::Dropped, reason }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().expect("gate lock")
}

/// What a send leaves for after its answer: a refusal's outcome, or the first try at delivering it. Run once the
/// answer is on its way, so the sender knows the id before any outcome under it.
pub struct Then(Box<dyn FnOnce() + Send>);

impl Then {
    pub fn run(self) {
        (self.0)()
    }
}

/// Texts waiting for their agents, one locked step per tab.
#[derive(Default)]
pub struct Gate {
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    core: Mutex<Core>,
    /// How many texts wait, per tab: a leaf lock, so a tab's list never waits for a delivery in progress.
    counts: Mutex<HashMap<TerminalId, u16>>,
    /// The tabs whose oldest text waits only for the person (their draft, or their turn): a leaf lock, like the counts.
    held: Mutex<HashMap<TerminalId, AgentNote>>,
    /// The tabs whose agent did not start on a delivery: a leaf lock, like the counts.
    stalled: Mutex<HashSet<TerminalId>>,
    /// What became of the persons' last sends, oldest first: a leaf lock, like the counts.
    settled: Mutex<VecDeque<AgentsOutcomeData>>,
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

    fn handle(&self) -> Gate {
        Gate { inner: self.inner.clone() }
    }

    fn ports(&self) -> Option<Arc<dyn GatePorts>> {
        self.inner.ports.get().cloned()
    }

    fn tab(&self, id: TerminalId) -> Option<Arc<Mutex<Tab>>> {
        lock(&self.inner.core).tabs.get(&id).cloned()
    }

    fn tabs(&self) -> Vec<(TerminalId, Arc<Mutex<Tab>>)> {
        lock(&self.inner.core).tabs.iter().map(|(id, t)| (*id, t.clone())).collect()
    }

    fn set_count(&self, id: TerminalId, len: usize) {
        if len == 0 {
            self.set_held(id, None);
        }
        let mut counts = lock(&self.inner.counts);
        if len == 0 {
            counts.remove(&id);
        } else {
            counts.insert(id, u16::try_from(len).unwrap_or(u16::MAX));
        }
    }

    /// A send, with what follows its answer done at once (see [`Gate::send_then`]).
    pub fn send(&self, s: SendRequest, may: &dyn Fn(&ProjectId) -> bool) -> Result<Sent, BadSend> {
        let (sent, then) = self.send_then(s, may)?;
        then.run();
        Ok(sent)
    }

    /// A send. Refused at once with its reason, or queued for its agent; either way the outcome follows, from
    /// [`Then`]. `may` says whether the sender reaches a project; an agent it does not reach is refused as not an
    /// agent, like an unknown one, before anything about the text is said.
    pub fn send_then(&self, s: SendRequest, may: &dyn Fn(&ProjectId) -> bool) -> Result<(Sent, Then), BadSend> {
        if is_blank(&s.text) {
            return Err(BadSend::Blank);
        }
        match (&s.typed, s.placement.is_some() || s.notes) {
            (Some(_), false) => return Err(BadSend::TypedWithoutView),
            (Some(line), true) if line.is_empty() => return Err(BadSend::BlankTyped),
            _ => {}
        }
        let Some(ports) = self.ports() else { return Err(BadSend::UnknownSend) };
        let now = ports.now();
        let cap = ports.sends_per_minute();
        let agent = ports.agent(s.terminal);
        let run = agent.as_ref().map_or(0, |a| a.run);
        let SendRequest { terminal, text, origin, send, placement, typed, notes: _ } = s;
        if send.is_some() {
            self.expire_minted(&ports, now);
        }
        let (id, mut refused, tab) = {
            let mut core = lock(&self.inner.core);
            let id = match send {
                Some(id) => {
                    let SendOrigin::Person { conn } = &origin else { return Err(BadSend::UnknownSend) };
                    core.take_minted(&id, *conn, placement, typed.as_deref(), now)?;
                    id
                }
                None => core.mint(),
            };
            let over = match &origin {
                SendOrigin::Plugin(key) => !core.count(&key.plugin, now, cap),
                SendOrigin::Person { .. } | SendOrigin::Room => false,
            };
            let refused = if over {
                Some(SendRefusal::Limited)
            } else {
                match agent.filter(|a| may(&a.project)) {
                    None => Some(SendRefusal::NotAnAgent),
                    Some(a) => check_send(&text, typed.as_deref(), &a.refuses).err(),
                }
            };
            let tab = refused.is_none().then(|| core.tab(terminal));
            (id, refused, tab)
        };
        let view = placement.and_then(|p| ports.view_of(p));
        let mut effects = Vec::new();
        let queued_in = tab.clone();
        if let Some(tab) = tab {
            let mut t = lock(&tab);
            if t.queue.len() >= MAX_QUEUED {
                refused = Some(SendRefusal::Limited);
            } else {
                t.queue.push_back(Waiting {
                    id: id.clone(),
                    run,
                    text,
                    typed,
                    origin: origin.clone(),
                    placement,
                    view: view.clone(),
                });
                self.set_count(terminal, t.queue.len());
                effects.push(Effect::Touch(terminal));
                if !t.ticking {
                    t.ticking = true;
                    effects.push(Effect::Tick(terminal));
                }
            }
        }
        self.run(&ports, effects);
        let sent = Sent { id: id.clone(), refused };
        let gate = self.handle();
        let queued = id.clone();
        let then = match refused {
            Some(r) => {
                let send = Waiting { id, run, text: String::new(), typed: None, origin, placement, view };
                let reason = Some(SendReason::Refused(r));
                let e = Effect::Outcome { terminal, send, outcome: SendOutcomeKind::Refused, reason };
                Then(Box::new(move || gate.run(&ports, vec![e])))
            }
            // The agent may have ended between its lookup above and the queueing, after its end's drop took the queue:
            // looked up again now the text is in, so that drop or this one settles it. So does a text that went into
            // a tab the end took away (the next run has a tab of its own). A tab that only this text brought back,
            // after the end took it away, is forgotten again.
            None => Then(Box::new(move || {
                let Some(tab) = queued_in else { return };
                let current = gate.tab(terminal).is_some_and(|t| Arc::ptr_eq(&t, &tab));
                if current && ports.agent(terminal).is_some() {
                    gate.try_deliver(terminal);
                } else {
                    gate.drop_send(terminal, &tab, &queued, DropReason::Closed);
                    gate.forget_unheard(terminal);
                }
            })),
        };
        Ok((sent, then))
    }

    /// Puts a room's line in the tab's queue, or gives the one waiting there this text: at most one waits. It counts
    /// against no sender's cap. True when it waits; the caller then calls [`Gate::try_deliver`]. No agent there: not
    /// queued (its next run asks for it).
    pub fn tell(&self, id: TerminalId, text: String) -> bool {
        let Some(ports) = self.ports() else { return false };
        let Some(run) = ports.agent(id).map(|a| a.run) else { return false };
        let (send, tab) = {
            let mut core = lock(&self.inner.core);
            (core.mint(), core.tab(id))
        };
        let mut effects = Vec::new();
        {
            let mut t = lock(&tab);
            if let Some(w) = t.queue.iter_mut().find(|w| w.origin == SendOrigin::Room) {
                (w.text, w.run) = (text, run);
                return true;
            }
            let origin = SendOrigin::Room;
            t.queue.push_back(Waiting { id: send, run, text, typed: None, origin, placement: None, view: None });
            self.set_count(id, t.queue.len());
            effects.push(Effect::Touch(id));
            if !std::mem::replace(&mut t.ticking, true) {
                effects.push(Effect::Tick(id));
            }
        }
        self.run(&ports, effects);
        // Its program ended meanwhile, after its end emptied the queue.
        if ports.agent(id).is_none() {
            self.untell(id);
            self.forget_unheard(id);
            return false;
        }
        true
    }

    /// Takes a room's line back, unsaid.
    pub fn untell(&self, id: TerminalId) {
        let Some(tab) = self.tab(id) else { return };
        let gone = {
            let mut t = lock(&tab);
            let before = t.queue.len();
            t.queue.retain(|w| w.origin != SendOrigin::Room);
            self.set_count(id, t.queue.len());
            t.queue.len() < before
        };
        if gone && let Some(ports) = self.ports() {
            self.run(&ports, vec![Effect::Touch(id)]);
        }
    }

    /// The view's backend answered with a minted id's text: the id may now be spent, and only by a send carrying the
    /// line the backend gave with it, the same (or none when it gave none).
    pub fn mint_typed(&self, id: &SendId, typed: Option<String>) {
        let mut core = lock(&self.inner.core);
        if let Some(m) = core.minted.iter_mut().find(|m| &m.id == id) {
            m.typed = typed;
            m.ready = true;
        }
    }

    /// Mints the id of a view's text before the person sends it: only `connection` may send under it, from
    /// `placement`, once.
    pub fn mint(&self, connection: ConnectionId, placement: PlacementId) -> SendId {
        let ports = self.ports();
        let now = ports.as_ref().map_or_else(Instant::now, |p| p.now());
        let (id, mut unsent) = {
            let mut core = lock(&self.inner.core);
            let mut unsent = core.expired(now);
            let id = core.mint();
            // The oldest unsent id is pushed out by a newer one past the cap.
            if core.minted.len() >= MINTED_MAX {
                unsent.extend(core.minted.pop_front());
            }
            core.minted.push_back(Minted { id: id.clone(), connection, placement, at: now, typed: None, ready: false });
            (id, unsent)
        };
        if let Some(ports) = ports {
            self.run(&ports, unsent.drain(..).map(Effect::Unsent).collect());
        }
        id
    }

    /// Drops the ids minted for views' popovers that were not used in time; their plugins hear it.
    fn expire_minted(&self, ports: &Arc<dyn GatePorts>, now: Instant) {
        let gone = lock(&self.inner.core).expired(now);
        self.run(ports, gone.into_iter().map(Effect::Unsent).collect());
    }

    /// The status the gate acts on changed. An adapter's own busy then waiting re-arms it; core's own status never
    /// does. A later run starts armed, and its predecessor's texts drop as closed. The line hears whether the agent
    /// needs the person: their keys then answer it and make no draft.
    pub fn report(&self, id: TerminalId, run: u32, eff: Effective) {
        self.report_at(id, run, eff, None);
    }

    /// A report whose hook arrived at `at` (a replayed or slow one arrived before it was applied): the person's turn
    /// (see [`persons_turn`]) reads when the agent's turns began and ended by their hooks' arrival.
    pub fn report_at(&self, id: TerminalId, run: u32, eff: Effective, at: Option<Instant>) {
        let now = self.ports().map_or_else(Instant::now, |p| p.now());
        let at = at.unwrap_or(now);
        let tab = lock(&self.inner.core).tab(id);
        let mut effects = Vec::new();
        let queued = {
            let mut t = lock(&tab);
            if run < t.run {
                return;
            }
            if run > t.run {
                // The texts sent to an earlier run drop with it; those sent to this one (before its first report) wait.
                let (old, kept): (VecDeque<Waiting>, VecDeque<Waiting>) =
                    std::mem::take(&mut t.queue).into_iter().partition(|w| w.run < run);
                t.queue = kept;
                if !old.is_empty() {
                    effects.extend(old.into_iter().map(|w| settle(id, w, DropReason::Closed)));
                    self.set_count(id, t.queue.len());
                    effects.push(Effect::Touch(id));
                }
                (t.run, t.armed, t.busy_seen, t.turns, t.waiting_at) = (run, true, false, Turns::default(), None);
                effects.push(Effect::RoomSync(id));
                if t.stalled.take().is_some() {
                    self.set_stalled(id, false);
                    effects.push(Effect::Touch(id));
                }
            }
            t.status = Some(eff.status);
            if eff.adapter_report {
                match eff.status {
                    AgentStatus::Busy => {
                        t.busy_seen = true;
                        // The agent started a turn: whatever was stalled went in.
                        if t.stalled.take().is_some() {
                            self.set_stalled(id, false);
                            effects.push(Effect::Touch(id));
                        }
                        // Only a busy that starts a turn (the first, or one after a waiting) stamps its beginning: a
                        // tool's busy mid-turn is the same turn.
                        if !matches!(t.turns.latest, Some((_, false))) {
                            t.turns = Turns { latest: Some((at, false)), before: t.turns.latest.map(|(b, _)| b) };
                        }
                    }
                    AgentStatus::Waiting => {
                        t.waiting_at = Some(at);
                        if let Some((_, ended)) = t.turns.latest.as_mut() {
                            *ended = true;
                        }
                        if t.busy_seen {
                            (t.armed, t.busy_seen) = (true, false);
                        }
                    }
                    _ => {}
                }
            }
            !t.queue.is_empty()
        };
        if let Some(ports) = self.ports() {
            // Outside the tab's lock: the line takes the viewers lock.
            if let Some(a) = ports.agent(id)
                && a.run == run
            {
                // Only a turn's status ends an answer: an adapter restarting (unknown) leaves it as it was, so the needsYou
                // kept across the restart opens no second one.
                match eff.status {
                    AgentStatus::NeedsYou => a.line.answering(true),
                    AgentStatus::Busy | AgentStatus::Waiting => a.line.answering(false),
                    AgentStatus::Starting | AgentStatus::Exited | AgentStatus::Unknown => {}
                }
            }
            self.run(&ports, effects);
        }
        if queued {
            self.try_deliver(id);
        }
    }

    /// Writes the tab's oldest text if everything lets it: its run, waiting, armed, paste on, no draft, and not the
    /// person's own turn (see [`persons_turn`]). When the person alone holds it (their draft or their turn), the tab
    /// says so (see [`Gate::held`]).
    pub fn try_deliver(&self, id: TerminalId) {
        let Some(ports) = self.ports() else { return };
        // Looked up before the tab's lock: under it, only the viewers lock is taken.
        let Some(agent) = ports.agent(id) else { return };
        let Some(tab) = self.tab(id) else { return };
        let now = ports.now();
        let mut effects = Vec::new();
        let mut held = None;
        let (mut touched, mut unstalled) = (false, false);
        // The front is checked outside the tab's lock; a cancel in between can bring another text to the front, which
        // is then checked in turn. Past a few such races the tick tries again, and the tab's note stays as it was.
        for _ in 0..FRONT_TRIES {
            let checked = self.settle_stale_front(&ports, &agent, id, &tab, &mut effects);
            let mut t = lock(&tab);
            if t.queue.front().map(|w| &w.id) != checked.as_ref() {
                continue;
            }
            // A delivery the agent did not start on holds the queue (it may still sit in the agent's prompt) until the
            // person's Enter or Ctrl-C after it, which also re-arms the gate (no turn may follow a Ctrl-C).
            if let Some(since) = t.stalled {
                if !agent.line.view().cleared.is_some_and(|c| c > since) {
                    touched = self.set_held(id, None);
                    break;
                }
                (t.stalled, t.armed) = (None, true);
                unstalled = self.set_stalled(id, false);
            }
            let (turns, waiting_at) = (t.turns, t.waiting_at);
            if let Some(next) = t.queue.front()
                && t.status == Some(AgentStatus::Waiting)
                && t.armed
                && t.run == agent.run
            {
                let bytes = delivery(&next.text, next.typed.as_deref());
                let mut hold = None;
                let ok = |v: &GateView| {
                    let turn = persons_turn(v.submit, turns, waiting_at, now);
                    hold = match (v.bracketed_paste, v.draft, turn) {
                        (true, true, _) => Some(AgentNote::WaitingForDraft),
                        (true, false, true) => Some(AgentNote::WaitingForTurn),
                        _ => None,
                    };
                    v.bracketed_paste && !v.draft && !turn
                };
                if agent.line.deliver(&bytes, ENTER_WAIT, &mut { ok }).is_ok() {
                    let sent = t.queue.pop_front().expect("a front");
                    self.set_count(id, t.queue.len());
                    (t.armed, t.busy_seen) = (false, false);
                    effects.push(Effect::Outcome {
                        terminal: id,
                        send: sent,
                        outcome: SendOutcomeKind::Delivered,
                        reason: None,
                    });
                    effects.push(Effect::Delivered(id, t.run));
                    t.deliveries += 1;
                    t.delivered_at = Some(now);
                    effects.push(Effect::Watch(id, t.run, t.deliveries));
                    effects.push(Effect::Touch(id));
                } else {
                    held = hold;
                }
            }
            // Under the tab's lock, as a cancel's clearing is: a cancel of the last text clears the note after this.
            touched = self.set_held(id, held) || unstalled;
            break;
        }
        if touched && effects.is_empty() {
            effects.push(Effect::Touch(id));
        }
        self.run(&ports, effects);
    }

    /// Whether the agent of tab `id`, on its run `run`, waits at its prompt as a send needs it, and if so what `type_it`
    /// answers: it types for the person, in one step with asking what it gets here. `None`: it does not wait there.
    pub fn at_prompt<T>(
        &self,
        id: TerminalId,
        run: u32,
        type_it: impl FnOnce(&dyn Fn(&GateView) -> bool) -> T,
    ) -> Option<T> {
        let ports = self.ports()?;
        // Looked up before the tab's lock, as in [`Gate::try_deliver`].
        let agent = ports.agent(id).filter(|a| a.run == run)?;
        let tab = self.tab(id)?;
        let now = ports.now();
        let t = lock(&tab);
        let waits = t.status == Some(AgentStatus::Waiting) && t.armed && t.run == agent.run && t.stalled.is_none();
        let (turns, waiting_at) = (t.turns, t.waiting_at);
        let empty = |v: &GateView| v.bracketed_paste && !v.draft && !persons_turn(v.submit, turns, waiting_at, now);
        waits.then(|| type_it(&empty))
    }

    /// Settles the tab's oldest texts that may no longer go in, until one may, and gives that one: a text sent to an
    /// earlier run (closed), a plugin's whose sender may no longer send to this agent's project (sender gone), or one
    /// the adapter now refuses. The sender is asked outside the tab's lock.
    fn settle_stale_front(
        &self,
        ports: &Arc<dyn GatePorts>,
        agent: &AgentLine,
        id: TerminalId,
        tab: &Mutex<Tab>,
        effects: &mut Vec<Effect>,
    ) -> Option<SendId> {
        loop {
            let front = lock(tab).queue.front().map(|w| {
                (w.id.clone(), w.run, w.origin.clone(), check_send(&w.text, w.typed.as_deref(), &agent.refuses))
            });
            let (send, run, origin, words) = front?;
            let stale = match origin {
                // Sent to a run that ended before the text was in: it never goes into a later one.
                _ if run < agent.run => (SendOutcomeKind::Dropped, SendReason::Dropped(DropReason::Closed)),
                SendOrigin::Plugin(key) if !ports.may_send(&key, &agent.project) => {
                    (SendOutcomeKind::Dropped, SendReason::Dropped(DropReason::SenderGone))
                }
                _ => match words {
                    Ok(()) => return Some(send),
                    Err(r) => (SendOutcomeKind::Refused, SendReason::Refused(r)),
                },
            };
            let mut t = lock(tab);
            if let Some(w) = t.queue.pop_front_if(|w| w.id == send) {
                self.set_count(id, t.queue.len());
                effects.push(Effect::Outcome { terminal: id, send: w, outcome: stale.0, reason: Some(stale.1) });
                effects.push(Effect::Touch(id));
            }
        }
    }

    /// What alone holds the tab's oldest text, when it is the person: their draft (`waitingForDraft`) or their own turn
    /// (`waitingForTurn`). The tab shows it as its reason.
    pub fn held(&self, id: TerminalId) -> Option<AgentNote> {
        if lock(&self.inner.stalled).contains(&id) {
            return Some(AgentNote::DeliveryNotStarted);
        }
        lock(&self.inner.held).get(&id).copied()
    }

    /// Marks the tab stalled or not; true when that changed.
    fn set_stalled(&self, id: TerminalId, on: bool) -> bool {
        let mut all = lock(&self.inner.stalled);
        if on { all.insert(id) } else { all.remove(&id) }
    }

    /// A delivery's watch ran out: when the adapter reported no busy since that delivery (and no other came), core's
    /// busy ends, the tab says the agent did not start on it, and its queue holds; the tick watches for the person's
    /// Enter or Ctrl-C.
    fn not_started(&self, id: TerminalId, run: u32, delivery: u64) {
        let (Some(ports), Some(tab)) = (self.ports(), self.tab(id)) else { return };
        let agent = ports.agent(id).filter(|a| a.run == run);
        let tick = {
            let mut t = lock(&tab);
            if t.run != run || t.deliveries != delivery || t.armed || t.busy_seen || t.stalled.is_some() {
                return;
            }
            let since = t.delivered_at.unwrap_or_else(|| ports.now());
            // The person's Enter or Ctrl-C after the delivery, before now, already cleared the text (keys typed while
            // the Enter waited land after it): no note, and the gate re-arms, as no turn may follow.
            if agent.is_some_and(|a| a.line.view().cleared.is_some_and(|c| c > since)) {
                t.armed = true;
                None
            } else {
                t.stalled = Some(since);
                Some(!std::mem::replace(&mut t.ticking, true))
            }
        };
        ports.not_started(id, run);
        let Some(tick) = tick else {
            ports.touch(id);
            self.try_deliver(id);
            return;
        };
        self.set_stalled(id, true);
        let mut effects = vec![Effect::Touch(id)];
        if tick {
            effects.push(Effect::Tick(id));
        }
        self.run(&ports, effects);
    }

    /// Whether the tab's oldest text waits only for the person's draft.
    pub fn held_by_draft(&self, id: TerminalId) -> bool {
        self.held(id) == Some(AgentNote::WaitingForDraft)
    }

    /// Sets what alone holds the tab's text; true when that changed.
    fn set_held(&self, id: TerminalId, held: Option<AgentNote>) -> bool {
        let mut all = lock(&self.inner.held);
        match held {
            Some(note) => all.insert(id, note) != Some(note),
            None => all.remove(&id).is_some(),
        }
    }

    /// Drops every text queued for terminal `id`. When its program ended, the gate forgets the tab.
    pub fn drop_all(&self, id: TerminalId, why: DropReason) {
        let tab = if why == DropReason::Closed { lock(&self.inner.core).tabs.remove(&id) } else { self.tab(id) };
        if why == DropReason::Closed {
            self.set_stalled(id, false);
        }
        let Some(tab) = tab else { return };
        let queue = std::mem::take(&mut lock(&tab).queue);
        self.set_count(id, 0);
        let mut effects: Vec<Effect> = queue.into_iter().map(|w| settle(id, w, why)).collect();
        if !effects.is_empty() {
            effects.push(Effect::Touch(id));
        }
        if let Some(ports) = self.ports() {
            self.run(&ports, effects);
        }
    }

    /// Drops one text queued for terminal `id`, if it still waits there.
    fn drop_send(&self, id: TerminalId, tab: &Mutex<Tab>, send: &SendId, why: DropReason) {
        let gone = {
            let mut t = lock(tab);
            let gone = t.queue.iter().position(|w| &w.id == send).and_then(|at| t.queue.remove(at));
            self.set_count(id, t.queue.len());
            gone
        };
        if let (Some(w), Some(ports)) = (gone, self.ports()) {
            self.run(&ports, vec![settle(id, w, why), Effect::Touch(id)]);
        }
    }

    /// Forgets tab `id` if it never heard a report and holds nothing. Its lock is only tried under the core's: a tab
    /// in use stays.
    fn forget_unheard(&self, id: TerminalId) {
        let mut core = lock(&self.inner.core);
        let unheard = core.tabs.get(&id).is_some_and(|t| t.try_lock().is_ok_and(|t| t.run == 0 && t.queue.is_empty()));
        if unheard {
            core.tabs.remove(&id);
        }
    }

    /// Drops every text of one plugin, everywhere: it was turned off or lost its right. Its outcome reaches it only
    /// if it is still on (the ports never start a plugin that is off), so call this once the plugin is off.
    pub fn drop_sender(&self, plugin: &PluginId, why: DropReason) {
        lock(&self.inner.core).rates.remove(plugin);
        let mut effects = Vec::new();
        for (id, tab) in self.tabs() {
            let gone: VecDeque<Waiting> = {
                let mut t = lock(&tab);
                let theirs = |w: &Waiting| matches!(&w.origin, SendOrigin::Plugin(k) if &k.plugin == plugin);
                let (gone, kept): (VecDeque<Waiting>, VecDeque<Waiting>) =
                    std::mem::take(&mut t.queue).into_iter().partition(theirs);
                t.queue = kept;
                self.set_count(id, t.queue.len());
                gone
            };
            if !gone.is_empty() {
                effects.extend(gone.into_iter().map(|w| settle(id, w, why)));
                effects.push(Effect::Touch(id));
            }
        }
        if let Some(ports) = self.ports() {
            self.run(&ports, effects);
        }
    }

    /// Cancels one queued send: by the person (`by` none) any of them, by a plugin only its own. Unknown, settled or
    /// another's: nothing happens, and the answer is the same.
    pub fn cancel(&self, send: &SendId, by: Option<&PluginId>) {
        if self.cancel_minted(send, by) {
            return;
        }
        let mine = |w: &Waiting| {
            &w.id == send && by.is_none_or(|p| matches!(&w.origin, SendOrigin::Plugin(k) if &k.plugin == p))
        };
        let found = self.tabs().into_iter().find_map(|(id, tab)| {
            let mut t = lock(&tab);
            let at = t.queue.iter().position(mine)?;
            let w = t.queue.remove(at)?;
            self.set_count(id, t.queue.len());
            Some((id, w))
        });
        if let (Some((id, w)), Some(ports)) = (found, self.ports()) {
            self.run(&ports, vec![settle(id, w, DropReason::Cancelled), Effect::Touch(id)]);
        }
    }

    /// Takes back an id minted for a view's popover and not sent yet: the person's, or its placement's plugin's.
    fn cancel_minted(&self, send: &SendId, by: Option<&PluginId>) -> bool {
        let Some(ports) = self.ports() else { return false };
        let placement = lock(&self.inner.core).minted.iter().find(|m| &m.id == send).map(|m| m.placement);
        let Some(placement) = placement else { return false };
        // The placement's plugin is asked outside the core's lock.
        if let Some(p) = by
            && ports.view_of(placement).is_none_or(|(key, _)| &key.plugin != p)
        {
            return false;
        }
        let taken = {
            let mut core = lock(&self.inner.core);
            let at = core.minted.iter().position(|m| &m.id == send);
            at.and_then(|at| core.minted.remove(at))
        };
        let Some(m) = taken else { return false };
        self.run(&ports, vec![Effect::Unsent(m)]);
        true
    }

    /// How many texts wait for terminal `id`; never waits for a delivery in progress.
    pub fn queued(&self, id: TerminalId) -> u16 {
        lock(&self.inner.counts).get(&id).copied().unwrap_or(0)
    }

    /// What became of the persons' last sends to terminal `id`, oldest first.
    pub fn settled(&self, id: TerminalId) -> Vec<AgentsOutcomeData> {
        lock(&self.inner.settled).iter().filter(|d| d.terminal == id).cloned().collect()
    }

    /// The texts waiting for terminal `id`, oldest first, with their senders.
    pub fn queue(&self, id: TerminalId) -> Vec<QueuedSend> {
        let Some(tab) = self.tab(id) else { return Vec::new() };
        let listed: Vec<(SendId, SendOrigin, String)> = lock(&tab)
            .queue
            .iter()
            .map(|w| (w.id.clone(), w.origin.clone(), w.text.chars().take(PREVIEW).collect()))
            .collect();
        let ports = self.ports();
        let name = |p: &PluginId| ports.as_ref().map_or_else(|| p.0.clone(), |ports| ports.plugin_name(p));
        listed
            .into_iter()
            .map(|(send, origin, preview)| {
                let from = match origin {
                    SendOrigin::Person { .. } => QueuedFrom::You,
                    SendOrigin::Room => QueuedFrom::Room,
                    SendOrigin::Plugin(key) => QueuedFrom::Plugin { name: name(&key.plugin), plugin: key.plugin },
                };
                QueuedSend { send, from, preview }
            })
            .collect()
    }

    /// Ends a tab's tick when nothing waits there any more.
    fn still_ticking(&self, id: TerminalId) -> bool {
        let Some(tab) = self.tab(id) else { return false };
        let mut t = lock(&tab);
        if t.queue.is_empty() && t.stalled.is_none() {
            t.ticking = false;
        }
        t.ticking
    }

    fn run(&self, ports: &Arc<dyn GatePorts>, effects: Vec<Effect>) {
        for e in effects {
            match e {
                Effect::Outcome { terminal, send, outcome, reason } => {
                    let Waiting { id, origin, placement, view, .. } = send;
                    match origin {
                        // An agent that ended is told once it runs again.
                        SendOrigin::Room if reason == Some(SendReason::Dropped(DropReason::Closed)) => {}
                        SendOrigin::Room => ports.room_line(terminal, outcome == SendOutcomeKind::Delivered),
                        SendOrigin::Person { conn } => {
                            let data = AgentsOutcomeData { send: id.clone(), terminal, outcome, reason };
                            {
                                let mut settled = lock(&self.inner.settled);
                                if settled.len() == SETTLED {
                                    settled.pop_front();
                                }
                                settled.push_back(data.clone());
                            }
                            ports.to_person(conn, data);
                            if let Some((key, view)) = view {
                                let data = SendOutcomeData {
                                    id,
                                    terminal: Some(terminal),
                                    outcome,
                                    reason,
                                    placement,
                                    view: Some(view),
                                };
                                ports.to_plugin(&key, data);
                            }
                        }
                        SendOrigin::Plugin(key) => {
                            let data = SendOutcomeData {
                                id,
                                terminal: Some(terminal),
                                outcome,
                                reason,
                                placement: None,
                                view: None,
                            };
                            ports.to_plugin(&key, data);
                        }
                    }
                }
                Effect::Delivered(id, run) => ports.delivered(id, run),
                Effect::Watch(id, run, delivery) => {
                    let inner: Weak<Inner> = Arc::downgrade(&self.inner);
                    ports.spawn(Box::pin(async move {
                        tokio::time::sleep(STARTED_WITHIN).await;
                        if let Some(inner) = inner.upgrade() {
                            Gate { inner }.not_started(id, run, delivery);
                        }
                    }));
                }
                Effect::Touch(id) => ports.touch(id),
                Effect::Tick(id) => self.tick(ports, id),
                Effect::RoomSync(id) => ports.room_sync(id),
                Effect::Unsent(m) => {
                    if let Some((key, view)) = ports.view_of(m.placement) {
                        let data = SendOutcomeData {
                            id: m.id,
                            terminal: None,
                            outcome: SendOutcomeKind::Dropped,
                            reason: Some(SendReason::Dropped(DropReason::Cancelled)),
                            placement: Some(m.placement),
                            view: Some(view),
                        };
                        ports.to_plugin(&key, data);
                    }
                }
            }
        }
    }

    /// Tries a tab's oldest text again every second and at each draft change, while something waits there.
    fn tick(&self, ports: &Arc<dyn GatePorts>, id: TerminalId) {
        let changed = ports.agent(id).map(|a| a.line.draft_changed());
        let inner: Weak<Inner> = Arc::downgrade(&self.inner);
        ports.spawn(Box::pin(async move {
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
        }));
    }
}

#[cfg(test)]
#[path = "gate_tests.rs"]
mod tests;
