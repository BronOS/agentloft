use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use futures_util::StreamExt;
use tokio::io::AsyncWriteExt;
use tokio_tungstenite::tungstenite::Message;

use super::*;

/// Every test ends within this, so a red one fails in seconds.
const LIMIT: Duration = Duration::from_secs(10);

async fn decode_all(bytes: &[u8]) -> Result<Vec<Frame>, LinkError> {
    let mut r = bytes;
    let mut frames = Vec::new();
    while let Some(f) = read_frame(&mut r).await? {
        frames.push(f);
    }
    Ok(frames)
}

fn raw(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = ((payload.len() + 1) as u32).to_be_bytes().to_vec();
    out.push(kind);
    out.extend_from_slice(payload);
    out
}

fn bytes_payload(stream: u32, flags: u8, len: usize) -> Vec<u8> {
    let mut p = stream.to_be_bytes().to_vec();
    p.push(flags);
    p.extend(std::iter::repeat_n(7u8, len));
    p
}

#[tokio::test]
async fn frames_survive_any_split_of_the_pipe() {
    let frames = vec![
        Frame::Json(r#"{"type":"request","id":1,"method":"host.ready","params":{}}"#.into()),
        Frame::Bytes { stream: 3, flags: 0, data: Bytes::from(vec![0u8, 255, 10, 13]) },
        Frame::Bytes { stream: 3, flags: END, data: Bytes::new() },
        Frame::Bytes { stream: 5, flags: 0, data: Bytes::from(vec![42u8; MAX_CHUNK]) },
        Frame::Credit { stream: 2, bytes: 65536 },
        Frame::Ping,
        Frame::Pong,
        Frame::Json("{}".into()),
    ];
    let wire: Vec<u8> = frames.iter().flat_map(Frame::encode).collect();
    // Written in odd pieces through a small pipe, read as frames on the other end.
    let (mut w, mut r) = tokio::io::duplex(1000);
    let writer = tokio::spawn(async move {
        for (i, piece) in wire.chunks(1 + 997 % 13).enumerate() {
            w.write_all(piece).await.unwrap();
            if i % 7 == 0 {
                tokio::task::yield_now().await;
            }
        }
    });
    let mut got = Vec::new();
    while let Some(f) = tokio::time::timeout(LIMIT, read_frame(&mut r)).await.unwrap().unwrap() {
        got.push(f);
        if got.len() == frames.len() {
            break;
        }
    }
    writer.await.unwrap();
    assert_eq!(got, frames);
}

#[tokio::test]
async fn a_frame_past_its_credit_is_a_crash() {
    // A length that lies, past the cap: refused before its payload is read (none follows here).
    let huge = ((MAX_JSON + 64) as u32).to_be_bytes();
    assert_eq!(decode_all(&huge).await, Err(LinkError::Length((MAX_JSON + 64) as u32)));
    assert_eq!(decode_all(&0u32.to_be_bytes()).await, Err(LinkError::Length(0)));
    // A length longer than what follows: the pipe ends inside the frame.
    let mut short = 100u32.to_be_bytes().to_vec();
    short.extend_from_slice(&[0u8; 10]);
    assert_eq!(decode_all(&short).await, Err(LinkError::Truncated));
    // A chunk above 256 KiB.
    let big = raw(1, &bytes_payload(3, 0, MAX_CHUNK + 1));
    assert_eq!(decode_all(&big).await, Err(LinkError::PastCredit(3)));
    // Malformed payloads and kinds.
    assert_eq!(decode_all(&raw(9, b"")).await, Err(LinkError::UnknownKind(9)));
    assert_eq!(decode_all(&raw(3, b"x")).await, Err(LinkError::Payload(3)));
    assert_eq!(decode_all(&raw(2, b"1234")).await, Err(LinkError::Payload(2)));
    assert_eq!(decode_all(&raw(1, b"123")).await, Err(LinkError::Payload(1)));
    assert_eq!(decode_all(&raw(1, &bytes_payload(3, 4, 0))).await, Err(LinkError::Payload(1)), "an unknown flag");
    assert_eq!(decode_all(&raw(0, &[0xff, 0xfe])).await, Err(LinkError::Payload(0)), "JSON that is not UTF-8");

    // Bytes past a stream's credit, over two frames of allowed size.
    let (out, _q) = out();
    let daemon = Streams::new(Side::Daemon, out);
    daemon.bytes(3, 0, Bytes::from(vec![0u8; MAX_CHUNK])).unwrap();
    assert_eq!(daemon.bytes(3, 0, Bytes::from(vec![0u8; 1])), Err(LinkError::PastCredit(3)));
}

#[tokio::test]
async fn a_host_may_not_use_the_daemons_stream_ids_or_write_after_an_end() {
    let (out, _q) = out();
    let daemon = Streams::new(Side::Daemon, out);
    assert_eq!(daemon.bytes(4, 0, Bytes::from_static(b"x")), Err(LinkError::Parity(4)));
    assert_eq!(daemon.credit(5, 10), Err(LinkError::Parity(5)), "credit only for the daemon's own streams");
    daemon.bytes(7, END, Bytes::from_static(b"last")).unwrap();
    assert_eq!(daemon.bytes(7, 0, Bytes::from_static(b"more")), Err(LinkError::AfterEnd(7)));
    // Credit for bytes never sent.
    let sink = daemon.open().unwrap();
    assert_eq!(daemon.credit(sink.id(), 1), Err(LinkError::Credit(sink.id())));
}

#[tokio::test]
async fn bytes_for_a_stream_that_was_aborted_are_dropped() {
    let (out, _q) = out();
    let daemon = Streams::new(Side::Daemon, out);
    // An abort that overtook its stream's bytes: the stream is over, the late bytes open nothing.
    daemon.bytes(5, ABORT, Bytes::new()).unwrap();
    let got: Vec<_> = daemon.take(5).unwrap().collect().await;
    assert_eq!(got, vec![Err(Aborted)]);
    daemon.bytes(5, 0, Bytes::from_static(b"late")).unwrap();
    assert_eq!(daemon.open_counts().0, 0);
    assert!(daemon.take(5).is_none(), "claimed already");
}

/// Ids are given in order but their first frames may come in any order (a spawn's stderr before its stdout): an id
/// below the newest is still a stream of its own until it closes.
#[tokio::test]
async fn stream_ids_may_arrive_out_of_order() {
    let (out, _q) = out();
    let daemon = Streams::new(Side::Daemon, out);
    daemon.bytes(5, END, Bytes::from_static(b"five")).unwrap();
    daemon.bytes(3, END, Bytes::from_static(b"three")).unwrap();
    let got: Vec<_> = daemon.take(3).expect("3 is a stream of its own").collect().await;
    assert_eq!(got, vec![Ok(Bytes::from_static(b"three"))]);
    let early = daemon.take(1).expect("a claim before the first bytes, below the newest");
    daemon.bytes(1, END, Bytes::from_static(b"one")).unwrap();
    assert_eq!(early.collect::<Vec<_>>().await, vec![Ok(Bytes::from_static(b"one"))]);
    // A closed one stays closed: its late bytes open nothing.
    daemon.bytes(3, 0, Bytes::from_static(b"late")).unwrap();
    assert!(daemon.take(3).is_none());
    assert_eq!(daemon.open_counts().0, 1, "only 5, unclaimed");
}

/// A sender that gives up on streams nobody claimed (a refused call it retries) frees each place at once, and one
/// past the cap is aborted back to its sender instead of ending the link.
#[tokio::test]
async fn an_aborted_stream_frees_its_place_and_one_past_the_cap_is_aborted_back() {
    let (out, mut q) = out();
    let daemon = Streams::new(Side::Daemon, out);
    for i in 0..2 * MAX_STREAMS as u32 {
        daemon.bytes(2 * i + 1, ABORT, Bytes::new()).unwrap();
    }
    assert_eq!(daemon.open_counts().0, 0);
    let got: Vec<_> = daemon.take(1).expect("its claim still hears the abort").collect().await;
    assert_eq!(got, vec![Err(Aborted)]);
    let base = 4 * MAX_STREAMS as u32 + 1;
    for i in 0..MAX_STREAMS as u32 {
        daemon.bytes(base + 2 * i, 0, Bytes::from_static(b"x")).unwrap();
    }
    let past = base + 2 * MAX_STREAMS as u32;
    assert_eq!(daemon.bytes(past, 0, Bytes::from_static(b"x")), Ok(()), "not the link's end");
    assert_eq!(daemon.open_counts().0, MAX_STREAMS);
    let frame = decode_all(&q.next().await.unwrap()).await.unwrap().remove(0);
    assert_eq!(frame, Frame::Bytes { stream: past, flags: ABORT, data: Bytes::new() });
}

#[tokio::test]
async fn the_33rd_stream_is_limited() {
    let (out, _q) = out();
    let daemon = Streams::new(Side::Daemon, out);
    for i in 0..MAX_STREAMS as u32 {
        daemon.bytes(2 * i + 1, 0, Bytes::from_static(b"x")).unwrap();
    }
    daemon.bytes(999, 0, Bytes::from_static(b"x")).unwrap();
    assert_eq!(daemon.open_counts().0, MAX_STREAMS, "the 33rd is aborted back, not opened");
    let sinks: Vec<ByteSink> = (0..MAX_STREAMS).map(|_| daemon.open().expect("room")).collect();
    assert!(daemon.open().is_none(), "the 33rd outgoing stream is refused");
    let ids: std::collections::BTreeSet<u32> = sinks.iter().map(ByteSink::id).collect();
    assert!(ids.iter().all(|id| id % 2 == 0) && ids.len() == MAX_STREAMS, "even, distinct: {ids:?}");
    drop(sinks);
    assert!(daemon.open().is_some(), "a closed stream frees its place");
}

/// Two sides wired back to back: everything one queues is decoded and handed to the other.
struct Pair {
    daemon: Arc<Streams>,
    host: Arc<Streams>,
    pumps: Vec<tokio::task::JoinHandle<()>>,
    /// Data frames seen going each way, by (direction, stream): bytes.
    seen: Arc<std::sync::Mutex<Vec<(bool, Frame)>>>,
}

fn pair() -> Pair {
    let (dout, dq) = out();
    let (hout, hq) = out();
    let daemon = Streams::new(Side::Daemon, dout);
    let host = Streams::new(Side::Host, hout);
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let pump = |mut q: OutQueue, to: Arc<Streams>, down: bool, seen: Arc<std::sync::Mutex<Vec<(bool, Frame)>>>| {
        tokio::spawn(async move {
            let mut heard = Heard::default();
            while let Some(bytes) = q.next().await {
                let frame = decode_all(&bytes).await.unwrap().remove(0);
                seen.lock().unwrap().push((down, frame.clone()));
                heard.frame(frame, &to).unwrap();
            }
        })
    };
    let pumps = vec![pump(dq, host.clone(), true, seen.clone()), pump(hq, daemon.clone(), false, seen.clone())];
    Pair { daemon, host, pumps, seen }
}

impl Drop for Pair {
    fn drop(&mut self) {
        for p in &self.pumps {
            p.abort();
        }
    }
}

#[tokio::test]
async fn a_stream_arrives_whole_in_order_under_credit() {
    let p = pair();
    let mut sink = p.daemon.open().unwrap();
    let id = sink.id();
    let data: Vec<u8> = (0..(700 * 1024)).map(|i| (i % 251) as u8).collect();
    let expected = data.clone();
    let send = tokio::spawn(async move {
        sink.send(Bytes::from(data)).await.unwrap();
        sink.finish().await.unwrap();
    });
    let mut source = p.host.take(id).expect("claim");
    let mut got = Vec::new();
    tokio::time::timeout(LIMIT, async {
        while let Some(chunk) = source.next().await {
            got.extend_from_slice(&chunk.unwrap());
        }
    })
    .await
    .unwrap();
    send.await.unwrap();
    assert_eq!(got, expected);
    let seen = p.seen.lock().unwrap();
    let credits = seen.iter().filter(|(down, f)| !down && matches!(f, Frame::Credit { .. })).count();
    assert!(credits > 0, "the reader handed credit back");
    assert!(seen.iter().all(|(_, f)| match f {
        Frame::Bytes { data, .. } => data.len() <= MAX_CHUNK,
        _ => true,
    }));
    drop(seen);
    assert_eq!(p.daemon.open_counts(), (0, 0));
}

#[tokio::test]
async fn a_sender_stops_at_its_credit_until_the_reader_reads() {
    let p = pair();
    let mut sink = p.daemon.open().unwrap();
    let id = sink.id();
    let send = tokio::spawn(async move { sink.send(Bytes::from(vec![1u8; 300 * 1024])).await.map(|_| sink) });
    // Nobody reads: once 256 KiB went out, the sender waits.
    let sent = |seen: &Arc<std::sync::Mutex<Vec<(bool, Frame)>>>| -> usize {
        seen.lock()
            .unwrap()
            .iter()
            .map(|(_, f)| match f {
                Frame::Bytes { data, .. } => data.len(),
                _ => 0,
            })
            .sum()
    };
    tokio::time::timeout(LIMIT, async {
        while sent(&p.seen) < CREDIT as usize {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
    assert_eq!(sent(&p.seen), CREDIT as usize, "no byte past the credit");
    assert!(!send.is_finished());
    // The reader reads: the rest follows.
    let mut source = p.host.take(id).unwrap();
    let mut got = 0;
    tokio::time::timeout(LIMIT, async {
        while got < 300 * 1024 {
            got += source.next().await.unwrap().unwrap().len();
        }
    })
    .await
    .unwrap();
    let sink = tokio::time::timeout(LIMIT, send).await.unwrap().unwrap().unwrap();
    drop(sink);
}

#[tokio::test]
async fn a_reader_that_drops_the_stream_stops_the_sender() {
    let p = pair();
    let mut sink = p.daemon.open().unwrap();
    let source = p.host.take(sink.id()).unwrap();
    sink.send(Bytes::from_static(b"first")).await.unwrap();
    drop(source);
    let ended = tokio::time::timeout(LIMIT, async {
        loop {
            if sink.send(Bytes::from(vec![0u8; 64 * 1024])).await.is_err() {
                break;
            }
        }
    })
    .await;
    assert!(ended.is_ok(), "the sender heard the abort");
}

#[tokio::test]
async fn a_sender_that_drops_the_stream_aborts_the_reader() {
    let p = pair();
    let mut sink = p.host.open().unwrap();
    let id = sink.id();
    assert_eq!(id % 2, 1, "the host's ids are odd");
    sink.send(Bytes::from_static(b"part")).await.unwrap();
    drop(sink);
    let mut source = p.daemon.take(id).unwrap();
    let items: Vec<Result<Bytes, Aborted>> = tokio::time::timeout(LIMIT, source.by_ref().collect()).await.unwrap();
    assert_eq!(items, vec![Ok(Bytes::from_static(b"part")), Err(Aborted)]);
}

#[tokio::test(start_paused = true)]
async fn bytes_nobody_claims_are_dropped_after_ten_seconds() {
    let (out, mut q) = out();
    let daemon = Streams::new(Side::Daemon, out);
    daemon.bytes(9, 0, Bytes::from_static(b"early")).unwrap();
    daemon.sweep();
    assert_eq!(daemon.open_counts().0, 1, "kept for a while");
    tokio::time::advance(UNCLAIMED).await;
    daemon.sweep();
    assert_eq!(daemon.open_counts().0, 0);
    let frame = decode_all(&q.next().await.unwrap()).await.unwrap().remove(0);
    assert_eq!(frame, Frame::Bytes { stream: 9, flags: ABORT, data: Bytes::new() });
    // A claim before the sweep gets what came early.
    daemon.bytes(11, END, Bytes::from_static(b"all")).unwrap();
    let got: Vec<_> = daemon.take(11).unwrap().collect().await;
    assert_eq!(got, vec![Ok(Bytes::from_static(b"all"))]);
}

#[tokio::test]
async fn the_link_ending_aborts_every_stream() {
    let (out, _q) = out();
    let daemon = Streams::new(Side::Daemon, out);
    daemon.bytes(1, 0, Bytes::from_static(b"x")).unwrap();
    let mut source = daemon.take(1).unwrap();
    let mut sink = daemon.open().unwrap();
    daemon.close();
    assert_eq!(source.next().await, Some(Ok(Bytes::from_static(b"x"))));
    assert_eq!(source.next().await, Some(Err(Aborted)));
    assert_eq!(sink.send(Bytes::from_static(b"y")).await, Err(Aborted));
    assert!(daemon.open().is_none());
}

#[tokio::test(start_paused = true)]
async fn a_big_read_never_looks_like_a_hang() {
    // Each byte or credit frame counts as life at most once a second: a flood never floods the connection loop.
    let (out, _q) = out();
    let daemon = Streams::new(Side::Daemon, out);
    let mut heard = Heard::default();
    let frame = |n: u8| Frame::Bytes { stream: 1, flags: 0, data: Bytes::from(vec![n]) };
    assert_eq!(heard.frame(frame(1), &daemon).unwrap(), Some(Message::Pong(Bytes::new())));
    assert_eq!(heard.frame(frame(2), &daemon).unwrap(), None);
    tokio::time::advance(ALIVE_EVERY).await;
    assert_eq!(heard.frame(frame(3), &daemon).unwrap(), Some(Message::Pong(Bytes::new())));
    assert_eq!(heard.frame(Frame::Json("{}".into()), &daemon).unwrap(), Some(Message::text("{}")));
    assert_eq!(heard.frame(Frame::Ping, &daemon).unwrap(), Some(Message::Ping(Bytes::new())));
}

#[tokio::test]
async fn control_frames_go_out_before_bulk() {
    let (o, mut q) = out();
    assert!(o.bulk(&Frame::Bytes { stream: 0, flags: 0, data: Bytes::from_static(b"bulk") }).await);
    assert!(o.control(&Frame::Json("{}".into())));
    assert_eq!(decode_all(&q.next().await.unwrap()).await.unwrap()[0], Frame::Json("{}".into()));
    assert!(matches!(decode_all(&q.next().await.unwrap()).await.unwrap()[0], Frame::Bytes { .. }));
}

#[test]
fn what_the_connection_sends_becomes_a_frame_or_the_end() {
    use tokio_tungstenite::tungstenite::protocol::CloseFrame;
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
    assert_eq!(to_host(Message::text("{}")), ToHost::Frame(Frame::Json("{}".into())));
    assert_eq!(to_host(Message::Ping(Bytes::new())), ToHost::Frame(Frame::Ping));
    let close = CloseFrame { code: CloseCode::from(4403), reason: "access removed".into() };
    assert_eq!(to_host(Message::Close(Some(close))), ToHost::Close(Some(4403)));
    assert_eq!(to_host(Message::Binary(Bytes::from_static(b"terminal"))), ToHost::Close(None));
}

/// Both ends read and write the same frames: the host library's reader and encoder (deno-host/src/link.ts), run by
/// the pinned Deno, echo every kind of frame back byte for byte, a 4 MiB message and a full chunk included.
#[tokio::test]
async fn the_host_library_reads_and_writes_the_same_frames() {
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};

    let deno = crate::plugins::deno::tests::pinned_deno();
    // Deno's cache for this run, gone when the test ends.
    let deno_dir = tempfile::tempdir().unwrap();
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../deno-host");
    let mut child = Command::new(deno)
        .args(["run", "--no-prompt", "--no-remote", "--no-npm", "--no-config", "--no-lock"])
        .arg(format!("--allow-read={}", root.display()))
        .arg(root.join("test/fixtures/echo.ts"))
        .env_clear()
        .env("NO_COLOR", "1")
        .env("DENO_NO_UPDATE_CHECK", "1")
        .env("DENO_DIR", deno_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("deno starts");
    let frames = vec![
        Frame::Json(r#"{"type":"request","id":1,"method":"host.ready","params":{"sdk":"1.0.0"}}"#.into()),
        Frame::Json(format!(r#"{{"big":"{}"}}"#, "é".repeat((MAX_JSON - 12) / 2))),
        Frame::Bytes { stream: 3, flags: 0, data: Bytes::from((0..MAX_CHUNK).map(|i| i as u8).collect::<Vec<_>>()) },
        Frame::Bytes { stream: 3, flags: END, data: Bytes::new() },
        Frame::Bytes { stream: 4, flags: ABORT, data: Bytes::from_static(b"x") },
        Frame::Credit { stream: u32::MAX, bytes: CREDIT },
        Frame::Ping,
        Frame::Pong,
    ];
    let wire: Vec<u8> = frames.iter().flat_map(Frame::encode).collect();
    let mut stdin = child.stdin.take().unwrap();
    // Dropping stdin at the end of the thread ends the echo.
    let writer = std::thread::spawn(move || stdin.write_all(&wire));
    let mut stdout = child.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut back = Vec::new();
        let read = stdout.read_to_end(&mut back);
        let _ = tx.send(read.map(|_| back));
    });
    let back = match rx.recv_timeout(Duration::from_secs(60)) {
        Ok(back) => back.expect("the echo's output"),
        Err(_) => {
            let _ = child.kill();
            panic!("the echo did not end in 60 s");
        }
    };
    writer.join().unwrap().expect("the frames were written");
    assert!(child.wait().unwrap().success());
    assert_eq!(decode_all(&back).await.expect("frames the daemon reads"), frames);
}

// ---- the pump ----

/// A daemon end and a host end wired back to back over in-memory pipes.
fn wired_pair() -> (Wired, Wired) {
    let (host_stdin, daemon_writes) = tokio::io::duplex(64 * 1024);
    let (daemon_reads, host_stdout) = tokio::io::duplex(64 * 1024);
    let (host_reads, host_writes) = (host_stdin, host_stdout);
    (wire(daemon_reads, daemon_writes, Side::Daemon), wire(host_reads, host_writes, Side::Host))
}

async fn next_text(w: &mut Wired) -> String {
    loop {
        match tokio::time::timeout(Duration::from_secs(10), w.rx.next()).await.expect("a message in time") {
            Some(Ok(Message::Text(t))) => return t.as_str().to_string(),
            Some(Ok(_)) => continue,
            other => panic!("the link ended: {other:?}"),
        }
    }
}

#[tokio::test]
async fn messages_cross_the_pump_both_ways_and_pings_are_answered() {
    use futures_util::SinkExt;
    let (mut daemon, mut host) = wired_pair();
    daemon.tx.send(Message::text("{\"to\":\"host\"}")).await.unwrap();
    assert_eq!(next_text(&mut host).await, "{\"to\":\"host\"}");
    host.tx.send(Message::text("{\"to\":\"daemon\"}")).await.unwrap();
    assert_eq!(next_text(&mut daemon).await, "{\"to\":\"daemon\"}");
    daemon.tx.send(Message::Ping(Bytes::new())).await.unwrap();
    let pong = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(Ok(Message::Pong(_))) = daemon.rx.next().await {
                return;
            }
        }
    });
    pong.await.expect("the other end answered the ping");
}

#[tokio::test]
async fn a_stream_crosses_the_pump_under_credit() {
    let (daemon, host) = wired_pair();
    let data: Vec<u8> = (0..700 * 1024).map(|i| (i % 251) as u8).collect();
    let mut sink = host.streams.open().expect("a stream");
    let id = sink.id();
    let sent = data.clone();
    let writer = tokio::spawn(async move {
        for chunk in sent.chunks(100 * 1024) {
            sink.send(Bytes::copy_from_slice(chunk)).await.unwrap();
        }
        sink.finish().await.unwrap();
    });
    let mut source = daemon.streams.take(id).expect("claimed");
    let mut got = Vec::new();
    let read = async {
        while let Some(chunk) = source.next().await {
            got.extend_from_slice(&chunk.expect("no abort"));
        }
    };
    tokio::time::timeout(Duration::from_secs(20), read).await.expect("the stream ends");
    writer.await.unwrap();
    assert_eq!(got.len(), data.len());
    assert!(got == data);
}

#[tokio::test]
async fn a_close_ends_the_link_and_the_other_end_reads_its_end() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};
    let (mut daemon, mut host) = wired_pair();
    let close = CloseFrame { code: CloseCode::from(4403), reason: "stop".into() };
    daemon.tx.send(Message::Close(Some(close))).await.unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(10), daemon.ended.wait_for(Option::is_some)).await;
    assert_eq!(ended.unwrap().unwrap().clone(), Some(Ended::Closed(Some(4403))));
    // The host's input ended: its reader ends, and so does what it hands on.
    let host_end = tokio::time::timeout(Duration::from_secs(10), async { while host.rx.next().await.is_some() {} });
    host_end.await.expect("the host read its end");
    assert_eq!(host.ended.borrow().clone(), Some(Ended::Eof));
}

#[tokio::test]
async fn a_bad_frame_ends_the_link_as_broken() {
    let (to_daemon, daemon_reads) = tokio::io::duplex(1024);
    let (daemon_writes, _host_reads) = tokio::io::duplex(1024);
    let mut daemon = wire(daemon_reads, daemon_writes, Side::Daemon);
    let mut to_daemon = to_daemon;
    to_daemon.write_all(&raw(9, b"")).await.unwrap();
    let first = tokio::time::timeout(Duration::from_secs(10), daemon.rx.next()).await.unwrap();
    assert_eq!(first, Some(Err(LinkError::UnknownKind(9))));
    assert_eq!(daemon.rx.next().await, None);
    assert_eq!(daemon.ended.borrow().clone(), Some(Ended::Broken(LinkError::UnknownKind(9))));
}

fn host_key() -> super::super::ports::HostKey {
    super::super::ports::HostKey { plugin: agentloft_protocol::PluginId("dev.example.s".into()), project: None }
}

/// The Streams port over a wired link: what the daemon sends the host reads to its end, what the host sends the
/// daemon reads; a writer dropped before its shutdown cancels its stream.
#[tokio::test]
async fn the_streams_port_reads_and_writes_both_ways() {
    use super::super::ports::Streams as _;
    let (daemon, host) = wired_pair();
    let links = Links::default();
    let key = host_key();
    links.add(&key, daemon.streams.clone());
    let big: Vec<u8> = (0..700_000u32).map(|i| i as u8).collect();

    // Daemon to host, past one credit window.
    let (id, mut writer) = links.send(&key).unwrap();
    let mut from_daemon = host.streams.take(id.0).expect("the host claims it");
    let sent = big.clone();
    let writing = tokio::spawn(async move {
        writer.write_all(&sent).await.unwrap();
        writer.shutdown().await.unwrap();
    });
    let mut got = Vec::new();
    while let Some(chunk) = tokio::time::timeout(LIMIT, from_daemon.next()).await.expect("bytes in time") {
        got.extend_from_slice(&chunk.unwrap());
    }
    writing.await.unwrap();
    assert_eq!(got, big);

    // Host to daemon.
    let mut sink = host.streams.open().unwrap();
    let mut reader = links.receive(&key, agentloft_protocol::StreamId(sink.id())).unwrap();
    let sent = Bytes::from(big.clone());
    tokio::spawn(async move {
        sink.send(sent).await.unwrap();
        sink.finish().await.unwrap();
    });
    let mut got = Vec::new();
    tokio::time::timeout(LIMIT, reader.read_to_end(&mut got)).await.unwrap().unwrap();
    assert_eq!(got, big);
    // An even id is the daemon's own: never one to receive.
    assert!(links.receive(&key, agentloft_protocol::StreamId(2)).is_err());

    // A writer dropped unfinished: the host reads an abort.
    let (id, mut writer) = links.send(&key).unwrap();
    let mut cancelled = host.streams.take(id.0).unwrap();
    writer.write_all(b"part").await.unwrap();
    drop(writer);
    let mut last = None;
    while let Some(item) = tokio::time::timeout(LIMIT, cancelled.next()).await.unwrap() {
        last = Some(item);
    }
    assert_eq!(last.map(|r| r.map(|_| ())), Some(Err(Aborted)));

    // No link for the host: unavailable.
    links.remove(&key, &daemon.streams);
    assert_eq!(links.send(&key).err().unwrap().code, agentloft_protocol::ErrorCode::Unavailable);
}

/// The other end reads nothing: the sink takes frames only until the control queue holds its cap, then waits, so the
/// connection's outbox (and its stall rule) holds the rest instead of the daemon's memory.
#[tokio::test]
async fn a_side_that_reads_nothing_backs_up_the_sink() {
    use futures_util::SinkExt;
    let (_to_daemon, daemon_reads) = tokio::io::duplex(1024);
    let (daemon_writes, _host_reads) = tokio::io::duplex(1024);
    let mut daemon = wire(daemon_reads, daemon_writes, Side::Daemon);
    let text = "x".repeat(64 * 1024);
    let mut taken = 0;
    for _ in 0..200 {
        match tokio::time::timeout(Duration::from_millis(200), daemon.tx.send(Message::text(text.clone()))).await {
            Ok(sent) => {
                sent.unwrap();
                taken += text.len();
            }
            Err(_) => break,
        }
    }
    assert!(taken <= CONTROL_MAX + 2 * text.len(), "{taken} bytes taken while nothing was read");
}

/// A flood of pings from a side that reads nothing queues pongs only up to the cap.
#[tokio::test]
async fn a_ping_flood_queues_pongs_only_up_to_the_cap() {
    let (mut to_daemon, daemon_reads) = tokio::io::duplex(64 * 1024);
    let (daemon_writes, _host_reads) = tokio::io::duplex(1024);
    let Wired { mut rx, streams, .. } = wire(daemon_reads, daemon_writes, Side::Daemon);
    // The connection loop takes what the link hands on.
    let drain = tokio::spawn(async move { while rx.next().await.is_some() {} });
    let ping = Frame::Ping.encode();
    // Just past the cap's worth of pongs: enough to test it, light enough for a debug build under a full run.
    let flood = ping.repeat((CONTROL_MAX + (64 << 10)) / ping.len());
    // A deadline against a hang only (the flood is heavy for a debug build): nothing here is timed.
    tokio::time::timeout(Duration::from_secs(60), to_daemon.write_all(&flood))
        .await
        .expect("the pings are read")
        .unwrap();
    assert!(streams.out.queued() <= CONTROL_MAX + ping.len(), "{} bytes of pongs queued", streams.out.queued());
    drain.abort();
}

/// A sink the receiver never drains is aborted: at its deadline when it has one (the call's), else after STALL with
/// no room. Its bytes are dropped and the reader reads the abort.
#[tokio::test(start_paused = true)]
async fn a_sink_never_drained_is_aborted_by_its_deadline() {
    let p = pair();
    let start = tokio::time::Instant::now();
    let mut sink = p.daemon.open().unwrap().until(start + Duration::from_secs(5));
    let mut source = p.host.take(sink.id()).unwrap();
    let sent = tokio::time::timeout(STALL * 2, sink.send(Bytes::from(vec![1u8; 300 * 1024]))).await;
    assert_eq!(sent, Ok(Err(Aborted)), "aborted, not still waiting");
    assert_eq!(start.elapsed(), Duration::from_secs(5), "at the deadline");
    drop(sink);
    let mut last = None;
    tokio::time::timeout(LIMIT, async {
        while let Some(item) = source.next().await {
            last = Some(item);
        }
    })
    .await
    .unwrap();
    assert_eq!(last, Some(Err(Aborted)), "the reader reads the abort");
    assert_eq!(p.daemon.open_counts(), (0, 0));
    // With no deadline: after STALL without room.
    let start = tokio::time::Instant::now();
    let mut sink = p.daemon.open().unwrap();
    let _held = p.host.take(sink.id()).unwrap();
    let sent = tokio::time::timeout(STALL * 2, sink.send(Bytes::from(vec![1u8; 300 * 1024]))).await;
    assert_eq!(sent, Ok(Err(Aborted)));
    assert_eq!(start.elapsed(), STALL);
}

/// A host that stops reading its stdin while it makes the daemon answer (an abort for each stream past the cap, a
/// credit for each chunk read) ends its link as not reading once the control queue passes CONTROL_MAX: the queue
/// never grows past it.
#[tokio::test]
async fn a_host_that_reads_nothing_while_it_floods_ends_its_link() {
    let (mut host_writes, daemon_reads) = tokio::io::duplex(64 * 1024);
    // The host's stdin: nobody reads it.
    let (daemon_writes, _host_stdin) = tokio::io::duplex(1024);
    let w = wire(daemon_reads, daemon_writes, Side::Daemon);
    let flood = tokio::spawn(async move {
        use tokio::io::AsyncWriteExt as _;
        for i in 0..1_000_000u32 {
            let frame = Frame::Bytes { stream: 2 * i + 1, flags: 0, data: Bytes::from_static(b"x") };
            if host_writes.write_all(&frame.encode()).await.is_err() {
                return i;
            }
        }
        1_000_000
    });
    let mut ended = w.ended.clone();
    let why = tokio::time::timeout(Duration::from_secs(120), ended.wait_for(|e| e.is_some()))
        .await
        .expect("the link ended")
        .unwrap()
        .clone();
    assert_eq!(why, Some(Ended::Broken(LinkError::NotReading)));
    assert!(w.streams.out.queued() <= CONTROL_HARD + 64, "{} queued", w.streams.out.queued());
    let sent = tokio::time::timeout(Duration::from_secs(60), flood).await.expect("the reader stopped").unwrap();
    assert!(sent < 1_000_000, "the daemon stopped reading the flood");
}

/// A stream that answers a call is aborted once ANSWER_DRAIN has passed since it opened, even for a host that hands
/// back a little credit just inside STALL each time: the daemon never holds an answer's bytes for as long as the host
/// likes.
#[tokio::test(start_paused = true)]
async fn an_answer_read_too_slowly_is_aborted_after_its_drain_time() {
    use super::super::ports::Streams as _;
    let (daemon, host) = wired_pair();
    let links = Links::default();
    let key = host_key();
    links.add(&key, daemon.streams.clone());
    let start = tokio::time::Instant::now();
    let (id, mut writer) = links.send_answer(&key).unwrap();
    let writing = tokio::spawn(async move {
        let wrote = writer.write_all(&vec![7u8; 16 << 20]).await;
        (wrote, start.elapsed())
    });
    let mut source = host.streams.take(id.0).unwrap();
    let mut last = None;
    // One chunk read every 50 s: never 60 s without room.
    while let Some(item) = source.next().await {
        let aborted = item.is_err();
        last = Some(item.map(|_| ()));
        if aborted || start.elapsed() > ANSWER_DRAIN * 4 {
            break;
        }
        tokio::time::sleep(Duration::from_secs(50)).await;
    }
    // The host reads the abort after the bytes already in flight.
    assert_eq!(last, Some(Err(Aborted)), "the host reads the abort");
    let (wrote, at) = writing.await.unwrap();
    assert!(wrote.is_err(), "the writer stopped");
    assert!(at <= ANSWER_DRAIN + Duration::from_secs(1), "the daemon let go at {at:?}");
}

/// Messages read but not taken yet are bounded in bytes, not only in count: a host writing big JSON while the
/// connection takes nothing is stopped after QUEUED_BYTES, not 64 messages of up to 4 MiB.
#[tokio::test(start_paused = true)]
async fn messages_waiting_for_the_connection_are_bounded_in_bytes() {
    let (mut host_writes, daemon_reads) = tokio::io::duplex(64 * 1024);
    let (daemon_writes, _host_stdin) = tokio::io::duplex(64 * 1024);
    let _w = wire(daemon_reads, daemon_writes, Side::Daemon);
    let written = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let w2 = written.clone();
    tokio::spawn(async move {
        use tokio::io::AsyncWriteExt as _;
        let frame = Frame::Json(format!(r#"{{"x":"{}"}}"#, "y".repeat(1 << 20))).encode();
        for _ in 0..64 {
            if host_writes.write_all(&frame).await.is_err() {
                return;
            }
            w2.fetch_add(frame.len(), std::sync::atomic::Ordering::SeqCst);
        }
    });
    // Paused time: this ends once the writer and the reader both wait.
    tokio::time::sleep(Duration::from_secs(5)).await;
    let n = written.load(std::sync::atomic::Ordering::SeqCst);
    assert!(n <= QUEUED_BYTES + MAX_JSON + (1 << 20), "{n} bytes taken while nothing was read");
}

/// A stop's close passes a full control queue: the link ends at once and the writer stops, even blocked on a pipe
/// nobody reads, so the host reads the end of its stdin and runs its own exit instead of waiting to be killed.
#[tokio::test]
async fn a_close_passes_a_full_queue() {
    use futures_util::SinkExt;
    let (_to_daemon, daemon_reads) = tokio::io::duplex(1024);
    let (daemon_writes, _host_reads) = tokio::io::duplex(1024);
    let mut daemon = wire(daemon_reads, daemon_writes, Side::Daemon);
    let text = "x".repeat(64 * 1024);
    for _ in 0..200 {
        if tokio::time::timeout(Duration::from_millis(100), daemon.tx.send(Message::text(text.clone()))).await.is_err()
        {
            break;
        }
    }
    assert!(daemon.streams.out.full(), "the queue is full");
    daemon.streams.out.close_now();
    let mut ended = daemon.ended.clone();
    let why =
        tokio::time::timeout(LIMIT, ended.wait_for(|e| e.is_some())).await.expect("ended at once").unwrap().clone();
    assert_eq!(why, Some(Ended::Closed(Some(4403))));
}

/// A host that reads, however slowly, is never ended by its answers: they are paced into the queue (one frame may
/// take it past CONTROL_MAX), and a credit or an abort that finds it so is queued too, not taken for a host that reads
/// nothing.
#[tokio::test]
async fn a_slow_host_that_reads_is_not_ended_by_its_answers() {
    use futures_util::SinkExt;
    let (_to_daemon, daemon_reads) = tokio::io::duplex(1024);
    let (daemon_writes, mut host_reads) = tokio::io::duplex(1024);
    let mut daemon = wire(daemon_reads, daemon_writes, Side::Daemon);
    // One answer is being written (the host has not read it yet), two more wait, the last one let in just below the
    // cap: together past it.
    let mut sent = 0;
    for len in [2 << 20, CONTROL_MAX - 1000, 1 << 20] {
        let text = "x".repeat(len);
        sent += len;
        tokio::time::timeout(LIMIT, daemon.tx.send(Message::text(text))).await.expect("room for it").unwrap();
    }
    assert!(daemon.streams.out.queued() > CONTROL_MAX, "{} queued", daemon.streams.out.queued());
    assert!(daemon.streams.out.control(&Frame::Credit { stream: 2, bytes: 1 }), "a credit is queued");
    // The host reads it all.
    let reading = tokio::spawn(async move {
        use tokio::io::AsyncReadExt as _;
        let mut buf = vec![0u8; 1 << 16];
        let mut n = 0;
        while n < sent {
            n += host_reads.read(&mut buf).await.unwrap();
        }
    });
    tokio::time::timeout(LIMIT, reading).await.expect("read it all").unwrap();
    assert_eq!(*daemon.ended.borrow(), None, "the link is still up");
}

/// A host that reads nothing ends its link once the frames its own frames make (credits, aborts) find the queue
/// past CONTROL_MAX for STALL.
#[tokio::test(start_paused = true)]
async fn a_queue_full_for_a_stall_ends_the_link_at_the_next_reader_frame() {
    use futures_util::SinkExt;
    let (_to_daemon, daemon_reads) = tokio::io::duplex(1024);
    let (daemon_writes, _host_reads) = tokio::io::duplex(1024);
    let mut daemon = wire(daemon_reads, daemon_writes, Side::Daemon);
    for len in [2 << 20, CONTROL_MAX - 1000, 1 << 20] {
        daemon.tx.send(Message::text("x".repeat(len))).await.unwrap();
    }
    let credit = Frame::Credit { stream: 2, bytes: 1 };
    assert!(daemon.streams.out.control(&credit), "queued while it has not been full for long");
    tokio::time::sleep(STALL - Duration::from_secs(1)).await;
    assert!(daemon.streams.out.control(&credit), "still queued just inside STALL");
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(!daemon.streams.out.control(&credit), "refused past STALL");
    let mut ended = daemon.ended.clone();
    let why = tokio::time::timeout(LIMIT, ended.wait_for(|e| e.is_some())).await.expect("ended").unwrap().clone();
    assert_eq!(why, Some(Ended::Broken(LinkError::NotReading)));
}

/// The review's repro: the host's stdin is a 64 KiB pipe it does not read for 300 ms while large answers queue past
/// CONTROL_MAX, then one Credit for its own upload. The link stays up, and the host reads every answer.
#[tokio::test]
async fn a_host_busy_for_a_moment_with_answers_queued_survives_its_upload_credit() {
    use futures_util::SinkExt;
    let (_to_daemon, daemon_reads) = tokio::io::duplex(1024);
    let (daemon_writes, mut host_reads) = tokio::io::duplex(64 << 10);
    let mut daemon = wire(daemon_reads, daemon_writes, Side::Daemon);
    let answer = "x".repeat(1 << 20);
    let credit = Frame::Credit { stream: 2, bytes: 65536 };
    // Every byte the host should read: the answers' frames, then the credit's.
    let mut expect = credit.encode().len();
    // Answers until the queue is past CONTROL_MAX with the writer already stuck on the one before (a moment between
    // sends lets it take its frame; the sink lets each in while the queue is at or below the cap).
    while daemon.streams.out.queued() <= CONTROL_MAX {
        tokio::time::timeout(LIMIT, daemon.tx.send(Message::text(answer.clone()))).await.expect("room").unwrap();
        expect += Frame::Json(answer.clone()).encode().len();
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let queued = daemon.streams.out.queued();
    assert!(queued > CONTROL_MAX, "{queued} still queued after 300 ms not read");
    assert!(daemon.streams.out.control(&credit), "the credit is queued");
    let reading = tokio::spawn(async move {
        use tokio::io::AsyncReadExt as _;
        let mut buf = vec![0u8; 1 << 16];
        let mut n = 0;
        while n < expect {
            let got = host_reads.read(&mut buf).await.unwrap();
            assert!(got > 0, "the link ended after {n} of {expect} bytes");
            n += got;
        }
        host_reads
    });
    let _host_reads = tokio::time::timeout(LIMIT, reading).await.expect("read it all").unwrap();
    assert_eq!(*daemon.ended.borrow(), None, "the link is still up");
}
