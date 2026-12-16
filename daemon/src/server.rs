//! The WebSocket listener: one connection per client view (foundations §1, §6). The first frame must be a
//! `hello` whose token names an identity with a live grant; the identity is fixed for the connection's life, and its
//! grant is looked up again on every request and event. Every request gets exactly one answer. After `welcome`, everything the daemon sends goes
//! through the connection's [`Outbox`], drained by one writer task.
//!
//! Skeleton scope: loopback only (`lib.rs` refuses any other address), tokens from a file, no Host or Origin
//! check yet. Those arrive with sign-in and devices in Step 3.1; until then this listener is for tests only.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{ClientMessage, ErrorCode, PROTOCOL_VERSION, ServerMessage, WireError};

use crate::access::{Identity, Lookup, principal_kind};
use crate::ports::Fanout;
use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use crate::outbox::{Limits, Outbox};
use crate::router::{Caller, ConnectionId, Router};

/// A client gets this long to say `hello` (every wait is bounded, foundations §6).
const HELLO_DEADLINE: Duration = Duration::from_secs(10);
/// The largest message a client may send: `terminal.input` at its most (every byte a control character, escaped to six in
/// JSON) and the envelope around it. A larger frame or message is refused before it is buffered, hello included.
pub const MAX_CLIENT_MESSAGE: usize = 6 * crate::handlers::terminal::MAX_INPUT + 4 * 1024;

/// After the close frame, how long the connection keeps reading for the client's answering close.
const CLOSE_LINGER: Duration = Duration::from_secs(5);

/// What the server tells the state about connections.
pub trait Connections {
    /// `connection` is gone: it watches nothing and owns no terminal's size any more.
    fn disconnected(&self, connection: ConnectionId);
}

/// The open connections, by id, with who each is: the daemon's [`Fanout`], and how an exiting daemon closes each
/// with a reason. Nothing is called under its lock: the outboxes are copied out first (the lock order in
/// `crate::ports`).
#[derive(Default)]
pub struct Open(Mutex<HashMap<ConnectionId, (Identity, Outbox)>>);

impl Open {
    fn insert(&self, id: ConnectionId, who: Identity, outbox: Outbox) {
        self.0.lock().expect("connections lock").insert(id, (who, outbox));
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
}

pub struct Daemon<S> {
    pub router: Router<S>,
    pub state: Arc<S>,
    /// Token → identity. The stand-in for devices and guest credentials until sign-in arrives.
    pub tokens: HashMap<String, Identity>,
    pub limits: Limits,
    /// The last connection id handed out; ids start at 1 and are never reused.
    last_connection: AtomicU32,
    open: Arc<Open>,
}

impl<S> Daemon<S> {
    /// `open` is the same registry the state's fanout sends events through.
    pub fn new(
        router: Router<S>,
        state: Arc<S>,
        tokens: HashMap<String, Identity>,
        limits: Limits,
        open: Arc<Open>,
    ) -> Self {
        Daemon { router, state, tokens, limits, last_connection: AtomicU32::new(0), open }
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
}

pub async fn serve<S: Lookup + Connections + 'static>(listener: TcpListener, daemon: Arc<Daemon<S>>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        // A response and an output frame often go out back to back; Nagle would hold the second for an ACK.
        let _ = stream.set_nodelay(true);
        let daemon = daemon.clone();
        tokio::spawn(async move {
            if let Err(e) = connection(stream, &daemon).await {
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

async fn connection<S: Lookup + Connections + 'static>(
    stream: TcpStream,
    daemon: &Daemon<S>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // One limit for the connection's life: tokio-tungstenite cannot change it after the handshake, so before hello it
    // is already the largest request's size (not the library's 64 MiB).
    let config =
        WebSocketConfig::default().max_message_size(Some(MAX_CLIENT_MESSAGE)).max_frame_size(Some(MAX_CLIENT_MESSAGE));
    let ws = tokio_tungstenite::accept_async_with_config(stream, Some(config)).await?;
    let (mut tx, mut rx) = ws.split();

    // The hello. Anything else first, an unknown credential or another protocol version: one error, then close.
    // `unauthenticated` means only that the credential named no one, so a client forgets it on that answer alone.
    let first = match tokio::time::timeout(HELLO_DEADLINE, rx.next()).await {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<ClientMessage>(text.as_str()).ok(),
        _ => None,
    };
    let (who, grant) = match first {
        Some(ClientMessage::Hello { token, protocol }) if protocol == PROTOCOL_VERSION => {
            // The grant is asked for before the open map is touched (the lock order).
            let found = daemon.tokens.get(&token).and_then(|who| Some((who.clone(), daemon.state.grant(who)?)));
            match found {
                Some(found) => found,
                None => {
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
    let Some(id) = daemon.mint_connection() else {
        tx.send(frame(&error(None, ErrorCode::Failed, "no connection ids left; restart the daemon"))).await?;
        return Ok(tx.close().await?);
    };

    // From here on every frame goes through the outbox and its one writer.
    let outbox = Outbox::new(who.clone(), daemon.state.clone(), daemon.limits);
    let caller = Caller::new(who.clone(), id, outbox.clone());
    let writer = tokio::spawn({
        let outbox = outbox.clone();
        async move { outbox.drain(tx).await }
    });
    let welcome = ServerMessage::Welcome {
        protocol: PROTOCOL_VERSION,
        principal: principal_kind(&who, &grant),
        connection: id.0,
    };
    let _ = outbox.send_text(&welcome);
    // Events reach this connection only from here on: registered before the welcome was queued, an event from
    // another connection's write could go out ahead of it.
    daemon.open.insert(id, who.clone(), outbox.clone());

    loop {
        let msg = tokio::select! {
            msg = rx.next() => msg,
            () = outbox.closed() => break,
        };
        let Some(msg) = msg else { break };
        let reply = match msg {
            Ok(Message::Text(text)) => match serde_json::from_str::<ClientMessage>(text.as_str()) {
                Ok(ClientMessage::Request { id, method, params }) => {
                    match daemon.router.dispatch(&daemon.state, &caller, &method, params) {
                        Ok(result) => ServerMessage::Response { id, result },
                        Err(error) => ServerMessage::Error { id: Some(id), error },
                    }
                }
                Ok(ClientMessage::Hello { .. }) => error(None, ErrorCode::NotHello, "already said hello"),
                Err(e) => error(None, ErrorCode::BadMessage, e.to_string()),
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
        };
        // Work a handler left for after its response (an attach's snapshot frame) runs only when the request
        // succeeded and its response is queued; an error reply drops it.
        let succeeded = matches!(reply, ServerMessage::Response { .. });
        let queued = outbox.send_text(&reply).is_ok();
        if queued && succeeded {
            caller.run_after_response();
        } else {
            caller.drop_after_response();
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
    match ended {
        Ok(ended) => eprintln!("connection {} ended: {ended:?}", id.0),
        Err(e) => eprintln!("connection {} writer failed: {e}", id.0),
    }
    Ok(())
}
