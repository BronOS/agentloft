//! A connection to the daemon: requests answered by id, and the terminal frames handed over with the time each
//! arrived. A reader task takes everything off the socket as it comes, so a frame's time is when it arrived.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol::frames::{self, Frame};
use agentloft_protocol::{ClientMessage, PROTOCOL_VERSION, ServerMessage};
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

/// How long a request may wait for its answer.
pub const ANSWER_DEADLINE: Duration = Duration::from_secs(10);

type Sink = SplitSink<WebSocketStream<MaybeTlsStream<TcpStream>>, Message>;
type Pending = Arc<Mutex<HashMap<u32, oneshot::Sender<Result<Value, String>>>>>;

/// A terminal frame and when it arrived.
#[derive(Debug)]
pub enum Received {
    Output { terminal: u32, at: Instant, bytes: Vec<u8> },
    Snapshot { terminal: u32 },
    Exit { terminal: u32, at: Instant },
}

pub struct Client {
    sink: Sink,
    pending: Pending,
    next_id: u32,
    pub received: mpsc::UnboundedReceiver<Received>,
}

/// A request sent, its answer still to come.
pub struct Call(oneshot::Receiver<Result<Value, String>>);

impl Call {
    pub async fn answer(self) -> Result<Value, String> {
        match tokio::time::timeout(ANSWER_DEADLINE, self.0).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err("the connection closed before the answer".into()),
            Err(_) => Err(format!("no answer within {} s", ANSWER_DEADLINE.as_secs())),
        }
    }
}

impl Client {
    pub async fn connect(addr: SocketAddr, token: &str) -> Result<Client, String> {
        // Nagle off: a key is one small frame, and waiting to batch it would be measured as latency.
        let (ws, _) = tokio::time::timeout(
            ANSWER_DEADLINE,
            tokio_tungstenite::connect_async_with_config(format!("ws://{addr}/ws"), None, true),
        )
        .await
        .map_err(|_| "connecting timed out".to_string())?
        .map_err(|e| format!("connecting: {e}"))?;
        let (mut sink, mut stream) = ws.split();
        let hello = ClientMessage::Hello { token: token.into(), protocol: PROTOCOL_VERSION };
        sink.send(text(&hello)).await.map_err(|e| format!("hello: {e}"))?;
        match tokio::time::timeout(ANSWER_DEADLINE, stream.next()).await {
            Ok(Some(Ok(Message::Text(t)))) => match serde_json::from_str::<ServerMessage>(t.as_str()) {
                Ok(ServerMessage::Welcome { .. }) => {}
                other => return Err(format!("expected welcome, got {other:?}")),
            },
            other => return Err(format!("expected welcome, got {other:?}")),
        }

        let pending: Pending = Arc::default();
        let (tx, received) = mpsc::unbounded_channel();
        let answers = pending.clone();
        tokio::spawn(async move {
            while let Some(Ok(message)) = stream.next().await {
                match message {
                    Message::Binary(data) => {
                        let at = Instant::now();
                        let item = match frames::decode(&data) {
                            Ok(Frame::Output { terminal, bytes, .. }) => {
                                Received::Output { terminal: terminal.0, at, bytes: bytes.to_vec() }
                            }
                            Ok(Frame::Snapshot { terminal, .. }) => Received::Snapshot { terminal: terminal.0 },
                            Err(_) => break,
                        };
                        if tx.send(item).is_err() {
                            break;
                        }
                    }
                    Message::Text(t) => match serde_json::from_str::<ServerMessage>(t.as_str()) {
                        Ok(ServerMessage::Response { id, result }) => answer(&answers, id, Ok(result)),
                        Ok(ServerMessage::Error { id: Some(id), error }) => {
                            answer(&answers, id, Err(format!("{:?}: {}", error.code, error.message)))
                        }
                        Ok(ServerMessage::Event { topic, data, .. })
                            if topic == "terminal.changed" && data["state"]["kind"] == "exited" =>
                        {
                            let terminal = data.get("terminal").and_then(Value::as_u64).unwrap_or(0) as u32;
                            let _ = tx.send(Received::Exit { terminal, at: Instant::now() });
                        }
                        _ => {}
                    },
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            // Whoever still waits learns the connection is gone.
            answers.lock().expect("pending lock").clear();
        });
        Ok(Client { sink, pending, next_id: 1, received })
    }

    /// Sends a request; its answer comes through the returned [`Call`].
    pub async fn send(&mut self, method: &str, params: Value) -> Result<Call, String> {
        let id = self.next_id;
        self.next_id += 1;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().expect("pending lock").insert(id, tx);
        let request = ClientMessage::Request { id, method: method.into(), params, cause: None, timeout_ms: None };
        self.sink.send(text(&request)).await.map_err(|e| format!("{method}: {e}"))?;
        Ok(Call(rx))
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.send(method, params).await?.answer().await.map_err(|e| format!("{method}: {e}"))
    }

    /// The next frame or exit, waiting at most until `deadline`.
    pub async fn next_until(&mut self, deadline: Instant) -> Option<Received> {
        tokio::time::timeout_at(deadline.into(), self.received.recv()).await.ok().flatten()
    }

    pub async fn close(mut self) {
        let _ = self.sink.send(Message::Close(None)).await;
    }
}

fn answer(pending: &Pending, id: u32, result: Result<Value, String>) {
    if let Some(tx) = pending.lock().expect("pending lock").remove(&id) {
        let _ = tx.send(result);
    }
}

fn text(message: &ClientMessage) -> Message {
    Message::text(serde_json::to_string(message).expect("client messages always serialise"))
}
