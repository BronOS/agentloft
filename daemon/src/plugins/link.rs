//! The host link (ADR 0024): the daemon and a plugin's Deno talk over the host's own stdin and stdout, in frames.
//!
//! A frame is a big-endian `u32` length, then that many bytes: a `u8` kind and its payload.
//! - 0 JSON: a `ClientMessage` (host to daemon) or `ServerMessage` (daemon to host), UTF-8, at most [`MAX_JSON`];
//! - 1 bytes: `u32` stream, `u8` flags (1 end, 2 abort), then at most [`MAX_CHUNK`] bytes of data;
//! - 2 credit: `u32` stream, `u32` bytes: the receiver read that many more bytes of the stream;
//! - 3 ping and 4 pong: no payload.
//!
//! A stream is opened by its first bytes frame; ids are even from the daemon and odd from the host. Each stream may
//! have [`CREDIT`] bytes in flight: the sender sends no more until the receiver hands credit back as it reads. Bytes
//! the receiver has not claimed yet are held up to that credit, and dropped (an abort back) after [`UNCLAIMED`]. A
//! receiver cancels with an abort on the same id. At most [`MAX_STREAMS`] streams are open in each direction: one more
//! is aborted back to its sender. Ids are given in order, but their first frames may come in any order: an id is
//! over once it closed (its late bytes are dropped), not once a higher one was seen.
//!
//! Anything else from the host (a length past the cap, an unknown kind, a chunk past its credit or its size, an id of
//! the daemon's parity, bytes after an end) is a bad frame: the host is stopped as crashed.

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Notify, mpsc, watch};
use tokio_tungstenite::tungstenite::Message;

/// The largest JSON frame: a `command.run` answer carries 1 MiB of stdout and 1 MiB of stderr in base64.
pub const MAX_JSON: usize = 4 * 1024 * 1024;
/// The most data one bytes frame carries.
pub const MAX_CHUNK: usize = 256 * 1024;
/// The longest a stream that answers a call may take to be read, from its opening: the longest any call may wait
/// (60 s), and as long again to read what it answered.
pub const ANSWER_DRAIN: Duration = Duration::from_secs(120);
/// The longest a sink waits for the receiver's room before it aborts the stream (a reader that never reads).
pub const STALL: Duration = Duration::from_secs(60);
/// Bytes a stream may have in flight before the receiver hands credit back.
pub const CREDIT: u32 = 256 * 1024;
/// Open streams in each direction, per host.
pub const MAX_STREAMS: usize = 32;
/// How long bytes nobody claimed are held before they are dropped.
pub const UNCLAIMED: Duration = Duration::from_secs(10);
/// At most one stand-in pong a this often while only bytes and credit arrive (the silence rule counts any frame).
pub const ALIVE_EVERY: Duration = Duration::from_secs(1);

const KIND_JSON: u8 = 0;
const KIND_BYTES: u8 = 1;
const KIND_CREDIT: u8 = 2;
const KIND_PING: u8 = 3;
const KIND_PONG: u8 = 4;
/// The largest length a frame may say: the kind byte and the larger of the two payloads.
const MAX_LENGTH: usize = 1 + if MAX_JSON > MAX_CHUNK + 5 { MAX_JSON } else { MAX_CHUNK + 5 };

pub const END: u8 = 1;
pub const ABORT: u8 = 2;

/// One frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Frame {
    Json(String),
    Bytes { stream: u32, flags: u8, data: Bytes },
    Credit { stream: u32, bytes: u32 },
    Ping,
    Pong,
}

/// Why the link is broken. Every one is the host's fault but [`LinkError::Io`] (a pipe that failed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkError {
    /// A length of 0 or past the cap: refused before anything is buffered.
    Length(u32),
    UnknownKind(u8),
    /// A payload that does not fit its kind (a short header, a ping with bytes, JSON that is not UTF-8).
    Payload(u8),
    /// The pipe ended in the middle of a frame.
    Truncated,
    /// A chunk larger than [`MAX_CHUNK`], or past the stream's credit.
    PastCredit(u32),
    /// A stream id of the other side's parity.
    Parity(u32),
    /// Bytes on a stream that has ended.
    AfterEnd(u32),
    /// More credit than was ever used.
    Credit(u32),
    /// The other side read nothing while its frames made answers wait: past [`CONTROL_HARD`], or past
    /// [`CONTROL_MAX`] for [`STALL`].
    NotReading,
    Io(String),
}

impl std::fmt::Display for LinkError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LinkError::Length(n) => write!(f, "a frame of {n} bytes"),
            LinkError::UnknownKind(k) => write!(f, "a frame of unknown kind {k}"),
            LinkError::Payload(k) => write!(f, "a malformed frame of kind {k}"),
            LinkError::Truncated => write!(f, "the link ended inside a frame"),
            LinkError::PastCredit(s) => write!(f, "stream {s}: bytes past its credit"),
            LinkError::Parity(s) => write!(f, "stream {s}: an id of the other side"),
            LinkError::AfterEnd(s) => write!(f, "stream {s}: bytes after its end"),
            LinkError::Credit(s) => write!(f, "stream {s}: credit never used"),
            LinkError::NotReading => write!(f, "the other side reads nothing"),
            LinkError::Io(e) => write!(f, "the link failed: {e}"),
        }
    }
}

impl Frame {
    /// The frame's bytes, length first.
    pub fn encode(&self) -> Vec<u8> {
        let mut payload = Vec::new();
        let kind = match self {
            Frame::Json(text) => {
                payload.extend_from_slice(text.as_bytes());
                KIND_JSON
            }
            Frame::Bytes { stream, flags, data } => {
                payload.extend_from_slice(&stream.to_be_bytes());
                payload.push(*flags);
                payload.extend_from_slice(data);
                KIND_BYTES
            }
            Frame::Credit { stream, bytes } => {
                payload.extend_from_slice(&stream.to_be_bytes());
                payload.extend_from_slice(&bytes.to_be_bytes());
                KIND_CREDIT
            }
            Frame::Ping => KIND_PING,
            Frame::Pong => KIND_PONG,
        };
        let mut out = Vec::with_capacity(5 + payload.len());
        out.extend_from_slice(&((payload.len() + 1) as u32).to_be_bytes());
        out.push(kind);
        out.extend_from_slice(&payload);
        out
    }

    /// A frame from its kind and payload, checked against the caps.
    fn decode(kind: u8, payload: Vec<u8>) -> Result<Frame, LinkError> {
        let u32_at = |at: usize| u32::from_be_bytes(payload[at..at + 4].try_into().expect("four bytes"));
        match kind {
            KIND_JSON => {
                if payload.len() > MAX_JSON {
                    return Err(LinkError::Length(payload.len() as u32 + 1));
                }
                String::from_utf8(payload).map(Frame::Json).map_err(|_| LinkError::Payload(kind))
            }
            KIND_BYTES => {
                if payload.len() < 5 {
                    return Err(LinkError::Payload(kind));
                }
                let stream = u32_at(0);
                let flags = payload[4];
                if flags & !(END | ABORT) != 0 {
                    return Err(LinkError::Payload(kind));
                }
                if payload.len() - 5 > MAX_CHUNK {
                    return Err(LinkError::PastCredit(stream));
                }
                Ok(Frame::Bytes { stream, flags, data: Bytes::from(payload).slice(5..) })
            }
            KIND_CREDIT if payload.len() == 8 => Ok(Frame::Credit { stream: u32_at(0), bytes: u32_at(4) }),
            KIND_PING if payload.is_empty() => Ok(Frame::Ping),
            KIND_PONG if payload.is_empty() => Ok(Frame::Pong),
            KIND_CREDIT | KIND_PING | KIND_PONG => Err(LinkError::Payload(kind)),
            other => Err(LinkError::UnknownKind(other)),
        }
    }
}

/// The next frame from `r`; `None` when the pipe ends between frames. A length past the cap is refused before its
/// payload is read.
pub async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> Result<Option<Frame>, LinkError> {
    let mut len = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match r.read(&mut len[got..]).await {
            Ok(0) if got == 0 => return Ok(None),
            Ok(0) => return Err(LinkError::Truncated),
            Ok(n) => got += n,
            Err(e) => return Err(LinkError::Io(e.to_string())),
        }
    }
    let len = u32::from_be_bytes(len);
    if len == 0 || len as usize > MAX_LENGTH {
        return Err(LinkError::Length(len));
    }
    let mut body = vec![0u8; len as usize];
    r.read_exact(&mut body).await.map_err(|e| match e.kind() {
        std::io::ErrorKind::UnexpectedEof => LinkError::Truncated,
        _ => LinkError::Io(e.to_string()),
    })?;
    let kind = body.remove(0);
    Frame::decode(kind, body).map(Some)
}

/// Which side a link's end is: the daemon sends even stream ids, the host odd ones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Daemon,
    Host,
}

impl Side {
    fn owns(self, stream: u32) -> bool {
        match self {
            Side::Daemon => stream.is_multiple_of(2),
            Side::Host => !stream.is_multiple_of(2),
        }
    }
}

/// A stream was cancelled by the other side, or the link ended under it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Aborted;

/// What an incoming stream's reader is handed, in order.
enum Chunk {
    Data(Bytes),
    End,
    Abort,
}

/// Where a side's frames go out: control frames (JSON, credit, ping, pong, ends and aborts) ahead of bulk bytes, so a
/// big stream never delays an answer by more than one chunk.
#[derive(Clone)]
pub struct Out {
    control: mpsc::UnboundedSender<Vec<u8>>,
    bulk: mpsc::Sender<Vec<u8>>,
    queued: Arc<Queued>,
}

/// The control queue's bytes not yet written, who waits for room, and whether a frame came past the cap.
#[derive(Default)]
struct Queued {
    bytes: std::sync::atomic::AtomicUsize,
    room: futures_util::task::AtomicWaker,
    /// Told once a frame was refused for want of room: the link ends as not reading.
    over: Notify,
    /// Since when a frame from the reader's side has found the queue past [`CONTROL_MAX`]; cleared each time the
    /// writer brings it below.
    full_since: std::sync::Mutex<Option<tokio::time::Instant>>,
    /// Told by a stop: the link ends now, past whatever the queue holds.
    closing: Notify,
}

/// Past this many control bytes waiting (the other end reads slowly or not at all), the link's sink takes no more
/// frames: the connection's outbox holds them, and its stall rule ends the link. The sink lets one frame in below it,
/// so its answers alone stay under `CONTROL_MAX + MAX_JSON`.
pub const CONTROL_MAX: usize = MAX_JSON;
/// A control frame from the reader's side (a credit, an abort: answers to the other side's own frames) that finds the
/// queue past [`CONTROL_MAX`] is still queued, unless the queue has stayed past it for [`STALL`] or is past this,
/// a level answers alone never reach: then the link ends as not reading.
pub const CONTROL_HARD: usize = CONTROL_MAX + MAX_JSON + (1 << 20);

/// Messages read from the pipe that the connection loop has not taken yet: past this the reader waits, so the
/// other end's writes wait too.
const MESSAGES_QUEUED: usize = 64;
/// The bytes of those messages: past this the reader waits as well (one message bigger than it still goes alone).
pub const QUEUED_BYTES: usize = 2 * MAX_JSON;

/// The receiving half of [`Out`], for the one task that writes to the pipe.
pub struct OutQueue {
    control: mpsc::UnboundedReceiver<Vec<u8>>,
    bulk: mpsc::Receiver<Vec<u8>>,
    queued: Arc<Queued>,
}

/// Bulk frames that may wait in the queue: a few chunks, so the writer always has one at hand.
const BULK_QUEUE: usize = 4;

pub fn out() -> (Out, OutQueue) {
    let (control, control_rx) = mpsc::unbounded_channel();
    let (bulk, bulk_rx) = mpsc::channel(BULK_QUEUE);
    let queued = Arc::new(Queued::default());
    (Out { control, bulk, queued: queued.clone() }, OutQueue { control: control_rx, bulk: bulk_rx, queued })
}

impl Out {
    /// Queues a control frame from the reader's side; `false` when the link is gone, or when the other end reads
    /// nothing (the queue past [`CONTROL_HARD`], or past [`CONTROL_MAX`] for [`STALL`]): then the frame is dropped
    /// and the link ends as not reading.
    pub fn control(&self, frame: &Frame) -> bool {
        if self.not_reading() {
            self.queued.over.notify_one();
            return false;
        }
        self.push(frame)
    }

    /// Whether the queue says the other end reads nothing; starts the clock the first time it finds it full.
    fn not_reading(&self) -> bool {
        let queued = self.queued();
        if queued <= CONTROL_MAX {
            return false;
        }
        if queued > CONTROL_HARD {
            return true;
        }
        let now = tokio::time::Instant::now();
        let mut since = self.queued.full_since.lock().expect("full_since lock");
        now.duration_since(*since.get_or_insert(now)) >= STALL
    }

    /// Queues a frame whatever the queue holds (the sink's, which waited for room in `poll_ready`).
    fn push(&self, frame: &Frame) -> bool {
        use std::sync::atomic::Ordering::SeqCst;
        let bytes = frame.encode();
        let n = bytes.len();
        self.queued.bytes.fetch_add(n, SeqCst);
        if self.control.send(bytes).is_err() {
            self.queued.bytes.fetch_sub(n, SeqCst);
            return false;
        }
        true
    }

    /// Ends the link now (a stop), whatever the queue holds: the writer stops, and the other end reads the end of its
    /// input. The connection's own close waits behind a full queue; this does not.
    pub fn close_now(&self) {
        self.queued.closing.notify_one();
    }

    /// The control bytes waiting to be written.
    pub fn queued(&self) -> usize {
        self.queued.bytes.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn full(&self) -> bool {
        self.queued() > CONTROL_MAX
    }

    /// Ready while the control queue has room.
    fn poll_room(&self, cx: &mut Context<'_>) -> Poll<()> {
        if !self.full() {
            return Poll::Ready(());
        }
        self.queued.room.register(cx.waker());
        if self.full() { Poll::Pending } else { Poll::Ready(()) }
    }

    async fn bulk(&self, frame: &Frame) -> bool {
        self.bulk.send(frame.encode()).await.is_ok()
    }
}

impl OutQueue {
    /// The next frame's bytes to write, control first; `None` once every sender is gone and both queues are empty.
    pub async fn next(&mut self) -> Option<Vec<u8>> {
        tokio::select! {
            biased;
            Some(f) = self.control.recv() => {
                let left = self.queued.bytes.fetch_sub(f.len(), std::sync::atomic::Ordering::SeqCst) - f.len();
                if left <= CONTROL_MAX {
                    *self.queued.full_since.lock().expect("full_since lock") = None;
                }
                self.queued.room.wake();
                Some(f)
            }
            Some(f) = self.bulk.recv() => Some(f),
            else => None,
        }
    }
}

/// One side's streams: those it receives (opened by the other side) and those it sends.
pub struct Streams {
    side: Side,
    out: Out,
    inner: Mutex<Table>,
}

#[derive(Default)]
struct Table {
    incoming: HashMap<u32, Incoming>,
    outgoing: HashMap<u32, Arc<Outgoing>>,
    next: u32,
    /// The other side's ids that closed here, within [`ID_WINDOW`] of its newest: bytes for one are late (the stream
    /// was aborted or swept) and dropped. Its ids are given in order, but their first frames may come in any order.
    /// `true`: it ended unclaimed by an abort, so a claim still gets that abort.
    closed_ids: std::collections::BTreeMap<u32, bool>,
    /// The newest id the other side has used.
    newest: Option<u32>,
    /// Set when the link has ended: every stream is aborted and no new one opens.
    closed: bool,
}

/// How far below the other side's newest id one may still open: far more than can be open or starting at once.
const ID_WINDOW: u32 = 4096;

impl Table {
    fn add_incoming(&mut self, stream: u32) {
        let (tx, rx) = mpsc::unbounded_channel();
        let opened = tokio::time::Instant::now();
        self.incoming
            .insert(stream, Incoming { credit: CREDIT, tx, source: Some(rx), opened, ended: false, aborted: false });
        self.seen(stream);
    }

    fn seen(&mut self, stream: u32) {
        let newest = self.newest.map_or(stream, |n| n.max(stream));
        self.newest = Some(newest);
        let floor = newest.saturating_sub(ID_WINDOW);
        if self.closed_ids.first_key_value().is_some_and(|(id, _)| *id < floor) {
            self.closed_ids = self.closed_ids.split_off(&floor);
        }
    }

    /// Whether `stream` (not open) is over: closed here, or too far below the newest to be new.
    fn late(&self, stream: u32) -> bool {
        self.closed_ids.contains_key(&stream) || self.newest.is_some_and(|n| stream < n.saturating_sub(ID_WINDOW))
    }

    /// `stream` is over here; `aborted_unclaimed`: a claim still gets its abort.
    fn close_incoming(&mut self, stream: u32, aborted_unclaimed: bool) {
        self.incoming.remove(&stream);
        self.closed_ids.insert(stream, aborted_unclaimed);
        self.seen(stream);
    }
}

struct Incoming {
    /// Bytes the sender may still send before it needs more credit.
    credit: u32,
    /// Where the bytes go; the reader takes `source` with [`Streams::take`].
    tx: mpsc::UnboundedSender<Chunk>,
    source: Option<mpsc::UnboundedReceiver<Chunk>>,
    opened: tokio::time::Instant,
    ended: bool,
    /// The sender aborted it: bytes that were overtaken by the abort may still come, and are dropped.
    aborted: bool,
}

struct Outgoing {
    state: Mutex<OutState>,
    changed: Notify,
}

struct OutState {
    /// Bytes the receiver has room for; [`CREDIT`] less what is in flight.
    credit: u32,
    aborted: bool,
}

impl Streams {
    pub fn new(side: Side, out: Out) -> Arc<Streams> {
        let first = match side {
            Side::Daemon => 0,
            Side::Host => 1,
        };
        Arc::new(Streams { side, out, inner: Mutex::new(Table { next: first, ..Table::default() }) })
    }

    fn table(&self) -> std::sync::MutexGuard<'_, Table> {
        self.inner.lock().expect("streams lock")
    }

    /// A bytes frame from the other side.
    pub fn bytes(&self, stream: u32, flags: u8, data: Bytes) -> Result<(), LinkError> {
        if self.side.owns(stream) {
            return self.receiver_said(stream, flags, data);
        }
        let mut t = self.table();
        if !t.incoming.contains_key(&stream) {
            if t.closed || t.late(stream) {
                return Ok(());
            }
            if t.incoming.len() >= MAX_STREAMS {
                // One too many: the sender is told it was aborted (its call fails), the link goes on.
                t.close_incoming(stream, true);
                drop(t);
                if flags & ABORT == 0 {
                    self.out.control(&Frame::Bytes { stream, flags: ABORT, data: Bytes::new() });
                }
                return Ok(());
            }
            t.add_incoming(stream);
        }
        let s = t.incoming.get_mut(&stream).expect("inserted above");
        if s.aborted {
            return Ok(());
        }
        if s.ended {
            return Err(LinkError::AfterEnd(stream));
        }
        let len = data.len() as u32;
        if len > s.credit {
            return Err(LinkError::PastCredit(stream));
        }
        s.credit -= len;
        if !data.is_empty() {
            let _ = s.tx.send(Chunk::Data(data));
        }
        if flags & (ABORT | END) != 0 {
            let _ = s.tx.send(if flags & ABORT != 0 { Chunk::Abort } else { Chunk::End });
            s.ended = true;
            s.aborted = flags & ABORT != 0;
            // Claimed: the reader has all it needs. Unclaimed and aborted: over, its place freed (a claim gets the
            // abort). Unclaimed and ended: kept for a claim, or the sweep.
            let (claimed, aborted) = (s.source.is_none(), s.aborted);
            if claimed || aborted {
                t.close_incoming(stream, !claimed);
            }
        }
        Ok(())
    }

    /// A bytes frame on one of our own ids: only an abort, the receiver cancelling.
    fn receiver_said(&self, stream: u32, flags: u8, data: Bytes) -> Result<(), LinkError> {
        if flags != ABORT || !data.is_empty() {
            return Err(LinkError::Parity(stream));
        }
        if let Some(s) = self.table().outgoing.remove(&stream) {
            s.state.lock().expect("stream lock").aborted = true;
            s.changed.notify_waiters();
        }
        Ok(())
    }

    /// A credit frame from the other side: more room on one of our streams.
    pub fn credit(&self, stream: u32, bytes: u32) -> Result<(), LinkError> {
        if !self.side.owns(stream) {
            return Err(LinkError::Parity(stream));
        }
        let Some(s) = self.table().outgoing.get(&stream).cloned() else { return Ok(()) };
        let mut st = s.state.lock().expect("stream lock");
        // The receiver hands back only what it read: never more than is in flight.
        if bytes > CREDIT - st.credit {
            return Err(LinkError::Credit(stream));
        }
        st.credit += bytes;
        drop(st);
        s.changed.notify_waiters();
        Ok(())
    }

    /// Claims the bytes of `stream`, sent or to be sent by the other side; `None` for one of our own ids or one
    /// already claimed.
    pub fn take(self: &Arc<Self>, stream: u32) -> Option<ByteSource> {
        if self.side.owns(stream) {
            return None;
        }
        let mut t = self.table();
        if !t.incoming.contains_key(&stream) {
            if t.closed_ids.get(&stream) == Some(&true) {
                // Aborted before anyone claimed it: the claim gets that abort, once.
                t.closed_ids.insert(stream, false);
                let (tx, rx) = mpsc::unbounded_channel();
                let _ = tx.send(Chunk::Abort);
                return Some(ByteSource { rx, stream, streams: self.clone(), done: false });
            }
            if t.closed || t.late(stream) || t.incoming.len() >= MAX_STREAMS {
                return None;
            }
            t.add_incoming(stream);
        }
        let s = t.incoming.get_mut(&stream).expect("inserted above");
        let rx = s.source.take()?;
        Some(ByteSource { rx, stream, streams: self.clone(), done: false })
    }

    /// Opens a stream to the other side; `None` past [`MAX_STREAMS`] (the caller answers `limited`) or once the
    /// link has ended.
    pub fn open(self: &Arc<Self>) -> Option<ByteSink> {
        let mut t = self.table();
        if t.closed || t.outgoing.len() >= MAX_STREAMS {
            return None;
        }
        let stream = t.next;
        t.next = t.next.wrapping_add(2);
        let state = Mutex::new(OutState { credit: CREDIT, aborted: false });
        let s = Arc::new(Outgoing { state, changed: Notify::new() });
        t.outgoing.insert(stream, s.clone());
        Some(ByteSink { stream, s, streams: self.clone(), finished: false, deadline: None })
    }

    /// Drops bytes nobody claimed within [`UNCLAIMED`], telling the sender. Called from the reading loop.
    pub fn sweep(&self) {
        let now = tokio::time::Instant::now();
        let stale: Vec<u32> = {
            let mut t = self.table();
            let stale: Vec<u32> = t
                .incoming
                .iter()
                .filter(|(_, s)| s.source.is_some() && now.duration_since(s.opened) >= UNCLAIMED)
                .map(|(id, _)| *id)
                .collect();
            for id in &stale {
                t.close_incoming(*id, true);
            }
            stale
        };
        for stream in stale {
            self.out.control(&Frame::Bytes { stream, flags: ABORT, data: Bytes::new() });
        }
    }

    /// The link ended: every reader gets an abort, every writer stops, nothing new opens.
    pub fn close(&self) {
        let (incoming, outgoing) = {
            let mut t = self.table();
            t.closed = true;
            (std::mem::take(&mut t.incoming), std::mem::take(&mut t.outgoing))
        };
        for (_, s) in incoming {
            let _ = s.tx.send(Chunk::Abort);
        }
        for (_, s) in outgoing {
            s.state.lock().expect("stream lock").aborted = true;
            s.changed.notify_waiters();
        }
    }

    /// Open streams each way, for tests and status.
    pub fn open_counts(&self) -> (usize, usize) {
        let t = self.table();
        (t.incoming.len(), t.outgoing.len())
    }

    /// The reader read `n` bytes of `stream`: hand them back as credit.
    fn consumed(&self, stream: u32, n: u32) {
        let live = {
            let mut t = self.table();
            match t.incoming.get_mut(&stream) {
                Some(s) if !s.ended => {
                    s.credit += n;
                    true
                }
                _ => false,
            }
        };
        if live && n > 0 {
            self.out.control(&Frame::Credit { stream, bytes: n });
        }
    }

    /// The reader is done with `stream` (it read the end, or dropped it early: then the sender is told to stop).
    fn reader_gone(&self, stream: u32, early: bool) {
        let removed = {
            let mut t = self.table();
            let open = t.incoming.contains_key(&stream);
            if open {
                t.close_incoming(stream, false);
            }
            open
        };
        if early && removed {
            self.out.control(&Frame::Bytes { stream, flags: ABORT, data: Bytes::new() });
        }
    }
}

/// The bytes of one incoming stream, in order; an `Err(Aborted)` last when the sender cancelled or the link ended.
/// Reading hands credit back. Dropped before the end, it cancels the stream.
pub struct ByteSource {
    rx: mpsc::UnboundedReceiver<Chunk>,
    stream: u32,
    streams: Arc<Streams>,
    done: bool,
}

impl ByteSource {
    pub fn id(&self) -> u32 {
        self.stream
    }
}

impl futures_util::Stream for ByteSource {
    type Item = Result<Bytes, Aborted>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.done {
            return Poll::Ready(None);
        }
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(Chunk::Data(data))) => {
                self.streams.consumed(self.stream, data.len() as u32);
                Poll::Ready(Some(Ok(data)))
            }
            Poll::Ready(Some(Chunk::End)) => {
                self.done = true;
                self.streams.reader_gone(self.stream, false);
                Poll::Ready(None)
            }
            // A link that ended drops the sender: that is an abort too.
            Poll::Ready(Some(Chunk::Abort) | None) => {
                self.done = true;
                self.streams.reader_gone(self.stream, false);
                Poll::Ready(Some(Err(Aborted)))
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for ByteSource {
    fn drop(&mut self) {
        if !self.done {
            self.streams.reader_gone(self.stream, true);
        }
    }
}

/// The sending end of one outgoing stream. `send` waits for credit; `finish` ends the stream; dropped unfinished,
/// it aborts.
pub struct ByteSink {
    stream: u32,
    s: Arc<Outgoing>,
    streams: Arc<Streams>,
    finished: bool,
    deadline: Option<tokio::time::Instant>,
}

impl ByteSink {
    pub fn id(&self) -> u32 {
        self.stream
    }

    /// The stream must be drained by `deadline` (the call's that opened it).
    pub fn until(mut self, deadline: tokio::time::Instant) -> ByteSink {
        self.deadline = Some(deadline);
        self
    }

    /// Sends `data` in chunks of at most [`MAX_CHUNK`], each when the receiver has room for it.
    pub async fn send(&mut self, mut data: Bytes) -> Result<(), Aborted> {
        while !data.is_empty() {
            let n = self.room().await?.min(data.len()).min(MAX_CHUNK);
            let chunk = data.split_to(n);
            self.s.state.lock().expect("stream lock").credit -= n as u32;
            let frame = Frame::Bytes { stream: self.stream, flags: 0, data: chunk };
            if !self.streams.out.bulk(&frame).await {
                return Err(Aborted);
            }
        }
        Ok(())
    }

    /// Ends the stream after what was sent.
    pub async fn finish(mut self) -> Result<(), Aborted> {
        self.finished = true;
        if self.s.state.lock().expect("stream lock").aborted {
            self.streams.table().outgoing.remove(&self.stream);
            return Err(Aborted);
        }
        let frame = Frame::Bytes { stream: self.stream, flags: END, data: Bytes::new() };
        let sent = self.streams.out.bulk(&frame).await;
        self.streams.table().outgoing.remove(&self.stream);
        if sent { Ok(()) } else { Err(Aborted) }
    }

    /// Waits until the receiver has room, and says how much. Past the sink's deadline, or [`STALL`] with no room,
    /// it aborts the stream: a receiver that never drains it holds no buffer of the sender's.
    async fn room(&self) -> Result<usize, Aborted> {
        let stall = tokio::time::Instant::now() + STALL;
        let limit = self.deadline.map_or(stall, |d| d.min(stall));
        loop {
            let notified = self.s.changed.notified();
            {
                let st = self.s.state.lock().expect("stream lock");
                if st.aborted {
                    return Err(Aborted);
                }
                if st.credit > 0 {
                    return Ok(st.credit as usize);
                }
            }
            if tokio::time::timeout_at(limit, notified).await.is_err() {
                self.abort_now();
                return Err(Aborted);
            }
        }
    }

    /// Aborts the stream now: the receiver reads the abort, and drops what it holds of it.
    fn abort_now(&self) {
        self.s.state.lock().expect("stream lock").aborted = true;
        if self.streams.table().outgoing.remove(&self.stream).is_some() {
            self.streams.out.control(&Frame::Bytes { stream: self.stream, flags: ABORT, data: Bytes::new() });
        }
    }
}

impl Drop for ByteSink {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let was_open = self.streams.table().outgoing.remove(&self.stream).is_some();
        let aborted = self.s.state.lock().expect("stream lock").aborted;
        if was_open && !aborted {
            // Behind the bytes already queued when there is room, so the reader gets them before the abort; else
            // ahead of them, and the receiver drops the late bytes.
            let frame = Frame::Bytes { stream: self.stream, flags: ABORT, data: Bytes::new() };
            if self.streams.out.bulk.try_send(frame.encode()).is_err() {
                self.streams.out.control(&frame);
            }
        }
    }
}

/// What the daemon's connection loop hears from one frame of the host, if anything: JSON as text, ping and pong as
/// themselves, and for bytes and credit a stand-in pong at most every [`ALIVE_EVERY`] (any frame counts against the
/// silence rule, and byte frames never reach the loop).
#[derive(Default)]
pub struct Heard {
    last_alive: Option<tokio::time::Instant>,
}

impl Heard {
    /// Routes `frame` to `streams` or turns it into a message for the connection loop.
    pub fn frame(&mut self, frame: Frame, streams: &Streams) -> Result<Option<Message>, LinkError> {
        match frame {
            Frame::Json(text) => Ok(Some(Message::text(text))),
            Frame::Ping => Ok(Some(Message::Ping(Bytes::new()))),
            Frame::Pong => Ok(Some(Message::Pong(Bytes::new()))),
            Frame::Bytes { stream, flags, data } => {
                streams.bytes(stream, flags, data)?;
                Ok(self.alive())
            }
            Frame::Credit { stream, bytes } => {
                streams.credit(stream, bytes)?;
                Ok(self.alive())
            }
        }
    }

    fn alive(&mut self) -> Option<Message> {
        let now = tokio::time::Instant::now();
        if self.last_alive.is_some_and(|t| now.duration_since(t) < ALIVE_EVERY) {
            return None;
        }
        self.last_alive = Some(now);
        Some(Message::Pong(Bytes::new()))
    }
}

/// What a message the daemon's connection sends becomes on the link. A close ends the link (the supervisor reads its
/// code: 4403 is a stop, the rest a crash); binary is never sent to a plugin, so it ends the link too.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToHost {
    Frame(Frame),
    Close(Option<u16>),
}

pub fn to_host(msg: Message) -> ToHost {
    match msg {
        Message::Text(text) => ToHost::Frame(Frame::Json(text.as_str().to_string())),
        Message::Ping(_) => ToHost::Frame(Frame::Ping),
        Message::Pong(_) => ToHost::Frame(Frame::Pong),
        Message::Close(frame) => ToHost::Close(frame.map(|f| u16::from(f.code))),
        Message::Binary(_) | Message::Frame(_) => ToHost::Close(None),
    }
}

// ---- one backend's link over its stdio -------------------------------------------------------------------------

/// How a link ended (the first cause wins).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ended {
    /// The daemon's connection closed it, with its close code (4403 is a stop).
    Closed(Option<u16>),
    /// The other side broke a rule (a bad frame), or a pipe failed.
    Broken(LinkError),
    /// The other side's output ended.
    Eof,
}

/// What the connection loop writes to: each message becomes a frame, a close ends the link.
pub type LinkSink = Pin<Box<dyn futures_util::Sink<Message, Error = LinkError> + Send>>;
/// What the connection loop reads: JSON as text, ping and pong, the stand-in pong for byte frames.
pub type LinkStream = Pin<Box<dyn futures_util::Stream<Item = Result<Message, LinkError>> + Send>>;

/// One end of a link, wired to its pipes.
pub struct Wired {
    pub tx: LinkSink,
    pub rx: LinkStream,
    pub streams: Arc<Streams>,
    /// `Some` once the link has ended, with why.
    pub ended: watch::Receiver<Option<Ended>>,
}

/// Wires one end of a link: frames are read from `input` and written to `output` (for the daemon, the host's stdout
/// and stdin). A task reads (answering pings, routing bytes and credit to the streams), a task writes (control frames
/// first), and unclaimed bytes are swept every second. A close from the sink stops the writer, which closes
/// `output`: the host reads the end of its stdin and exits.
pub fn wire<R, W>(input: R, output: W, side: Side) -> Wired
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (out, mut queue) = out();
    let streams = Streams::new(side, out.clone());
    let (ended_tx, ended) = watch::channel(None);
    let ended_tx = Arc::new(ended_tx);
    let end = {
        let ended_tx = ended_tx.clone();
        move |why: Ended| {
            ended_tx.send_if_modified(|e| {
                let first = e.is_none();
                if first {
                    *e = Some(why);
                }
                first
            });
        }
    };
    let stop = Arc::new(Notify::new());

    let (msg_tx, msg_rx) = mpsc::channel::<Unread>(MESSAGES_QUEUED);
    let budget = Arc::new(tokio::sync::Semaphore::new(QUEUED_BYTES));
    tokio::spawn({
        let (streams, out, end, mut ended, budget) =
            (streams.clone(), out.clone(), end.clone(), ended.clone(), budget.clone());
        let mut input = input;
        async move {
            let mut heard = Heard::default();
            let not_reading = |e: &Option<Ended>| matches!(e, Some(Ended::Broken(LinkError::NotReading)));
            loop {
                // A side that read nothing is not read either: its link has ended, and its process is ended.
                let read = tokio::select! {
                    biased;
                    _ = ended.wait_for(not_reading) => break,
                    read = read_frame(&mut input) => read,
                };
                match read {
                    Ok(Some(frame)) => {
                        // A side that reads nothing gets no more pongs once its queue is full.
                        if frame == Frame::Ping && !out.full() {
                            out.control(&Frame::Pong);
                        }
                        match heard.frame(frame, &streams) {
                            Ok(Some(msg)) => {
                                // Its bytes from the budget, given back when the connection takes it; one bigger
                                // than the whole budget waits for all of it.
                                let n = msg.len().clamp(1, QUEUED_BYTES) as u32;
                                let Ok(permit) = budget.clone().acquire_many_owned(n).await else { break };
                                if msg_tx.send((Ok(msg), Some(permit))).await.is_err() {
                                    break;
                                }
                            }
                            Ok(None) => {}
                            Err(e) => {
                                end(Ended::Broken(e.clone()));
                                let _ = msg_tx.send((Err(e), None)).await;
                                break;
                            }
                        }
                    }
                    Ok(None) => {
                        end(Ended::Eof);
                        break;
                    }
                    Err(e) => {
                        end(Ended::Broken(e.clone()));
                        let _ = msg_tx.send((Err(e), None)).await;
                        break;
                    }
                }
            }
            streams.close();
        }
    });

    tokio::spawn({
        let (stop, end) = (stop.clone(), end.clone());
        let mut output = output;
        async move {
            loop {
                let bytes = tokio::select! {
                    biased;
                    () = stop.notified() => break,
                    next = queue.next() => match next {
                        Some(bytes) => bytes,
                        None => break,
                    },
                };
                // A stop ends a write the other end does not read, too.
                let wrote = tokio::select! {
                    biased;
                    () = stop.notified() => break,
                    wrote = async {
                        output.write_all(&bytes).await?;
                        // Each frame goes out as it is queued: a JSON answer never waits behind a buffer.
                        output.flush().await
                    } => wrote,
                };
                if let Err(e) = wrote {
                    end(Ended::Broken(LinkError::Io(e.to_string())));
                    break;
                }
            }
            let _ = output.shutdown().await;
        }
    });

    tokio::spawn({
        let (streams, mut ended, queued, stop, end) =
            (streams.clone(), ended.clone(), out.queued.clone(), stop.clone(), end.clone());
        async move {
            let mut tick = tokio::time::interval(ALIVE_EVERY);
            loop {
                tokio::select! {
                    _ = tick.tick() => streams.sweep(),
                    // The other side's frames made more answers wait than it reads: the link ends, and the writer
                    // stops (the host reads the end of its stdin).
                    () = queued.over.notified() => {
                        end(Ended::Broken(LinkError::NotReading));
                        stop.notify_one();
                        streams.close();
                        break;
                    }
                    () = queued.closing.notified() => {
                        end(Ended::Closed(Some(4403)));
                        stop.notify_one();
                        break;
                    }
                    changed = ended.changed() => if changed.is_err() || ended.borrow().is_some() { break },
                }
            }
        }
    });

    let tx = LinkTx { out, stop, end: Box::new(end), closed: false };
    let rx = tokio_stream_from(msg_rx);
    Wired { tx: Box::pin(tx), rx, streams, ended }
}

/// A message read and not taken yet, with its share of [`QUEUED_BYTES`].
type Unread = (Result<Message, LinkError>, Option<tokio::sync::OwnedSemaphorePermit>);

/// The connection's side: taking a message gives its bytes back to the reader.
fn tokio_stream_from(mut rx: mpsc::Receiver<Unread>) -> LinkStream {
    Box::pin(futures_util::stream::poll_fn(move |cx| rx.poll_recv(cx).map(|item| item.map(|(msg, _permit)| msg))))
}

/// The sink half of [`wire`]: frames go to the control queue, which takes no more while it holds over
/// [`CONTROL_MAX`]; a close ends the link.
struct LinkTx {
    out: Out,
    stop: Arc<Notify>,
    end: Box<dyn Fn(Ended) + Send + Sync>,
    closed: bool,
}

impl LinkTx {
    fn close(&mut self, code: Option<u16>) {
        if !self.closed {
            self.closed = true;
            (self.end)(Ended::Closed(code));
            self.stop.notify_one();
        }
    }
}

impl futures_util::Sink<Message> for LinkTx {
    type Error = LinkError;

    fn poll_ready(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), LinkError>> {
        if self.closed {
            return Poll::Ready(Ok(()));
        }
        self.out.poll_room(cx).map(Ok)
    }

    fn start_send(self: Pin<&mut Self>, msg: Message) -> Result<(), LinkError> {
        let this = self.get_mut();
        if this.closed {
            return Ok(());
        }
        match to_host(msg) {
            ToHost::Frame(Frame::Json(text)) if text.len() > MAX_JSON => {
                // Never sent cut: the link ends instead (the connection's own caps keep answers below this).
                this.close(None);
            }
            // Paced by poll_ready: queued as it is, never refused for the frames the reader's side queued meanwhile.
            ToHost::Frame(frame) => {
                if !this.out.push(&frame) {
                    this.close(None);
                }
            }
            ToHost::Close(code) => this.close(code),
        }
        Ok(())
    }

    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), LinkError>> {
        Poll::Ready(Ok(()))
    }

    fn poll_close(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Result<(), LinkError>> {
        self.get_mut().close(None);
        Poll::Ready(Ok(()))
    }
}

impl std::error::Error for LinkError {}

// ---- the Streams port -----------------------------------------------------------------------------------------

/// Every running backend's streams, by host: the daemon's wire adds a link's when it serves it, and drops it at its
/// end. What the handlers reach through [`super::ports::Streams`].
#[derive(Default)]
pub struct Links {
    by_host: Mutex<HashMap<super::ports::HostKey, Arc<Streams>>>,
}

impl Links {
    pub fn add(&self, key: &super::ports::HostKey, streams: Arc<Streams>) {
        self.by_host.lock().expect("links lock").insert(key.clone(), streams);
    }

    /// Ends `key`'s link now (a stop), past a full queue.
    pub fn close(&self, key: &super::ports::HostKey) {
        if let Some(streams) = self.by_host.lock().expect("links lock").get(key) {
            streams.out.close_now();
        }
    }

    /// Forgets `key`'s link if it is still `streams` (a newer run's stays).
    pub fn remove(&self, key: &super::ports::HostKey, streams: &Arc<Streams>) {
        let mut all = self.by_host.lock().expect("links lock");
        if all.get(key).is_some_and(|s| Arc::ptr_eq(s, streams)) {
            all.remove(key);
        }
    }

    fn of(&self, key: &super::ports::HostKey) -> Result<Arc<Streams>, agentloft_protocol::WireError> {
        self.by_host.lock().expect("links lock").get(key).cloned().ok_or_else(|| {
            agentloft_protocol::WireError::new(agentloft_protocol::ErrorCode::Unavailable, "the backend is not running")
                .because(agentloft_protocol::reason::BACKEND_DOWN)
        })
    }
}

impl Links {
    /// A new sink to `key`'s backend, drained by `until` when it has one.
    fn open_sink(
        &self,
        key: &super::ports::HostKey,
        until: Option<tokio::time::Instant>,
    ) -> Result<(agentloft_protocol::StreamId, super::ports::ByteSink), agentloft_protocol::WireError> {
        let sink = self.of(key)?.open().ok_or_else(|| {
            let mut e = agentloft_protocol::WireError::new(
                agentloft_protocol::ErrorCode::Limited,
                format!("at most {MAX_STREAMS} open streams"),
            );
            e.retry_ms = Some(1000);
            e
        })?;
        let sink = match until {
            Some(deadline) => sink.until(deadline),
            None => sink,
        };
        let id = agentloft_protocol::StreamId(sink.id());
        Ok((id, Box::pin(SinkWriter::new(sink))))
    }
}

impl super::ports::Streams for Links {
    fn send(
        &self,
        key: &super::ports::HostKey,
    ) -> Result<(agentloft_protocol::StreamId, super::ports::ByteSink), agentloft_protocol::WireError> {
        self.open_sink(key, None)
    }

    fn send_answer(
        &self,
        key: &super::ports::HostKey,
    ) -> Result<(agentloft_protocol::StreamId, super::ports::ByteSink), agentloft_protocol::WireError> {
        self.open_sink(key, Some(tokio::time::Instant::now() + ANSWER_DRAIN))
    }

    fn receive(
        &self,
        key: &super::ports::HostKey,
        id: agentloft_protocol::StreamId,
    ) -> Result<super::ports::ByteSource, agentloft_protocol::WireError> {
        let source = self.of(key)?.take(id.0).ok_or_else(|| {
            agentloft_protocol::WireError::new(
                agentloft_protocol::ErrorCode::Refused,
                "no such stream from the backend",
            )
        })?;
        Ok(Box::pin(SourceReader { source, chunk: Bytes::new() }))
    }
}

/// An incoming stream as an `AsyncRead`: its end is EOF, an abort is `ConnectionAborted`.
pub struct SourceReader {
    source: ByteSource,
    chunk: Bytes,
}

impl AsyncRead for SourceReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        use futures_util::Stream;
        while self.chunk.is_empty() {
            match Pin::new(&mut self.source).poll_next(cx) {
                Poll::Ready(Some(Ok(data))) => self.chunk = data,
                Poll::Ready(Some(Err(Aborted))) => {
                    return Poll::Ready(Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionAborted,
                        "the stream was cancelled",
                    )));
                }
                Poll::Ready(None) => return Poll::Ready(Ok(())),
                Poll::Pending => return Poll::Pending,
            }
        }
        let n = self.chunk.len().min(buf.remaining());
        let part = self.chunk.split_to(n);
        buf.put_slice(&part);
        Poll::Ready(Ok(()))
    }
}

type Sending = Pin<Box<dyn std::future::Future<Output = (Option<ByteSink>, Result<usize, Aborted>)> + Send>>;

/// An outgoing stream as an `AsyncWrite`: each write waits for credit, `shutdown` ends the stream, and dropped
/// before that it is cancelled.
pub struct SinkWriter {
    idle: Option<ByteSink>,
    busy: Option<Sending>,
}

impl SinkWriter {
    pub fn new(sink: ByteSink) -> SinkWriter {
        SinkWriter { idle: Some(sink), busy: None }
    }

    fn drive(&mut self, cx: &mut Context<'_>) -> Poll<std::io::Result<usize>> {
        let Some(busy) = self.busy.as_mut() else { return Poll::Ready(Ok(0)) };
        let (sink, sent) = futures_util::ready!(busy.as_mut().poll(cx));
        self.busy = None;
        self.idle = sink;
        Poll::Ready(sent.map_err(|Aborted| aborted()))
    }
}

fn aborted() -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::BrokenPipe, "the stream was cancelled")
}

impl AsyncWrite for SinkWriter {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        if self.busy.is_none() {
            let Some(mut sink) = self.idle.take() else { return Poll::Ready(Err(aborted())) };
            let data = Bytes::copy_from_slice(buf);
            let n = data.len();
            self.busy = Some(Box::pin(async move {
                let sent = sink.send(data).await.map(|()| n);
                (Some(sink), sent)
            }));
        }
        self.drive(cx)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        self.drive(cx).map_ok(|_| ())
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        futures_util::ready!(self.as_mut().drive(cx))?;
        if let Some(sink) = self.idle.take() {
            self.busy = Some(Box::pin(async move { (None, sink.finish().await.map(|()| 0)) }));
        }
        self.drive(cx).map_ok(|_| ())
    }
}

#[cfg(test)]
mod tests;
