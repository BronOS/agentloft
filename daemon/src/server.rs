//! The WebSocket connections: one per client view (foundations §1, §6), from the TCP front door (`http.rs`, after
//! its Host and Origin checks) or the local socket (`aloft`, after its peer-uid check). The first frame must be a
//! `hello` whose credential names an identity with a live grant (`auth::Credentials`); the identity is fixed for the
//! connection's life, and its grant is looked up again on every request and event. Every request gets exactly one
//! answer. After `welcome`, everything the daemon sends goes through the connection's [`Outbox`], drained by one
//! writer task.
//!
//! Each connection is pinged every 10 s and dropped after 25 s without a frame from the client, which detaches it
//! and frees any terminal size it owned.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{ClientMessage, ErrorCode, PROTOCOL_VERSION, ServerMessage, WireError, close};
use futures_util::future::{AbortHandle, Abortable, Aborted};
use futures_util::stream::FuturesUnordered;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use crate::access::{Grant, Identity, Lookup, principal_kind};
use crate::auth::front_door::Place;
use crate::auth::{Credentials, RunKey, SignInBy, Transport};
use crate::outbox::{Limits, Outbox};
use crate::ports::{AccessStore, Clock, Fanout};
use crate::router::{Afters, Answer, Ask, Caller, ConnectionId, MAX_IN_FLIGHT, Router};

/// A client gets this long to say `hello` (every wait is bounded, foundations §6).
const HELLO_DEADLINE: Duration = Duration::from_secs(10);
/// At most this many connections of each transport may be waiting to say `hello` at once; more are refused before
/// the upgrade. TCP and the local socket count apart, so upgrades held open on loopback (any user can) never lock
/// `aloft` out.
pub const MAX_BEFORE_HELLO: usize = 64;
/// The same for connections from elsewhere, all together.
pub const MAX_ELSEWHERE_BEFORE_HELLO: usize = 32;
/// How long a client refused for having too many connections is told to wait.
const RETRY_CONNECTION_MS: u32 = 5_000;

/// How many connections one identity may have open at once; a `hello` past it is answered `limited` and closed. A
/// guest has a few (a browser tab or two), an owner more (several devices' tabs, the desktop app), so one credential
/// cannot multiply its outboxes and buckets.
pub fn max_connections(who: &Identity) -> u32 {
    match who {
        Identity::Guest { .. } | Identity::Agent { .. } | Identity::PluginChild { .. } => 8,
        Identity::Owner { .. } | Identity::LocalShell => 32,
        // One link per backend: a second is someone else.
        Identity::Plugin { .. } => 1,
    }
}
/// The largest message a client may send over TCP: a plugin message (1 MiB of `data`) and its envelope, which also
/// holds `terminal.input` at its most (every byte a control character, escaped to six in JSON). A larger frame or
/// message is refused before it is buffered, hello included.
pub const MAX_CLIENT_MESSAGE: usize = 1024 * 1024 + 64 * 1024;
/// On the local socket: `command.run`'s 1 MiB of stdin, as base64, and its envelope.
pub const MAX_SOCKET_MESSAGE: usize = 1536 * 1024;

const _: () = assert!(MAX_CLIENT_MESSAGE >= 6 * crate::handlers::terminal::MAX_INPUT + 4 * 1024);
const _: () = assert!(MAX_CLIENT_MESSAGE >= agentloft_protocol::MAX_PLUGIN_MESSAGE + 64 * 1024);

/// After the close frame, how long the connection keeps reading for the client's answering close.
const CLOSE_LINGER: Duration = Duration::from_secs(5);
/// The server pings this often…
pub const PING_EVERY: Duration = Duration::from_secs(10);
/// …and a connection the client has sent nothing on (not even a pong) for this long is dropped.
pub const SILENCE: Duration = Duration::from_secs(25);

/// The WebSocket limits of every connection: one for its life, since they cannot change after the handshake, so
/// before hello it is already the largest request's size (not the library's 64 MiB).
pub fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(Some(MAX_CLIENT_MESSAGE)).max_frame_size(Some(MAX_CLIENT_MESSAGE))
}

/// The local socket's limits: [`MAX_SOCKET_MESSAGE`].
pub fn ws_socket_config() -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(Some(MAX_SOCKET_MESSAGE)).max_frame_size(Some(MAX_SOCKET_MESSAGE))
}

/// What the server tells the state about connections.
pub trait Connections {
    /// `connection` is gone: it watches nothing and owns no terminal's size any more. Idempotent.
    fn disconnected(&self, connection: ConnectionId);
    /// A connection was welcomed as `grant`; its outbox has the welcome and no event yet. Nothing to do by default.
    fn welcomed(&self, _grant: &crate::access::Grant, _outbox: &Outbox) {}
}

/// The open connections, by id, with who each is: the daemon's [`Fanout`], the revoke path's way to find an
/// identity's connections, and how an exiting daemon closes each with a reason. Nothing is called under its lock:
/// the outboxes are copied out first (the lock order in `crate::ports`).
#[derive(Default)]
pub struct Open(Mutex<HashMap<ConnectionId, (Identity, Outbox)>>);

impl Open {
    fn insert(&self, id: ConnectionId, who: Identity, outbox: Outbox) {
        self.0.lock().expect("connections lock").insert(id, (who, outbox));
    }

    /// For tests elsewhere in the crate: a connection as the server would record it.
    #[cfg(test)]
    pub(crate) fn insert_for_test(&self, id: ConnectionId, who: Identity, outbox: Outbox) {
        self.insert(id, who, outbox);
    }

    fn remove(&self, id: ConnectionId) {
        self.0.lock().expect("connections lock").remove(&id);
    }

    fn is_empty(&self) -> bool {
        self.0.lock().expect("connections lock").is_empty()
    }

    fn outboxes(&self, who: Option<&Identity>) -> Vec<Outbox> {
        let open = self.0.lock().expect("connections lock");
        open.values().filter(|(w, _)| who.is_none_or(|who| w == who)).map(|(_, o)| o.clone()).collect()
    }

    /// The connections of `who`, with their ids.
    pub fn of_identity(&self, who: &Identity) -> Vec<(ConnectionId, Outbox)> {
        let open = self.0.lock().expect("connections lock");
        open.iter().filter(|(_, (w, _))| w == who).map(|(id, (_, o))| (*id, o.clone())).collect()
    }
}

impl Fanout for Open {
    fn each(&self, f: &mut dyn FnMut(&Outbox)) {
        for outbox in self.outboxes(None) {
            f(&outbox);
        }
    }

    fn of(&self, who: &Identity, f: &mut dyn FnMut(&Outbox)) {
        for outbox in self.outboxes(Some(who)) {
            f(&outbox);
        }
    }

    fn to(&self, connection: ConnectionId, f: &mut dyn FnMut(&Identity, &Outbox)) -> bool {
        let one = self.0.lock().expect("connections lock").get(&connection).cloned();
        match one {
            Some((who, outbox)) => {
                f(&who, &outbox);
                true
            }
            None => false,
        }
    }
}

/// Connections per identity, so the access store hears when an identity's first connection opens and its last
/// closes, in that order: the count changes and the call is made under one mutex (level 0 of the lock order), never
/// with the open map's lock held.
#[derive(Default)]
struct Presence(Mutex<HashMap<Identity, u32>>);

/// Only owner devices and guests have records that show online or offline.
fn has_presence(who: &Identity) -> bool {
    match who {
        Identity::Owner { .. } | Identity::Guest { .. } => true,
        Identity::LocalShell | Identity::Agent { .. } | Identity::Plugin { .. } | Identity::PluginChild { .. } => false,
    }
}

impl Presence {
    fn opened(&self, who: &Identity, report: &dyn Fn(&Identity, bool)) {
        if !has_presence(who) {
            return;
        }
        let mut counts = self.0.lock().expect("presence lock");
        let n = counts.entry(who.clone()).or_insert(0);
        *n += 1;
        if *n == 1 {
            report(who, true);
        }
    }

    fn closed(&self, who: &Identity, report: &dyn Fn(&Identity, bool)) {
        if !has_presence(who) {
            return;
        }
        let mut counts = self.0.lock().expect("presence lock");
        let Some(n) = counts.get_mut(who) else { return };
        *n -= 1;
        if *n == 0 {
            counts.remove(who);
            report(who, false);
        }
    }
}

/// Open connections counted per identity, so [`max_connections`] holds.
#[derive(Default)]
struct PerIdentity(Arc<Mutex<HashMap<Identity, u32>>>);

/// One of an identity's open connections, counted until dropped.
struct Admitted {
    counts: Arc<Mutex<HashMap<Identity, u32>>>,
    who: Identity,
}

impl PerIdentity {
    /// Counts one more connection of `who`, or `None` when it already has its most.
    fn admit(&self, who: &Identity) -> Option<Admitted> {
        let mut counts = self.0.lock().expect("per-identity lock");
        let n = counts.entry(who.clone()).or_insert(0);
        if *n >= max_connections(who) {
            return None;
        }
        *n += 1;
        Some(Admitted { counts: self.0.clone(), who: who.clone() })
    }

    #[cfg(test)]
    fn count(&self, who: &Identity) -> u32 {
        self.0.lock().expect("per-identity lock").get(who).copied().unwrap_or(0)
    }
}

impl Drop for Admitted {
    fn drop(&mut self) {
        let last = {
            let mut counts = self.counts.lock().expect("per-identity lock");
            let n = counts.get_mut(&self.who).expect("an admitted identity is counted");
            *n -= 1;
            let last = *n == 0;
            if last {
                counts.remove(&self.who);
            }
            last
        };
        if last {
            crate::audit::last_connection_closed(&self.who);
        }
    }
}

/// Everything a connection needs: the router and state, the credentials, the open connections, and where
/// presence goes.
pub struct Daemon<S> {
    pub router: Router<S>,
    pub state: Arc<S>,
    pub credentials: Arc<Credentials>,
    pub limits: Limits,
    /// The last connection id handed out; ids start at 1 and are never reused.
    last_connection: AtomicU32,
    open: Arc<Open>,
    presence: Presence,
    per_identity: PerIdentity,
    /// Where presence is reported; `None` in tests that do not watch it.
    access: Option<(Arc<dyn AccessStore>, Arc<dyn Clock>)>,
    /// Connections that have not said hello yet: on TCP from this computer, on the local socket, and
    /// on TCP from elsewhere.
    before_hello: [Arc<AtomicUsize>; 3],
    /// Where the port is known: told in `welcome` on the local socket only (the desktop app finds the daemon by it).
    port: Option<Arc<crate::auth::Links>>,
}

/// A connection waiting for its hello, counted until dropped.
pub struct BeforeHello(Arc<AtomicUsize>);

impl Drop for BeforeHello {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl<S> Daemon<S> {
    /// The daemon's own: credentials from the token file, the store and the agent tokens; presence to `access`.
    pub fn with(
        router: Router<S>,
        state: Arc<S>,
        credentials: Arc<Credentials>,
        limits: Limits,
        open: Arc<Open>,
        access: Arc<dyn AccessStore>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Daemon {
            router,
            state,
            credentials,
            limits,
            last_connection: AtomicU32::new(0),
            open,
            presence: Presence::default(),
            per_identity: PerIdentity::default(),
            access: Some((access, clock)),
            before_hello: Default::default(),
            port: None,
        }
    }

    /// Tells the port of `links` in the local socket's `welcome`.
    pub fn telling_port(self, links: Arc<crate::auth::Links>) -> Self {
        Daemon { port: Some(links), ..self }
    }

    /// For tests: fixed tokens on TCP, no token file, no presence.
    #[cfg(test)]
    pub fn new(
        router: Router<S>,
        state: Arc<S>,
        tokens: HashMap<String, Identity>,
        limits: Limits,
        open: Arc<Open>,
    ) -> Self {
        let model = Arc::new(crate::ports::fake::MemModel::new(crate::ports::Time(0)));
        let unguessable = crate::auth::Secret::mint().expect("a test secret").hash();
        let credentials = Credentials::new(unguessable, model, Arc::default(), Arc::default()).with_seeded(tokens);
        Daemon {
            router,
            state,
            credentials: Arc::new(credentials),
            limits,
            last_connection: AtomicU32::new(0),
            open,
            presence: Presence::default(),
            per_identity: PerIdentity::default(),
            access: None,
            before_hello: Default::default(),
            port: None,
        }
    }

    pub fn open(&self) -> &Arc<Open> {
        &self.open
    }

    /// Counts a connection on `transport` that has yet to say hello, or `None` when [`MAX_BEFORE_HELLO`] of that
    /// transport are already waiting.
    pub fn before_hello(&self, transport: Transport) -> Option<BeforeHello> {
        let (count, most) = match transport {
            Transport::Tcp(Place::Here) => (&self.before_hello[0], MAX_BEFORE_HELLO),
            Transport::Socket => (&self.before_hello[1], MAX_BEFORE_HELLO),
            Transport::Tcp(Place::Elsewhere) => (&self.before_hello[2], MAX_ELSEWHERE_BEFORE_HELLO),
        };
        let admitted = count.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| (n < most).then_some(n + 1)).is_ok();
        admitted.then(|| BeforeHello(count.clone()))
    }

    /// Closes every connection after what is queued for it, with `code` and `reason`, and waits at most `wait` for
    /// them to end.
    pub async fn close_connections(&self, code: CloseCode, reason: &str, wait: Duration) {
        for outbox in self.open.outboxes(None) {
            outbox.finish(code, reason);
        }
        let deadline = tokio::time::Instant::now() + wait;
        while !self.open.is_empty() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// The next connection id, or `None` once every `u32` has been used (an id is never reused).
    fn mint_connection(&self) -> Option<ConnectionId> {
        self.last_connection
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_add(1))
            .ok()
            .map(|n| ConnectionId(n + 1))
    }

    fn report_presence(&self, who: &Identity, online: bool) {
        if let Some((access, clock)) = &self.access {
            access.presence(who, online, clock.now());
        }
    }
}

/// How long the accept loop waits after a failed accept (out of file descriptors, say) before trying again, so it
/// does not spin.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// The accepted connection, or after an error a wait of [`ACCEPT_BACKOFF`] and `None`.
async fn accepted<T>(result: std::io::Result<T>) -> Option<T> {
    match result {
        Ok(accepted) => Some(accepted),
        Err(e) => {
            eprintln!("accept failed: {e}");
            tokio::time::sleep(ACCEPT_BACKOFF).await;
            None
        }
    }
}

/// Serves the local socket: every connection's peer must be this user, then it is a WebSocket like the TCP one,
/// with no Host or Origin (no browser reaches a Unix socket).
pub async fn serve_socket<S: Lookup + Connections + 'static>(
    listener: tokio::net::UnixListener,
    daemon: Arc<Daemon<S>>,
) {
    loop {
        let Some((stream, _)) = accepted(listener.accept().await).await else {
            continue;
        };
        if !crate::auth::socket::peer_allowed(crate::auth::socket::peer_uid(&stream)) {
            crate::audit::front_door_refused("socket", "another user");
            continue;
        }
        // Read at accept, the process and its ancestry, while the process that connected is surely there; a token-less
        // hello is placed by what was read here, against the runs live at the hello.
        let lineage = crate::auth::socket::peer(&stream).map(|p| daemon.credentials.lineage(&p));
        let daemon = daemon.clone();
        tokio::spawn(async move {
            let Some(waiting) = daemon.before_hello(Transport::Socket) else { return };
            let accepted = tokio::time::timeout(
                HELLO_DEADLINE,
                tokio_tungstenite::accept_async_with_config(stream, Some(ws_socket_config())),
            )
            .await;
            let Ok(Ok(ws)) = accepted else { return };
            let (tx, rx) = ws.split();
            if let Err(e) = connection_from(tx, rx, Transport::Socket, &daemon, waiting, lineage).await {
                eprintln!("connection ended: {e}");
            }
        });
    }
}

/// For tests: a bare WebSocket on TCP with no HTTP front door, so a test talks to the connection logic alone.
#[cfg(test)]
pub async fn serve<S: Lookup + Connections + 'static>(listener: tokio::net::TcpListener, daemon: Arc<Daemon<S>>) {
    loop {
        let Some((stream, _)) = accepted(listener.accept().await).await else {
            continue;
        };
        let _ = stream.set_nodelay(true);
        let daemon = daemon.clone();
        tokio::spawn(async move {
            let Some(waiting) = daemon.before_hello(Transport::Tcp(Place::Here)) else { return };
            let Ok(ws) = tokio_tungstenite::accept_async_with_config(stream, Some(ws_config())).await else { return };
            let (tx, rx) = ws.split();
            if let Err(e) = connection(tx, rx, Transport::Tcp(Place::Here), &daemon, waiting).await {
                eprintln!("connection ended: {e}");
            }
        });
    }
}

fn frame(msg: &ServerMessage) -> Message {
    Message::text(serde_json::to_string(msg).expect("server messages always serialise"))
}

fn error(id: Option<u32>, code: ErrorCode, message: impl Into<String>) -> ServerMessage {
    ServerMessage::Error { id, error: WireError::new(code, message) }
}

fn answer(id: u32, result: Result<serde_json::Value, WireError>) -> ServerMessage {
    match result {
        Ok(result) => ServerMessage::Response { id, result },
        Err(error) => ServerMessage::Error { id: Some(id), error },
    }
}

/// What woke the connection's loop: a frame (or the stream's end), or a deferred call's answer.
enum Step<M> {
    Read(Option<M>),
    Answered((u32, Result<serde_json::Value, WireError>, Afters)),
}

/// How long a caller with too many calls waiting is told to wait.
const RETRY_WAITING_MS: u32 = 1_000;

type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// One connection, from its first frame to its end, over any WebSocket: `tx` and `rx` are its two halves. No peer
/// process is known (TCP).
pub async fn connection<S, Si, St, E>(
    tx: Si,
    rx: St,
    transport: Transport,
    daemon: &Daemon<S>,
    waiting: BeforeHello,
) -> Result<(), BoxError>
where
    S: Lookup + Connections + 'static,
    Si: Sink<Message> + Unpin + Send + 'static,
    Si::Error: std::fmt::Display + std::error::Error + Send + Sync + 'static,
    St: Stream<Item = Result<Message, E>> + Unpin,
    E: std::fmt::Display,
{
    connection_from(tx, rx, transport, daemon, waiting, None).await
}

/// [`connection`], with the process that connected when the listener could tell (the local socket).
pub async fn connection_from<S, Si, St, E>(
    mut tx: Si,
    mut rx: St,
    transport: Transport,
    daemon: &Daemon<S>,
    waiting: BeforeHello,
    lineage: Option<crate::auth::peer::Lineage>,
) -> Result<(), BoxError>
where
    S: Lookup + Connections + 'static,
    Si: Sink<Message> + Unpin + Send + 'static,
    Si::Error: std::fmt::Display + std::error::Error + Send + Sync + 'static,
    St: Stream<Item = Result<Message, E>> + Unpin,
    E: std::fmt::Display,
{
    // The hello. Anything else first, an unknown credential or another protocol version: one error, then close.
    // `unauthenticated` means only that the credential named no one, so a client forgets it on that answer alone.
    let first = match tokio::time::timeout(HELLO_DEADLINE, rx.next()).await {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<ClientMessage>(text.as_str()).ok(),
        _ => None,
    };
    drop(waiting);
    let (who, by, grant, run) = match first {
        Some(ClientMessage::Hello { token, protocol }) if protocol == PROTOCOL_VERSION => {
            // The grant is asked for before the open map is touched (the lock order).
            let found = daemon.credentials.authenticate(&token, transport, lineage.as_ref()).and_then(|signed| {
                let grant = daemon.state.grant(&signed.who)?;
                let run = match signed.run {
                    Some(run) => RunKey::Run(signed.who.clone(), run),
                    None => RunKey::Token(token),
                };
                Some((signed.who, signed.by, grant, run))
            });
            match found {
                Some(found) => found,
                None => {
                    crate::audit::hello_failed(transport);
                    tx.send(frame(&error(None, ErrorCode::Unauthenticated, "unknown credential"))).await?;
                    return Ok(tx.close().await?);
                }
            }
        }
        Some(ClientMessage::Hello { protocol, .. }) => {
            let msg = format!("protocol {protocol}, this daemon speaks {PROTOCOL_VERSION}");
            tx.send(frame(&error(None, ErrorCode::ProtocolMismatch, msg))).await?;
            return Ok(tx.close().await?);
        }
        _ => {
            tx.send(frame(&error(None, ErrorCode::NotHello, "the first frame must be hello"))).await?;
            return Ok(tx.close().await?);
        }
    };
    let port = match transport {
        Transport::Socket => daemon.port.as_ref().and_then(|links| links.port()),
        Transport::Tcp(_) => None,
    };
    let elsewhere = transport == Transport::Tcp(Place::Elsewhere);
    serve_known(Known { who, by, grant, run: Some(run), port, elsewhere }, tx, rx, daemon).await
}

/// A connection whose caller is known before its first frame: signed in by a `hello`, or a plugin's backend on the
/// link the daemon started it with.
pub struct Known {
    pub who: Identity,
    pub by: SignInBy,
    pub grant: Grant,
    /// The run it acts for (an agent's or a plugin program's), by its token or, for a token-less process found inside
    /// a terminal, by the run itself: its connection ends with that run.
    pub run: Option<RunKey>,
    /// The port told in `welcome` (the local socket's callers only).
    pub port: Option<u16>,
    /// It came from elsewhere, not from this computer.
    pub elsewhere: bool,
}

/// One connection from its welcome to its end, over any stream of WebSocket messages: the per-identity cap, the
/// welcome, the requests (deferred ones beside the rest), pings and the close. A plugin's link takes its byte frames
/// out before they reach here.
pub async fn serve_known<S, Si, St, E>(known: Known, tx: Si, mut rx: St, daemon: &Daemon<S>) -> Result<(), BoxError>
where
    S: Lookup + Connections + 'static,
    Si: Sink<Message> + Unpin + Send + 'static,
    Si::Error: std::fmt::Display + std::error::Error + Send + Sync + 'static,
    St: Stream<Item = Result<Message, E>> + Unpin,
    E: std::fmt::Display,
{
    let Known { who, by, grant, run, port, elsewhere } = known;
    let mut tx = tx;
    let Some(admitted) = daemon.per_identity.admit(&who) else {
        crate::audit::too_many_connections(&who);
        let mut e = WireError::new(ErrorCode::Limited, "too many connections with this credential");
        e.retry_ms = Some(RETRY_CONNECTION_MS);
        tx.send(frame(&ServerMessage::Error { id: None, error: e })).await?;
        return Ok(tx.close().await?);
    };
    let Some(id) = daemon.mint_connection() else {
        tx.send(frame(&error(None, ErrorCode::Failed, "no connection ids left; restart the daemon"))).await?;
        return Ok(tx.close().await?);
    };

    // From here on every frame goes through the outbox and its one writer. The welcome is queued before the
    // connection joins the open map, so no event can go out ahead of it; the writer starts after the grant is checked
    // again, so a connection revoked meanwhile never sends its welcome.
    let mut outbox = Outbox::new(who.clone(), daemon.state.clone(), daemon.limits);
    if elsewhere {
        outbox = outbox.from_elsewhere();
    }
    let caller = match by {
        SignInBy::Credential => Caller::new(who.clone(), id, outbox.clone()),
        SignInBy::Ticket => {
            crate::audit::signed_in_by_ticket(id);
            Caller::new(who.clone(), id, outbox.clone()).by_ticket()
        }
    };
    let welcome = ServerMessage::Welcome {
        protocol: PROTOCOL_VERSION,
        principal: principal_kind(&who, &grant),
        connection: id.0,
        client: crate::http::client_build().to_string(),
        port,
        release: port.and(crate::release()).map(str::to_string),
    };
    let _ = outbox.send_text(&welcome);
    // Before any event can reach it (a guest's tab list as of now counts as sent).
    daemon.state.welcomed(&grant, &outbox);
    daemon.open.insert(id, who.clone(), outbox.clone());
    // A revoke that ran after the first grant check but before the insert closed nothing of this connection: it
    // was not open yet. Asking again closes the gap.
    if daemon.state.grant(&who).is_none() {
        outbox.close(CloseCode::from(close::ACCESS_REMOVED), "access removed");
    }
    // An agent's connection lives as long as the run whose token signed it in: recorded with that run, or closed now
    // if the run ended since the token was checked.
    if matches!(who, Identity::Agent { .. } | Identity::PluginChild { .. })
        && !run.as_ref().is_some_and(|key| daemon.credentials.agents.join_key(key, &outbox))
    {
        outbox.close(CloseCode::from(close::ACCESS_REMOVED), "its run ended");
    }
    drop(run);
    let writer = tokio::spawn({
        let outbox = outbox.clone();
        async move { outbox.drain(tx).await }
    });
    let live = !outbox.is_closed();
    if live {
        daemon.presence.opened(&who, &|w, online| daemon.report_presence(w, online));
    }

    let mut heard = tokio::time::Instant::now();
    let mut ping = tokio::time::interval_at(heard + PING_EVERY, PING_EVERY);
    // Deferred answers, awaited here beside the reads: a call that waits never holds up the next request or a ping,
    // and the connection's end drops them.
    let mut waiting = FuturesUnordered::new();
    // A connection closed before its writer started ends at the first turn: `closed()` is ready.
    loop {
        let step = tokio::select! {
            // A closed outbox ends the loop before another request is read: no call runs after the close.
            biased;
            () = outbox.closed() => break,
            Some(done) = waiting.next(), if !waiting.is_empty() => Step::Answered(done),
            msg = rx.next() => {
                heard = tokio::time::Instant::now();
                Step::Read(msg)
            }
            _ = ping.tick() => {
                outbox.send_ping();
                continue;
            }
            () = tokio::time::sleep_until(heard + SILENCE) => {
                outbox.close(CloseCode::Away, "no answer");
                break;
            }
        };
        let (reply, after) = match step {
            Step::Answered((request, result, after)) => {
                caller.answered(request);
                (answer(request, result), after)
            }
            Step::Read(None) => break,
            Step::Read(Some(msg)) => match msg {
                Ok(Message::Text(text)) => match serde_json::from_str::<ClientMessage>(text.as_str()) {
                    // An id still waiting is refused before its method runs: a reuse would take over the first
                    // call's cancel and pass the cap on calls waiting.
                    Ok(ClientMessage::Request { id: request, .. }) if caller.is_waiting(request) => {
                        (error(Some(request), ErrorCode::BadMessage, "that request id is still waiting"), Vec::new())
                    }
                    Ok(ClientMessage::Request { id: request, method, params, cause, timeout_ms }) => {
                        let ask = Ask { cause, timeout_ms };
                        let handled = daemon.router.handle(&daemon.state, &caller, &method, params, ask);
                        match handled.answer {
                            Answer::Now(result) => (answer(request, result), handled.after),
                            Answer::Later { .. } if caller.in_flight() >= MAX_IN_FLIGHT => {
                                let mut e = WireError::new(ErrorCode::Limited, "too many calls waiting");
                                e.retry_ms = Some(RETRY_WAITING_MS);
                                (ServerMessage::Error { id: Some(request), error: e }, Vec::new())
                            }
                            Answer::Later { deadline, future } => {
                                let (handle, registration) = AbortHandle::new_pair();
                                caller.waiting(request, handle);
                                waiting.push(async move {
                                    let ended = tokio::time::timeout_at(deadline, Abortable::new(future, registration));
                                    let (result, after) = match ended.await {
                                        Ok(Ok(done)) => done,
                                        Ok(Err(Aborted)) => {
                                            (Err(WireError::new(ErrorCode::Cancelled, "cancelled")), Vec::new())
                                        }
                                        Err(_) => {
                                            (Err(WireError::new(ErrorCode::Timeout, "no answer in time")), Vec::new())
                                        }
                                    };
                                    (request, result, after)
                                });
                                continue;
                            }
                        }
                    }
                    Ok(ClientMessage::Hello { .. }) => {
                        (error(None, ErrorCode::NotHello, "already said hello"), Vec::new())
                    }
                    Err(e) => (error(None, ErrorCode::BadMessage, e.to_string()), Vec::new()),
                },
                // Clients never send binary (terminal bytes go server to client only): close, as v1's gateway did.
                Ok(Message::Binary(_)) => {
                    outbox.close(CloseCode::Unsupported, "clients never send binary frames");
                    break;
                }
                Ok(Message::Close(_)) => break,
                Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => continue,
                Err(e) => {
                    eprintln!("connection {}: {e}", id.0);
                    break;
                }
            },
        };
        // Work a handler left for after its response (an attach's snapshot frame) runs only when its own request
        // succeeded and its response is queued; an error reply drops it.
        let succeeded = matches!(reply, ServerMessage::Response { .. });
        let queued = outbox.send_text(&reply).is_ok();
        if queued && succeeded {
            for f in after {
                f();
            }
        }
        if !queued {
            break;
        }
    }
    daemon.state.disconnected(id);
    outbox.close(CloseCode::Normal, "");
    // Read on until the client answers the close, bounded: a socket closed with input still unread is reset, and the
    // reset can destroy the close frame before the client reads it. The writer's own waits are bounded too.
    let linger = tokio::time::timeout(CLOSE_LINGER, async {
        while let Some(Ok(msg)) = rx.next().await {
            if matches!(msg, Message::Close(_)) {
                break;
            }
        }
    });
    let (ended, _) = tokio::join!(writer, linger);
    daemon.open.remove(id);
    if live {
        daemon.presence.closed(&who, &|w, online| daemon.report_presence(w, online));
    }
    drop(admitted);
    match ended {
        Ok(ended) => eprintln!("connection {} ended: {ended:?}", id.0),
        Err(e) => eprintln!("connection {} writer failed: {e}", id.0),
    }
    Ok(())
}

#[cfg(test)]
mod tests;
