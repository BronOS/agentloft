//! The send gate against fake ports: refusals and deliveries as properties, each against a model of its own, then
//! the drops, the draft and the paste mode one by one.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use proptest::prelude::*;

use super::*;
use crate::agents::{AgentStatus as S, Effective};

/// The most calls a fake port takes before the test fails: a loop in the gate shows up as this, not a hang.
const CALL_CAP: usize = 100_000;

#[derive(Default)]
struct FakeLine {
    writes: Mutex<Vec<Vec<u8>>>,
    paste: AtomicBool,
    draft: AtomicBool,
    changed: Arc<tokio::sync::Notify>,
    /// What the gate told it of the agent needing the person, in order.
    answering: Mutex<Vec<bool>>,
    submit: Mutex<Option<crate::agents::Submit>>,
    cleared: Mutex<Option<Instant>>,
}

impl FakeLine {
    fn on() -> Arc<FakeLine> {
        let l = FakeLine::default();
        l.paste.store(true, Ordering::SeqCst);
        Arc::new(l)
    }
    fn writes(&self) -> Vec<Vec<u8>> {
        self.writes.lock().unwrap().clone()
    }
}

impl FakeLine {
    fn view_now(&self) -> GateView {
        GateView {
            bracketed_paste: self.paste.load(Ordering::SeqCst),
            draft: self.draft.load(Ordering::SeqCst),
            submit: *self.submit.lock().unwrap(),
            cleared: *self.cleared.lock().unwrap(),
        }
    }
}

impl Line for FakeLine {
    fn view(&self) -> GateView {
        self.view_now()
    }
    fn deliver(
        &self,
        writes: &[Vec<u8>],
        _: crate::terminal::AfterOutput,
        ok: &mut dyn FnMut(&GateView) -> bool,
    ) -> Result<(), Busy> {
        let view = self.view_now();
        if !ok(&view) {
            return Err(Busy);
        }
        self.writes.lock().unwrap().extend(writes.iter().cloned());
        Ok(())
    }
    fn draft_changed(&self) -> Arc<tokio::sync::Notify> {
        self.changed.clone()
    }
    fn answering(&self, on: bool) {
        self.answering.lock().unwrap().push(on);
    }
}

#[derive(Default)]
struct Fake {
    agents: Mutex<HashMap<TerminalId, AgentLine>>,
    /// The next lookup finds the agent, then its program ends: every later lookup finds none.
    ends_after_lookup: AtomicBool,
    /// The plugins that may no longer send to a project's agents.
    off_in: Mutex<Vec<(PluginId, ProjectId)>>,
    now: Mutex<Option<Instant>>,
    to_plugin: Mutex<Vec<(HostKey, SendOutcomeData)>>,
    to_person: Mutex<Vec<(ConnectionId, AgentsOutcomeData)>>,
    delivered: Mutex<Vec<(TerminalId, u32)>>,
    not_started: Mutex<Vec<(TerminalId, u32)>>,
    touched: Mutex<Vec<TerminalId>>,
    calls: AtomicUsize,
    /// Every view is closed: none resolves.
    views_closed: AtomicBool,
    /// Work done once, right after the named port ("agent", "maySend") answers, no lock of the gate's held.
    after: Mutex<Option<(&'static str, Hook)>>,
}

type Hook = Box<dyn FnOnce(&Fake) + Send>;

impl Fake {
    fn call(&self) {
        assert!(self.calls.fetch_add(1, Ordering::SeqCst) < CALL_CAP, "the gate calls its ports without end");
    }
    fn after(&self, port: &'static str, work: impl FnOnce(&Fake) + Send + 'static) {
        *self.after.lock().unwrap() = Some((port, Box::new(work)));
    }
    fn fire(&self, port: &'static str) {
        let work = {
            let mut after = self.after.lock().unwrap();
            if after.as_ref().is_some_and(|(p, _)| *p == port) { after.take() } else { None }
        };
        if let Some((_, work)) = work {
            work(self);
        }
    }
    fn agent_at(&self, id: TerminalId, project: &str, refuses: &[&str]) -> Arc<FakeLine> {
        let line = FakeLine::on();
        let a = AgentLine {
            project: ProjectId(project.into()),
            run: 1,
            refuses: refuses.iter().map(|s| s.to_string()).collect(),
            line: line.clone(),
        };
        self.agents.lock().unwrap().insert(id, a);
        line
    }
    fn set_run(&self, id: TerminalId, run: u32) {
        if let Some(a) = self.agents.lock().unwrap().get_mut(&id) {
            a.run = run;
        }
    }
    fn later(&self, by: Duration) {
        let mut now = self.now.lock().unwrap();
        *now = Some(now.unwrap_or_else(Instant::now) + by);
    }
    /// Every outcome, to a plugin or a person, by send id.
    fn outcomes(&self) -> Vec<(SendId, SendOutcomeKind, Option<SendReason>)> {
        let mut all: Vec<_> =
            self.to_plugin.lock().unwrap().iter().map(|(_, d)| (d.id.clone(), d.outcome, d.reason)).collect();
        all.extend(self.to_person.lock().unwrap().iter().map(|(_, d)| (d.send.clone(), d.outcome, d.reason)));
        all
    }
}

impl GatePorts for Fake {
    fn agent(&self, id: TerminalId) -> Option<AgentLine> {
        self.call();
        let found = {
            let mut agents = self.agents.lock().unwrap();
            if self.ends_after_lookup.swap(false, Ordering::SeqCst) {
                return agents.remove(&id);
            }
            agents.get(&id).cloned()
        };
        self.fire("agent");
        found
    }
    fn delivered(&self, id: TerminalId, run: u32) {
        self.call();
        self.delivered.lock().unwrap().push((id, run));
    }
    fn not_started(&self, id: TerminalId, run: u32) {
        self.call();
        self.not_started.lock().unwrap().push((id, run));
    }
    fn touch(&self, id: TerminalId) {
        self.call();
        self.touched.lock().unwrap().push(id);
    }
    fn to_plugin(&self, key: &HostKey, data: SendOutcomeData) {
        self.call();
        self.to_plugin.lock().unwrap().push((key.clone(), data));
    }
    fn to_person(&self, connection: ConnectionId, data: AgentsOutcomeData) {
        self.call();
        self.to_person.lock().unwrap().push((connection, data));
    }
    fn view_of(&self, placement: PlacementId) -> Option<(HostKey, String)> {
        self.fire("viewOf");
        if self.views_closed.load(Ordering::SeqCst) {
            return None;
        }
        Some((key("viewer"), format!("view-{}", placement.0)))
    }
    fn plugin_name(&self, plugin: &PluginId) -> String {
        format!("The {}", plugin.0)
    }
    fn spawn(&self, work: futures_util::future::BoxFuture<'static, ()>) {
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(work);
        }
    }
    fn may_send(&self, key: &HostKey, project: &ProjectId) -> bool {
        self.call();
        let may = !self.off_in.lock().unwrap().iter().any(|(p, j)| p == &key.plugin && j == project);
        self.fire("maySend");
        may
    }
    fn now(&self) -> Instant {
        *self.now.lock().unwrap().get_or_insert_with(Instant::now)
    }
}

fn key(p: &str) -> HostKey {
    HostKey { plugin: PluginId(p.into()), project: None }
}

fn rig() -> (Arc<Fake>, Gate) {
    let fake = Arc::new(Fake::default());
    let gate = Gate::with(fake.clone());
    (fake, gate)
}

const T: TerminalId = TerminalId(7);

fn by_plugin(p: &str, text: &str) -> SendRequest {
    SendRequest {
        terminal: T,
        text: text.into(),
        origin: SendOrigin::Plugin(key(p)),
        send: None,
        placement: None,
        typed: None,
        notes: false,
    }
}

fn by_person(text: &str) -> SendRequest {
    SendRequest {
        terminal: T,
        text: text.into(),
        origin: SendOrigin::Person { conn: ConnectionId(3) },
        send: None,
        placement: None,
        typed: None,
        notes: false,
    }
}

/// The person's send from a view's popover, with a typed line.
fn from_view(text: &str, typed: &str) -> SendRequest {
    SendRequest { placement: Some(PlacementId(5)), typed: Some(typed.into()), ..by_person(text) }
}

fn anywhere(_: &ProjectId) -> bool {
    true
}

fn adapter(status: S) -> Effective {
    Effective { status, adapter_report: true }
}

fn core(status: S) -> Effective {
    Effective { status, adapter_report: false }
}

// ---- refusals ----------------------------------------------------------------------------------------------------

fn text_strategy() -> impl Strategy<Value = String> {
    let pieces = prop::collection::vec(
        prop_oneof![
            Just(" ".to_string()),
            Just("\t".to_string()),
            Just("\n".to_string()),
            Just("\r".to_string()),
            Just("hello".to_string()),
            Just("é".to_string()),
            Just("/".to_string()),
            Just("!".to_string()),
            Just("#".to_string()),
            Just("&".to_string()),
            Just("$".to_string()),
            Just("\u{1b}".to_string()),
            Just("\u{7f}".to_string()),
            Just("\u{85}".to_string()),
            Just("\u{0}".to_string()),
            Just("\u{7}".to_string()),
        ],
        0..8,
    );
    (pieces, any::<bool>()).prop_map(|(p, big)| {
        let mut s = p.concat();
        if big {
            s.push_str(&"a".repeat(MAX_TEXT));
        }
        s
    })
}

/// What the gate must answer, written apart from the gate: blank, then the rate, then reach, then the text, then the
/// queue's room.
fn expected(
    text: &str,
    plugin_calls_before: u32,
    is_plugin: bool,
    agent: bool,
    reach: bool,
    refuses: &[String],
    queued: usize,
) -> Result<Option<SendRefusal>, BadSend> {
    if text.chars().all(char::is_whitespace) {
        return Err(BadSend::Blank);
    }
    if is_plugin && plugin_calls_before >= SENDS_PER_MINUTE {
        return Ok(Some(SendRefusal::Limited));
    }
    if !agent || !reach {
        return Ok(Some(SendRefusal::NotAnAgent));
    }
    if text.len() > MAX_TEXT {
        return Ok(Some(SendRefusal::Limited));
    }
    let bad = |c: char| (c as u32) < 0x20 && !"\n\t\r".contains(c) || (0x7f..=0x9f).contains(&(c as u32));
    if text.chars().any(bad) {
        return Ok(Some(SendRefusal::Control));
    }
    let first = text.chars().find(|c| !c.is_whitespace()).unwrap();
    if "/!#&".contains(first) || refuses.iter().any(|r| r.starts_with(first)) {
        return Ok(Some(SendRefusal::Prefix));
    }
    if queued >= MAX_QUEUED {
        return Ok(Some(SendRefusal::Limited));
    }
    Ok(None)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 400, ..ProptestConfig::default() })]

    /// Every send is refused at once with the reason the rules give, or queued; a refusal reaches its sender once,
    /// under the send's own id, and leaves the queue as it was.
    #[test]
    fn refusals_property(
        text in text_strategy(),
        is_plugin in any::<bool>(),
        calls_before in 0u32..=32,
        agent in any::<bool>(),
        reach in any::<bool>(),
        dollar in any::<bool>(),
        queued in 0usize..=MAX_QUEUED,
    ) {
        let (fake, gate) = rig();
        let refuses: Vec<String> = if dollar { vec!["$".into()] } else { vec![] };
        if agent {
            let r: Vec<&str> = refuses.iter().map(String::as_str).collect();
            fake.agent_at(T, "p1", &r);
        }
        // Fill the queue while the agent is busy, from the person (no rate), then the plugin's earlier calls elsewhere.
        gate.report(T, 1, adapter(S::Busy));
        if agent {
            for _ in 0..queued {
                gate.send(by_person("waiting"), &anywhere).unwrap();
            }
        }
        let queued = if agent { queued } else { 0 };
        for _ in 0..calls_before {
            let mut s = by_plugin("a", "x");
            s.terminal = TerminalId(999);
            gate.send(s, &anywhere).unwrap();
        }
        let before = fake.outcomes().len();
        let s = if is_plugin { by_plugin("a", &text) } else { by_person(&text) };
        let got = gate.send(s, &|_| reach);
        let want = expected(&text, calls_before, is_plugin, agent, reach, &refuses, queued);
        match (got, want) {
            (Err(g), Err(w)) => prop_assert_eq!(g, w),
            (Ok(sent), Ok(w)) => {
                prop_assert_eq!(sent.refused, w);
                let new: Vec<_> = fake.outcomes()[before..].to_vec();
                match w {
                    Some(r) => {
                        prop_assert_eq!(new, vec![(sent.id.clone(), SendOutcomeKind::Refused, Some(SendReason::Refused(r)))]);
                        prop_assert_eq!(gate.queued(T) as usize, queued);
                    }
                    None => {
                        prop_assert!(new.is_empty());
                        prop_assert_eq!(gate.queued(T) as usize, queued + 1);
                    }
                }
            }
            (g, w) => prop_assert!(false, "got {:?}, want {:?}", g, w),
        }
    }
}

// ---- deliveries ----------------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum Step {
    Send,
    Adapter(S),
    Core(S),
    Paste(bool),
    Draft(bool),
    Try,
    Cancel(usize),
    Clear,
    NewRun,
    /// The person submits (Enter), which clears their draft.
    Submit,
    /// A second passes.
    Later,
    /// The adapter's backend restarted mid-turn and replays what it missed: core's unknown while it does, then at the
    /// drain its own busy (when a replayed answer said busy) and its final status. `old`: their hooks arrived before
    /// the step before this one (a submit then came after them).
    Replay {
        busy: bool,
        last: S,
        old: bool,
    },
}

fn status() -> impl Strategy<Value = S> {
    prop_oneof![Just(S::Starting), Just(S::Busy), Just(S::Waiting), Just(S::NeedsYou), Just(S::Unknown)]
}

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        3 => Just(Step::Send),
        4 => status().prop_map(Step::Adapter),
        2 => status().prop_map(Step::Core),
        1 => any::<bool>().prop_map(Step::Paste),
        1 => any::<bool>().prop_map(Step::Draft),
        3 => Just(Step::Try),
        1 => (0usize..20).prop_map(Step::Cancel),
        1 => Just(Step::Clear),
        1 => Just(Step::NewRun),
        2 => Just(Step::Submit),
        2 => Just(Step::Later),
        1 => (any::<bool>(), status(), any::<bool>()).prop_map(|(busy, last, old)| Step::Replay { busy, last, old }),
    ]
}

/// The person's turn as the model follows it.
#[derive(Clone, Copy)]
enum Turn {
    /// They submitted at `at`, and no turn of theirs has begun: held until 3 s after `from` (the submit, or a later
    /// waiting).
    Submitted { at: Instant, from: Instant },
    /// A turn begun after the submit, by a busy whose hook arrived at `at`, runs.
    Began { at: Instant },
}

/// The model's side of the rules: what the gate should know, kept apart from it.
#[derive(Default)]
struct Model {
    /// The last status reported.
    last: Option<S>,
    /// The adapter said busy since the last split or delivery.
    busy_since_split: bool,
    /// Deliveries since the last split (a run's start counts as one): none means armed.
    since_split: usize,
    /// The person's turn, while it holds.
    turn: Option<Turn>,
    /// When the latest adapter report's hook arrived: hooks arrive in order, a replayed one too.
    stamp: Option<Instant>,
    /// The adapter's turn runs: a busy came and no waiting since. A busy then is the same turn's.
    in_turn: bool,
}

impl Model {
    /// The adapter's report whose hook arrived at `at`.
    fn adapter(&mut self, st: S, at: Instant) {
        self.last = Some(st);
        self.stamp = Some(at);
        let starts = st == S::Busy && !self.in_turn;
        match st {
            S::Busy => self.in_turn = true,
            S::Waiting => self.in_turn = false,
            _ => {}
        }
        self.turn = match (self.turn, st) {
            (Some(Turn::Submitted { at: submit, .. }), S::Busy) if starts && at >= submit => Some(Turn::Began { at }),
            (Some(Turn::Submitted { at: submit, from }), S::Waiting) if at > submit => {
                Some(Turn::Submitted { at: submit, from: from.max(at) })
            }
            (Some(Turn::Began { at: began }), S::Waiting) if at >= began => None,
            (turn, _) => turn,
        };
        if st == S::Busy {
            self.busy_since_split = true;
        }
        if st == S::Waiting && self.busy_since_split {
            (self.busy_since_split, self.since_split) = (false, 0);
        }
    }

    /// The person's own turn holds the gate: after their submit, until a turn begun after it ends, or while none has
    /// begun, 3 s from the submit or a later waiting.
    fn persons_turn(&self, now: Instant) -> bool {
        match self.turn {
            None => false,
            Some(Turn::Began { .. }) => true,
            Some(Turn::Submitted { from, .. }) => now.saturating_duration_since(from) < PERSON_TURN,
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 300, ..ProptestConfig::default() })]

    /// A model of the rules, kept apart from the gate: at most one delivery between two adapter busy→waiting
    /// transitions (a run's start counts as one), never one outside waiting, with paste off or a draft, or in the
    /// person's own turn; texts go in order; every send settles exactly once. And none is held for nothing: when the
    /// model says a text may go in, a try delivers it (a replay that ends busy then waiting re-arms the gate).
    #[test]
    fn delivery_property(steps in prop::collection::vec(step(), 1..60)) {
        let (fake, gate) = rig();
        let line = fake.agent_at(T, "p1", &[]);
        let mut run = 1;
        let mut m = Model::default();
        let mut sent: Vec<SendId> = Vec::new();
        let mut writes_seen = 0usize;
        gate.report(T, run, core(S::Starting));
        m.last = Some(S::Starting);
        for s in steps {
            // Every step at its own moment, so a report and a submit are never at the same instant.
            fake.later(Duration::from_millis(1));
            let now = fake.now();
            let deliverable_before = |m: &Model| {
                m.last == Some(S::Waiting)
                    && m.since_split == 0
                    && line.paste.load(Ordering::SeqCst)
                    && !line.draft.load(Ordering::SeqCst)
                    && !m.persons_turn(now)
            };
            let mut must_deliver = false;
            match s {
                Step::Send => {
                    let got = gate.send(by_plugin("a", "do it"), &anywhere).unwrap();
                    sent.push(got.id);
                }
                Step::Adapter(st) => {
                    m.adapter(st, now);
                    gate.report(T, run, adapter(st));
                }
                Step::Core(st) => {
                    m.last = Some(st);
                    gate.report(T, run, core(st));
                }
                Step::Paste(on) => line.paste.store(on, Ordering::SeqCst),
                Step::Draft(on) => line.draft.store(on, Ordering::SeqCst),
                Step::Try => {
                    must_deliver = deliverable_before(&m) && gate.queued(T) > 0;
                    gate.try_deliver(T);
                }
                Step::Cancel(i) => {
                    if let Some(id) = sent.get(i) {
                        gate.cancel(id, None);
                    }
                }
                Step::Clear => gate.drop_all(T, DropReason::Cleared),
                Step::NewRun => {
                    run += 1;
                    fake.set_run(T, run);
                    *line.submit.lock().unwrap() = None;
                    m = Model { last: Some(S::Starting), ..Model::default() };
                    gate.report(T, run, core(S::Starting));
                }
                Step::Submit => {
                    line.draft.store(false, Ordering::SeqCst);
                    *line.submit.lock().unwrap() = Some(crate::agents::Submit { at: now });
                    m.turn = Some(Turn::Submitted { at: now, from: now });
                }
                Step::Later => fake.later(Duration::from_secs(1)),
                Step::Replay { busy, last, old } => {
                    m.last = Some(S::Unknown);
                    gate.report(T, run, core(S::Unknown));
                    let back = now - Duration::from_micros(1500);
                    let at = if old { m.stamp.map_or(back, |s| s.max(back)) } else { now };
                    if busy && last != S::Busy {
                        m.adapter(S::Busy, at);
                        gate.report_at(T, run, adapter(S::Busy), Some(at));
                    }
                    m.adapter(last, at);
                    gate.report_at(T, run, adapter(last), Some(at));
                }
            }
            let w = line.writes();
            let now = fake.now();
            for _ in writes_seen..w.len() {
                prop_assert_eq!(m.last, Some(S::Waiting), "a delivery outside waiting");
                prop_assert!(line.paste.load(Ordering::SeqCst), "a delivery with paste off");
                prop_assert!(!line.draft.load(Ordering::SeqCst), "a delivery onto a draft");
                prop_assert!(!m.persons_turn(now), "a delivery in the person's own turn");
                m.since_split += 1;
                // Only a busy after the delivery counts toward the next split.
                m.busy_since_split = false;
                prop_assert!(m.since_split <= 1, "two deliveries in one turn");
            }
            if must_deliver {
                prop_assert!(w.len() > writes_seen, "a text held for nothing");
            }
            writes_seen = w.len();
        }
        gate.drop_all(T, DropReason::Closed);
        let outcomes = fake.outcomes();
        let mut settled: BTreeMap<SendId, usize> = BTreeMap::new();
        for (id, _, _) in &outcomes {
            *settled.entry(id.clone()).or_default() += 1;
        }
        for id in &sent {
            prop_assert_eq!(settled.get(id).copied(), Some(1), "{:?} settled other than once", id);
        }
        prop_assert_eq!(settled.len(), sent.len());
        // Delivered in the order they were sent.
        let delivered: Vec<&SendId> =
            outcomes.iter().filter(|(_, o, _)| *o == SendOutcomeKind::Delivered).map(|(id, _, _)| id).collect();
        let order: Vec<&SendId> = sent.iter().filter(|id| delivered.contains(id)).collect();
        prop_assert_eq!(delivered, order);
        prop_assert_eq!(fake.delivered.lock().unwrap().len(), line.writes().len());
    }
}

// ---- one by one ----------------------------------------------------------------------------------------------------

/// One write: the text as a bracketed paste, a CR (or CR LF) as LF, then one Enter.
#[test]
fn the_paste_is_bracketed_then_one_enter() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    gate.send(by_plugin("a", "one\rtwo\r\nthree"), &anywhere).unwrap();
    assert_eq!(line.writes(), vec![b"\x1b[200~one\ntwo\nthree\x1b[201~\r".to_vec()]);
    assert_eq!(paste("x"), b"\x1b[200~x\x1b[201~\r");
}

/// A typed line goes after the paste and before the one Enter, in the same write.
#[test]
fn a_typed_line_goes_after_the_paste_then_one_enter() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    line.draft.store(true, Ordering::SeqCst);
    gate.report(T, 1, adapter(S::Waiting));
    let sent =
        gate.send(from_view("1. > quoted\n   Note: fix it", "These are my notes; please address each one."), &anywhere);
    assert_eq!(sent.unwrap().refused, None);
    gate.try_deliver(T);
    assert!(line.writes().is_empty(), "a draft holds the text and its line alike");
    line.draft.store(false, Ordering::SeqCst);
    gate.try_deliver(T);
    // The Enter goes in a write of its own (a CLI reads a CR in the same read as typed text as a newline).
    let want = b"\x1b[200~1. > quoted\n   Note: fix it\n\n\x1b[201~These are my notes; please address each one.";
    assert_eq!(line.writes(), vec![want.to_vec(), b"\r".to_vec()]);
    // The line starts on its own after a blank line, which the paste ends with (once, whatever the text ends with).
    for text in ["x", "x\n", "x\n\n", "x\r\n", "x\r"] {
        assert_eq!(delivery(text, Some("y")), [b"\x1b[200~x\n\n\x1b[201~y".to_vec(), b"\r".to_vec()], "{text:?}");
    }
    assert_eq!(delivery("x\n\n\n", Some("y")).concat(), b"\x1b[200~x\n\n\n\x1b[201~y\r", "more is left as it is");
    assert_eq!(delivery("x", None), [paste("x")], "no line: one write");
    assert_eq!(paste("x"), b"\x1b[200~x\x1b[201~\r", "no line, no blank line");
}

/// A typed line the rules refuse refuses its send at once, with its text: nothing is queued, nothing written.
#[test]
fn a_refused_typed_line_refuses_the_send() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &["$"]);
    gate.report(T, 1, adapter(S::Waiting));
    for (typed, why) in [
        ("/compact", SendRefusal::Prefix),
        ("see @notes.md", SendRefusal::Prefix),
        ("$ run it", SendRefusal::Prefix),
        ("two\nlines", SendRefusal::Control),
        ("x".repeat(MAX_TYPED + 1).as_str(), SendRefusal::Limited),
    ] {
        let sent = gate.send(from_view("notes", typed), &anywhere).unwrap();
        assert_eq!(sent.refused, Some(why), "{typed:?}");
        let last = fake.outcomes().pop().unwrap();
        assert_eq!(last, (sent.id, SendOutcomeKind::Refused, Some(SendReason::Refused(why))));
    }
    assert_eq!(gate.queued(T), 0);
    assert!(line.writes().is_empty());
}

/// A minted send types only the line its view's backend gave with it: another, or none for one given, is bad params
/// and keeps the id for the right send; a view that gave none takes none.
#[test]
fn a_minted_send_types_only_the_line_its_backend_gave() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let with = |id: &SendId, typed: Option<&str>| SendRequest {
        send: Some(id.clone()),
        typed: typed.map(str::to_string),
        ..from_view("notes", "x")
    };
    let given = "please address each one.";
    let id = gate.mint(ConnectionId(3), PlacementId(5));
    gate.mint_typed(&id, Some(given.into()));
    assert_eq!(gate.send(with(&id, Some("something else")), &anywhere), Err(BadSend::TypedNotGiven));
    assert_eq!(gate.send(with(&id, None), &anywhere), Err(BadSend::TypedNotGiven));
    assert_eq!(gate.send(with(&id, Some(given)), &anywhere).map(|s| s.refused), Ok(None), "the id was kept for it");
    let plain = gate.mint(ConnectionId(3), PlacementId(5));
    gate.mint_typed(&plain, None);
    assert_eq!(gate.send(with(&plain, Some("x")), &anywhere), Err(BadSend::TypedNotGiven));
    assert_eq!(gate.send(with(&plain, None), &anywhere).map(|s| s.refused), Ok(None));
}

/// A minted id is spent only once its view's backend has answered with the text (and line): before that, a send under
/// it is an unknown send, and the id stays for the send after the answer.
#[test]
fn a_minted_id_is_spent_only_after_its_backend_answered() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let with = |id: &SendId| SendRequest { send: Some(id.clone()), typed: None, ..from_view("notes", "x") };
    let id = gate.mint(ConnectionId(3), PlacementId(5));
    assert_eq!(gate.send(with(&id), &anywhere), Err(BadSend::UnknownSend), "before the backend's answer");
    gate.mint_typed(&id, None);
    assert_eq!(gate.send(with(&id), &anywhere).map(|s| s.refused), Ok(None));
}

/// A delivery the agent does not start on within STARTED_WITHIN (no adapter busy) ends core's busy, says so on the tab
/// and holds the queue, the text possibly still in the agent's prompt; the person's Ctrl-C (or Enter) after it lets the
/// queue go on, re-armed.
#[tokio::test(start_paused = true)]
async fn a_delivery_the_agent_does_not_start_holds_the_queue_until_the_person_clears_it() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    gate.send(by_person("first"), &anywhere).unwrap();
    assert_eq!(line.writes(), vec![paste("first")]);
    gate.send(by_person("second"), &anywhere).unwrap();
    tokio::time::sleep(STARTED_WITHIN - Duration::from_secs(1)).await;
    assert_eq!(gate.held(T), None, "not yet");
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(gate.held(T), Some(AgentNote::DeliveryNotStarted));
    assert_eq!(*fake.not_started.lock().unwrap(), vec![(T, 1)], "core's busy ends");
    gate.report(T, 1, adapter(S::Waiting));
    gate.try_deliver(T);
    assert_eq!(line.writes().len(), 1, "the queue holds");
    *line.cleared.lock().unwrap() = Some(fake.now() + Duration::from_millis(1));
    tokio::time::sleep(TICK * 2).await;
    assert_eq!(gate.held(T), None, "the person's Ctrl-C clears it");
    assert_eq!(line.writes(), vec![paste("first"), paste("second")], "and the queue goes on");
}

/// A Ctrl-C (or Enter) the person pressed after the delivery, before the watch ran out, already cleared the text: no
/// note, core's busy ends, and the queue goes on.
#[tokio::test(start_paused = true)]
async fn a_key_pressed_before_the_watch_ran_out_counts() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    gate.send(by_person("first"), &anywhere).unwrap();
    gate.send(by_person("second"), &anywhere).unwrap();
    // At 3 s (on the gate's clock too) the person presses Ctrl-C.
    tokio::time::sleep(Duration::from_secs(3)).await;
    fake.later(Duration::from_secs(3));
    *line.cleared.lock().unwrap() = Some(fake.now());
    fake.later(Duration::from_secs(8));
    tokio::time::sleep(STARTED_WITHIN - Duration::from_secs(3) + Duration::from_millis(500)).await;
    assert_eq!(gate.held(T), None, "no note for a prompt the person already cleared");
    assert_eq!(*fake.not_started.lock().unwrap(), vec![(T, 1)], "core's busy ends");
    tokio::time::sleep(TICK * 2).await;
    assert_eq!(line.writes(), vec![paste("first"), paste("second")], "the queue goes on");
}

/// The adapter's busy, late, clears it too; an agent that starts in time never shows it.
#[tokio::test(start_paused = true)]
async fn a_late_busy_clears_it_and_a_timely_one_never_shows_it() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    gate.send(by_person("first"), &anywhere).unwrap();
    gate.send(by_person("second"), &anywhere).unwrap();
    tokio::time::sleep(STARTED_WITHIN + Duration::from_secs(1)).await;
    assert_eq!(gate.held(T), Some(AgentNote::DeliveryNotStarted));
    gate.report(T, 1, adapter(S::Busy));
    assert_eq!(gate.held(T), None, "a late busy");
    gate.report(T, 1, adapter(S::Waiting));
    assert_eq!(line.writes(), vec![paste("first"), paste("second")]);
    gate.report(T, 1, adapter(S::Busy));
    tokio::time::sleep(STARTED_WITHIN + Duration::from_secs(1)).await;
    assert_eq!(gate.held(T), None, "busy in time");
    assert_eq!(fake.not_started.lock().unwrap().len(), 1);
}

/// Only a view's send carries a typed line, and never an empty one: bad params, not a refusal.
#[test]
fn a_typed_line_only_on_a_view_s_send() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    let person = SendRequest { typed: Some("go".into()), ..by_person("notes") };
    assert_eq!(gate.send(person, &anywhere), Err(BadSend::TypedWithoutView));
    let plugin = SendRequest { typed: Some("go".into()), ..by_plugin("a", "notes") };
    assert_eq!(gate.send(plugin, &anywhere), Err(BadSend::TypedWithoutView));
    assert_eq!(gate.send(from_view("notes", ""), &anywhere), Err(BadSend::BlankTyped));
    let blank = SendRequest { typed: Some(String::new()), notes: true, ..by_person("notes") };
    assert_eq!(gate.send(blank, &anywhere), Err(BadSend::BlankTyped));
    assert!(fake.outcomes().is_empty());
    let on_a_file = SendRequest { typed: Some("go".into()), notes: true, ..by_person("notes") };
    assert!(gate.send(on_a_file, &anywhere).is_ok());
}

/// The adapter's refusals as they are at delivery apply to the line too.
#[test]
fn the_adapter_s_refusals_apply_to_a_queued_line() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let refused = gate.send(from_view("notes", "review these"), &anywhere).unwrap().id;
    gate.send(by_person("and this"), &anywhere).unwrap();
    fake.agents.lock().unwrap().get_mut(&T).unwrap().refuses = vec!["review".into()];
    gate.report(T, 1, adapter(S::Waiting));
    let got = fake.outcomes().into_iter().find(|(i, _, _)| *i == refused).map(|(_, o, r)| (o, r));
    assert_eq!(got, Some((SendOutcomeKind::Refused, Some(SendReason::Refused(SendRefusal::Prefix)))));
    assert_eq!(line.writes(), vec![paste("and this")]);
}

/// The typed line's own rules: one line of at most 200 characters (counted as characters, never cut), no control,
/// separator or format character, no @ anywhere, no space or core first sign, none the adapter refuses.
#[test]
fn a_typed_line_s_rules() {
    let ok = |s: &str| check_typed(s, &["$".to_string()]);
    assert_eq!(ok("These are my notes on your reply above; please address each one."), Ok(()));
    assert_eq!(ok(&"é".repeat(MAX_TYPED)), Ok(()), "200 characters, 400 bytes");
    assert_eq!(ok("a/b #c & d!"), Ok(()), "signs inside the line");
    assert_eq!(ok(&"a".repeat(MAX_TYPED + 1)), Err(SendRefusal::Limited));
    assert_eq!(ok(&"é".repeat(MAX_TYPED + 1)), Err(SendRefusal::Limited));
    for c in ['\n', '\r', '\t', '\u{0}', '\u{1b}', '\u{7f}', '\u{85}', '\u{9f}', '\u{2028}', '\u{2029}'] {
        assert_eq!(ok(&format!("a{c}b")), Err(SendRefusal::Control), "{c:?}");
    }
    // Format characters: bidi embeddings, overrides and isolates, zero-width ones, the BOM, a soft hyphen, tags.
    for c in [
        '\u{202a}',
        '\u{202e}',
        '\u{2066}',
        '\u{2069}',
        '\u{200b}',
        '\u{200d}',
        '\u{200e}',
        '\u{2060}',
        '\u{feff}',
        '\u{ad}',
        '\u{e0041}',
    ] {
        assert_eq!(ok(&format!("a{c}b")), Err(SendRefusal::Control), "{c:?}");
    }
    for s in ["@a", "a @b", "a@b", "/help", "!ls", "#x", "&x", " a", "\u{a0}a", "\u{3000}a", "$x"] {
        assert_eq!(ok(s), Err(SendRefusal::Prefix), "{s:?}");
    }
}

/// The table of format characters is Unicode's: every character of category Cf, and no other.
#[test]
fn the_format_table_is_unicode_s() {
    let hir = regex_syntax::ParserBuilder::new().build().parse(r"\p{Cf}").unwrap();
    let regex_syntax::hir::HirKind::Class(regex_syntax::hir::Class::Unicode(class)) = hir.kind() else {
        panic!("not a class: {hir:?}")
    };
    let cf: Vec<(char, char)> = class.ranges().iter().map(|r| (r.start(), r.end())).collect();
    for c in (0..=0x10ffff).filter_map(char::from_u32) {
        let unicode = cf.iter().any(|&(a, b)| (a..=b).contains(&c));
        assert_eq!(is_format(c), unicode, "U+{:04X}", c as u32);
    }
}

/// No report, or any status but waiting: nothing is delivered. No agent: refused.
#[test]
fn nothing_defaults_to_deliverable() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.send(by_plugin("a", "early"), &anywhere).unwrap();
    gate.try_deliver(T);
    assert!(line.writes().is_empty(), "before any report");
    for st in [S::Unknown, S::Starting, S::Busy, S::NeedsYou, S::Exited] {
        gate.report(T, 1, adapter(st));
        gate.try_deliver(T);
        assert!(line.writes().is_empty(), "{st:?}");
    }
    fake.agents.lock().unwrap().clear();
    gate.report(T, 1, adapter(S::Waiting));
    assert!(line.writes().is_empty(), "the claim went: nothing goes in");
    let s = gate.send(by_plugin("a", "late"), &anywhere).unwrap();
    assert_eq!(s.refused, Some(SendRefusal::NotAnAgent));
}

/// A late second "waiting" (a duplicate Stop) never lets a second text into one turn; core's own busy never re-arms.
#[test]
fn a_late_waiting_never_rearms() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    gate.send(by_plugin("a", "one"), &anywhere).unwrap();
    gate.send(by_plugin("a", "two"), &anywhere).unwrap();
    assert_eq!(line.writes().len(), 1);
    gate.report(T, 1, core(S::Busy));
    gate.report(T, 1, adapter(S::Waiting));
    gate.report(T, 1, core(S::Busy));
    gate.report(T, 1, core(S::Waiting));
    assert_eq!(line.writes().len(), 1, "no adapter busy since the delivery");
    gate.report(T, 1, adapter(S::Busy));
    gate.report(T, 1, adapter(S::Waiting));
    assert_eq!(line.writes().len(), 2);
}

/// Each way a queued text goes reaches its sender with its reason; a plugin that is gone hears nothing.
#[test]
fn drops_carry_their_reason() {
    let reason =
        |fake: &Fake, id: &SendId| fake.outcomes().into_iter().find(|(i, _, _)| i == id).map(|(_, o, r)| (o, r));
    let dropped = |why| Some((SendOutcomeKind::Dropped, Some(SendReason::Dropped(why))));
    for why in [DropReason::Closed, DropReason::Cleared, DropReason::AdapterOff] {
        let (fake, gate) = rig();
        fake.agent_at(T, "p1", &[]);
        let id = gate.send(by_plugin("a", "x"), &anywhere).unwrap().id;
        gate.drop_all(T, why);
        assert_eq!(reason(&fake, &id), dropped(why), "{why:?}");
        assert_eq!(gate.queued(T), 0);
    }
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    let id = gate.send(by_person("x"), &anywhere).unwrap().id;
    gate.cancel(&id, None);
    assert_eq!(reason(&fake, &id), dropped(DropReason::Cancelled));

    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    let gone = gate.send(by_plugin("a", "x"), &anywhere).unwrap().id;
    let other = gate.send(by_plugin("b", "y"), &anywhere).unwrap().id;
    let mine = gate.send(by_person("z"), &anywhere).unwrap().id;
    gate.drop_sender(&PluginId("a".into()), DropReason::SenderGone);
    assert_eq!(reason(&fake, &gone), dropped(DropReason::SenderGone), "the ports send it only while it is on");
    assert_eq!(gate.queued(T), 2, "only its own texts drop");
    let left: Vec<SendId> = gate.queue(T).into_iter().map(|q| q.send).collect();
    assert_eq!(left, vec![other, mine]);
}

/// A send that races its agent's end (found alive, queued after the end's drop took the queue) still settles, as
/// closed, and its tab's tick stops.
#[tokio::test(start_paused = true)]
async fn a_send_racing_the_agent_s_end_settles() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    fake.ends_after_lookup.store(true, Ordering::SeqCst);
    let id = gate.send(by_plugin("a", "late"), &anywhere).unwrap().id;
    let got = fake.outcomes().into_iter().find(|(i, _, _)| *i == id).map(|(_, o, r)| (o, r));
    assert_eq!(got, Some((SendOutcomeKind::Dropped, Some(SendReason::Dropped(DropReason::Closed)))));
    assert_eq!(gate.queued(T), 0);
    tokio::time::sleep(TICK * 3).await;
    let ticking = gate.tab(T).is_some_and(|t| lock(&t).ticking);
    assert!(!ticking, "no tick left behind");
}

/// The racing send leaves no tab behind once the agent's end took the tab away.
#[test]
fn a_send_racing_the_end_leaves_no_tab() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let g = gate.handle();
    fake.after("agent", move |f| {
        f.agents.lock().unwrap().remove(&T);
        g.drop_all(T, DropReason::Closed);
    });
    let id = gate.send(by_plugin("a", "late"), &anywhere).unwrap().id;
    let got = fake.outcomes().into_iter().find(|(i, _, _)| *i == id).map(|(_, o, r)| (o, r));
    assert_eq!(got, Some((SendOutcomeKind::Dropped, Some(SendReason::Dropped(DropReason::Closed)))));
    assert!(gate.tab(T).is_none(), "an empty tab left in the gate");
}

/// An id minted for a view's popover and never sent is dropped, `cancelled`, and its placement's plugin hears it:
/// taken back by the person or that plugin (no other), not used in time, or pushed out by newer ones. It can no
/// longer be sent.
#[test]
fn an_unsent_minted_id_is_dropped_and_its_plugin_told() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    let told = |id: &SendId| {
        fake.to_plugin
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, d)| &d.id == id)
            .map(|(k, d)| (k.plugin.0.clone(), d.terminal, d.outcome, d.reason, d.view.clone()))
            .collect::<Vec<_>>()
    };
    let cancelled = Some(SendReason::Dropped(DropReason::Cancelled));
    let heard = || vec![("viewer".to_string(), None, SendOutcomeKind::Dropped, cancelled, Some("view-5".to_string()))];
    let send = |id: &SendId| SendRequest {
        terminal: T,
        text: "notes".into(),
        origin: SendOrigin::Person { conn: ConnectionId(3) },
        send: Some(id.clone()),
        placement: Some(PlacementId(5)),
        typed: None,
        notes: false,
    };

    let by_person = gate.mint(ConnectionId(3), PlacementId(5));
    gate.mint_typed(&by_person, None);
    gate.cancel(&by_person, None);
    assert_eq!(told(&by_person), heard(), "the person closed the popover");
    assert_eq!(gate.send(send(&by_person), &anywhere), Err(BadSend::UnknownSend));

    let by_plugin = gate.mint(ConnectionId(3), PlacementId(5));
    gate.cancel(&by_plugin, Some(&PluginId("other".into())));
    assert!(told(&by_plugin).is_empty(), "another plugin takes back nothing");
    gate.cancel(&by_plugin, Some(&PluginId("viewer".into())));
    assert_eq!(told(&by_plugin), heard(), "its placement's plugin");

    let late = gate.mint(ConnectionId(3), PlacementId(5));
    gate.mint_typed(&late, None);
    fake.later(Duration::from_secs(601));
    assert_eq!(gate.send(send(&late), &anywhere), Err(BadSend::UnknownSend));
    assert_eq!(told(&late), heard(), "not used in time");

    let first = gate.mint(ConnectionId(3), PlacementId(5));
    gate.mint_typed(&first, None);
    for _ in 0..64 {
        gate.mint(ConnectionId(3), PlacementId(5));
    }
    assert_eq!(told(&first), heard(), "pushed out by newer ones");
    assert_eq!(gate.send(send(&first), &anywhere), Err(BadSend::UnknownSend));
}

/// A run that ends, and the next that begins, while a text goes into the first run's tab: that text is settled, not left
/// in a tab the gate no longer has.
#[test]
fn a_text_in_a_tab_the_end_took_away_is_settled() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let g = gate.handle();
    fake.after("viewOf", move |f| {
        g.drop_all(T, DropReason::Closed);
        f.set_run(T, 2);
        g.report(T, 2, adapter(S::Waiting));
    });
    let placement = PlacementId(5);
    let id = gate.mint(ConnectionId(3), placement);
    gate.mint_typed(&id, None);
    let s = SendRequest {
        terminal: T,
        text: "for run 1".into(),
        origin: SendOrigin::Person { conn: ConnectionId(3) },
        send: Some(id.clone()),
        placement: Some(placement),
        typed: None,
        notes: false,
    };
    gate.send(s, &anywhere).unwrap();
    assert!(line.writes().is_empty(), "pasted into the next run");
    let got = fake.outcomes().into_iter().find(|(i, _, _)| *i == id).map(|(_, o, r)| (o, r));
    assert_eq!(got, Some((SendOutcomeKind::Dropped, Some(SendReason::Dropped(DropReason::Closed)))));
}

/// A text sent to a run that ended, and whose next run reported, before the text was in never goes into that run.
#[test]
fn a_text_for_an_ended_run_never_goes_into_the_next() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let g = gate.handle();
    fake.after("agent", move |f| {
        f.set_run(T, 2);
        g.report(T, 2, adapter(S::Waiting));
    });
    let id = gate.send(by_plugin("a", "for run 1"), &anywhere).unwrap().id;
    assert!(line.writes().is_empty(), "pasted into the next run");
    let got = fake.outcomes().into_iter().find(|(i, _, _)| *i == id).map(|(_, o, r)| (o, r));
    assert_eq!(got, Some((SendOutcomeKind::Dropped, Some(SendReason::Dropped(DropReason::Closed)))));
}

/// A cancel while the front is checked brings another text to the front: that one is checked too before it goes in.
#[test]
fn a_front_a_cancel_brought_up_is_checked() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let first = gate.send(by_plugin("a", "first"), &anywhere).unwrap().id;
    let second = gate.send(by_plugin("b", "second"), &anywhere).unwrap().id;
    fake.off_in.lock().unwrap().push((PluginId("b".into()), ProjectId("p1".into())));
    let g = gate.handle();
    fake.after("maySend", move |_| {
        g.cancel(&first, None);
    });
    gate.report(T, 1, adapter(S::Waiting));
    assert!(line.writes().is_empty(), "b may no longer send");
    let got = fake.outcomes().into_iter().find(|(i, _, _)| *i == second).map(|(_, o, r)| (o, r));
    assert_eq!(got, Some((SendOutcomeKind::Dropped, Some(SendReason::Dropped(DropReason::SenderGone)))));
}

/// A person's send from a view tells that view's plugin its outcome, though the view closed before it settled.
#[test]
fn a_view_s_send_tells_its_plugin_after_the_view_closed() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let placement = PlacementId(5);
    let id = gate.mint(ConnectionId(3), placement);
    gate.mint_typed(&id, None);
    let s = SendRequest {
        terminal: T,
        text: "notes".into(),
        origin: SendOrigin::Person { conn: ConnectionId(3) },
        send: Some(id.clone()),
        placement: Some(placement),
        typed: None,
        notes: false,
    };
    gate.send(s, &anywhere).unwrap();
    fake.views_closed.store(true, Ordering::SeqCst);
    gate.report(T, 1, adapter(S::Waiting));
    assert_eq!(line.writes().len(), 1);
    let told = fake
        .to_plugin
        .lock()
        .unwrap()
        .iter()
        .find(|(_, d)| d.id == id)
        .map(|(k, d)| (k.plugin.clone(), d.view.clone()));
    assert_eq!(told, Some((PluginId("viewer".into()), Some("view-5".into()))));
}

/// A plugin that may no longer send to the agent's project (off there, or its right gone) loses its texts there when
/// they are next tried, as sender gone; the others' texts go on.
#[test]
fn a_sender_off_in_the_project_loses_its_texts_there() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let gone = gate.send(by_plugin("a", "from a"), &anywhere).unwrap().id;
    let kept = gate.send(by_plugin("b", "from b"), &anywhere).unwrap().id;
    fake.off_in.lock().unwrap().push((PluginId("a".into()), ProjectId("p1".into())));
    gate.try_deliver(T);
    let got = fake.outcomes().into_iter().find(|(i, _, _)| *i == gone).map(|(_, o, r)| (o, r));
    assert_eq!(got, Some((SendOutcomeKind::Dropped, Some(SendReason::Dropped(DropReason::SenderGone)))));
    assert_eq!(gate.queued(T), 1);
    gate.report(T, 1, adapter(S::Waiting));
    assert_eq!(line.writes(), vec![paste("from b")]);
    assert!(fake.outcomes().iter().any(|(i, o, _)| *i == kept && *o == SendOutcomeKind::Delivered));
}

/// The adapter's refusals as they are at delivery apply: a text it now refuses settles as refused, the next goes in.
#[test]
fn the_adapter_s_refusals_apply_at_delivery() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    let refused = gate.send(by_plugin("a", "review this"), &anywhere).unwrap().id;
    gate.send(by_person("and this"), &anywhere).unwrap();
    fake.agents.lock().unwrap().get_mut(&T).unwrap().refuses = vec!["review".into()];
    gate.report(T, 1, adapter(S::Waiting));
    let got = fake.outcomes().into_iter().find(|(i, _, _)| *i == refused).map(|(_, o, r)| (o, r));
    assert_eq!(got, Some((SendOutcomeKind::Refused, Some(SendReason::Refused(SendRefusal::Prefix)))));
    assert_eq!(line.writes(), vec![paste("and this")]);
}

/// A draft in the prompt line holds a text; it never drops it. Cleared, the text goes in.
#[test]
fn a_draft_waits() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    line.draft.store(true, Ordering::SeqCst);
    gate.report(T, 1, adapter(S::Waiting));
    let id = gate.send(by_plugin("a", "x"), &anywhere).unwrap().id;
    for _ in 0..5 {
        gate.try_deliver(T);
    }
    assert!(line.writes().is_empty());
    assert!(fake.outcomes().is_empty(), "nothing dropped for a draft");
    line.draft.store(false, Ordering::SeqCst);
    gate.try_deliver(T);
    assert_eq!(fake.outcomes(), vec![(id, SendOutcomeKind::Delivered, None)]);
}

/// A text held only by the person's draft says so, and the tab hears when that starts and ends; held by anything
/// else (the agent busy, paste off) it does not.
#[test]
fn a_draft_hold_is_told() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    let touches = || fake.touched.lock().unwrap().iter().filter(|t| **t == T).count();
    line.draft.store(true, Ordering::SeqCst);
    gate.report(T, 1, adapter(S::Busy));
    gate.send(by_plugin("a", "x"), &anywhere).unwrap();
    assert!(!gate.held_by_draft(T), "the agent is busy: not the draft alone");
    let before = touches();
    gate.report(T, 1, adapter(S::Waiting));
    assert!(gate.held_by_draft(T));
    assert!(touches() > before, "the tab hears that the draft holds it");
    line.paste.store(false, Ordering::SeqCst);
    gate.try_deliver(T);
    assert!(!gate.held_by_draft(T), "paste off holds it too");
    line.paste.store(true, Ordering::SeqCst);
    gate.try_deliver(T);
    assert!(gate.held_by_draft(T));
    let before = touches();
    gate.try_deliver(T);
    assert_eq!(touches(), before, "no change, nothing told");
    line.draft.store(false, Ordering::SeqCst);
    gate.try_deliver(T);
    assert!(!gate.held_by_draft(T), "delivered");
    assert_eq!(line.writes().len(), 1);
    // Held again, then cleared: nothing waits, so nothing is held.
    gate.report(T, 1, adapter(S::Busy));
    gate.report(T, 1, adapter(S::Waiting));
    line.draft.store(true, Ordering::SeqCst);
    gate.send(by_plugin("a", "y"), &anywhere).unwrap();
    assert!(gate.held_by_draft(T));
    gate.drop_all(T, DropReason::Cleared);
    assert!(!gate.held_by_draft(T));
}

/// With bracketed paste off a text waits, and the tick brings it in once paste is on.
#[tokio::test(start_paused = true)]
async fn paste_off_waits() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    line.paste.store(false, Ordering::SeqCst);
    gate.report(T, 1, adapter(S::Waiting));
    let id = gate.send(by_plugin("a", "x"), &anywhere).unwrap().id;
    tokio::time::sleep(TICK * 3).await;
    assert!(line.writes().is_empty());
    assert!(fake.outcomes().is_empty(), "it waits, never refused");
    line.paste.store(true, Ordering::SeqCst);
    tokio::time::sleep(TICK + Duration::from_millis(10)).await;
    assert_eq!(fake.outcomes(), vec![(id, SendOutcomeKind::Delivered, None)]);
}

/// A draft cleared by the person brings the text in at once, without waiting for the tick.
#[tokio::test(start_paused = true)]
async fn a_cleared_draft_brings_the_text_in() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    line.draft.store(true, Ordering::SeqCst);
    gate.report(T, 1, adapter(S::Waiting));
    gate.send(by_plugin("a", "x"), &anywhere).unwrap();
    tokio::task::yield_now().await;
    line.draft.store(false, Ordering::SeqCst);
    line.changed.notify_waiters();
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert_eq!(line.writes().len(), 1);
}

/// A refusal has an id like any send, and its outcome carries it.
#[test]
fn a_refusal_has_an_id() {
    let (fake, gate) = rig();
    let a = gate.send(by_plugin("a", "x"), &anywhere).unwrap();
    let b = gate.send(by_person("y"), &anywhere).unwrap();
    assert_ne!(a.id, b.id);
    assert_eq!(a.refused, Some(SendRefusal::NotAnAgent));
    let ids: Vec<SendId> = fake.outcomes().into_iter().map(|(id, _, _)| id).collect();
    assert_eq!(ids, vec![a.id, b.id]);
}

/// Cancelling drops that one send; another plugin cannot cancel it.
#[test]
fn cancelled_is_one_send() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    let one = gate.send(by_plugin("a", "one"), &anywhere).unwrap().id;
    let two = gate.send(by_plugin("a", "two"), &anywhere).unwrap().id;
    gate.cancel(&one, Some(&PluginId("b".into())));
    assert_eq!(gate.queued(T), 2, "another plugin's cancel does nothing");
    gate.cancel(&one, Some(&PluginId("a".into())));
    gate.cancel(&one, None);
    assert_eq!(
        fake.outcomes(),
        vec![(one, SendOutcomeKind::Dropped, Some(SendReason::Dropped(DropReason::Cancelled)))]
    );
    gate.report(T, 1, adapter(S::Waiting));
    assert_eq!(line.writes(), vec![paste("two")]);
    assert_eq!(fake.outcomes().last().map(|o| o.0.clone()), Some(two));
}

/// Unknown, not an agent's, out of reach: one answer, even for a text that would be refused for itself.
#[test]
fn not_an_agent_is_one_answer() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    let mut unknown = by_plugin("a", "x");
    unknown.terminal = TerminalId(404);
    let answers = [
        gate.send(unknown, &anywhere).unwrap().refused,
        gate.send(by_plugin("a", "x"), &|_| false).unwrap().refused,
        gate.send(by_plugin("a", "/secret"), &|_| false).unwrap().refused,
        gate.send(by_plugin("a", "\u{1b}[2J"), &|_| false).unwrap().refused,
        gate.send(by_plugin("a", &"a".repeat(MAX_TEXT + 1)), &|_| false).unwrap().refused,
    ];
    fake.agents.lock().unwrap().clear();
    let unclaimed = gate.send(by_plugin("a", "x"), &anywhere).unwrap().refused;
    for a in answers.into_iter().chain([unclaimed]) {
        assert_eq!(a, Some(SendRefusal::NotAnAgent));
    }
}

/// A plugin's sends are counted a minute at a time, refused ones too; the person's are not.
#[test]
fn the_rate_counts_refused_calls_too() {
    let (fake, gate) = rig();
    for _ in 0..SENDS_PER_MINUTE {
        assert_eq!(gate.send(by_plugin("a", "x"), &anywhere).unwrap().refused, Some(SendRefusal::NotAnAgent));
    }
    assert_eq!(gate.send(by_plugin("a", "x"), &anywhere).unwrap().refused, Some(SendRefusal::Limited));
    assert_eq!(gate.send(by_plugin("b", "x"), &anywhere).unwrap().refused, Some(SendRefusal::NotAnAgent));
    assert_eq!(gate.send(by_person("x"), &anywhere).unwrap().refused, Some(SendRefusal::NotAnAgent));
    fake.later(Duration::from_secs(61));
    assert_eq!(gate.send(by_plugin("a", "x"), &anywhere).unwrap().refused, Some(SendRefusal::NotAnAgent));
}

/// A view's text goes under the id minted for it, from that connection and placement only, once.
#[test]
fn a_minted_id_is_used_once_by_its_own_connection() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    let placement = PlacementId(5);
    let id = gate.mint(ConnectionId(3), placement);
    gate.mint_typed(&id, None);
    let with = |conn: u32, placement: Option<PlacementId>| SendRequest {
        terminal: T,
        text: "x".into(),
        origin: SendOrigin::Person { conn: ConnectionId(conn) },
        send: Some(id.clone()),
        placement,
        typed: None,
        notes: false,
    };
    assert_eq!(gate.send(with(4, Some(placement)), &anywhere), Err(BadSend::UnknownSend));
    assert_eq!(gate.send(with(3, None), &anywhere), Err(BadSend::UnknownSend));
    assert_eq!(gate.send(with(3, Some(placement)), &anywhere).unwrap().id, id);
    assert_eq!(gate.send(with(3, Some(placement)), &anywhere), Err(BadSend::UnknownSend));
    // The view's plugin hears the outcome too, with its placement and view.
    gate.drop_all(T, DropReason::Cleared);
    let to_view = fake.to_plugin.lock().unwrap().clone();
    assert_eq!(to_view.len(), 1);
    assert_eq!((to_view[0].1.placement, to_view[0].1.view.as_deref()), (Some(placement), Some("view-5")));
}

/// The queue's list: oldest first, its senders, 80 characters of each.
#[test]
fn the_queue_names_its_senders() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    gate.send(by_plugin("a", &"x".repeat(200)), &anywhere).unwrap();
    gate.send(by_person("mine"), &anywhere).unwrap();
    let q = gate.queue(T);
    assert_eq!(q[0].from, QueuedFrom::Plugin { plugin: PluginId("a".into()), name: "The a".into() });
    assert_eq!(q[0].preview.chars().count(), PREVIEW);
    assert_eq!((q[1].from.clone(), q[1].preview.as_str()), (QueuedFrom::You, "mine"));
}

/// What became of a person's sends is kept for a window that was away: by terminal, the last ones only, no plugin's.
#[test]
fn a_person_s_outcomes_are_kept_for_a_while() {
    let (fake, gate) = rig();
    fake.agent_at(T, "p1", &[]);
    gate.send(by_plugin("a", "theirs"), &anywhere).unwrap();
    let mine = gate.send(by_person("mine"), &anywhere).unwrap();
    assert!(gate.settled(T).is_empty(), "it waits");
    gate.drop_all(T, DropReason::Cleared);
    let kept = gate.settled(T);
    assert_eq!(kept.len(), 1);
    assert_eq!((&kept[0].send, kept[0].reason), (&mine.id, Some(SendReason::Dropped(DropReason::Cleared))));
    assert!(gate.settled(TerminalId(T.0 + 1)).is_empty());
    for _ in 0..70 {
        let _ = gate.send(by_person("more"), &anywhere);
        gate.drop_all(T, DropReason::Cleared);
    }
    assert!(gate.settled(T).len() <= 64);
}

/// Before the first send sets the ports, a report or a drop finds nothing to do and reaches nothing; the status it
/// reported still counts once the ports are set.
#[test]
fn nothing_happens_before_the_ports_are_set() {
    let gate = Gate::default();
    gate.report(T, 1, adapter(S::Waiting));
    gate.drop_all(T, DropReason::Cleared);
    gate.drop_sender(&PluginId("a".into()), DropReason::SenderGone);
    gate.cancel(&SendId("send-1".into()), None);
    gate.try_deliver(T);
    assert_eq!((gate.queued(T), gate.queue(T).len()), (0, 0));
    assert_eq!(gate.send(by_plugin("a", "x"), &anywhere), Err(BadSend::UnknownSend), "no ports: nothing is taken");
    let fake = Arc::new(Fake::default());
    let line = fake.agent_at(T, "p1", &[]);
    gate.wire(|| fake.clone());
    gate.wire(|| panic!("the ports are set once"));
    gate.send(by_plugin("a", "x"), &anywhere).unwrap();
    assert_eq!(line.writes(), vec![paste("x")], "the waiting reported before is the gate's");
    assert!(fake.calls.load(Ordering::SeqCst) > 0);
}

/// A status reported for one run never lets a text into the next one.
#[test]
fn a_status_of_another_run_never_delivers() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    fake.set_run(T, 2);
    gate.send(by_plugin("a", "x"), &anywhere).unwrap();
    assert!(line.writes().is_empty(), "the terminal is on run 2, the waiting was run 1's");
    gate.report(T, 2, adapter(S::Waiting));
    assert_eq!(line.writes(), vec![paste("x")]);
}

/// The outcome follows the answer: nothing goes out under a send's id before what follows its answer runs.
#[test]
fn the_outcome_follows_the_answer() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    let (refused, then) = gate.send_then(by_plugin("a", "/x"), &anywhere).unwrap();
    assert_eq!(refused.refused, Some(SendRefusal::Prefix));
    assert!(fake.outcomes().is_empty());
    then.run();
    assert_eq!(fake.outcomes().len(), 1);
    let (queued, then) = gate.send_then(by_plugin("a", "y"), &anywhere).unwrap();
    assert!(line.writes().is_empty() && fake.outcomes().len() == 1, "not delivered before the answer");
    then.run();
    assert_eq!(fake.outcomes().last().map(|o| (o.0.clone(), o.1)), Some((queued.id, SendOutcomeKind::Delivered)));
}

/// A line that holds its delivery until it is let go: one terminal slow to take a text.
struct HeldLine {
    entered: std::sync::Barrier,
    release: std::sync::Barrier,
}

impl Line for HeldLine {
    fn view(&self) -> GateView {
        GateView { bracketed_paste: true, draft: false, submit: None, cleared: None }
    }
    fn deliver(
        &self,
        _: &[Vec<u8>],
        _: crate::terminal::AfterOutput,
        _: &mut dyn FnMut(&GateView) -> bool,
    ) -> Result<(), Busy> {
        self.entered.wait();
        self.release.wait();
        Ok(())
    }
    fn draft_changed(&self) -> Arc<tokio::sync::Notify> {
        Arc::default()
    }
    fn answering(&self, _: bool) {}
}

/// A delivery waiting on one terminal holds up no other tab: its count, another tab's report and send go on.
#[test]
fn a_delivery_in_progress_holds_up_no_other_tab() {
    let (fake, gate) = rig();
    let gate = Arc::new(gate);
    let held = Arc::new(HeldLine { entered: std::sync::Barrier::new(2), release: std::sync::Barrier::new(2) });
    let a = AgentLine { project: ProjectId("p1".into()), run: 1, refuses: vec![], line: held.clone() };
    fake.agents.lock().unwrap().insert(T, a);
    let other = TerminalId(8);
    let other_line = fake.agent_at(other, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    gate.send(by_plugin("a", "held"), &anywhere).unwrap();
    let g2 = gate.clone();
    let delivering = std::thread::spawn(move || g2.report(T, 1, adapter(S::Waiting)));
    held.entered.wait();
    // The delivery to T is in progress, holding T's lock; the rest goes on, within 5 s or not at all.
    let (tx, rx) = std::sync::mpsc::channel();
    let g3 = gate.clone();
    std::thread::spawn(move || {
        let count = g3.queued(T);
        g3.report(other, 1, adapter(S::Waiting));
        let mut s = by_plugin("a", "free");
        s.terminal = other;
        g3.send(s, &anywhere).unwrap();
        let _ = tx.send(count);
    });
    let count = rx.recv_timeout(Duration::from_secs(5));
    held.release.wait();
    assert_eq!(count, Ok(1), "the count, another tab's report and send waited for T's delivery");
    assert_eq!(other_line.writes(), vec![paste("free")]);
    delivering.join().unwrap();
    assert_eq!(gate.queued(T), 0);
}

// ---- the draft ------------------------------------------------------------------------------------------------------

fn draft_after(chunks: &[&[u8]]) -> Option<bool> {
    let mut keys = Keys::default();
    let mut draft = None;
    for c in chunks {
        if let Some(d) = keys.feed(c) {
            draft = Some(d);
        }
    }
    draft
}

/// Enter submits, and so does a paste with a newline.
#[test]
fn enter_and_a_paste_with_a_newline_submit() {
    let mut k = Keys::default();
    k.feed(b"abc");
    assert!(!k.submitted(), "text alone");
    k.feed(b"abc\r");
    assert!(k.submitted(), "text, then Enter on it");
    k.feed(b"\r");
    assert!(k.submitted(), "Enter on an empty line");
    k.feed(b"\x1b[200~one\ntwo\x1b[201~");
    assert!(k.submitted(), "a paste with a newline");
    k.feed(b"\x1b[200~one\x1b[201~");
    assert!(!k.submitted(), "a paste without one");
    k.feed(b"\x03\x1b[A\n");
    assert!(!k.submitted(), "Ctrl-C, an arrow, a line feed");
    k.feed(b"\x1b[12;40R");
    assert!(!k.submitted(), "a reply ending in R");
}
/// The person's own submit makes the gate wait: 3 s when no turn of theirs begins (an Enter on an empty prompt), and
/// once one begins, until it ends. The tab says what holds the text.
#[test]
fn the_person_s_submit_makes_the_gate_wait() {
    use crate::agents::Submit;
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    *line.submit.lock().unwrap() = Some(Submit { at: fake.now() });
    gate.send(by_plugin("a", "one"), &anywhere).unwrap();
    assert!(line.writes().is_empty(), "the person's turn has begun");
    assert_eq!(gate.held(T), Some(AgentNote::WaitingForTurn));
    fake.later(PERSON_TURN - Duration::from_millis(1));
    gate.try_deliver(T);
    assert!(line.writes().is_empty(), "still within the person's turn");
    fake.later(Duration::from_millis(1));
    gate.try_deliver(T);
    assert_eq!(line.writes().len(), 1, "no turn began in 3 s (an Enter on an empty prompt): as it was");
    assert_eq!(gate.held(T), None);

    gate.report(T, 1, adapter(S::Busy));
    gate.report(T, 1, adapter(S::Waiting));
    fake.later(Duration::from_millis(1));
    *line.submit.lock().unwrap() = Some(Submit { at: fake.now() });
    fake.later(Duration::from_millis(1));
    gate.report(T, 1, adapter(S::Busy));
    gate.send(by_plugin("a", "two"), &anywhere).unwrap();
    fake.later(Duration::from_secs(60));
    gate.try_deliver(T);
    assert_eq!(line.writes().len(), 1);
    gate.report(T, 1, adapter(S::Waiting));
    assert_eq!(line.writes().len(), 2, "the person's turn ended");
}

/// A report of a turn before the person's submit never ends their turn: the turn they submitted during ends after
/// it (its Stop), and the CLI starts theirs; the text waits for that one's end.
#[test]
fn an_earlier_turn_s_end_never_ends_the_person_s_turn() {
    use crate::agents::Submit;
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    gate.report(T, 1, adapter(S::Busy));
    fake.later(Duration::from_millis(5));
    *line.submit.lock().unwrap() = Some(Submit { at: fake.now() });
    gate.send(by_plugin("a", "one"), &anywhere).unwrap();
    fake.later(Duration::from_millis(5));
    gate.report(T, 1, adapter(S::Waiting));
    assert!(line.writes().is_empty(), "the earlier turn's end");
    assert_eq!(gate.held(T), Some(AgentNote::WaitingForTurn));
    fake.later(Duration::from_millis(100));
    gate.report(T, 1, adapter(S::Busy));
    fake.later(PERSON_TURN * 2);
    gate.try_deliver(T);
    assert!(line.writes().is_empty(), "the person's turn runs");
    gate.report(T, 1, adapter(S::Waiting));
    assert_eq!(line.writes().len(), 1, "after the person's turn");
}

/// A busy in the middle of a turn (a tool's hook) after the person typed ahead is the same turn, not theirs: its end
/// leaves the text waiting for the turn their Enter starts.
#[test]
fn a_mid_turn_busy_is_no_turn_of_the_person_s() {
    use crate::agents::Submit;
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    gate.report(T, 1, adapter(S::Busy));
    fake.later(Duration::from_millis(5));
    *line.submit.lock().unwrap() = Some(Submit { at: fake.now() });
    fake.later(Duration::from_millis(5));
    gate.report(T, 1, adapter(S::Busy));
    gate.send(by_plugin("a", "one"), &anywhere).unwrap();
    fake.later(Duration::from_millis(5));
    gate.report(T, 1, adapter(S::Waiting));
    assert!(line.writes().is_empty(), "the running turn's end");
    fake.later(Duration::from_millis(100));
    gate.report(T, 1, adapter(S::Busy));
    gate.report(T, 1, adapter(S::Waiting));
    assert_eq!(line.writes().len(), 1, "after the person's turn");
}

/// Reports count from when their hooks arrived: a replay that drains after the submit, of hooks that came before it,
/// is an earlier turn's.
#[test]
fn a_replayed_turn_counts_from_its_hooks_arrival() {
    use crate::agents::Submit;
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    let came = fake.now();
    fake.later(Duration::from_millis(5));
    *line.submit.lock().unwrap() = Some(Submit { at: fake.now() });
    gate.report(T, 1, core(S::Unknown));
    gate.send(by_plugin("a", "one"), &anywhere).unwrap();
    fake.later(Duration::from_millis(500));
    gate.report_at(T, 1, adapter(S::Busy), Some(came));
    gate.report_at(T, 1, adapter(S::Waiting), Some(came + Duration::from_millis(1)));
    assert!(line.writes().is_empty(), "a turn before the submit");
    fake.later(PERSON_TURN);
    gate.try_deliver(T);
    assert_eq!(line.writes().len(), 1, "no turn of the person's began in 3 s");
}

/// A submit that starts no turn (a command the CLI runs itself, a pasted newline it only inserts) holds the gate for
/// 3 s from the agent's next waiting, if one comes, then no longer.
#[test]
fn a_submit_that_starts_no_turn_holds_3_s_after_the_next_waiting() {
    use crate::agents::Submit;
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Waiting));
    *line.submit.lock().unwrap() = Some(Submit { at: fake.now() });
    gate.send(by_plugin("a", "one"), &anywhere).unwrap();
    fake.later(Duration::from_secs(2));
    gate.report(T, 1, adapter(S::Waiting));
    fake.later(PERSON_TURN - Duration::from_millis(1));
    gate.try_deliver(T);
    assert!(line.writes().is_empty(), "within 3 s of the waiting");
    fake.later(Duration::from_millis(1));
    gate.try_deliver(T);
    assert_eq!(line.writes().len(), 1);
}

/// The line hears whether the agent needs the person, from the status the gate acts on, adapter's or core's; a report
/// of an earlier run tells it nothing.
#[test]
fn the_line_hears_when_the_agent_needs_you() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    gate.report(T, 1, adapter(S::NeedsYou));
    gate.report(T, 1, adapter(S::Waiting));
    gate.report(T, 1, core(S::NeedsYou));
    fake.set_run(T, 2);
    gate.report(T, 2, adapter(S::Busy));
    gate.report(T, 1, adapter(S::NeedsYou));
    assert_eq!(*line.answering.lock().unwrap(), [false, true, false, true, false]);
}

/// An adapter restarting while the agent needs the person (core's unknown, then the kept needsYou) leaves the answer
/// as it was: no second one opens, so keys typed ahead after it still make a draft.
#[test]
fn a_restart_while_the_agent_needs_you_keeps_the_answer() {
    let (fake, gate) = rig();
    let line = fake.agent_at(T, "p1", &[]);
    gate.report(T, 1, adapter(S::Busy));
    gate.report(T, 1, adapter(S::NeedsYou));
    gate.report(T, 1, core(S::Unknown));
    gate.report(T, 1, adapter(S::NeedsYou));
    assert_eq!(*line.answering.lock().unwrap(), [false, true, true]);
}

/// A terminal's replies change nothing: focus, mouse reports, the cursor's position, device attributes, OSC and DCS
/// answers, a reply cut across two inputs too.
#[test]
fn reports_never_set_the_draft() {
    let replies: [&[u8]; 11] = [
        b"\x1b[I",
        b"\x1b[O",
        b"\x1b[M !!",
        b"\x1b[<0;12;5M",
        b"\x1b[<0;12;5m",
        b"\x1b[12;40R",
        b"\x1b[?1;2c",
        b"\x1b[>0;276;0c",
        b"\x1b]11;rgb:1111/2222/3333\x07",
        b"\x1b]10;rgb:0/0/0\x1b\\",
        b"\x1bP1$r0m\x1b\\",
    ];
    for r in replies {
        assert_eq!(draft_after(&[r]), None, "{:?}", String::from_utf8_lossy(r));
    }
    assert_eq!(draft_after(&[b"\x1b[12;", b"40R"]), None, "a position cut in two");
    assert_eq!(draft_after(&[b"\x1b]11;rgb:1/", b"2/3\x07"]), None, "an OSC cut in two");
    assert_eq!(draft_after(&[b"\x1b[<0;1", b"2;5M\x1b[I"]), None);
    // After a reply, keys count again.
    assert_eq!(draft_after(&[b"\x1b[I", b"a"]), Some(true));
}

/// Text and a paste set the draft; Enter and Ctrl-C clear it; a key that inserts nothing (Esc, an arrow, a function
/// key, backspace, Alt with a key) leaves it as it was, and so does Ctrl-U, which a CLI takes as "delete to the start of
/// the cursor's line" (text may be left).
#[test]
fn only_text_and_paste_set_the_draft() {
    assert_eq!(draft_after(&[b"abc"]), Some(true));
    assert_eq!(draft_after(&["é漢".as_bytes()]), Some(true), "text beyond ASCII");
    assert_eq!(draft_after(&[b"abc\r"]), Some(false));
    assert_eq!(draft_after(&[b"abc", b"\x03"]), Some(false), "Ctrl-C");
    assert_eq!(draft_after(&[b"abc\x15"]), Some(true), "Ctrl-U may leave text");
    assert_eq!(draft_after(&[b"\r", b"x"]), Some(true));
    assert_eq!(draft_after(&[b"x\r\x1b[I"]), Some(false), "a reply after Enter leaves it clear");
    assert_eq!(draft_after(&[b"\x1b[200~pasted\x1b[201~"]), Some(true), "the person's own paste");
    assert_eq!(draft_after(&[b"\x1b[200~\x1b[201~"]), Some(true), "an empty paste is still a paste");
    assert_eq!(draft_after(&[b"\x1b[200~one\rtwo\x03", b"\x1b[201~"]), Some(true), "a paste's own CR is no Enter");
    assert_eq!(draft_after(&[b"\x1b[200~x\x1b[201~\r"]), Some(false), "Enter after the paste");
    for (key, what) in [
        (&b"\x1b"[..], "Esc"),
        (b"\x1b[A", "an arrow"),
        (b"\x1bOP", "F1"),
        (b"\x1b[15~", "F5"),
        (b"\x1b[1;5C", "Ctrl-Right"),
        (b"\x1bb", "Alt-B"),
        (b"\x7f", "backspace"),
        (b"\x15", "Ctrl-U"),
        (b"\x01", "Ctrl-A"),
        (b"\t", "Tab"),
    ] {
        assert_eq!(draft_after(&[key]), None, "{what} alone changes nothing");
        assert_eq!(draft_after(&[b"abc", key]), Some(true), "{what} after text leaves it set");
        assert_eq!(draft_after(&[b"abc\r", key]), Some(false), "{what} after Enter leaves it clear");
    }
}
