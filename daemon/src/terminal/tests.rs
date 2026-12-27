use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::fake::{FakeBackend, FakeScript, ReplayGrid};
use super::*;

const WAIT: Duration = Duration::from_secs(5);

fn spec() -> SpawnSpec {
    SpawnSpec { argv: Some(vec!["fake".into()]), cwd: PathBuf::from("/"), cols: 80, rows: 24, env: Vec::new() }
}

fn start(script: FakeScript) -> (Arc<Terminal>, FakeBackend) {
    let backend = FakeBackend::new(script);
    let terminal = Terminal::spawn(&backend, Box::new(ReplayGrid::new(80, 24)), spec()).expect("spawn");
    (terminal, backend)
}

async fn next(sub: &mut Subscription) -> Next {
    tokio::time::timeout(WAIT, sub.next()).await.expect("a subscription item within the deadline")
}

async fn exited(terminal: &Terminal) -> Option<i32> {
    let mut rx = terminal.on_exit();
    let status = tokio::time::timeout(WAIT, rx.wait_for(|s| s.is_some())).await.expect("exit within the deadline");
    status.expect("the terminal outlives its exit channel").expect("checked by wait_for")
}

/// Everything a subscription yields until it closes, as bytes; checks the chunk numbers follow the snapshot's.
async fn drain(snapshot: Snapshot, mut sub: Subscription) -> Vec<u8> {
    let mut seen = snapshot.bytes;
    let mut expected = snapshot.chunk;
    loop {
        match next(&mut sub).await {
            Next::Chunk { chunk, bytes } => {
                expected = expected.wrapping_add(1);
                assert_eq!(chunk, expected, "chunks are numbered one after another from the snapshot's");
                seen.extend_from_slice(&bytes);
            }
            Next::Closed => return seen,
            other => panic!("unexpected {other:?}"),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_snapshot_plus_the_chunks_after_it_is_the_whole_output() {
    // Fewer chunks than a subscription holds, so no subscription can lag whatever the scheduling.
    let output: Vec<Vec<u8>> = (0..SUBSCRIPTION_CAPACITY / 2).map(|i| format!("{i},").into_bytes()).collect();
    let whole: Vec<u8> = output.concat();
    let (terminal, _backend) = start(FakeScript { output, exit: Some(Some(0)), ..FakeScript::default() });

    // Subscribe again and again while the program writes: no subscription may lose or double a chunk.
    let mut drains = Vec::new();
    let deadline = Instant::now() + WAIT;
    while terminal.on_exit().borrow().is_none() && Instant::now() < deadline {
        let (snapshot, sub) = terminal.subscribe();
        drains.push(tokio::spawn(drain(snapshot, sub)));
        tokio::task::yield_now().await;
    }
    assert_eq!(exited(&terminal).await, Some(0));
    assert!(!drains.is_empty());
    for d in drains {
        assert_eq!(d.await.expect("drain task"), whole);
    }
    // After the end: the snapshot holds everything and the subscription is closed at once.
    let (snapshot, mut sub) = terminal.subscribe();
    assert_eq!(snapshot.bytes, whole);
    assert_eq!(next(&mut sub).await, Next::Closed);
}

#[tokio::test]
async fn a_full_subscription_lags_and_the_reader_goes_on() {
    // Paced, so the terminal does not gather the flood into a few large chunks.
    let flood = FakeScript {
        flood: Some(vec![b'x'; 1024]),
        flood_pause: Some(Duration::from_millis(3)),
        ..FakeScript::default()
    };
    let (terminal, _backend) = start(flood);
    let (_, mut stalled) = terminal.subscribe(); // never read until it must have overflowed
    let deadline = Instant::now() + 4 * WAIT;
    loop {
        let (snapshot, _) = terminal.subscribe();
        if snapshot.chunk as usize > SUBSCRIPTION_CAPACITY + 10 {
            break;
        }
        assert!(Instant::now() < deadline, "the reader stopped at chunk {}", snapshot.chunk);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(next(&mut stalled).await, Next::Lagged);
    // The reader still runs: a fresh subscription gets new chunks.
    let (snapshot, mut fresh) = terminal.subscribe();
    match next(&mut fresh).await {
        Next::Chunk { chunk, .. } => assert_eq!(chunk, snapshot.chunk.wrapping_add(1)),
        Next::Lagged => {} // the flood can outrun even a reading subscriber; the reader still did not block
        other => panic!("unexpected {other:?}"),
    }
    terminal.close();
    assert_eq!(exited(&terminal).await, None);
}

#[tokio::test]
async fn write_never_blocks_and_answers_would_block_when_full() {
    let (terminal, backend) = start(FakeScript { stall_writes: true, ..FakeScript::default() });
    let piece = vec![b'k'; 64 * 1024];
    for _ in 0..INPUT_QUEUE_BYTES / piece.len() {
        terminal.write(&piece).expect("room in the queue");
    }
    let started = Instant::now();
    let err = terminal.write(b"one more").expect_err("the queue is full");
    assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
    assert!(started.elapsed() < Duration::from_millis(100), "write waited {:?}", started.elapsed());
    terminal.close();
    assert_eq!(exited(&terminal).await, None);
    assert_eq!(terminal.write(b"late").expect_err("closed").kind(), io::ErrorKind::BrokenPipe);
    assert_eq!(backend.log.kills(), 1);
}

#[tokio::test]
async fn input_reaches_the_program_in_order() {
    let (terminal, backend) = start(FakeScript::default());
    for part in ["he", "llo", " world"] {
        terminal.write(part.as_bytes()).expect("write");
    }
    let deadline = Instant::now() + WAIT;
    while backend.log.writes() != b"hello world" {
        assert!(Instant::now() < deadline, "the program got {:?}", String::from_utf8_lossy(&backend.log.writes()));
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    terminal.close();
}

#[tokio::test]
async fn a_resize_takes_its_place_among_the_chunks() {
    let (terminal, backend) = start(FakeScript { echo: true, ..FakeScript::default() });
    let (_, mut sub) = terminal.subscribe();
    terminal.write(b"a").expect("write");
    assert!(matches!(next(&mut sub).await, Next::Chunk { bytes, .. } if bytes.as_ref() == b"a"));
    terminal.resize(80, 24); // the current size: nothing happens
    terminal.resize(100, 30);
    terminal.write(b"b").expect("write");
    assert_eq!(next(&mut sub).await, Next::Resized { cols: 100, rows: 30 });
    assert!(matches!(next(&mut sub).await, Next::Chunk { bytes, .. } if bytes.as_ref() == b"b"));
    assert_eq!(terminal.size(), (100, 30));
    assert_eq!(backend.log.resizes(), vec![(100, 30)]);
    let (snapshot, _) = terminal.subscribe();
    assert_eq!((snapshot.cols, snapshot.rows), (100, 30));
    terminal.close();
}

#[tokio::test]
async fn close_ends_subscriptions_and_kills_the_program() {
    let (terminal, backend) = start(FakeScript { output: vec![b"hi".to_vec()], ..FakeScript::default() });
    let (_, mut sub) = terminal.subscribe();
    terminal.close();
    loop {
        match next(&mut sub).await {
            Next::Closed => break,
            Next::Chunk { .. } => continue, // output that arrived before the close
            other => panic!("unexpected {other:?}"),
        }
    }
    assert_eq!(exited(&terminal).await, None);
    assert_eq!(backend.log.kills(), 1);
    assert_eq!(backend.log.spawns(), vec![spec()]);
}

#[tokio::test]
async fn the_programs_exit_status_is_reported() {
    let (terminal, backend) =
        start(FakeScript { output: vec![b"bye".to_vec()], exit: Some(Some(3)), ..FakeScript::default() });
    assert_eq!(exited(&terminal).await, Some(3));
    terminal.close(); // after the exit: nothing left to kill
    assert_eq!(backend.log.kills(), 0);
}

fn env(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

fn value<'a>(env: &'a [(String, String)], key: &str) -> Option<&'a str> {
    env.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

#[test]
fn child_env_drops_the_daemons_variables_and_sets_the_terminal() {
    let out = child_env(&env(&[
        ("AGENTLOFT_TOKEN", "secret"),
        ("AGENTLOFT_SERVICE", "1"),
        ("AGENTLOFT_DATA_DIR", "/x"),
        ("TERM", "dumb"),
        ("HOME", "/home/me"),
        ("LANG", "en_GB.UTF-8"),
    ]));
    // The data folder stays, so `aloft` in a tab reaches this daemon; nothing else of the daemon's own does.
    let ours: Vec<_> = out.iter().filter(|(k, _)| k.starts_with("AGENTLOFT_")).collect();
    assert_eq!(ours, [&("AGENTLOFT_DATA_DIR".to_string(), "/x".to_string())]);
    assert_eq!(value(&out, "TERM"), Some("xterm-256color"));
    assert_eq!(value(&out, "COLORTERM"), Some("truecolor"));
    assert_eq!(value(&out, "HOME"), Some("/home/me"));
    assert_eq!(value(&out, "LC_CTYPE"), None, "a UTF-8 LANG is kept as it is");
    assert_eq!(out.iter().filter(|(k, _)| k == "TERM").count(), 1);
}

#[test]
fn child_env_adds_a_utf8_locale_when_the_inherited_one_is_not() {
    for base in [env(&[]), env(&[("LANG", "C")]), env(&[("LANG", "en_US.UTF-8"), ("LC_ALL", "C")])] {
        let out = child_env(&base);
        assert_eq!(value(&out, "LC_CTYPE"), Some(UTF8_LOCALE), "from {base:?}");
        assert_eq!(value(&out, "LC_ALL"), None, "a non-UTF-8 LC_ALL would override it");
    }
    let out = child_env(&env(&[("LC_ALL", "de_DE.utf8")]));
    assert_eq!(value(&out, "LC_ALL"), Some("de_DE.utf8"));
    assert_eq!(value(&out, "LC_CTYPE"), None);
}

#[test]
fn an_incomplete_character_is_found_at_the_end() {
    assert_eq!(incomplete_utf8_tail(b""), 0);
    assert_eq!(incomplete_utf8_tail(b"ab"), 0);
    assert_eq!(incomplete_utf8_tail("a\u{e9}".as_bytes()), 0);
    assert_eq!(incomplete_utf8_tail(b"a\xc3"), 1);
    assert_eq!(incomplete_utf8_tail(b"a\xe2\x80"), 2);
    assert_eq!(incomplete_utf8_tail(b"\xf0\x9f\x98"), 3);
    assert_eq!(incomplete_utf8_tail("\u{1f600}".as_bytes()), 0);
    assert_eq!(incomplete_utf8_tail(b"\x80\x80\x80"), 0, "stray continuation bytes are not held");
    assert_eq!(incomplete_utf8_tail(b"a\xff"), 0);
}

#[tokio::test]
async fn no_chunk_ends_inside_a_character() {
    let output = vec![b"a\xe2\x80".to_vec(), b"\xa2b\xf0\x9f".to_vec(), b"\x98\x80c\xe2".to_vec()];
    let whole = output.concat();
    // Subscribed before the output starts, so every byte comes as a chunk: a subscription made after the output ended
    // gets it all in the snapshot, cut character at the end included (the next test). Each piece is let out by an
    // input once the one before it was published, so each is a read of its own, cut inside a character.
    let pieces = output.len();
    let script = FakeScript { output, exit: Some(Some(0)), wait_for_input: true, ..FakeScript::default() };
    let (terminal, _backend) = start(script);
    let (snapshot, mut sub) = terminal.subscribe();
    assert!(snapshot.bytes.is_empty(), "nothing was produced yet");
    let mut seen = snapshot.bytes;
    let mut chunks = Vec::new();
    for _ in 0..pieces {
        terminal.write(b"next").expect("write");
        // Each piece completes a character, so it publishes something.
        match next(&mut sub).await {
            Next::Chunk { bytes, .. } => chunks.push(bytes.to_vec()),
            other => panic!("unexpected {other:?}"),
        }
    }
    loop {
        match next(&mut sub).await {
            Next::Chunk { bytes, .. } => chunks.push(bytes.to_vec()),
            Next::Closed => break,
            other => panic!("unexpected {other:?}"),
        }
    }
    if let Some((last, rest)) = chunks.split_last() {
        for chunk in rest {
            assert_eq!(incomplete_utf8_tail(chunk), 0, "{chunk:?} ends inside a character");
        }
        // Only the output's own end may be a cut character.
        assert!(incomplete_utf8_tail(last) == 0 || last.ends_with(b"\xe2"));
    }
    seen.extend(chunks.concat());
    assert_eq!(seen, whole);
}

#[tokio::test]
async fn a_snapshot_after_the_output_ended_holds_it_all() {
    let output = vec![b"a\xe2\x80".to_vec(), b"\xa2b\xf0\x9f".to_vec(), b"\x98\x80c\xe2".to_vec()];
    let whole = output.concat();
    let (terminal, _backend) = start(FakeScript { output, exit: Some(Some(0)), ..FakeScript::default() });
    let mut exit = terminal.on_exit();
    tokio::time::timeout(WAIT, exit.wait_for(|s| s.is_some())).await.expect("exits").expect("open");
    let (snapshot, _sub) = terminal.subscribe();
    // The output's own end is the one place a character may be cut.
    assert_eq!(snapshot.bytes, whole);
}

/// A grid with a bug: it panics on any feed that holds `!`.
struct PanickingGrid(ReplayGrid);

impl Grid for PanickingGrid {
    fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
        assert!(!bytes.contains(&b'!'), "a grid bug");
        self.0.feed(bytes)
    }
    fn snapshot(&mut self) -> Vec<u8> {
        self.0.snapshot()
    }
    fn resize(&mut self, cols: u16, rows: u16) {
        self.0.resize(cols, rows);
    }
    fn size(&self) -> (u16, u16) {
        self.0.size()
    }
    fn reset(&mut self) {
        self.0.reset();
    }
}

#[tokio::test]
async fn a_panic_in_the_grid_resyncs_the_viewers_and_the_output_goes_on() {
    let backend = FakeBackend::new(FakeScript { echo: true, ..FakeScript::default() });
    let grid = Box::new(PanickingGrid(ReplayGrid::new(80, 24)));
    let terminal = Terminal::spawn(&backend, grid, spec()).expect("spawn");
    let (_, mut sub) = terminal.subscribe();
    terminal.write(b"before!").expect("write");
    assert_eq!(next(&mut sub).await, Next::Lagged, "a viewer of a grid that failed starts again");

    let (snapshot, mut sub) = terminal.subscribe();
    assert!(snapshot.bytes.is_empty(), "the grid starts again from nothing");
    terminal.write(b"after").expect("write");
    match next(&mut sub).await {
        Next::Chunk { bytes, .. } => assert_eq!(&bytes[..], b"after"),
        other => panic!("expected the output after the failed feed, got {other:?}"),
    }
    terminal.close();
}

#[tokio::test]
async fn a_terminal_has_two_columns_at_least() {
    let backend = FakeBackend::new(FakeScript::default());
    let terminal =
        Terminal::spawn(&backend, Box::new(ReplayGrid::new(80, 24)), SpawnSpec { cols: 1, ..spec() }).expect("spawn");
    assert_eq!(terminal.size(), (2, 24));
    assert_eq!(backend.log.spawns()[0].cols, 2, "the pty too");
    terminal.resize(80, 24);
    terminal.resize(1, 10);
    assert_eq!(terminal.size(), (2, 10));
    assert_eq!(backend.log.resizes().last(), Some(&(2, 10)));
    terminal.close();
}

#[tokio::test]
async fn close_kills_a_program_whose_output_already_ended() {
    let (terminal, backend) = start(FakeScript { close_output: true, ..FakeScript::default() });
    let (_, mut sub) = terminal.subscribe();
    assert_eq!(next(&mut sub).await, Next::Closed, "the output ends");
    // The output thread is now waiting for the program, which runs on.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(terminal.on_exit().borrow().is_none(), "the program still runs");
    terminal.close();
    assert_eq!(exited(&terminal).await, None, "close killed it");
    assert_eq!(backend.log.kills(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn replies_to_queries_count_against_the_input_cap() {
    // A program that never reads its input and asks for the cursor position again and again: 2.4 MB of replies.
    let queries = b"\x1b[6n".repeat(400_000);
    let backend = FakeBackend::new(FakeScript { output: vec![queries], stall_writes: true, ..FakeScript::default() });
    let terminal = Terminal::spawn(&backend, Box::new(grid::AlacrittyGrid::new(80, 24)), spec()).expect("spawn");
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut last = (terminal.input_bytes(), Instant::now());
    while last.1.elapsed() < Duration::from_millis(500) && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let now = terminal.input_bytes();
        assert!(now <= INPUT_QUEUE_BYTES, "{now} bytes queued for a program that does not read");
        if now != last.0 {
            last = (now, Instant::now());
        }
    }
    assert!(last.0 > INPUT_QUEUE_BYTES / 2, "the replies were queued up to the cap: {}", last.0);
    terminal.close();
}

#[tokio::test]
async fn dropped_subscriptions_do_not_pile_up_on_a_silent_terminal() {
    let (terminal, _backend) = start(FakeScript::default());
    for _ in 0..1000 {
        drop(terminal.subscribe());
    }
    let (_snapshot, _kept) = terminal.subscribe();
    assert_eq!(terminal.subscribers(), 1, "only the live subscription is kept");
    terminal.close();
}

/// A grid that describes itself as a model is captured as one, so the build can drop scrollback to fit its budget.
#[test]
fn a_model_grid_is_built_within_the_budget() {
    let mut grid = super::grid::AlacrittyGrid::new(20, 4);
    let lines: Vec<String> = (0..50).map(|i| format!("line {i}")).collect();
    grid.feed(lines.join("\r\n").as_bytes());
    let Capture::Model(model) = grid.capture() else { panic!("a model") };
    let whole = super::snapshot::encode(&model);
    let pending = Pending { chunk: 7, cols: 20, rows: 4, capture: Capture::Model(model.clone()) };
    let built = pending.build(whole.len() / 2);
    assert_eq!((built.chunk, built.cols, built.rows), (7, 20, 4));
    assert_eq!(built.bytes, super::snapshot::encode_within(&model, whole.len() / 2));
    assert!(built.bytes.len() <= whole.len() / 2, "trimmed to the budget");
}

/// A grid whose digest costs time in proportion to the output (1 ms per 64 bytes: a slice takes 128 ms, far longer
/// than a busy machine keeps a thread waiting for a core), and counts the bytes it digested, each feed's once it is
/// done.
struct CostlyGrid(ReplayGrid, Arc<std::sync::atomic::AtomicUsize>);

impl Grid for CostlyGrid {
    fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
        std::thread::sleep(Duration::from_micros(bytes.len() as u64 * 1000 / 64));
        self.1.fetch_add(bytes.len(), std::sync::atomic::Ordering::SeqCst);
        self.0.feed(bytes)
    }
    fn snapshot(&mut self) -> Vec<u8> {
        self.0.snapshot()
    }
    fn resize(&mut self, cols: u16, rows: u16) {
        self.0.resize(cols, rows);
    }
    fn size(&self) -> (u16, u16) {
        self.0.size()
    }
    fn reset(&mut self) {
        self.0.reset();
    }
}

/// Output is digested a bounded slice at a time, the terminal's lock let go in between: whatever comes in one read
/// (up to 64 KB), an attach waits for the slice being digested at most, and is not passed over for the next one.
/// Counted, not timed (a loaded machine stretches any wait): while one subscribe waits, at most two slices' bytes are
/// digested: the one under way, and one more if the probe is descheduled between taking its count and asking for the
/// lock (a slice outlasts that). Without slices a whole read (64 KB) goes by. The longest wait is printed.
/// (`unlock_fair` itself is not told apart here: parking_lot's plain unlock also hands the lock over now and then.)
#[tokio::test(flavor = "multi_thread")]
async fn a_long_digest_lets_go_of_the_terminal_between_slices() {
    let output: Vec<Vec<u8>> = (0..4).map(|_| "é".repeat(16 * 1024).into_bytes()).collect(); // 128 KB
    let total: usize = output.iter().map(Vec::len).sum();
    let backend = FakeBackend::new(FakeScript { output, ..FakeScript::default() });
    let digested = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let grid = Box::new(CostlyGrid(ReplayGrid::new(80, 24), digested.clone()));
    let terminal = Terminal::spawn(&backend, grid, spec()).expect("spawn");
    let probe = terminal.clone();
    let (most, worst, probes) = tokio::task::spawn_blocking(move || {
        let (mut most, mut worst, mut probes) = (0, Duration::ZERO, 0);
        let deadline = Instant::now() + WAIT;
        while Instant::now() < deadline {
            let (before, started) = (digested.load(std::sync::atomic::Ordering::SeqCst), Instant::now());
            let (snapshot, _sub) = probe.subscribe();
            worst = worst.max(started.elapsed());
            // The snapshot replays every byte digested when the subscribe got the terminal: the count at that moment,
            // not later, when a descheduled probe would count slices it never waited for.
            most = most.max(snapshot.bytes.len() - before);
            probes += 1;
            if snapshot.bytes.len() == total {
                return (most, worst, probes);
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        panic!("the output was never all digested");
    })
    .await
    .unwrap();
    eprintln!("a subscribe waited {worst:?} at most, while {most} bytes were digested ({probes} subscribes)");
    assert!(probes > 5, "the subscribes ran during the digest: {probes}");
    assert!(most <= 2 * FEED_SLICE, "{most} bytes digested while a subscribe waited (a slice is {FEED_SLICE})");
}

/// A slice is a chunk of its own, cut between characters only (xterm.js loses a character split across writes).
#[tokio::test]
async fn slices_are_cut_between_characters() {
    let piece = "aé€😀".repeat(8 * 1024).into_bytes(); // 80 KB, characters of 1 to 4 bytes
    let script = FakeScript { output: vec![piece.clone()], wait_for_input: true, ..FakeScript::default() };
    let (terminal, _backend) = start(script);
    let (_, mut sub) = terminal.subscribe();
    terminal.write(b"go").expect("write");
    let mut seen = Vec::new();
    while seen.len() < piece.len() {
        match next(&mut sub).await {
            Next::Chunk { bytes, .. } => {
                assert!(bytes.len() <= FEED_SLICE, "a chunk of {} bytes", bytes.len());
                assert!(std::str::from_utf8(&bytes).is_ok(), "a chunk cut inside a character");
                seen.extend_from_slice(&bytes);
            }
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(seen, piece);
}

/// Whoever waits for the exit (the daemon, before it exits) also waits for the kill of what ignored the hangup, even
/// when the program dies on the hangup and is reaped before `close` has handed over its kill.
#[tokio::test]
async fn the_exit_waits_for_the_kill_even_when_the_program_is_reaped_first() {
    let (terminal, backend) = start(FakeScript { job_ignores_hangup: true, ..FakeScript::default() });
    terminal.close();
    assert_eq!(exited(&terminal).await, None);
    assert_eq!(backend.log.jobs_killed(), 1, "the job is gone when the exit is reported");
}

/// Each write a writer saw, and when.
type WriteLog = Arc<std::sync::Mutex<Vec<(Instant, Vec<u8>)>>>;

/// A writer that records when each write came, as the pty would see it.
struct Timed(WriteLog);

impl std::io::Write for Timed {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().push((Instant::now(), buf.to_vec()));
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A drained queue whose writes are recorded with their times.
fn drained() -> (Arc<InputQueue>, WriteLog, std::thread::JoinHandle<()>) {
    let q = Arc::new(InputQueue::default());
    let log: WriteLog = Arc::default();
    let drainer = {
        let (q, log) = (q.clone(), log.clone());
        std::thread::spawn(move || q.drain(Box::new(Timed(log))))
    };
    (q, log, drainer)
}

/// Waits for `n` writes and gives them.
fn writes_of(log: &WriteLog, n: usize) -> Vec<(Instant, Vec<u8>)> {
    let deadline = Instant::now() + WAIT;
    while log.lock().unwrap().len() < n {
        assert!(Instant::now() < deadline, "{n} writes within the deadline");
        std::thread::sleep(Duration::from_millis(5));
    }
    log.lock().unwrap().clone()
}

const AFTER: AfterOutput = AfterOutput { quiet: Duration::from_millis(50), cap: Duration::from_millis(600) };

/// Parts queued together reach the program in order, and what is queued after them (the person's key) after the last;
/// the caller does not wait. A program that shows nothing (not reading) gets the next part only at the cap.
#[test]
fn parts_go_in_together_and_nothing_between() {
    let (q, log, drainer) = drained();
    let asked = Instant::now();
    q.push_parts(vec![b"paste+line".to_vec(), b"\r".to_vec()], AFTER).unwrap();
    q.push(b"k".to_vec()).unwrap();
    assert!(asked.elapsed() < AFTER.quiet, "the caller does not wait");
    let got = writes_of(&log, 3);
    let bytes: Vec<&[u8]> = got.iter().map(|(_, b)| b.as_slice()).collect();
    assert_eq!(bytes, [&b"paste+line"[..], b"\r", b"k"]);
    assert!(got[1].0 - got[0].0 >= AFTER.cap, "no output: the Enter at the cap, {:?}", got[1].0 - got[0].0);
    q.close();
    drainer.join().unwrap();
}

/// The next part waits for the program to show it read the part before (its output), then for that output to stop
/// for `quiet`: a program that is slow to read, or redraws in bursts, gets the Enter only after it settles. The quiet is
/// long here, so that a burst this test draws late, on a machine with much to do, still comes before it is over.
#[test]
fn the_next_part_waits_for_the_program_to_read_and_settle() {
    const AFTER: AfterOutput = AfterOutput { quiet: Duration::from_millis(800), cap: Duration::from_secs(10) };
    for bursts in [1u32, 6] {
        let (q, log, drainer) = drained();
        q.push_parts(vec![b"paste+line".to_vec(), b"\r".to_vec()], AFTER).unwrap();
        let first = writes_of(&log, 1)[0].0;
        // It reads 100 ms late, then draws `bursts` times, 30 ms apart.
        std::thread::sleep(Duration::from_millis(100));
        let mut last = Instant::now();
        for _ in 0..bursts {
            q.output_seen();
            last = Instant::now();
            std::thread::sleep(Duration::from_millis(30));
        }
        let got = writes_of(&log, 2);
        let gap = got[1].0 - first;
        assert!(got[1].0 >= last + AFTER.quiet, "{bursts}: after the output settled ({gap:?})");
        assert!(gap < AFTER.cap, "{bursts}: before the cap ({gap:?})");
        q.close();
        drainer.join().unwrap();
    }
}

/// Output the program draws while a part is still being written does not count as having read it: the next part
/// waits for output after the write (or the cap).
#[test]
fn output_drawn_during_a_write_does_not_count() {
    struct Drawing(Arc<InputQueue>, WriteLog);
    impl std::io::Write for Drawing {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            if self.1.lock().unwrap().is_empty() {
                self.0.output_seen();
                std::thread::sleep(Duration::from_millis(60));
            }
            self.1.lock().unwrap().push((Instant::now(), buf.to_vec()));
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let q = Arc::new(InputQueue::default());
    let log: WriteLog = Arc::default();
    let drainer = {
        let (q, w) = (q.clone(), Drawing(q.clone(), log.clone()));
        std::thread::spawn(move || q.drain(Box::new(w)))
    };
    q.push_parts(vec![b"a big paste".to_vec(), b"\r".to_vec()], AFTER).unwrap();
    let got = writes_of(&log, 2);
    let gap = got[1].0 - got[0].0;
    assert!(gap >= AFTER.cap - Duration::from_millis(10), "the Enter waited for output after the write: {gap:?}");
    q.close();
    drainer.join().unwrap();
}

/// All or none: parts that would overfill the queue are refused together.
#[test]
fn parts_too_big_together_go_in_none() {
    let q = InputQueue::default();
    let half = vec![b'x'; INPUT_QUEUE_BYTES / 2 + 1];
    assert!(q.push_parts(vec![half.clone(), half], AFTER).is_err());
    assert!(lock(&q.inner).queue.is_empty());
}
