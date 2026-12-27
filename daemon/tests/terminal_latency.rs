//! Hostile output holds up no request, on the real daemon with a real pty, in a test binary of its own: a latency
//! bound cannot share the CPU with a thousand other tests (it failed in every full workspace run as a lib test).
//!
//! A program prints 1,300 lines of 499 characters, then 8,192 switches to the alternate screen and back, in a 500x200
//! tab, while a guest attaches to it again and again and the owner types into it and presses Fit. Nobody waits on the
//! digest: `state.sync` for another client stays under 50 ms, a key under 100 ms, an attach or a Fit under 50 ms.
//! Those bounds hold for an optimised build; a debug daemon digests and captures several times slower, so there the
//! terminal's waits get twenty times as long. `state.sync` waits for no terminal in either.
//!
//! On GitHub's machines (`CI` is set) the digest of a debug build keeps the few cores busy, and a `state.sync` or two of
//! some hundreds come late for that alone (84 to 170 ms). One that waits for the grid comes late again and again, so
//! there one in fifty may be late. On a person's machine none may.

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message;

use common::{Daemon, Folder, credential, redeem, secret};

const END: &[u8] = b"LATENCY-END";
/// How long the loops go on after the last byte: longer than a debug build's digest of this output.
const DIGEST_WINDOW: Duration = Duration::from_secs(8);

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

/// A connection that reads every frame as it comes (an attached client is sent the terminal's bytes), answering each
/// request to the caller that waits for it. `marked` turns true once the terminal's bytes held [`END`].
struct Client {
    tx: tokio::sync::mpsc::UnboundedSender<Message>,
    pending: Pending,
    next: u64,
    marked: Arc<std::sync::atomic::AtomicBool>,
}

impl Client {
    async fn connect(d: &Daemon, token: &str) -> Client {
        let stream = tokio::net::TcpStream::connect(("127.0.0.1", d.port)).await.unwrap();
        let url = format!("ws://localhost:{}/ws", d.port);
        let (ws, _) = tokio_tungstenite::client_async(url, stream).await.unwrap();
        let (mut sink, mut source) = ws.split();
        let hello = json!({"type": "hello", "token": token, "protocol": agentloft_protocol::PROTOCOL_VERSION});
        sink.send(Message::text(hello.to_string())).await.unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Message>();
        tokio::spawn(async move {
            while let Some(m) = rx.recv().await {
                if sink.send(m).await.is_err() {
                    return;
                }
            }
        });
        let pending: Pending = Arc::default();
        let marked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (p, seen) = (pending.clone(), marked.clone());
        tokio::spawn(async move {
            let mut tail: Vec<u8> = Vec::new();
            while let Some(Ok(m)) = source.next().await {
                match m {
                    Message::Text(t) => {
                        let v: Value = serde_json::from_str(t.as_str()).unwrap();
                        if let Some(id) = v["id"].as_u64()
                            && let Some(answer) = p.lock().unwrap().remove(&id)
                        {
                            let _ = answer.send(v);
                        }
                    }
                    Message::Binary(b) => {
                        tail.extend_from_slice(&b);
                        if tail.windows(END.len()).any(|w| w == END) {
                            seen.store(true, std::sync::atomic::Ordering::SeqCst);
                        }
                        let keep = tail.len().saturating_sub(END.len());
                        tail.drain(..keep);
                    }
                    _ => {}
                }
            }
        });
        Client { tx, pending, next: 1, marked }
    }

    /// A request's answer, and how long it took.
    async fn call(&mut self, method: &str, params: Value) -> (Value, Duration) {
        let id = self.next;
        self.next += 1;
        let (answer, got) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, answer);
        let started = Instant::now();
        let req = json!({"type": "request", "id": id, "method": method, "params": params});
        self.tx.send(Message::text(req.to_string())).unwrap();
        let v = tokio::time::timeout(Duration::from_secs(30), got).await.expect("an answer").unwrap();
        assert!(v["result"].is_object(), "{method}: {v}");
        (v, started.elapsed())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn hostile_output_holds_up_no_request() {
    let dir = Folder::new("latency");
    let project_dir = dir.0.join("p");
    std::fs::create_dir_all(&project_dir).unwrap();
    let mut evil = b"\x1b[31m".to_vec();
    for _ in 0..1300 {
        evil.extend(std::iter::repeat_n(b'x', 499));
        evil.extend(b"\r\n");
    }
    evil.extend(b"\x1b[?1049h\x1b[?1049l".repeat(8192));
    evil.extend(b"\r\n");
    evil.extend(END);
    std::fs::write(project_dir.join("evil.bin"), &evil).unwrap();

    let d = Daemon::start(&dir.0);
    let mut owner = Client::connect(&d, &d.token).await;
    let (added, _) = owner.call("project.add", json!({"folder": project_dir})).await;
    let project = added["result"]["id"].as_str().unwrap().to_string();
    let invite = json!({"project": project, "name": "All", "scope": "all", "tabs": [], "expires": "hour"});
    let (invite, _) = owner.call("access.invite", invite).await;
    let guest_token = credential(&redeem(&d, "invite", &secret(invite["result"]["link"].as_str().unwrap())).await);

    // The program waits for the owner's key before it prints, so every loop is running when the digest starts.
    let argv = json!(["sh", "-c", "read go; cat evil.bin; exec sleep 120"]);
    let open = json!({"project": project, "launch": {"kind": "command", "argv": argv}, "cols": 500, "rows": 200});
    let (opened, _) = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap();
    let attach = json!({"terminal": terminal, "cols": 500, "rows": 200});
    owner.call("terminal.attach", attach.clone()).await;
    let marked = owner.marked.clone();

    let digesting = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let timed = |name: &'static str, every: u64, mut c: Client, method: &'static str, params: Value| {
        let digesting = digesting.clone();
        tokio::spawn(async move {
            let mut all = Vec::new();
            while digesting.load(std::sync::atomic::Ordering::SeqCst) {
                let (_, took) = c.call(method, params.clone()).await;
                all.push(took);
                tokio::time::sleep(Duration::from_millis(every)).await;
            }
            all.sort();
            (name, all)
        })
    };
    let syncing = Client::connect(&d, &d.token).await;
    let mut typing = Client::connect(&d, &d.token).await;
    typing.call("terminal.attach", attach.clone()).await;
    let mut fitting = Client::connect(&d, &d.token).await;
    fitting.call("terminal.attach", attach.clone()).await;
    let guest = Client::connect(&d, &guest_token).await;
    let loops = [
        timed("state.sync", 20, syncing, "state.sync", json!({})),
        timed("a key", 30, typing, "terminal.input", json!({"terminal": terminal, "data": "k"})),
        timed("a Fit", 50, fitting, "terminal.fit", json!({"terminal": terminal})),
        timed("a guest's attach", 250, guest, "terminal.attach", attach),
    ];
    owner.call("terminal.input", json!({"terminal": terminal, "data": "\n"})).await;
    let started = Instant::now();
    while !marked.load(std::sync::atomic::Ordering::SeqCst) {
        assert!(started.elapsed() < Duration::from_secs(120), "the output never ended");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    // The bytes reach the viewers before the grid has digested them (about 4 s in a debug build): the loops go on a
    // while after the last byte arrived.
    tokio::time::sleep(DIGEST_WINDOW).await;
    digesting.store(false, std::sync::atomic::Ordering::SeqCst);
    let digest = started.elapsed();
    for l in loops {
        let (name, all) = l.await.unwrap();
        let (n, worst) = (all.len(), all[all.len() - 1]);
        let bound = if name == "a key" { 100 } else { 50 };
        let late = all.iter().filter(|took| **took >= Duration::from_millis(bound)).count();
        eprintln!("{name}: worst {worst:?}, {late} late, over {n} during a digest of {digest:?}");
        let few = cfg!(debug_assertions) && name == "state.sync" && std::env::var_os("CI").is_some();
        let slower = if cfg!(debug_assertions) && (name != "state.sync" || few) { 20 } else { 1 };
        assert!(n > 1 && worst < Duration::from_millis(bound * slower), "{name}: worst {worst:?} over {n}");
        assert!(!few || late * 50 <= n, "{name}: {late} late over {n}");
    }
}
