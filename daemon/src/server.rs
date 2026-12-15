//! The WebSocket listener: one connection per client view (foundations §1, §6). The first frame must be a
//! `hello` whose token names a principal; that principal is fixed for the connection's life and every request
//! is dispatched under it. Every request gets exactly one answer.
//!
//! Skeleton scope: loopback only (`main.rs` refuses any other address), tokens from a file, no Host or Origin
//! check yet. Those arrive with sign-in and devices in Step 3.1; until then this listener is for tests only.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use agentloft_protocol::{ClientMessage, ErrorCode, PROTOCOL_VERSION, ServerMessage, WireError};
use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;

use crate::access::Principal;
use crate::router::Router;

/// A client gets this long to say `hello` (every wait is bounded, foundations §6).
const HELLO_DEADLINE: Duration = Duration::from_secs(10);

pub struct Daemon<S> {
    pub router: Router<S>,
    pub state: S,
    /// Token → principal. The skeleton's stand-in for devices and guest invites.
    pub tokens: HashMap<String, Principal>,
}

pub async fn serve<S: Send + Sync + 'static>(listener: TcpListener, daemon: Arc<Daemon<S>>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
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
    ServerMessage::Error { id, error: WireError { code, message: message.into() } }
}

async fn connection<S: Send + Sync + 'static>(
    stream: TcpStream,
    daemon: &Daemon<S>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let ws = tokio_tungstenite::accept_async(stream).await?;
    let (mut tx, mut rx) = ws.split();

    // The hello. Anything else first, a bad token or another protocol version: one error, then close.
    let first = match tokio::time::timeout(HELLO_DEADLINE, rx.next()).await {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<ClientMessage>(text.as_str()).ok(),
        _ => None,
    };
    let who = match first {
        Some(ClientMessage::Hello { token, protocol }) if protocol == PROTOCOL_VERSION => {
            match daemon.tokens.get(&token) {
                Some(who) => who.clone(),
                None => {
                    tx.send(frame(&error(None, ErrorCode::Unauthenticated, "unknown token"))).await?;
                    return Ok(tx.close().await?);
                }
            }
        }
        Some(ClientMessage::Hello { protocol, .. }) => {
            let msg = format!("protocol {protocol}, this daemon speaks {PROTOCOL_VERSION}");
            tx.send(frame(&error(None, ErrorCode::Unauthenticated, msg))).await?;
            return Ok(tx.close().await?);
        }
        _ => {
            tx.send(frame(&error(None, ErrorCode::NotHello, "the first frame must be hello"))).await?;
            return Ok(tx.close().await?);
        }
    };
    tx.send(frame(&ServerMessage::Welcome { protocol: PROTOCOL_VERSION, principal: who.kind() })).await?;

    while let Some(msg) = rx.next().await {
        let reply = match msg? {
            Message::Text(text) => match serde_json::from_str::<ClientMessage>(text.as_str()) {
                Ok(ClientMessage::Request { id, method, params }) => {
                    match daemon.router.dispatch(&daemon.state, &who, &method, params) {
                        Ok(result) => ServerMessage::Response { id, result },
                        Err(error) => ServerMessage::Error { id: Some(id), error },
                    }
                }
                Ok(ClientMessage::Hello { .. }) => error(None, ErrorCode::NotHello, "already said hello"),
                Err(e) => error(None, ErrorCode::BadMessage, e.to_string()),
            },
            // Clients never send binary (terminal bytes go server to client only): close, as v1's gateway did.
            Message::Binary(_) => return Ok(tx.close().await?),
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => continue,
        };
        tx.send(frame(&reply)).await?;
    }
    Ok(())
}
