//! Test doubles behind the terminal's traits: a pty that runs nothing ([`FakeBackend`]) and a grid whose snapshot is
//! the stream it was fed ([`ReplayGrid`]). Both are cheap and deterministic. Everything that can produce output has a
//! cap, so a broken test fails in seconds instead of filling memory.

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;

use super::{Grid, Kill, Killer, PtyBackend, PtyProcess, SpawnSpec, Waiter};

/// The most output one fake program produces in total, flood included.
pub const FAKE_OUTPUT_CAP: usize = 16 << 20;
/// Output the fake pty holds before the producer waits for the reader, as a real pty's buffer does.
const PIPE_BYTES: usize = 64 * 1024;

/// What a fake program does.
#[derive(Debug, Clone, Default)]
pub struct FakeScript {
    /// Output produced at start, chunk by chunk.
    pub output: Vec<Vec<u8>>,
    /// Then this chunk again and again, until killed or [`FAKE_OUTPUT_CAP`] bytes in total.
    pub flood: Option<Vec<u8>>,
    /// A pause between two flood chunks (none: as fast as the pipe takes them). Longer than the terminal's gathering
    /// window, it makes each flood chunk a chunk of its own.
    pub flood_pause: Option<std::time::Duration>,
    /// Input is echoed back as output, as `cat` on a pty does.
    pub echo: bool,
    /// Each piece of `output` waits for an input of its own (or [`FAKE_START_WAIT`]), so a test can subscribe before
    /// the output starts and take each piece as a read of its own.
    pub wait_for_input: bool,
    /// Writes block until the program is killed: a program that stopped reading its input.
    pub stall_writes: bool,
    /// The output ends (end of file) once produced, while the program runs on: on Linux, a program that closed every
    /// descriptor of the pty.
    pub close_output: bool,
    /// Exit with this status once the output above is produced (`Some(None)`: as if by a signal). `None`: run until
    /// killed.
    pub exit: Option<Option<i32>>,
    /// The spawn fails: a program that cannot start.
    pub fail_spawn: bool,
    /// The hangup is ignored: only the kill after [`FAKE_HANGUP_GRACE`] ends the program.
    pub ignore_hangup: bool,
    /// The program dies on the hangup, but a job it started ignores it: only the kill after [`FAKE_HANGUP_GRACE`]
    /// ends the job ([`FakeLog::jobs_killed`]). The hangup call returns a fifth of that grace after the program
    /// died, as a signal to a large process group can take a while: whoever reaps the program gets there first.
    pub job_ignores_hangup: bool,
}

/// How long a program that ignores the hangup lives on after it, before the kill ends it.
pub const FAKE_HANGUP_GRACE: std::time::Duration = std::time::Duration::from_secs(1);

/// What every fake program of a backend saw.
#[derive(Debug, Default)]
pub struct FakeLog {
    spawns: Mutex<Vec<SpawnSpec>>,
    writes: Mutex<Vec<u8>>,
    resizes: Mutex<Vec<(u16, u16)>>,
    kills: AtomicUsize,
    jobs_killed: AtomicUsize,
}

impl FakeLog {
    pub fn spawns(&self) -> Vec<SpawnSpec> {
        lock(&self.spawns).clone()
    }
    /// Every byte that reached a program's input, in order.
    pub fn writes(&self) -> Vec<u8> {
        lock(&self.writes).clone()
    }
    pub fn resizes(&self) -> Vec<(u16, u16)> {
        lock(&self.resizes).clone()
    }
    pub fn kills(&self) -> usize {
        self.kills.load(Ordering::SeqCst)
    }
    /// Jobs that ignored the hangup ([`FakeScript::job_ignores_hangup`]) and were killed after the grace.
    pub fn jobs_killed(&self) -> usize {
        self.jobs_killed.load(Ordering::SeqCst)
    }
}

/// A [`PtyBackend`] whose programs follow a [`FakeScript`] and record into a shared [`FakeLog`].
pub struct FakeBackend {
    pub script: FakeScript,
    pub log: Arc<FakeLog>,
}

impl FakeBackend {
    pub fn new(script: FakeScript) -> Self {
        FakeBackend { script, log: Arc::default() }
    }
}

impl PtyBackend for FakeBackend {
    fn spawn(&self, spec: &SpawnSpec) -> io::Result<Box<dyn PtyProcess>> {
        if self.script.fail_spawn {
            return Err(io::Error::new(io::ErrorKind::NotFound, "no such program"));
        }
        lock(&self.log.spawns).push(spec.clone());
        let pipe = Arc::new(Pipe::default());
        let life = Arc::new(Life::default());
        let script = self.script.clone();
        let input = Arc::new(Gate::default());
        let (out, alive, started) = (pipe.clone(), life.clone(), input.clone());
        thread::Builder::new().name("fake-pty-output".into()).spawn(move || {
            let gate = script.wait_for_input.then_some(&*started);
            produce(&script, &out, &alive, gate)
        })?;
        Ok(Box::new(FakeProcess {
            pipe,
            life,
            input,
            log: self.log.clone(),
            echo: self.script.echo,
            stall_writes: self.script.stall_writes,
            ignore_hangup: self.script.ignore_hangup,
            job_ignores_hangup: self.script.job_ignores_hangup,
        }))
    }
}

fn produce(script: &FakeScript, pipe: &Pipe, life: &Life, gate: Option<&Gate>) {
    let mut total = 0;
    for (i, chunk) in script.output.iter().enumerate() {
        if let Some(gate) = gate {
            gate.wait(i + 1, FAKE_START_WAIT);
        }
        total += chunk.len();
        if total > FAKE_OUTPUT_CAP || !pipe.push(chunk) {
            return;
        }
    }
    if let Some(chunk) = script.flood.as_ref().filter(|c| !c.is_empty()) {
        while total + chunk.len() <= FAKE_OUTPUT_CAP && pipe.push(chunk) {
            total += chunk.len();
            if let Some(pause) = script.flood_pause {
                std::thread::sleep(pause);
            }
        }
    }
    if let Some(status) = script.exit {
        life.exit(status);
        pipe.close();
    } else if script.close_output {
        pipe.close();
    }
}

struct FakeProcess {
    pipe: Arc<Pipe>,
    life: Arc<Life>,
    input: Arc<Gate>,
    log: Arc<FakeLog>,
    echo: bool,
    stall_writes: bool,
    ignore_hangup: bool,
    job_ignores_hangup: bool,
}

impl PtyProcess for FakeProcess {
    fn reader(&mut self) -> Box<dyn Read + Send> {
        Box::new(PipeReader(self.pipe.clone()))
    }

    fn writer(&mut self) -> Box<dyn Write + Send> {
        Box::new(FakeWriter {
            pipe: self.pipe.clone(),
            life: self.life.clone(),
            input: self.input.clone(),
            log: self.log.clone(),
            echo: self.echo,
            stall: self.stall_writes,
        })
    }

    fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        lock(&self.log.resizes).push((cols, rows));
        Ok(())
    }

    fn killer(&mut self) -> Killer {
        Arc::new(FakeKill {
            log: self.log.clone(),
            life: self.life.clone(),
            pipe: self.pipe.clone(),
            ignore_hangup: self.ignore_hangup,
            job: self.job_ignores_hangup.then(|| Arc::new(AtomicBool::new(true))),
        })
    }

    fn waiter(&mut self) -> Waiter {
        let life = self.life.clone();
        Box::new(move || Ok(life.wait()))
    }
}

struct FakeKill {
    log: Arc<FakeLog>,
    life: Arc<Life>,
    pipe: Arc<Pipe>,
    ignore_hangup: bool,
    /// The job of [`FakeScript::job_ignores_hangup`]: alive while true.
    job: Option<Arc<AtomicBool>>,
}

impl Kill for FakeKill {
    fn hangup(&self, leader_gone: bool) -> io::Result<()> {
        // A fake program starts nothing that could outlive it.
        if leader_gone {
            return Ok(());
        }
        self.log.kills.fetch_add(1, Ordering::SeqCst);
        if !self.ignore_hangup {
            self.life.exit(None);
            self.pipe.close();
        }
        if self.job.is_some() {
            thread::sleep(FAKE_HANGUP_GRACE / 5);
        }
        Ok(())
    }

    fn finish(&self, leader_gone: bool) -> io::Result<()> {
        if self.ignore_hangup && !leader_gone {
            thread::sleep(FAKE_HANGUP_GRACE);
            self.life.exit(None);
            self.pipe.close();
        }
        if let Some(job) = &self.job {
            thread::sleep(FAKE_HANGUP_GRACE);
            if job.swap(false, Ordering::SeqCst) {
                self.log.jobs_killed.fetch_add(1, Ordering::SeqCst);
            }
        }
        Ok(())
    }
}

struct FakeWriter {
    pipe: Arc<Pipe>,
    life: Arc<Life>,
    input: Arc<Gate>,
    log: Arc<FakeLog>,
    echo: bool,
    stall: bool,
}

impl Write for FakeWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.stall {
            self.life.wait();
        }
        if self.life.exited() {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "the fake program exited"));
        }
        lock(&self.log.writes).extend_from_slice(buf);
        self.input.open();
        if self.echo {
            self.pipe.push(buf);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// How long a fake program that waits for input waits at most for each piece before it goes on anyway.
pub const FAKE_START_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// Counts the inputs (writes) the program got.
#[derive(Default)]
struct Gate {
    inputs: Mutex<usize>,
    changed: Condvar,
}

impl Gate {
    fn open(&self) {
        *lock(&self.inputs) += 1;
        self.changed.notify_all();
    }

    /// Until `n` inputs came, or `at_most` passed.
    fn wait(&self, n: usize, at_most: std::time::Duration) {
        let inputs = lock(&self.inputs);
        let _ = self.changed.wait_timeout_while(inputs, at_most, |inputs| *inputs < n);
    }
}

/// The program's exit status, once it has one.
#[derive(Default)]
struct Life {
    status: Mutex<Option<Option<i32>>>,
    changed: Condvar,
}

impl Life {
    fn exit(&self, status: Option<i32>) {
        let mut s = lock(&self.status);
        if s.is_none() {
            *s = Some(status);
        }
        self.changed.notify_all();
    }

    fn exited(&self) -> bool {
        lock(&self.status).is_some()
    }

    fn wait(&self) -> Option<i32> {
        let mut s = lock(&self.status);
        loop {
            if let Some(status) = *s {
                return status;
            }
            s = self.changed.wait(s).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// The pty's output side: bounded like a real pty's buffer, end of file once closed and drained.
#[derive(Default)]
struct Pipe {
    inner: Mutex<PipeInner>,
    changed: Condvar,
}

#[derive(Default)]
struct PipeInner {
    chunks: VecDeque<Vec<u8>>,
    bytes: usize,
    closed: bool,
}

impl Pipe {
    /// Waits for room; false once closed.
    fn push(&self, data: &[u8]) -> bool {
        let mut inner = lock(&self.inner);
        while !inner.closed && inner.bytes >= PIPE_BYTES {
            inner = self.changed.wait(inner).unwrap_or_else(|e| e.into_inner());
        }
        if inner.closed {
            return false;
        }
        inner.bytes += data.len();
        inner.chunks.push_back(data.to_vec());
        self.changed.notify_all();
        true
    }

    fn close(&self) {
        lock(&self.inner).closed = true;
        self.changed.notify_all();
    }
}

struct PipeReader(Arc<Pipe>);

impl Read for PipeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let pipe = &self.0;
        let mut inner = lock(&pipe.inner);
        loop {
            if let Some(front) = inner.chunks.front_mut() {
                let n = buf.len().min(front.len());
                buf[..n].copy_from_slice(&front[..n]);
                front.drain(..n);
                if front.is_empty() {
                    inner.chunks.pop_front();
                }
                inner.bytes -= n;
                pipe.changed.notify_all();
                return Ok(n);
            }
            if inner.closed {
                return Ok(0);
            }
            inner = pipe.changed.wait(inner).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// A grid for tests of what is around the grid: its snapshot is the stream it was fed, which a fresh terminal of the
/// same size redraws exactly. It answers no query. Past [`REPLAY_CAP`] bytes it keeps only the newest, so its
/// snapshot is then no longer exact: tests that flood use the real grid.
pub struct ReplayGrid {
    stream: VecDeque<u8>,
    cols: u16,
    rows: u16,
}

/// The most a [`ReplayGrid`] keeps.
pub const REPLAY_CAP: usize = 4 << 20;

impl ReplayGrid {
    pub fn new(cols: u16, rows: u16) -> Self {
        ReplayGrid { stream: VecDeque::new(), cols, rows }
    }
}

impl Grid for ReplayGrid {
    fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
        self.stream.extend(bytes);
        let excess = self.stream.len().saturating_sub(REPLAY_CAP);
        self.stream.drain(..excess);
        Vec::new()
    }

    fn snapshot(&mut self) -> Vec<u8> {
        self.stream.iter().copied().collect()
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        (self.cols, self.rows) = (cols, rows);
    }

    fn size(&self) -> (u16, u16) {
        (self.cols, self.rows)
    }

    fn reset(&mut self) {
        self.stream.clear();
    }
}

fn lock<T: ?Sized>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
