//! Terminals (foundations §4): a pty, a grid that mirrors what the program drew, and numbered chunks for viewers.
//!
//! A viewer starts from a [`Snapshot`] (bytes that redraw the grid's state in a fresh xterm.js) and then applies every
//! chunk after it. The pty reader never waits for a viewer: a subscription that falls behind is told it lagged and its
//! owner subscribes again for a fresh snapshot. Nothing here pauses the pty.

pub mod fake;
pub mod fixture;
pub mod grid;
pub mod osc_filter;
pub mod pty;
pub mod queries;
pub mod snapshot;

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;

use bytes::Bytes;
use tokio::sync::{mpsc, watch};

/// Chunks (and size changes) a subscription may hold before it is told it lagged.
pub const SUBSCRIPTION_CAPACITY: usize = 1024;
/// Bytes `Terminal::write` may have queued for the program before it answers `WouldBlock`.
pub const INPUT_QUEUE_BYTES: usize = 1 << 20;
const READ_BUFFER_BYTES: usize = 64 * 1024;
/// Reads waiting for the grid; past this the reader waits, and so does the program.
const READ_QUEUE: usize = 256;
/// The narrowest a terminal gets: a wide character takes two columns, and a grid of one cannot place it.
pub const MIN_COLS: u16 = 2;
/// The widest and the tallest a terminal gets; a larger size asked for is cut to these. They bound a snapshot's
/// screen, which a viewer always gets whole.
pub const MAX_COLS: u16 = 500;
pub const MAX_ROWS: u16 = 200;
/// The most output one chunk gathers.
const CHUNK_BYTES: usize = 64 * 1024;

/// The most output digested under one hold of the terminal's lock (see [`Terminal::output`]).
const FEED_SLICE: usize = 8 * 1024;
/// How long a chunk gathers reads after its first, while output is streaming (the last chunk took several reads and
/// is younger than this): a program writing many small pieces (a line at a time) makes a few chunks instead of
/// thousands. A lone read goes out at once, so a keystroke's echo is never held, even when keys come fast.
const GATHER: std::time::Duration = std::time::Duration::from_millis(2);

/// Starts programs on a pty. The real one is in `pty.rs`; tests use [`fake::FakeBackend`].
pub trait PtyBackend: Send + Sync {
    fn spawn(&self, spec: &SpawnSpec) -> io::Result<Box<dyn PtyProcess>>;
}

/// What to start and where. `argv: None` is the login shell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnSpec {
    pub argv: Option<Vec<String>>,
    pub cwd: PathBuf,
    pub cols: u16,
    pub rows: u16,
    pub env: Vec<(String, String)>,
}

/// One program on a pty.
pub trait PtyProcess: Send {
    /// The program's output. Taken once.
    fn reader(&mut self) -> Box<dyn Read + Send>;
    /// The program's input. Taken once.
    fn writer(&mut self) -> Box<dyn Write + Send>;
    fn resize(&self, cols: u16, rows: u16) -> io::Result<()>;
    /// What kills everything the program started. Taken once; it holds no lock of the process, so it works while the
    /// waiter blocks.
    fn killer(&mut self) -> Killer;
    /// What blocks until the program exits: its exit code, or `None` when a signal ended it. Taken once.
    fn waiter(&mut self) -> Waiter;
    /// The program's process id, which leads its session. A process with no real program has none.
    fn pid(&self) -> Option<u32> {
        None
    }
    /// The path of the pty's program side (`/dev/pts/3`, `/dev/ttys004`), the program's controlling terminal.
    fn tty_name(&self) -> Option<PathBuf> {
        None
    }
    /// The process group in front on the pty, when it is not the program's own: what a shell runs now. A job in the
    /// background is not in front.
    fn foreground(&self) -> Option<Foreground> {
        None
    }
    /// The folder that what is in front works in now: what the program put there, else the program itself.
    fn front_folder(&self) -> Option<PathBuf> {
        None
    }
}

/// What runs in front in a terminal, besides its own program.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Foreground {
    /// The name of the group's leader, when it still runs and the system tells it.
    pub program: Option<String>,
}

/// Kills a program's processes; callable from any thread, any number of times. `leader_gone`: the program itself
/// has exited and was reaped, so only what it left behind is signalled (and nothing, if its process id is in use
/// again).
pub trait Kill: Send + Sync {
    /// SIGHUP to every process the program started. Quick.
    fn hangup(&self, leader_gone: bool) -> io::Result<()>;
    /// SIGKILL to what is left after a grace period; blocks for that period at most.
    fn finish(&self, leader_gone: bool) -> io::Result<()>;
}

pub type Killer = Arc<dyn Kill>;
/// Waits for a program's exit.
pub type Waiter = Box<dyn FnOnce() -> io::Result<Option<i32>> + Send>;

/// A terminal emulator's state, fed the program's output.
pub trait Grid: Send {
    /// Applies the program's output; returns the replies to the program's queries (the daemon answers them, clients
    /// never do).
    fn feed(&mut self, bytes: &[u8]) -> Vec<u8>;
    /// Bytes that, written to a fresh xterm.js of the same size, redraw this state.
    fn snapshot(&mut self) -> Vec<u8>;
    /// This state, to be encoded later (off the lock the output is fed under). A grid that describes itself as a
    /// [`snapshot::Model`] gives that, so the encoding can drop scrollback to stay within a budget.
    fn capture(&mut self) -> Capture {
        Capture::Bytes(self.snapshot())
    }
    fn resize(&mut self, cols: u16, rows: u16);
    /// `(cols, rows)`.
    fn size(&self) -> (u16, u16);
    /// Forgets everything but the size (and the colours): a fresh start after a feed failed.
    fn reset(&mut self);
    /// The colours the program's colour queries are answered with. A grid that answers no queries ignores them.
    fn set_colours(&mut self, _colours: queries::Colours) {}
    /// The last title the program set (OSC 0 or 2) since the last call. A grid that reads no titles has none.
    fn take_title(&mut self) -> Option<String> {
        None
    }
    /// Whether the program asked for bracketed paste (`ESC[?2004h`). A grid that keeps no modes says no.
    fn bracketed_paste(&self) -> bool {
        false
    }
}

/// The grid's state at a chunk: a viewer writes `bytes` to a fresh terminal of `cols` x `rows`, then applies the chunks
/// numbered `chunk + 1`, `chunk + 2`, ... from its [`Subscription`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub chunk: u32,
    pub cols: u16,
    pub rows: u16,
    pub bytes: Vec<u8>,
}

/// A grid's state, taken under the terminal's lock and encoded after it.
pub enum Capture {
    Model(Box<snapshot::Model>),
    /// Already encoded (a grid with no model, as tests' replay grid): sent as it is.
    Bytes(Vec<u8>),
}

/// A snapshot not encoded yet: its chunk and size are fixed (a viewer is told them at once), its bytes are built
/// later, off the runtime.
pub struct Pending {
    pub chunk: u32,
    pub cols: u16,
    pub rows: u16,
    capture: Capture,
}

impl Pending {
    /// The snapshot, within `max` bytes when the grid gave a model (see [`snapshot::encode_within`]).
    pub fn build(self, max: usize) -> Snapshot {
        let bytes = match self.capture {
            Capture::Model(model) => snapshot::encode_within(&model, max),
            Capture::Bytes(bytes) => bytes,
        };
        Snapshot { chunk: self.chunk, cols: self.cols, rows: self.rows, bytes }
    }
}

/// What a subscription yields, in the order the terminal saw it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Next {
    /// Output. Chunk numbers count up from the snapshot's and wrap at `u32::MAX`.
    Chunk { chunk: u32, bytes: Bytes },
    /// The terminal was resized here: the chunks after it were written at the new size.
    Resized { cols: u16, rows: u16 },
    /// The subscription fell more than [`SUBSCRIPTION_CAPACITY`] items behind and was dropped; subscribe again.
    Lagged,
    /// The program's output ended or the terminal was closed.
    Closed,
}

/// A viewer's stream of [`Next`] items after its snapshot.
pub struct Subscription {
    rx: mpsc::Receiver<Next>,
    lagged: Arc<AtomicBool>,
}

impl Subscription {
    pub async fn next(&mut self) -> Next {
        // A lagged subscription skips what it still holds: its owner starts again from a fresh snapshot anyway.
        if self.lagged.load(Ordering::Acquire) {
            return Next::Lagged;
        }
        match self.rx.recv().await {
            Some(next) => next,
            None if self.lagged.load(Ordering::Acquire) => Next::Lagged,
            None => Next::Closed,
        }
    }
}

struct Subscriber {
    tx: mpsc::Sender<Next>,
    lagged: Arc<AtomicBool>,
}

struct State {
    grid: Box<dyn Grid>,
    /// The number of the last chunk fed to the grid.
    chunk: u32,
    subscribers: Vec<Subscriber>,
    /// The output ended or the terminal was closed: no subscriber is kept.
    ended: bool,
    /// What the grid answers colour queries with.
    colours: queries::Colours,
}

impl State {
    /// Hands `next` to every subscriber without waiting; a full one is dropped and told it lagged.
    fn publish(&mut self, next: Next) {
        self.subscribers.retain(|s| match s.tx.try_send(next.clone()) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                s.lagged.store(true, Ordering::Release);
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        });
    }
}

/// A pty, its grid, and the subscriptions of its viewers.
pub struct Terminal {
    /// Fair (`parking_lot`): the output thread, letting go of it between slices, hands it to a waiting attach or
    /// resize instead of taking it straight back.
    state: parking_lot::Mutex<State>,
    /// For resizes and what is in front only: the kill and the wait are apart from it, so neither blocks the other.
    process: Mutex<Box<dyn PtyProcess>>,
    kill: Killer,
    /// The second half of a close's kill, while it runs: the exit is reported after it.
    finishing: Mutex<Option<thread::JoinHandle<()>>>,
    /// The grid has failed once: said once, not on every failure.
    grid_failed: AtomicBool,
    input: Arc<InputQueue>,
    exit: watch::Sender<Option<Option<i32>>>,
    /// The program's latest title (OSC 0 or 2).
    title: watch::Sender<Option<String>>,
    /// Its program's process id and pty, from the spawn.
    pid: Option<u32>,
    tty: Option<PathBuf>,
}

impl Terminal {
    /// Starts `spec` on a pty from `backend`, with `grid` mirroring its output.
    pub fn spawn(backend: &dyn PtyBackend, grid: Box<dyn Grid>, spec: SpawnSpec) -> io::Result<Arc<Terminal>> {
        Terminal::spawn_coloured(backend, grid, spec, queries::Colours::default())
    }

    /// [`Terminal::spawn`], with the program's colour queries answered with `colours` from its first byte.
    pub fn spawn_coloured(
        backend: &dyn PtyBackend,
        mut grid: Box<dyn Grid>,
        spec: SpawnSpec,
        colours: queries::Colours,
    ) -> io::Result<Arc<Terminal>> {
        grid.set_colours(colours);
        let spec = SpawnSpec { cols: spec.cols.max(MIN_COLS), rows: spec.rows.max(1), ..spec };
        if grid.size() != (spec.cols, spec.rows) {
            grid.resize(spec.cols, spec.rows);
        }
        let mut process = backend.spawn(&spec)?;
        let reader = process.reader();
        let writer = process.writer();
        let kill = process.killer();
        let waiter = process.waiter();
        let (pid, tty) = (process.pid(), process.tty_name());
        let terminal = Arc::new(Terminal {
            state: parking_lot::Mutex::new(State { grid, chunk: 0, subscribers: Vec::new(), ended: false, colours }),
            process: Mutex::new(process),
            kill,
            finishing: Mutex::new(None),
            grid_failed: AtomicBool::new(false),
            input: Arc::new(InputQueue::default()),
            exit: watch::channel(None).0,
            title: watch::channel(None).0,
            pid,
            tty,
        });
        let input = terminal.input.clone();
        thread::Builder::new().name("pty-writer".into()).spawn(move || input.drain(writer))?;
        let seen = terminal.input.clone();
        // One thread reads, another feeds the grid: the reads that pile up while a chunk is fed become one chunk, so a
        // program writing many small pieces does not overrun its subscribers with tiny chunks.
        let (reads, queued) = std::sync::mpsc::sync_channel(READ_QUEUE);
        thread::Builder::new().name("pty-reader".into()).spawn(move || read_loop(reader, reads, &seen))?;
        let feeding = terminal.clone();
        thread::Builder::new().name("pty-output".into()).spawn(move || feeding.output_loop(queued, waiter))?;
        Ok(terminal)
    }

    /// The program's process id: it leads the session of everything the program started.
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// The path of the program's controlling terminal.
    pub fn tty_name(&self) -> Option<PathBuf> {
        self.tty.clone()
    }

    /// What the program started and put in front, now; `None` for a shell at its prompt, or a program that ended.
    pub fn foreground(&self) -> Option<Foreground> {
        if self.exit.borrow().is_some() {
            return None;
        }
        self.process.lock().unwrap_or_else(|e| e.into_inner()).foreground()
    }

    /// The folder the program in front works in, which `cd` changes; `None` once the terminal's own program ended.
    pub fn front_folder(&self) -> Option<PathBuf> {
        if self.exit.borrow().is_some() {
            return None;
        }
        self.process.lock().unwrap_or_else(|e| e.into_inner()).front_folder()
    }

    /// Whether the program has bracketed paste on now.
    pub fn bracketed_paste(&self) -> bool {
        self.state.lock().grid.bracketed_paste()
    }

    /// The current snapshot (within [`snapshot::BUDGET`]) and a subscription to everything after it.
    pub fn subscribe(&self) -> (Snapshot, Subscription) {
        let (pending, subscription) = self.subscribe_pending();
        (pending.build(snapshot::BUDGET), subscription)
    }

    /// The grid's state and a subscription to everything after it, taken under one lock: no chunk is lost or doubled
    /// between the two. Encoding the state is left to the caller, outside the lock.
    pub fn subscribe_pending(&self) -> (Pending, Subscription) {
        let (tx, rx) = mpsc::channel(SUBSCRIPTION_CAPACITY);
        let lagged = Arc::new(AtomicBool::new(false));
        let mut state = self.state.lock();
        // A silent terminal publishes nothing, so dropped subscriptions are let go here too.
        state.subscribers.retain(|s| !s.tx.is_closed());
        let (cols, rows) = state.grid.size();
        let pending = Pending { chunk: state.chunk, cols, rows, capture: state.grid.capture() };
        if !state.ended {
            state.subscribers.push(Subscriber { tx, lagged: lagged.clone() });
        }
        (pending, Subscription { rx, lagged })
    }

    /// Queues `data` for the program and returns at once. `WouldBlock` when [`INPUT_QUEUE_BYTES`] are already queued
    /// (a program that stopped reading its input); `BrokenPipe` once the terminal is closed or its program gone.
    pub fn write(&self, data: &[u8]) -> io::Result<()> {
        self.input.push(data.to_vec())
    }

    /// Queues `parts` together, the writer waiting before each after the first as `wait` says (the program read the
    /// part before and settled): whatever is written after this call goes in after the last part, never between them,
    /// and no caller waits. All or none: a queue too full for them all takes none.
    pub fn write_parts(&self, parts: &[Vec<u8>], wait: AfterOutput) -> io::Result<()> {
        self.input.push_parts(parts.to_vec(), wait)
    }

    /// Resizes the pty and the grid (to [`MIN_COLS`] at least); every subscription gets [`Next::Resized`] in its
    /// place among the chunks.
    pub fn resize(&self, cols: u16, rows: u16) {
        let (cols, rows) = (cols.max(MIN_COLS), rows.max(1));
        let mut state = self.state.lock();
        if state.grid.size() == (cols, rows) {
            return;
        }
        state.grid.resize(cols, rows);
        // Under the state lock, so no chunk can slip between the pty's resize and the grid's.
        if let Err(e) = lock(&self.process).resize(cols, rows) {
            eprintln!("terminal: pty resize failed: {e}");
        }
        state.publish(Next::Resized { cols, rows });
    }

    /// The colours the program's colour queries (OSC 10, 11, 12) are answered with from now on.
    pub fn set_colours(&self, colours: queries::Colours) {
        let mut state = self.state.lock();
        state.colours = colours;
        state.grid.set_colours(colours);
    }

    /// The program's titles: only the latest is kept, so a reader that lags gets the newest.
    pub fn on_title(&self) -> watch::Receiver<Option<String>> {
        self.title.subscribe()
    }

    pub fn colours(&self) -> queries::Colours {
        self.state.lock().colours
    }

    pub fn size(&self) -> (u16, u16) {
        self.state.lock().grid.size()
    }

    /// The output ended (the program exited, closed the pty, or the terminal was closed): no subscription carries
    /// anything from here, a resize included.
    pub fn output_ended(&self) -> bool {
        self.state.lock().ended
    }

    /// Subscriptions held.
    #[cfg(test)]
    fn subscribers(&self) -> usize {
        self.state.lock().subscribers.len()
    }

    /// Bytes queued for the program, being written included.
    #[cfg(test)]
    fn input_bytes(&self) -> usize {
        lock(&self.input.inner).bytes
    }

    /// `None` while the program runs, then `Some(code)` (`Some(None)` when a signal ended it).
    pub fn on_exit(&self) -> watch::Receiver<Option<Option<i32>>> {
        self.exit.subscribe()
    }

    /// Ends every subscription, drops queued input and kills everything the program started: SIGHUP now, SIGKILL to
    /// what is left after a grace period, on a thread of its own so the caller does not wait. `on_exit` reports when
    /// the program is gone and, if it was still running, once that kill has finished.
    pub fn close(&self) {
        self.input.close();
        self.end();
        // Even when the output has ended (a program can close the pty and run on), and even after the program exited:
        // what it started may still run.
        let leader_gone = self.exit.borrow().is_some();
        // Held from before the hangup until the kill's handle is in: the program can die on the hangup and be reaped at
        // once, and the reader must then find the kill to wait for, not announce the exit while it runs.
        let mut finishing = lock(&self.finishing);
        if let Err(e) = self.kill.hangup(leader_gone) {
            eprintln!("terminal: hangup failed: {e}");
        }
        let kill = self.kill.clone();
        let spawned = thread::Builder::new().name("pty-kill".into()).spawn(move || {
            if let Err(e) = kill.finish(leader_gone) {
                eprintln!("terminal: kill failed: {e}");
            }
        });
        match spawned {
            Ok(handle) => *finishing = Some(handle),
            Err(e) => eprintln!("terminal: no thread to finish the kill: {e}"),
        }
    }

    fn end(&self) {
        let mut state = self.state.lock();
        state.ended = true;
        state.subscribers.clear(); // dropping the senders: each subscription yields `Closed`
    }

    fn output_loop(self: Arc<Self>, queued: std::sync::mpsc::Receiver<Vec<u8>>, waiter: Waiter) {
        // The start of a character the last chunk cut: a chunk never ends inside a character, as xterm.js 6 loses a
        // three-byte one whose first two bytes end a write.
        let mut pending: Vec<u8> = Vec::new();
        let mut last = std::time::Instant::now() - GATHER;
        let mut last_reads = 0;
        while let Ok(read) = queued.recv() {
            pending.extend_from_slice(&read);
            let mut reads = 1;
            let streaming = last_reads > 1 && last.elapsed() < GATHER;
            let until = std::time::Instant::now() + if streaming { GATHER } else { std::time::Duration::ZERO };
            while pending.len() < CHUNK_BYTES {
                let left = until.saturating_duration_since(std::time::Instant::now());
                let more = if left.is_zero() { queued.try_recv().ok() } else { queued.recv_timeout(left).ok() };
                match more {
                    Some(more) => {
                        pending.extend_from_slice(&more);
                        reads += 1;
                    }
                    None => break,
                }
            }
            last = std::time::Instant::now();
            last_reads = reads;
            let whole = pending.len() - incomplete_utf8_tail(&pending);
            self.output(&pending[..whole]);
            pending.drain(..whole);
        }
        self.output(&pending);
        self.end();
        self.input.close();
        // No lock held: close() can still kill the program, and resize() still reaches the pty.
        let code = waiter().unwrap_or_else(|e| {
            eprintln!("terminal: wait failed: {e}");
            None
        });
        // A close in progress finishes its kill first, so whoever waits for the exit (the daemon, before it exits)
        // also waits for what ignored the hangup.
        let finishing = lock(&self.finishing).take();
        if let Some(finishing) = finishing {
            let _ = finishing.join();
        }
        self.exit.send_replace(Some(code));
    }

    /// The program's output, a slice at a time, each its own chunk, the terminal's lock let go in between: an attach, a
    /// snapshot or a resize waits for one slice's digest at most, however costly the output is to digest.
    fn output(&self, bytes: &[u8]) {
        let mut rest = bytes;
        while !rest.is_empty() {
            let mut n = rest.len().min(FEED_SLICE);
            // Between characters (xterm.js loses one split across writes): back over its continuation bytes.
            let mut back = 0;
            while n < rest.len() && back < 3 && rest[n] & 0xC0 == 0x80 {
                n -= 1;
                back += 1;
            }
            self.output_slice(&rest[..n]);
            rest = &rest[n..];
        }
    }

    fn output_slice(&self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let replies = {
            let mut state = self.state.lock();
            // A grid bug must not end this thread: the program would block on a full pty and never be reaped.
            let fed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| state.grid.feed(bytes)));
            let replies = fed.unwrap_or_else(|_| {
                if !self.grid_failed.swap(true, Ordering::AcqRel) {
                    eprintln!("terminal: the grid failed on the program's output; it starts again from a blank screen");
                }
                state.grid.reset();
                let colours = state.colours;
                state.grid.set_colours(colours);
                // Every viewer holds the old state: each one lags, so it attaches again for the fresh snapshot.
                for s in state.subscribers.drain(..) {
                    s.lagged.store(true, Ordering::Release);
                }
                Vec::new()
            });
            state.chunk = state.chunk.wrapping_add(1);
            let chunk = state.chunk;
            state.publish(Next::Chunk { chunk, bytes: Bytes::copy_from_slice(bytes) });
            if let Some(title) = state.grid.take_title() {
                self.title.send_replace(Some(title));
            }
            // Handed to whoever waits (an attach, a resize) rather than taken straight back for the next slice.
            parking_lot::MutexGuard::unlock_fair(state);
            replies
        };
        if !replies.is_empty() {
            // Answers to the program's queries count against the input cap: dropped when it is full (the program is not
            // reading anyway), so a program that asks forever cannot grow the daemon's memory.
            let _ = self.input.push(replies);
        }
    }
}

/// Reads the program's output until it ends (EOF, or EIO once the last holder of the pty's other side closed it).
/// Each read tells the input queue the program wrote (a part waiting on its output goes by it).
fn read_loop(mut reader: Box<dyn Read + Send>, reads: std::sync::mpsc::SyncSender<Vec<u8>>, input: &InputQueue) {
    let mut buf = vec![0u8; READ_BUFFER_BYTES];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                input.output_seen();
                if reads.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

/// The grid terminals use: alacritty, which passed every gating fixture of the fidelity harness. vt100 failed most cuts of
/// four: it has no charsets, counts an emoji with VS16 as two cells (xterm.js: one), keeps no saved cursor, strike or
/// underline styles, and loses wrapped flags.
pub fn default_grid(cols: u16, rows: u16) -> Box<dyn Grid> {
    Box::new(grid::AlacrittyGrid::new(cols, rows))
}

/// How many bytes at the end of `bytes` start a UTF-8 character that is not complete yet.
pub(crate) fn incomplete_utf8_tail(bytes: &[u8]) -> usize {
    for back in 1..=bytes.len().min(3) {
        let b = bytes[bytes.len() - back];
        let length = match b {
            0x80..=0xbf => continue,
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => return 0,
        };
        return if length > back { back } else { 0 };
    }
    0
}

/// A poisoned lock means a thread panicked mid-update; the state is still the best there is.
fn lock<T: ?Sized>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// How a part queued after another waits for the program: until it has written output since the part before (it
/// read it and redrew) and then been quiet for `quiet`, or `cap` after the part before was written at most.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AfterOutput {
    pub quiet: std::time::Duration,
    pub cap: std::time::Duration,
}

/// The program's pending input, drained by one writer thread so no caller waits on the pty.
#[derive(Default)]
struct InputQueue {
    inner: Mutex<InputInner>,
    ready: Condvar,
    /// How many reads of the program's output so far, and when the latest came.
    output: Mutex<(u64, Option<std::time::Instant>)>,
}

#[derive(Default)]
struct InputInner {
    /// Each part, with how the writer waits before writing it (a delivery's Enter, after its text).
    queue: VecDeque<(Vec<u8>, Option<AfterOutput>)>,
    /// Queued plus being written.
    bytes: usize,
    closed: bool,
}

impl InputQueue {
    fn push(&self, data: Vec<u8>) -> io::Result<()> {
        let mut inner = lock(&self.inner);
        if inner.closed {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "terminal closed"));
        }
        if inner.bytes + data.len() > INPUT_QUEUE_BYTES {
            return Err(io::Error::new(io::ErrorKind::WouldBlock, "the program is not reading its input"));
        }
        inner.bytes += data.len();
        inner.queue.push_back((data, None));
        self.ready.notify_one();
        Ok(())
    }

    /// Queues `parts` in one step (all or none), the writer waiting as `wait` says before each after the first.
    fn push_parts(&self, parts: Vec<Vec<u8>>, wait: AfterOutput) -> io::Result<()> {
        let mut inner = lock(&self.inner);
        if inner.closed {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "terminal closed"));
        }
        let size: usize = parts.iter().map(Vec::len).sum();
        if inner.bytes + size > INPUT_QUEUE_BYTES {
            return Err(io::Error::new(io::ErrorKind::WouldBlock, "the program is not reading its input"));
        }
        inner.bytes += size;
        for (i, part) in parts.into_iter().enumerate() {
            inner.queue.push_back((part, (i > 0).then_some(wait)));
        }
        self.ready.notify_one();
        Ok(())
    }

    /// Waits until the program has shown output since the part before (written at `before`) and then been quiet for
    /// `wait.quiet`, or `wait.cap` after that part. False when the queue closed meanwhile.
    fn settled(&self, wait: AfterOutput, before: (u64, std::time::Instant)) -> bool {
        const POLL: std::time::Duration = std::time::Duration::from_millis(5);
        loop {
            if lock(&self.inner).closed {
                return false;
            }
            let now = std::time::Instant::now();
            if now.saturating_duration_since(before.1) >= wait.cap {
                return true;
            }
            let (count, latest) = *lock(&self.output);
            if count > before.0 && latest.is_some_and(|at| now.saturating_duration_since(at) >= wait.quiet) {
                return true;
            }
            thread::sleep(POLL);
        }
    }

    /// The program wrote output (one read of it).
    fn output_seen(&self) {
        let mut output = lock(&self.output);
        *output = (output.0 + 1, Some(std::time::Instant::now()));
    }

    fn close(&self) {
        let mut inner = lock(&self.inner);
        inner.closed = true;
        inner.queue.clear();
        self.ready.notify_all();
    }

    fn drain(&self, mut writer: Box<dyn Write + Send>) {
        // The output count when the part before was written, and when it was.
        let mut before = (0, std::time::Instant::now());
        loop {
            let (data, wait) = {
                let mut inner = lock(&self.inner);
                loop {
                    if inner.closed {
                        return;
                    }
                    if let Some(part) = inner.queue.pop_front() {
                        break part;
                    }
                    inner = self.ready.wait(inner).unwrap_or_else(|e| e.into_inner());
                }
            };
            // Only this thread waits: what is queued meanwhile stays behind this part.
            if let Some(wait) = wait
                && !self.settled(wait, before)
            {
                return;
            }
            let written = writer.write_all(&data).and_then(|()| writer.flush());
            // Counted once the part is all written: output drawn while a big part was still going in (before its tail,
            // which may hold the typed line) does not count as having read it.
            before = (lock(&self.output).0, std::time::Instant::now());
            let mut inner = lock(&self.inner);
            inner.bytes -= data.len();
            if written.is_err() {
                inner.closed = true;
                inner.queue.clear();
                return;
            }
        }
    }
}

/// The child's environment from the daemon's (`base`): without the daemon's own `AGENTLOFT_*` variables (its token
/// must not reach the program) but for `AGENTLOFT_DATA_DIR`, so that `aloft` in a tab of a daemon started on another
/// data folder reaches that daemon, not the default folder's; with `TERM` and `COLORTERM` for xterm.js, and a UTF-8 character locale when the
/// inherited one is not (dead keys and wide characters need it).
pub fn child_env(base: &[(String, String)]) -> Vec<(String, String)> {
    const FORCED: [&str; 2] = ["TERM", "COLORTERM"];
    let mut env: Vec<(String, String)> =
        base.iter().filter(|(k, _)| !daemons_own(k) && !FORCED.contains(&k.as_str())).cloned().collect();
    env.push(("TERM".into(), "xterm-256color".into()));
    env.push(("COLORTERM".into(), "truecolor".into()));

    let get = |key: &str| env.iter().find(|(k, v)| k == key && !v.is_empty()).map(|(_, v)| v.clone());
    // The character locale in force: LC_ALL wins over LC_CTYPE, which wins over LANG.
    let ctype = get("LC_ALL").or_else(|| get("LC_CTYPE")).or_else(|| get("LANG"));
    if !ctype.as_deref().is_some_and(is_utf8_locale) {
        // A non-UTF-8 LC_ALL would override LC_CTYPE, so it goes; the other categories fall back to LANG.
        env.retain(|(k, _)| k != "LC_ALL" && k != "LC_CTYPE");
        env.push(("LC_CTYPE".into(), UTF8_LOCALE.into()));
    }
    env
}

/// A variable of the daemon's own that no child gets: every `AGENTLOFT_` one but the data folder.
fn daemons_own(name: &str) -> bool {
    name.starts_with("AGENTLOFT_") && name != agentloft_protocol::paths::DATA_DIR_VAR
}

/// A UTF-8 locale every supported system has.
#[cfg(target_os = "macos")]
const UTF8_LOCALE: &str = "en_US.UTF-8";
#[cfg(not(target_os = "macos"))]
const UTF8_LOCALE: &str = "C.UTF-8";

fn is_utf8_locale(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains("utf-8") || lower.contains("utf8")
}

#[cfg(test)]
mod tests;
