//! The connection logic over an in-memory pipe (so time can be paused) or the real local socket, against a small state
//! whose grant a test controls.

use std::sync::Mutex;
use std::sync::atomic::AtomicU32;

use agentloft_protocol::{DeviceId, Target};
use serde_json::{Value, json};
use tokio::io::DuplexStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::protocol::Role;

use super::*;
use crate::access::{Grant, Resolve, Resolved};

/// A state whose grant is `Some(owner)` for the first `grants` asks, then `None`; it records disconnects.
struct Scripted {
    grants: AtomicU32,
    asked: AtomicU32,
    disconnected: Mutex<Vec<ConnectionId>>,
}

impl Scripted {
    fn new(grants: u32) -> Arc<Scripted> {
        Arc::new(Scripted { grants: AtomicU32::new(grants), asked: AtomicU32::new(0), disconnected: Mutex::default() })
    }
}

impl Resolve for Scripted {
    fn resolve(&self, _: &Target) -> Option<Resolved> {
        Some(Resolved::None)
    }
}

impl Lookup for Scripted {
    fn grant(&self, _: &Identity) -> Option<Grant> {
        let n = self.asked.fetch_add(1, Ordering::SeqCst);
        (n < self.grants.load(Ordering::SeqCst)).then_some(Grant::Owner { trusted: true })
    }
}

impl Connections for Scripted {
    fn disconnected(&self, connection: ConnectionId) {
        self.disconnected.lock().unwrap().push(connection);
    }
}

fn owner() -> Identity {
    Identity::Owner { device: DeviceId::local() }
}

fn daemon(state: Arc<Scripted>) -> Arc<Daemon<Scripted>> {
    let tokens = HashMap::from([("owner".to_string(), owner())]);
    Arc::new(Daemon::new(Router::default(), state, tokens, Limits::default(), Arc::default()))
}

type Pipe = WebSocketStream<DuplexStream>;

/// A connection over an in-memory pipe, served on a task; returns the client's end.
async fn pipe(daemon: &Arc<Daemon<Scripted>>, transport: Transport) -> Pipe {
    let (client, server) = tokio::io::duplex(1 << 20);
    let server = WebSocketStream::from_raw_socket(server, Role::Server, Some(ws_config())).await;
    let waiting = daemon.before_hello(transport).expect("room before hello");
    let daemon = daemon.clone();
    tokio::spawn(async move {
        let (tx, rx) = server.split();
        let _ = connection(tx, rx, transport, &daemon, waiting).await;
    });
    WebSocketStream::from_raw_socket(client, Role::Client, None).await
}

async fn say_hello<S>(ws: &mut WebSocketStream<S>, token: &str, protocol: u32)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let hello = json!({"type": "hello", "token": token, "protocol": protocol}).to_string();
    ws.send(Message::text(hello)).await.unwrap();
}

/// Every frame up to and including the close, as text or `close <code>`; pings are answered by the library.
async fn frames<S>(ws: &mut WebSocketStream<S>) -> Vec<String>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut out = Vec::new();
    while let Ok(Some(msg)) = tokio::time::timeout(Duration::from_secs(60), ws.next()).await {
        match msg {
            Ok(Message::Text(t)) => out.push(t.as_str().to_string()),
            Ok(Message::Close(frame)) => {
                out.push(format!("close {}", frame.map_or(0, |f| u16::from(f.code))));
                break;
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    out
}

/// A revoke that runs between the hello's grant check and the connection joining the open map closes nothing (the
/// connection is not open yet): the second check closes it with 4403, before its welcome goes out.
#[tokio::test]
async fn a_hello_racing_a_revoke_is_closed_with_4403() {
    // One grant: the hello's check passes, the check after the insert finds the access ended.
    let state = Scripted::new(1);
    let d = daemon(state.clone());
    let mut ws = pipe(&d, Transport::Tcp(Place::Here)).await;
    say_hello(&mut ws, "owner", PROTOCOL_VERSION).await;
    let got = frames(&mut ws).await;
    assert_eq!(got, vec![format!("close {}", close::ACCESS_REMOVED)], "no welcome, only the 4403");
}

/// The server pings every 10 s; a client that answers nothing for 25 s is dropped and detached (which frees any
/// terminal size it owned), while one that answers stays.
#[tokio::test(start_paused = true)]
async fn a_silent_connection_is_dropped_and_its_size_freed() {
    let state = Scripted::new(u32::MAX);
    let d = daemon(state.clone());
    let mut silent = pipe(&d, Transport::Tcp(Place::Here)).await;
    say_hello(&mut silent, "owner", PROTOCOL_VERSION).await;
    let mut live = pipe(&d, Transport::Tcp(Place::Here)).await;
    say_hello(&mut live, "owner", PROTOCOL_VERSION).await;

    // The live client reads (which answers each ping); the silent one is not polled at all.
    let reader = tokio::spawn(async move {
        let mut pings = 0;
        while let Some(Ok(msg)) = live.next().await {
            if matches!(msg, Message::Ping(_)) {
                pings += 1;
                if pings == 4 {
                    return (pings, live);
                }
            }
        }
        (pings, live)
    });
    tokio::time::sleep(SILENCE + Duration::from_secs(1)).await;
    assert_eq!(*state.disconnected.lock().unwrap(), vec![ConnectionId(1)], "the silent one is detached");
    let got = frames(&mut silent).await;
    assert_eq!(got.last().map(String::as_str), Some("close 1001"), "{got:?}");
    let (pings, _live) = reader.await.unwrap();
    assert_eq!(pings, 4, "the server kept pinging the live one");
    assert_eq!(state.disconnected.lock().unwrap().len(), 1, "and kept it");
}

#[tokio::test]
async fn another_protocol_is_protocol_mismatch() {
    let d = daemon(Scripted::new(u32::MAX));
    for token in ["owner", "nobody"] {
        let mut ws = pipe(&d, Transport::Tcp(Place::Here)).await;
        say_hello(&mut ws, token, PROTOCOL_VERSION + 1).await;
        let got = frames(&mut ws).await;
        let first: Value = serde_json::from_str(&got[0]).unwrap();
        assert_eq!(first["error"]["code"], "protocolMismatch", "{token}: the key-keeping answer");
    }
    let mut ws = pipe(&d, Transport::Tcp(Place::Here)).await;
    say_hello(&mut ws, "nobody", PROTOCOL_VERSION).await;
    let first: Value = serde_json::from_str(&frames(&mut ws).await[0]).unwrap();
    assert_eq!(first["error"]["code"], "unauthenticated");
}

/// At most [`MAX_BEFORE_HELLO`] connections wait for their hello; one more is refused, and room comes back as they
/// finish.
#[tokio::test]
async fn connections_before_hello_are_capped() {
    let d = daemon(Scripted::new(u32::MAX));
    let held: Vec<_> =
        (0..MAX_BEFORE_HELLO).map(|_| d.before_hello(Transport::Tcp(Place::Here)).expect("room")).collect();
    assert!(d.before_hello(Transport::Tcp(Place::Here)).is_none(), "the 65th waits for nothing: refused");
    let away: Vec<_> = (0..MAX_ELSEWHERE_BEFORE_HELLO)
        .map(|_| d.before_hello(Transport::Tcp(Place::Elsewhere)).expect("counted apart"))
        .collect();
    assert!(d.before_hello(Transport::Tcp(Place::Elsewhere)).is_none(), "elsewhere has fewer");
    drop(away);
    assert!(d.before_hello(Transport::Socket).is_some(), "TCP held full never locks the local socket out");
    drop(held);
    assert!(d.before_hello(Transport::Tcp(Place::Here)).is_some());
}

/// Presence is reported on an identity's first open and last close only, in order: a close and an open racing a
/// thousand times always leave the last report matching the count.
#[test]
fn presence_is_called_on_first_open_and_last_close_in_order() {
    let presence = Arc::new(Presence::default());
    let reports = Arc::new(Mutex::new(Vec::<bool>::new()));
    let who = owner();
    let report = {
        let reports = reports.clone();
        move |_: &Identity, online: bool| reports.lock().unwrap().push(online)
    };
    presence.opened(&who, &report);
    for _ in 0..1000 {
        let (p1, p2) = (presence.clone(), presence.clone());
        let (w1, w2) = (who.clone(), who.clone());
        let (r1, r2) = (report.clone(), report.clone());
        let open = std::thread::spawn(move || p1.opened(&w1, &r1));
        let close = std::thread::spawn(move || p2.closed(&w2, &r2));
        open.join().unwrap();
        close.join().unwrap();
    }
    let reports = reports.lock().unwrap();
    assert_eq!(reports.first(), Some(&true));
    assert!(reports.windows(2).all(|w| w[0] != w[1]), "online and offline alternate: {reports:?}");
    assert_eq!(reports.last(), Some(&true), "one connection is still open");
    // The local shell and agents have no presence.
    let quiet = Presence::default();
    quiet.opened(&Identity::LocalShell, &|_: &Identity, _: bool| panic!("no presence for the local shell"));
}

/// On the local socket: no token is the local shell, a token the agents table knows is that agent, and anything else
/// (the token file's included) gets `unauthenticated`, as an error frame before the close.
#[tokio::test]
async fn the_socket_names_the_shell_and_agents_and_answers_anyone_else_before_closing() {
    use crate::ports::AgentTokens as _;
    let dir = crate::auth::testdir::TestDir::new();
    let path = dir.path().join("run/aloft.sock");
    let listener = crate::auth::socket::bind(&path).unwrap();
    listener.set_nonblocking(true).unwrap();
    let listener = tokio::net::UnixListener::from_std(listener).unwrap();

    let model = Arc::new(crate::ports::fake::MemModel::new(crate::ports::Time(0)));
    let agents = Arc::new(crate::auth::AgentTokens::default());
    let local = crate::auth::Secret::mint().unwrap();
    // The daemon runs in this test's own process, which is also the client: a pid nothing has stands for the daemon,
    // so the client reads as what it is, a process the daemon did not start.
    let credentials = Credentials::new(local.hash(), model.clone(), agents.clone(), Arc::default())
        .with_procs(Arc::new(crate::auth::peer::SystemProcs), -1);
    let agent = agents.mint(agentloft_protocol::TerminalId(7), 1).unwrap();
    let state = Scripted::new(u32::MAX);
    let d = Arc::new(Daemon { credentials: Arc::new(credentials), ..Arc::into_inner(daemon(state)).unwrap() });
    tokio::spawn(serve_socket(listener, d));

    let connect = || async {
        let stream = tokio::net::UnixStream::connect(&path).await.unwrap();
        tokio_tungstenite::client_async("ws://localhost/", stream).await.unwrap().0
    };
    let mut shell = connect().await;
    say_hello(&mut shell, "", PROTOCOL_VERSION).await;
    let first: Value = serde_json::from_str(&frames_until_text(&mut shell).await).unwrap();
    assert_eq!(first["type"], "welcome", "{first}");

    let mut agent_ws = connect().await;
    say_hello(&mut agent_ws, &agent, PROTOCOL_VERSION).await;
    let first: Value = serde_json::from_str(&frames_until_text(&mut agent_ws).await).unwrap();
    assert_eq!(first["type"], "welcome", "{first}");

    for token in [local.text(), "owner", "made-up"] {
        let mut ws = connect().await;
        say_hello(&mut ws, token, PROTOCOL_VERSION).await;
        let got = frames(&mut ws).await;
        let first: Value = serde_json::from_str(&got[0]).unwrap();
        assert_eq!(first["error"]["code"], "unauthenticated", "{got:?}");
        assert_eq!(got.len(), 2, "the error, then the close: {got:?}");
        assert!(got[1].starts_with("close"), "{got:?}");
    }
}

async fn frames_until_text<S>(ws: &mut WebSocketStream<S>) -> String
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    loop {
        match tokio::time::timeout(Duration::from_secs(10), ws.next()).await.unwrap().unwrap().unwrap() {
            Message::Text(t) => return t.as_str().to_string(),
            _ => continue,
        }
    }
}

/// One credential cannot multiply its connections (each with its own outbox and buckets): past its identity's most,
/// a `hello` is answered `limited` with a retry time and closed, and a closed connection frees its place.
#[tokio::test]
async fn an_identity_s_connections_are_capped() {
    let d = daemon(Scripted::new(u32::MAX));
    let most = max_connections(&owner());
    let mut open = Vec::new();
    for _ in 0..most {
        let mut ws = pipe(&d, Transport::Tcp(Place::Here)).await;
        say_hello(&mut ws, "owner", PROTOCOL_VERSION).await;
        let welcome = tokio::time::timeout(Duration::from_secs(10), ws.next()).await.unwrap().unwrap().unwrap();
        assert!(welcome.to_text().unwrap().contains("\"welcome\""), "{welcome:?}");
        open.push(ws);
    }
    assert_eq!(d.per_identity.count(&owner()), most);
    let mut over = pipe(&d, Transport::Tcp(Place::Here)).await;
    say_hello(&mut over, "owner", PROTOCOL_VERSION).await;
    let got = frames(&mut over).await;
    let error: Value = serde_json::from_str(&got[0]).unwrap();
    assert_eq!((error["error"]["code"].as_str(), error["error"]["retryMs"].as_u64()), (Some("limited"), Some(5000)));
    assert_eq!(got[1..], ["close 0".to_string()], "then closed, as every refused hello is");
    assert_eq!(d.per_identity.count(&owner()), most, "the refused one was never counted");

    let mut first = open.remove(0);
    first.close(None).await.unwrap();
    let until = tokio::time::Instant::now() + Duration::from_secs(10);
    while d.per_identity.count(&owner()) == most {
        assert!(tokio::time::Instant::now() < until, "the closed connection was uncounted");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let mut again = pipe(&d, Transport::Tcp(Place::Here)).await;
    say_hello(&mut again, "owner", PROTOCOL_VERSION).await;
    let welcome = tokio::time::timeout(Duration::from_secs(10), again.next()).await.unwrap().unwrap().unwrap();
    assert!(welcome.to_text().unwrap().contains("\"welcome\""), "a freed place is taken again");
}

/// A failed accept (out of file descriptors) is waited out, not spun on.
#[tokio::test(start_paused = true)]
async fn a_failed_accept_waits_before_the_next() {
    let started = tokio::time::Instant::now();
    let failed: std::io::Result<()> = Err(std::io::Error::from_raw_os_error(libc::EMFILE));
    assert!(accepted(failed).await.is_none());
    assert!(started.elapsed() >= ACCEPT_BACKOFF);
    assert_eq!(accepted(Ok(7)).await, Some(7));
}

/// A router with `system.ping` answered at once and `daemon.stop` answered after `wait`, deferred.
fn waiting_daemon(wait: Duration) -> Arc<Daemon<Scripted>> {
    use agentloft_protocol::{DaemonStop, Empty, Ping, PingResult};
    let mut r: Router<Scripted> = Router::default();
    r.add::<Ping>(|_, _, _| Ok(PingResult { protocol: 1 }));
    r.add_later::<DaemonStop>(crate::router::Limit::DEFAULT, move |_, _, _| {
        Box::pin(async move {
            tokio::time::sleep(wait).await;
            Ok(Empty {})
        })
    });
    let tokens = HashMap::from([("owner".to_string(), owner())]);
    Arc::new(Daemon::new(r, Scripted::new(u32::MAX), tokens, Limits::default(), Arc::default()))
}

async fn request(ws: &mut Pipe, id: u32, method: &str, extra: Value) {
    let mut msg = json!({"type": "request", "id": id, "method": method, "params": {}});
    if let (Some(msg), Some(extra)) = (msg.as_object_mut(), extra.as_object()) {
        msg.extend(extra.clone());
    }
    ws.send(Message::text(msg.to_string())).await.unwrap();
}

/// The next answer to a request (the welcome and events skipped).
async fn answer(ws: &mut Pipe) -> Value {
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(120), ws.next()).await.expect("an answer").unwrap().unwrap();
        if let Message::Text(t) = msg {
            let v: Value = serde_json::from_str(t.as_str()).unwrap();
            if v.get("id").is_some_and(|id| !id.is_null()) {
                return v;
            }
        }
    }
}

/// A deferred call waits beside the connection's other requests: a ping sent after it is answered first, and the
/// deferred one is answered when it ends.
#[tokio::test(start_paused = true)]
async fn a_waiting_call_does_not_stall_the_connection() {
    let d = waiting_daemon(Duration::from_secs(5));
    let mut ws = pipe(&d, Transport::Tcp(Place::Here)).await;
    say_hello(&mut ws, "owner", PROTOCOL_VERSION).await;
    request(&mut ws, 1, "daemon.stop", json!({})).await;
    request(&mut ws, 2, "system.ping", json!({})).await;
    let first = answer(&mut ws).await;
    assert_eq!((first["id"].as_u64(), first["type"].as_str()), (Some(2), Some("response")), "{first}");
    let second = answer(&mut ws).await;
    assert_eq!((second["id"].as_u64(), second["type"].as_str()), (Some(1), Some("response")), "{second}");
}

/// No answer within the call's deadline is `timeout`; one more waiting call than [`MAX_IN_FLIGHT`] is `limited`
/// at once, and the connection still answers.
#[tokio::test(start_paused = true)]
async fn a_call_ends_at_its_deadline_and_the_waiting_are_capped() {
    let d = waiting_daemon(Duration::from_secs(30));
    let mut ws = pipe(&d, Transport::Tcp(Place::Here)).await;
    say_hello(&mut ws, "owner", PROTOCOL_VERSION).await;
    request(&mut ws, 1, "daemon.stop", json!({"timeoutMs": 1000})).await;
    let timed_out = answer(&mut ws).await;
    assert_eq!((timed_out["id"].as_u64(), timed_out["error"]["code"].as_str()), (Some(1), Some("timeout")));
    let max = u32::try_from(crate::router::MAX_IN_FLIGHT).unwrap();
    for id in 10..10 + max {
        request(&mut ws, id, "daemon.stop", json!({})).await;
    }
    request(&mut ws, 999, "daemon.stop", json!({})).await;
    request(&mut ws, 1000, "system.ping", json!({})).await;
    let limited = answer(&mut ws).await;
    assert_eq!((limited["id"].as_u64(), limited["error"]["code"].as_str()), (Some(999), Some("limited")));
    assert_eq!(answer(&mut ws).await["id"].as_u64(), Some(1000), "a ping is still answered");
}

/// A request id that is still waiting is refused at once, before its method runs: a reuse would overwrite the
/// first call's cancel handle, and a run of them would pass the cap on calls waiting. The first still answers.
#[tokio::test(start_paused = true)]
async fn a_request_id_still_waiting_is_refused() {
    let d = waiting_daemon(Duration::from_secs(5));
    let mut ws = pipe(&d, Transport::Tcp(Place::Here)).await;
    say_hello(&mut ws, "owner", PROTOCOL_VERSION).await;
    request(&mut ws, 7, "daemon.stop", json!({})).await;
    request(&mut ws, 7, "daemon.stop", json!({})).await;
    let again = answer(&mut ws).await;
    assert_eq!((again["id"].as_u64(), again["error"]["code"].as_str()), (Some(7), Some("badMessage")), "{again}");
    let first = answer(&mut ws).await;
    assert_eq!((first["id"].as_u64(), first["type"].as_str()), (Some(7), Some("response")), "{first}");
    // Answered: the id is free again.
    request(&mut ws, 7, "system.ping", json!({})).await;
    assert_eq!(answer(&mut ws).await["type"].as_str(), Some("response"));
}
