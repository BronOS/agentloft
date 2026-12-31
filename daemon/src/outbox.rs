//! A connection's one outgoing queue (foundations §6, "Each connection's outgoing queue is capped"). Every frame
//! the daemon sends after `welcome` goes through it: responses, events and terminal frames. One writer task
//! ([`Outbox::drain`]) moves it into the socket.
//!
//! The rules, in bytes queued (counted until the socket took the frame):
//! - a binary (terminal) frame is admitted while the queue stays within the cap; past it the sender gets
//!   [`SendError::Full`] and the frame is not queued (the viewer is resynced from a snapshot later). A single frame
//!   larger than the cap is admitted only into an empty queue, alone, so an oversized snapshot can still be sent;
//! - text (responses and events) has headroom above the cap; past it the connection is closed with 1008 `outbox
//!   full` rather than a response or event being dropped silently;
//! - when the socket makes no progress on a frame for the stall time, the connection is closed.
//!
//! Events leave only through [`Outbox::send_event`], which looks up this connection's live grant, checks the grant
//! rule and projects the event for that grant at the moment of sending: the one sink every event passes, so no
//! emitter can forget the check.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{Capability, ServerMessage, Target};
use futures_util::{Sink, SinkExt};
use tokio::sync::{Notify, watch};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use serde_json::Value;

use crate::access::{Grant, Identity, Lookup, Visible, allows};

const MIB: usize = 1024 * 1024;

/// The longest the writer tries to hand the socket a close frame: a client that reads gets the reason, one that does
/// not is not waited on.
const CLOSE_FLUSH: Duration = Duration::from_secs(5);

/// The outbox's limits. [`Limits::default`] is the daemon's; tests shrink them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Binary frames are admitted while the queue stays within this many bytes.
    pub cap: usize,
    /// Text may queue this many bytes beyond the cap before the connection is closed.
    pub headroom: usize,
    /// No progress on one frame for this long closes the connection.
    pub stall: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { cap: 8 * MIB, headroom: MIB, stall: Duration::from_secs(30) }
    }
}

impl Limits {
    /// A lagging viewer waits until the queue is below this before it is sent a fresh snapshot: 1 MiB, or less
    /// when the cap is small (a test's), so the snapshot has room.
    pub fn resume_below(&self) -> usize {
        MIB.min(self.cap / 8).max(1)
    }
}

/// Why a frame was not queued.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendError {
    /// A binary frame past the cap. The connection stays open.
    Full,
    /// The connection is closing or closed.
    Closed,
}

/// How the writer ended, for the connection's log line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ended {
    /// The outbox was closed and the close frame was sent (or the socket refused it).
    Closed { code: u16, reason: String },
    /// The socket made no progress on one frame for the stall time.
    Stalled,
    /// The socket failed.
    SocketError(String),
}

/// One connection's outgoing queue. Cloning shares it.
#[derive(Clone)]
pub struct Outbox {
    inner: Arc<Inner>,
}

struct Inner {
    identity: Identity,
    lookup: Arc<dyn Lookup>,
    limits: Limits,
    /// Its connection came from elsewhere, not from this computer.
    elsewhere: AtomicBool,
    /// Signed in by a ticket of the desktop app on this computer.
    by_ticket: AtomicBool,
    queue: Mutex<Queue>,
    /// Wakes the writer when a frame or a close is queued.
    wake: Notify,
    /// Bytes queued and whether the outbox is closed, for waiters.
    level: watch::Sender<Level>,
}

#[derive(Default)]
struct Queue {
    frames: VecDeque<Message>,
    /// Bytes of text and binary frames queued or being written.
    text: usize,
    binary: usize,
    /// The last event's sequence number on this connection.
    seq: u32,
    /// For a guest: the last projection sent of each list an event restates (`Visible::restates`), by topic and key.
    restated: HashMap<(&'static str, String), Value>,
    /// Set once by `close`; the writer sends it and ends.
    close: Option<CloseFrame>,
    closed: bool,
    /// Closed by `close`, which cuts short the frame being written.
    cut: bool,
}

impl Queue {
    fn total(&self) -> usize {
        self.text + self.binary
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct Level {
    bytes: usize,
    closed: bool,
    /// Closed by `close` (not `finish`): a frame being written when it came goes no further.
    cut: bool,
}

fn is_text(msg: &Message) -> bool {
    matches!(msg, Message::Text(_))
}

impl Outbox {
    pub fn new(identity: Identity, lookup: Arc<dyn Lookup>, limits: Limits) -> Outbox {
        Outbox {
            inner: Arc::new(Inner {
                identity,
                lookup,
                limits,
                elsewhere: AtomicBool::new(false),
                by_ticket: AtomicBool::new(false),
                queue: Mutex::new(Queue::default()),
                wake: Notify::new(),
                level: watch::Sender::new(Level::default()),
            }),
        }
    }

    /// Marks its connection as one from elsewhere (`front_door::Place`): what works only on this computer is then said
    /// to do so, not sent.
    pub fn from_elsewhere(self) -> Outbox {
        self.inner.elsewhere.store(true, Relaxed);
        self
    }

    pub fn is_elsewhere(&self) -> bool {
        self.inner.elsewhere.load(Relaxed)
    }

    /// Marks its connection as a window of the desktop app here (`router::Caller::is_by_ticket`).
    pub fn signed_in_by_ticket(&self) {
        self.inner.by_ticket.store(true, Relaxed);
    }

    pub fn is_by_ticket(&self) -> bool {
        self.inner.by_ticket.load(Relaxed)
    }

    pub fn limits(&self) -> Limits {
        self.inner.limits
    }

    /// Queues a terminal frame (`agentloft_protocol::frames::encode`). `Full` past the cap: the frame is dropped and
    /// the queue does not grow.
    pub fn send_binary(&self, frame: Vec<u8>) -> Result<(), SendError> {
        let mut q = self.lock();
        if q.closed {
            return Err(SendError::Closed);
        }
        let len = frame.len();
        let fits = q.total() + len <= self.inner.limits.cap;
        let alone = q.total() == 0;
        if !(fits || alone) {
            return Err(SendError::Full);
        }
        q.binary += len;
        q.frames.push_back(Message::binary(frame));
        self.changed(&q);
        drop(q);
        self.inner.wake.notify_one();
        Ok(())
    }

    /// Queues a response or error. Past the text headroom the connection is closed (1008, `outbox full`): a reply is
    /// never dropped while the connection lives on.
    pub(crate) fn send_text(&self, msg: &ServerMessage) -> Result<(), SendError> {
        let text = serde_json::to_string(msg).expect("server messages always serialise");
        self.push_text(text)
    }

    /// Queues a keep-alive ping (empty, so it costs no queue room). A closed outbox ignores it.
    pub(crate) fn send_ping(&self) {
        let mut q = self.lock();
        if q.closed {
            return;
        }
        q.frames.push_back(Message::Ping(Default::default()));
        drop(q);
        self.inner.wake.notify_one();
    }

    /// Who this connection is.
    pub fn identity(&self) -> &Identity {
        &self.inner.identity
    }

    /// The last event `seq` queued on this connection (0 before the first). `state.sync` reads it under the emit
    /// mutex, so the snapshot and the events after it never overlap.
    pub fn seq(&self) -> u32 {
        self.lock().seq
    }

    /// Whether this connection's live grant allows `capability` on `target` now, as `send_event` asks it: no grant,
    /// a target that does not resolve, or the rule's no all answer `false`. A viewer asks it after its attach and
    /// before each frame to a guest.
    pub fn may(&self, capability: Capability, target: &Target) -> bool {
        self.inner.lookup.grant(&self.inner.identity).is_some_and(|grant| self.allowed(&grant, capability, target))
    }

    fn allowed(&self, grant: &Grant, capability: Capability, target: &Target) -> bool {
        self.inner.lookup.resolve(target).is_some_and(|resolved| allows(grant, capability, &resolved))
    }

    /// Records a list the caller already holds from a snapshot taken at event `seq` `at`, as if its event had been
    /// sent, so an unchanged restatement after `state.sync` is not sent either. Kept only while no event has gone out
    /// since that snapshot: a later one already carries a newer list.
    pub fn seed<E: Visible>(&self, at: u32, data: &E::Data) {
        let Some(grant @ Grant::Guest { .. }) = self.inner.lookup.grant(&self.inner.identity) else {
            return;
        };
        let Some(data) = E::view(&grant, data) else {
            return;
        };
        let Some(key) = E::restates(&data) else {
            return;
        };
        let data = serde_json::to_value(&data).expect("event data always serialises");
        let mut q = self.lock();
        if q.seq == at {
            if let Some(items) = E::lists() {
                remember_items(&mut q, items, &data);
            }
            q.restated.insert((E::TOPIC, key), data);
        }
    }

    /// Sends event `E` if this connection may see it, projected for its grant, assigning the next `seq`. Returns
    /// whether it was queued: `false` when there is no grant (an ended guest), the grant rule or the projection
    /// withholds it (an unknown target included), or the connection is closing. Choosing which connections to offer
    /// an event to (a terminal's viewers) is the caller's; whether and what may go out is decided here, before the
    /// queue lock is taken.
    pub fn send_event<E: Visible>(&self, data: &E::Data) -> bool {
        let Some(grant) = self.inner.lookup.grant(&self.inner.identity) else {
            return false;
        };
        if !self.allowed(&grant, E::CAPABILITY, &E::target(data)) {
            return false;
        }
        let Some(data) = E::view(&grant, data) else {
            return false;
        };
        let guest = matches!(grant, Grant::Guest { .. });
        let key = guest.then(|| E::restates(&data)).flatten();
        let amends = guest.then(|| E::amends(&data)).flatten();
        let data = serde_json::to_value(&data).expect("event data always serialises");
        // The seq is taken under the same lock as the push, so events keep their numbers in queue order.
        let mut q = self.lock();
        if q.closed {
            return false;
        }
        let same = key.is_some_and(|key| {
            let key = (E::TOPIC, key);
            let same = q.restated.get(&key) == Some(&data);
            q.restated.insert(key, data.clone());
            same
        });
        if guest && let Some(items) = E::lists() {
            remember_items(&mut q, items, &data);
        }
        if let Some(list) = amends.and_then(|key| q.restated.get_mut(&key))
            && let Some(item) =
                list["tabs"].as_array_mut().and_then(|tabs| tabs.iter_mut().find(|t| t["terminal"] == data["terminal"]))
        {
            *item = data.clone();
        }
        if same {
            return false;
        }
        let seq = q.seq.wrapping_add(1);
        let msg = ServerMessage::Event { topic: E::TOPIC.to_string(), seq, data };
        let text = serde_json::to_string(&msg).expect("server messages always serialise");
        if self.admit_text(&mut q, text) {
            q.seq = seq;
            true
        } else {
            false
        }
    }

    fn push_text(&self, text: String) -> Result<(), SendError> {
        let mut q = self.lock();
        if q.closed {
            return Err(SendError::Closed);
        }
        if self.admit_text(&mut q, text) { Ok(()) } else { Err(SendError::Closed) }
    }

    /// Queues text under the lock, or closes the connection when it does not fit.
    fn admit_text(&self, q: &mut Queue, text: String) -> bool {
        let limits = self.inner.limits;
        // Binary counts at most up to the cap, so an oversized snapshot alone in the queue does not use the
        // text's headroom.
        let used = q.text + q.binary.min(limits.cap);
        if used + text.len() > limits.cap + limits.headroom {
            eprintln!("outbox full: closing the connection ({} bytes queued)", q.total());
            self.close_locked(q, CloseCode::Policy, "outbox full");
            return false;
        }
        q.text += text.len();
        q.frames.push_back(Message::text(text));
        self.changed(q);
        self.inner.wake.notify_one();
        true
    }

    /// Closes the connection: queued frames are dropped, the writer sends a close frame and ends. Later sends answer
    /// `Closed`. A second close keeps the first one's code and reason.
    pub fn close(&self, code: CloseCode, reason: &str) {
        let mut q = self.lock();
        self.close_locked(&mut q, code, reason);
    }

    /// Closes the outbox after what is queued: nothing more is admitted, the queued frames are written, then the close
    /// frame. For an orderly end (the daemon exiting), where a viewer should still get its last events.
    pub fn finish(&self, code: CloseCode, reason: &str) {
        let mut q = self.lock();
        if q.closed {
            return;
        }
        q.closed = true;
        q.close = Some(CloseFrame { code, reason: reason.into() });
        self.changed(&q);
        drop(q);
        self.inner.wake.notify_one();
    }

    fn close_locked(&self, q: &mut Queue, code: CloseCode, reason: &str) {
        if q.closed {
            return;
        }
        q.closed = true;
        q.cut = true;
        for msg in q.frames.drain(..) {
            if is_text(&msg) {
                q.text -= msg.len();
            } else {
                q.binary -= msg.len();
            }
        }
        q.close = Some(CloseFrame { code, reason: reason.into() });
        self.changed(q);
        self.inner.wake.notify_one();
    }

    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }

    /// Bytes queued or being written.
    pub fn queued_bytes(&self) -> usize {
        self.lock().total()
    }

    /// Binary bytes queued or being written, and how many binary frames wait in the queue (tests check the cap).
    #[cfg(test)]
    pub(crate) fn queued_binary(&self) -> (usize, usize) {
        let q = self.lock();
        (q.binary, q.frames.iter().filter(|m| !is_text(m)).count())
    }

    /// Resolves once the queue holds fewer than `bytes` (`true`) or the outbox is closed (`false`). Bounded by the
    /// stall rule: a socket that stops taking frames closes the outbox, which ends the wait.
    pub async fn wait_below(&self, bytes: usize) -> bool {
        let mut rx = self.inner.level.subscribe();
        match rx.wait_for(|l| l.closed || l.bytes < bytes).await {
            Ok(level) => !level.closed,
            Err(_) => false,
        }
    }

    /// Resolves once the outbox is closed.
    pub async fn closed(&self) {
        let mut rx = self.inner.level.subscribe();
        let _ = rx.wait_for(|l| l.closed).await;
    }

    /// The writer: moves frames into `sink` until the outbox is closed or the socket fails or stalls. Run it as the
    /// connection's one writer task.
    pub async fn drain<Si>(&self, mut sink: Si) -> Ended
    where
        Si: Sink<Message> + Unpin,
        Si::Error: std::fmt::Display,
    {
        let stall = self.inner.limits.stall;
        loop {
            let next = {
                let mut q = self.lock();
                // Queued frames first: `close` empties the queue, `finish` keeps it for the close to follow.
                match q.frames.pop_front() {
                    Some(msg) => Ok(Some(msg)),
                    None => q.close.take().map_or(Ok(None), Err),
                }
            };
            match next {
                Ok(Some(msg)) => {
                    let (len, text) = (msg.len(), is_text(&msg));
                    // A `close` (a revoke) that comes while this frame is written stops the wait for it: the close
                    // frame goes next, not after a slow socket took the frame or stalled.
                    let mut level = self.inner.level.subscribe();
                    let sent = tokio::select! {
                        biased;
                        sent = tokio::time::timeout(stall, sink.send(msg)) => Some(sent),
                        _ = level.wait_for(|l| l.cut) => None,
                    };
                    {
                        let mut q = self.lock();
                        if text {
                            q.text -= len;
                        } else {
                            q.binary -= len;
                        }
                        self.changed(&q);
                    }
                    let Some(sent) = sent else {
                        let close = self.lock().close.take();
                        let ended = close.as_ref().map_or(Ended::Closed { code: 1000, reason: String::new() }, |c| {
                            Ended::Closed { code: c.code.into(), reason: c.reason.to_string() }
                        });
                        Self::send_close(&mut sink, close, stall).await;
                        return ended;
                    };
                    match sent {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => {
                            self.close(CloseCode::Error, "socket error");
                            return Ended::SocketError(e.to_string());
                        }
                        Err(_) => {
                            eprintln!("outbox stalled: no progress for {stall:?}; closing the connection");
                            self.close(CloseCode::Policy, "stalled");
                            // A client that reads again soon still learns why.
                            let frame = self.lock().close.take();
                            Self::send_close(&mut sink, frame, stall).await;
                            return Ended::Stalled;
                        }
                    }
                }
                Ok(None) => self.inner.wake.notified().await,
                Err(close) => {
                    let ended = Ended::Closed { code: close.code.into(), reason: close.reason.to_string() };
                    Self::send_close(&mut sink, Some(close), stall).await;
                    return ended;
                }
            }
        }
    }

    /// Sends the close frame and flushes it. Best effort and bounded: a socket that cannot take it is dropped anyway.
    async fn send_close<Si>(sink: &mut Si, close: Option<CloseFrame>, stall: Duration)
    where
        Si: Sink<Message> + Unpin,
    {
        let wait = stall.min(CLOSE_FLUSH);
        if let Some(close) = close {
            let _ = tokio::time::timeout(wait, sink.send(Message::Close(Some(close)))).await;
        }
        let _ = tokio::time::timeout(wait, sink.close()).await;
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Queue> {
        self.inner.queue.lock().expect("outbox lock")
    }

    fn changed(&self, q: &Queue) {
        self.inner.level.send_replace(Level { bytes: q.total(), closed: q.closed, cut: q.cut });
    }

    /// The text frames queued and not yet written, for tests.
    #[cfg(test)]
    pub(crate) fn queued_text(&self) -> Vec<String> {
        self.lock()
            .frames
            .iter()
            .filter_map(|m| match m {
                Message::Text(t) => Some(t.as_str().to_string()),
                _ => None,
            })
            .collect()
    }
}

/// A guest's memory of the items a list restates (`topic`'s, by terminal) becomes the list's `tabs`: the others go.
fn remember_items(q: &mut Queue, topic: &'static str, list: &Value) {
    q.restated.retain(|(t, _), _| *t != topic);
    for tab in list["tabs"].as_array().into_iter().flatten() {
        q.restated.insert((topic, tab["terminal"].to_string()), tab.clone());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::{Grant, Resolve, Resolved, Scope};
    use agentloft_protocol::{DeviceId, GuestId, ProjectId, Target, TerminalId, TerminalSize, TerminalSizeData};
    use futures_util::sink;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Terminal 1 is in project p1; nothing else exists. The owner is `local`; guest `g1` watches p1, `g2` p2.
    struct OneTerminal;
    impl Lookup for OneTerminal {
        fn grant(&self, who: &Identity) -> Option<Grant> {
            match who {
                Identity::Owner { device } if device.0 == DeviceId::LOCAL => Some(Grant::Owner { trusted: true }),
                Identity::Guest { id } if id.0 == "g1" => Some(Grant::Guest {
                    project: ProjectId("p1".into()),
                    scope: Scope::All,
                    plugins: Default::default(),
                    views: Default::default(),
                }),
                Identity::Guest { id } if id.0 == "g2" => Some(Grant::Guest {
                    project: ProjectId("p2".into()),
                    scope: Scope::All,
                    plugins: Default::default(),
                    views: Default::default(),
                }),
                _ => None,
            }
        }
    }
    impl Resolve for OneTerminal {
        fn resolve(&self, target: &Target) -> Option<Resolved> {
            match target {
                Target::Terminal(TerminalId(1)) => Some(Resolved::Terminal {
                    id: TerminalId(1),
                    project: ProjectId("p1".into()),
                    opener: Identity::LocalShell,
                    place: crate::access::Place::Main,
                    private: false,
                }),
                Target::None => Some(Resolved::None),
                _ => None,
            }
        }
    }

    /// A guest watching only tab 1 of p1 is not told that the owner opened or closed another tab: the list it would
    /// be sent is the one it has. A change to its own tab is sent; the owner gets every list.
    #[test]
    fn a_guest_gets_no_list_that_did_not_change_for_it() {
        use agentloft_protocol::{LayoutChanged, LayoutChangedData, TabInfo, TabKind, TabState};
        struct OnlyOne;
        impl Lookup for OnlyOne {
            fn grant(&self, who: &Identity) -> Option<Grant> {
                Some(match who {
                    Identity::Guest { .. } => Grant::Guest {
                        project: ProjectId("p1".into()),
                        scope: Scope::Only([TerminalId(1)].into()),
                        plugins: Default::default(),
                        views: Default::default(),
                    },
                    _ => Grant::Owner { trusted: true },
                })
            }
        }
        impl Resolve for OnlyOne {
            fn resolve(&self, target: &Target) -> Option<Resolved> {
                match target {
                    Target::Project(p) => Some(Resolved::Project(p.clone())),
                    Target::Terminal(TerminalId(1)) => Some(Resolved::Terminal {
                        id: TerminalId(1),
                        project: ProjectId("p1".into()),
                        opener: Identity::LocalShell,
                        place: crate::access::Place::Main,
                        private: false,
                    }),
                    _ => None,
                }
            }
        }
        let tab = |id: u32, title: &str| TabInfo {
            terminal: TerminalId(id),
            project: ProjectId("p1".into()),
            title: title.into(),
            kind: TabKind::Shell,
            argv: None,
            run: 1,
            state: TabState::Running,
            frame: None,
            agent: None,
            file: None,
            install: None,
            sign_in: false,
            guest_title: title.into(),
        };
        let list = |tabs: Vec<TabInfo>| {
            let ids: Vec<TerminalId> = tabs.iter().map(|t| t.terminal).collect();
            let layout = crate::layout::flat(&ids);
            LayoutChangedData { project: ProjectId("p1".into()), rev: tabs.len() as u32, layout, tabs }
        };
        let guest = Outbox::new(guest("g1"), Arc::new(OnlyOne), Limits::default());
        let owner = Outbox::new(Identity::Owner { device: DeviceId::local() }, Arc::new(OnlyOne), Limits::default());
        let lists = [
            list(vec![tab(1, "a")]),
            list(vec![tab(1, "a"), tab(2, "b")]),
            list(vec![tab(1, "a")]),
            list(vec![tab(1, "renamed")]),
        ];
        let to_guest: Vec<bool> = lists.iter().map(|l| guest.send_event::<LayoutChanged>(l)).collect();
        assert_eq!(to_guest, [true, false, false, true], "only the first list and its own tab's rename");
        assert!(lists.iter().all(|l| owner.send_event::<LayoutChanged>(l)), "the owner sees every change");
        assert_eq!(guest.seq(), 2, "a skipped list takes no seq");

        // A list the guest already has from `state.sync` is not sent again; one seeded after a later event is not
        // kept, since that event carried a newer list.
        let synced = Outbox::new(Identity::Guest { id: GuestId("g2".into()) }, Arc::new(OnlyOne), Limits::default());
        synced.seed::<LayoutChanged>(0, &lists[0]);
        assert!(!synced.send_event::<LayoutChanged>(&lists[1]), "unchanged since the snapshot");
        assert!(synced.send_event::<LayoutChanged>(&lists[3]), "its own tab renamed");
        synced.seed::<LayoutChanged>(0, &lists[0]);
        assert!(!synced.send_event::<LayoutChanged>(&lists[3]), "a stale seed does not replace the newer list");
        assert!(synced.send_event::<LayoutChanged>(&lists[0]), "the name back is a change");

        // A list sets the guest's memory of each tab it holds and drops the others, so a tab no longer listed is
        // forgotten: the memory holds the tabs of the last list, not every tab the connection ever saw.
        use agentloft_protocol::{Event, TerminalChanged};
        let memory = |o: &Outbox| {
            let q = o.lock();
            let mut keys: Vec<String> = q
                .restated
                .keys()
                .filter(|(topic, _)| *topic == TerminalChanged::TOPIC)
                .map(|(_, k)| k.clone())
                .collect();
            keys.sort();
            keys
        };
        assert!(guest.send_event::<TerminalChanged>(&tab(1, "again")));
        assert_eq!(memory(&guest), ["1"]);
        let none = LayoutChangedData {
            project: ProjectId("p1".into()),
            rev: 9,
            layout: agentloft_protocol::Layout::default(),
            tabs: Vec::new(),
        };
        guest.send_event::<LayoutChanged>(&none);
        assert!(memory(&guest).is_empty(), "a tab no list holds is still remembered: {:?}", memory(&guest));
    }

    /// A socket that takes nothing, ever.
    struct Stuck;
    impl futures_util::Sink<Message> for Stuck {
        type Error = std::io::Error;
        fn poll_ready(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
        fn start_send(self: std::pin::Pin<&mut Self>, _: Message) -> Result<(), Self::Error> {
            Ok(())
        }
        fn poll_flush(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
        fn poll_close(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Pending
        }
    }

    /// A revoke while a frame is being written to a slow socket does not wait behind it: the writer stops waiting at
    /// once, offers the 4403 (for the close's own bounded flush), and ends Closed, before the frame's 30 s stall.
    #[tokio::test(start_paused = true)]
    async fn a_close_cuts_short_the_frame_being_written() {
        let out = outbox(Limits::default());
        let frame = agentloft_protocol::WireError::new(agentloft_protocol::ErrorCode::Failed, "a frame");
        out.send_text(&ServerMessage::Error { id: None, error: frame }).unwrap();
        let writer = tokio::spawn({
            let out = out.clone();
            async move { out.drain(Stuck).await }
        });
        tokio::time::sleep(Duration::from_millis(10)).await;
        let started = tokio::time::Instant::now();
        out.close(CloseCode::from(4403), "access removed");
        let ended = writer.await.unwrap();
        assert!(matches!(&ended, Ended::Closed { code: 4403, .. }), "{ended:?}");
        // Only the close frame's own bounded send and flush, not the frame's 30 s stall first.
        assert!(started.elapsed() <= 2 * CLOSE_FLUSH, "waited {:?}", started.elapsed());
        assert!(started.elapsed() < Limits::default().stall);
    }

    fn small() -> Limits {
        Limits { cap: 1000, headroom: 200, stall: Duration::from_millis(100) }
    }

    fn guest(id: &str) -> Identity {
        Identity::Guest { id: GuestId(id.into()) }
    }

    fn outbox_for(who: Identity, limits: Limits) -> Outbox {
        Outbox::new(who, Arc::new(OneTerminal), limits)
    }

    fn outbox(limits: Limits) -> Outbox {
        outbox_for(Identity::Owner { device: DeviceId::local() }, limits)
    }

    fn response(len: usize) -> ServerMessage {
        // `{"type":"response","id":1,"result":"…"}` is 37 bytes plus the string.
        ServerMessage::Response { id: 1, result: serde_json::Value::String("x".repeat(len.saturating_sub(37))) }
    }

    /// Collects what the writer sent.
    fn recorder() -> (impl Sink<Message, Error = String> + Unpin, Arc<Mutex<Vec<Message>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let sink = sink::unfold((), move |(), msg: Message| {
            let s = s.clone();
            async move {
                s.lock().unwrap().push(msg);
                Ok::<_, String>(())
            }
        });
        (Box::pin(sink), seen)
    }

    #[test]
    fn binary_past_the_cap_is_full_and_the_queue_does_not_grow() {
        let out = outbox(small());
        assert_eq!(out.send_binary(vec![0; 600]), Ok(()));
        assert_eq!(out.send_binary(vec![0; 400]), Ok(()), "exactly at the cap is admitted");
        assert_eq!(out.queued_bytes(), 1000);
        assert_eq!(out.send_binary(vec![0; 1]), Err(SendError::Full));
        assert_eq!(out.send_binary(vec![0; 500]), Err(SendError::Full));
        assert_eq!(out.queued_bytes(), 1000, "a refused frame is not queued");
        assert!(!out.is_closed(), "a full binary queue keeps the connection");
    }

    #[test]
    fn an_oversized_snapshot_goes_alone_into_an_empty_queue() {
        let out = outbox(small());
        assert_eq!(out.send_binary(vec![0; 5000]), Ok(()), "alone into an empty queue");
        assert_eq!(out.send_binary(vec![0; 1]), Err(SendError::Full), "nothing binary joins it");

        let busy = outbox(small());
        busy.send_binary(vec![0; 10]).unwrap();
        assert_eq!(busy.send_binary(vec![0; 5000]), Err(SendError::Full), "not into a queue that holds anything");
    }

    #[test]
    fn text_has_headroom_above_the_cap() {
        let out = outbox(small());
        out.send_binary(vec![0; 1000]).unwrap();
        // Binary is at the cap; a response still fits in the headroom.
        assert_eq!(out.send_text(&response(150)), Ok(()));
        assert!(!out.is_closed());
        // An oversized snapshot alone does not eat the text's room either.
        let big = outbox(small());
        big.send_binary(vec![0; 5000]).unwrap();
        assert_eq!(big.send_text(&response(150)), Ok(()));
    }

    #[tokio::test]
    async fn a_response_that_cannot_be_queued_closes_the_connection() {
        let out = outbox(small());
        out.send_binary(vec![0; 1000]).unwrap();
        out.send_text(&response(150)).unwrap();
        assert_eq!(out.send_text(&response(100)), Err(SendError::Closed), "past the headroom");
        assert!(out.is_closed());
        assert_eq!(out.queued_bytes(), 0, "a closed outbox drops what it held");
        assert_eq!(out.send_binary(vec![0; 1]), Err(SendError::Closed));

        let (sink, seen) = recorder();
        let ended = out.drain(sink).await;
        assert_eq!(ended, Ended::Closed { code: 1008, reason: "outbox full".into() });
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "only the close frame: {seen:?}");
        match &seen[0] {
            Message::Close(Some(frame)) => {
                assert_eq!(u16::from(frame.code), 1008);
                assert_eq!(frame.reason.as_str(), "outbox full");
            }
            other => panic!("expected a close frame, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn no_flush_progress_for_the_stall_time_closes() {
        let out = outbox(small());
        out.send_binary(vec![1; 10]).unwrap();
        // A socket that never takes a frame.
        let stuck = Box::pin(sink::unfold((), |(), _msg: Message| async move {
            std::future::pending::<()>().await;
            Ok::<_, String>(())
        }));
        let started = std::time::Instant::now();
        let ended = tokio::time::timeout(Duration::from_secs(5), out.drain(stuck)).await.expect("the writer ends");
        assert_eq!(ended, Ended::Stalled);
        assert!(started.elapsed() >= Duration::from_millis(100));
        assert!(out.is_closed());
        assert_eq!(out.queued_bytes(), 0);
    }

    /// A socket that takes nothing for longer than the stall time, then reads again: it still gets the close frame.
    #[tokio::test]
    async fn a_stalled_connection_is_sent_its_close_frame() {
        let out = outbox(small());
        out.send_binary(vec![1; 10]).unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = seen.clone();
        let slow_once = Box::pin(sink::unfold(0u32, move |n, msg: Message| {
            let s = s.clone();
            async move {
                if n == 0 {
                    tokio::time::sleep(Duration::from_millis(150)).await; // past the 100 ms stall
                }
                s.lock().unwrap().push(msg);
                Ok::<_, String>(n + 1)
            }
        }));
        let ended = tokio::time::timeout(Duration::from_secs(5), out.drain(slow_once)).await.expect("the writer ends");
        assert_eq!(ended, Ended::Stalled);
        let seen = seen.lock().unwrap();
        let last = seen.last().expect("something sent");
        let Message::Close(Some(close)) = last else { panic!("the last frame is a close: {last:?}") };
        assert_eq!((u16::from(close.code), close.reason.as_str()), (1008, "stalled"));
    }

    #[tokio::test]
    async fn finish_writes_what_is_queued_then_the_close() {
        let out = outbox(small());
        out.send_text(&response(40)).unwrap();
        out.send_binary(vec![7; 3]).unwrap();
        out.finish(CloseCode::Away, "daemon exiting");
        assert_eq!(out.send_text(&response(40)), Err(SendError::Closed), "nothing admitted after");
        let (sink, seen) = recorder();
        let ended = tokio::time::timeout(Duration::from_secs(5), out.drain(sink)).await.unwrap();
        assert_eq!(ended, Ended::Closed { code: 1001, reason: "daemon exiting".into() });
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 3);
        assert!(matches!(seen[0], Message::Text(_)));
        assert!(matches!(seen[1], Message::Binary(_)));
        assert!(matches!(&seen[2], Message::Close(Some(c)) if u16::from(c.code) == 1001));
    }

    #[tokio::test]
    async fn the_writer_sends_in_order_and_releases_bytes() {
        let out = outbox(small());
        out.send_text(&response(40)).unwrap();
        out.send_binary(vec![7; 3]).unwrap();
        out.send_text(&response(50)).unwrap();
        let (sink, seen) = recorder();
        let writer = tokio::spawn({
            let out = out.clone();
            async move { out.drain(sink).await }
        });
        assert!(tokio::time::timeout(Duration::from_secs(5), out.wait_below(1)).await.unwrap(), "drained");
        out.close(CloseCode::Normal, "bye");
        let ended = tokio::time::timeout(Duration::from_secs(5), writer).await.unwrap().unwrap();
        assert_eq!(ended, Ended::Closed { code: 1000, reason: "bye".into() });
        let seen = seen.lock().unwrap();
        assert!(matches!(&seen[0], Message::Text(_)));
        assert_eq!(seen[1], Message::binary(vec![7; 3]));
        assert!(matches!(&seen[2], Message::Text(_)));
        assert!(matches!(&seen[3], Message::Close(_)));
    }

    #[tokio::test]
    async fn wait_below_ends_when_the_outbox_closes() {
        let out = outbox(small());
        out.send_binary(vec![0; 900]).unwrap();
        let waiter = tokio::spawn({
            let out = out.clone();
            async move { out.wait_below(100).await }
        });
        tokio::task::yield_now().await;
        out.close(CloseCode::Normal, "");
        assert!(!tokio::time::timeout(Duration::from_secs(5), waiter).await.unwrap().unwrap());
    }

    fn sized(terminal: u32) -> TerminalSizeData {
        TerminalSizeData { terminal: TerminalId(terminal), cols: 100, rows: 30, owner: None }
    }

    fn texts(out: &Outbox) -> Vec<serde_json::Value> {
        out.lock()
            .frames
            .iter()
            .filter_map(|m| match m {
                Message::Text(t) => Some(serde_json::from_str(t.as_str()).unwrap()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn an_event_to_a_principal_without_the_capability_is_not_sent() {
        let stranger = outbox_for(guest("g2"), small());
        assert!(!stranger.send_event::<TerminalSize>(&sized(1)), "another project's guest");
        assert_eq!(stranger.queued_bytes(), 0);

        let own = outbox_for(guest("g1"), small());
        assert!(own.send_event::<TerminalSize>(&sized(1)), "its own project's guest");

        let ended = outbox_for(guest("g9"), small());
        assert!(!ended.send_event::<TerminalSize>(&sized(1)), "no grant: an ended guest is sent nothing");
        assert_eq!(ended.queued_bytes(), 0);

        let owner = outbox(small());
        assert!(!owner.send_event::<TerminalSize>(&sized(9)), "an unknown terminal is withheld, even from the owner");
        assert_eq!(owner.queued_bytes(), 0);
    }

    #[test]
    fn events_are_numbered_from_one_without_gaps() {
        let out = outbox(small());
        assert!(out.send_event::<TerminalSize>(&sized(1)));
        assert!(!out.send_event::<TerminalSize>(&sized(9)), "withheld");
        let size = TerminalSizeData { terminal: TerminalId(1), cols: 80, rows: 24, owner: None };
        assert!(out.send_event::<TerminalSize>(&size));
        let sent = texts(&out);
        assert_eq!(sent[0]["type"], "event");
        assert_eq!(sent[0]["topic"], "terminal.size");
        assert_eq!(sent[0]["seq"], 1);
        assert_eq!(sent[1]["topic"], "terminal.size");
        assert_eq!(sent[1]["seq"], 2, "a withheld event takes no number");
        assert_eq!(sent[1]["data"], serde_json::json!({"terminal": 1, "cols": 80, "rows": 24, "owner": null}));
    }

    #[test]
    fn the_resume_mark_fits_under_small_caps() {
        assert_eq!(Limits::default().resume_below(), MIB);
        assert_eq!(small().resume_below(), 125);
    }

    /// Many senders and one writer: every byte admitted is released, nothing is counted twice.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_senders_balance_the_count() {
        let out = outbox(Limits { cap: 64 * 1024, headroom: 64 * 1024, stall: Duration::from_secs(5) });
        let sent = Arc::new(AtomicUsize::new(0));
        let (sink, seen) = recorder();
        let writer = tokio::spawn({
            let out = out.clone();
            async move { out.drain(sink).await }
        });
        let mut tasks = Vec::new();
        for i in 0..4u8 {
            let (out, sent) = (out.clone(), sent.clone());
            tasks.push(tokio::spawn(async move {
                for _ in 0..500 {
                    if out.send_binary(vec![i; 100]).is_ok() {
                        sent.fetch_add(1, Ordering::Relaxed);
                    }
                    tokio::task::yield_now().await;
                }
            }));
        }
        for t in tasks {
            t.await.unwrap();
        }
        assert!(tokio::time::timeout(Duration::from_secs(5), out.wait_below(1)).await.unwrap());
        out.close(CloseCode::Normal, "");
        tokio::time::timeout(Duration::from_secs(5), writer).await.unwrap().unwrap();
        let binary = seen.lock().unwrap().iter().filter(|m| matches!(m, Message::Binary(_))).count();
        assert_eq!(binary, sent.load(Ordering::Relaxed));
    }

    /// `frame.event` of terminal 2 (opened by agent 1's terminal) and of terminal 1 (agent 1's own): agent 1 gets both,
    /// the owner both; agent 3 of the same project, an agent of another project and a guest of the project none.
    #[test]
    fn a_frame_event_reaches_only_its_agent() {
        use agentloft_protocol::{FrameEvent, FrameEventData, FrameWhat};
        struct Frames;
        impl Lookup for Frames {
            fn grant(&self, who: &Identity) -> Option<Grant> {
                let p1 = ProjectId("p1".into());
                Some(match who {
                    Identity::Agent { terminal } if terminal.0 == 9 => {
                        Grant::agent(*terminal, ProjectId("p2".into()), false, &Identity::LocalShell)
                    }
                    Identity::Agent { terminal } => Grant::agent(*terminal, p1, false, &Identity::LocalShell),
                    Identity::Guest { .. } => Grant::Guest {
                        project: p1,
                        scope: Scope::All,
                        plugins: Default::default(),
                        views: Default::default(),
                    },
                    Identity::Owner { .. }
                    | Identity::LocalShell
                    | Identity::Plugin { .. }
                    | Identity::PluginChild { .. } => Grant::Owner { trusted: true },
                })
            }
        }
        impl Resolve for Frames {
            fn resolve(&self, target: &Target) -> Option<Resolved> {
                let Target::Terminal(id) = target else { return None };
                let opener = match id.0 {
                    1 => Identity::LocalShell,
                    2 => Identity::Agent { terminal: TerminalId(1) },
                    _ => return None,
                };
                let place = crate::access::Place::Overlay;
                Some(Resolved::Terminal { id: *id, project: ProjectId("p1".into()), opener, place, private: false })
            }
        }
        let outbox = |who: Identity| Outbox::new(who, Arc::new(Frames), Limits::default());
        let agent = |t: u32| Identity::Agent { terminal: TerminalId(t) };
        let pressed =
            |t: u32| FrameEventData { terminal: TerminalId(t), what: FrameWhat::Pressed { button: "b".into() } };
        let cases = [
            (agent(1), [true, true]),
            (Identity::Owner { device: DeviceId::local() }, [true, true]),
            (agent(3), [false, false]),
            (agent(9), [false, false]),
            (guest("g1"), [false, false]),
        ];
        for (who, expected) in cases {
            let o = outbox(who.clone());
            let got = [o.send_event::<FrameEvent>(&pressed(2)), o.send_event::<FrameEvent>(&pressed(1))];
            assert_eq!(got, expected, "{who:?}");
        }
    }
}
