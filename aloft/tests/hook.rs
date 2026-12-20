//! `aloft hook <event>`: the real binary, against a stand-in daemon on the socket that records what it is sent. A hook
//! never prints and always exits 0, quickly: no daemon, a refusal, a daemon that never answers, a terminal on stdin.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

/// A number no other call in this process gets, for folder names.
fn unique() -> u32 {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// A private data folder under /tmp (short, for the socket path), removed on drop.
struct Folder(PathBuf);

impl Folder {
    fn new() -> Folder {
        use std::os::unix::fs::PermissionsExt;
        let dir = PathBuf::from(format!("/tmp/aloft-hook-{}-{}", std::process::id(), unique()));
        std::fs::create_dir_all(dir.join("run")).unwrap();
        for d in [dir.clone(), dir.join("run")] {
            std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        Folder(dir)
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// How the stand-in daemon answers a request.
#[derive(Clone, Copy)]
enum Answer {
    Ok,
    Refused,
    Never,
}

/// A stand-in daemon on `data`'s socket: it welcomes every connection and records each request's method and params.
fn stand_in(data: &Path, answer: Answer) -> Arc<Mutex<Vec<Value>>> {
    let socket = agentloft_protocol::paths::socket_path(data).unwrap();
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let log = log.clone();
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return };
                let _hello = ws.next().await;
                let _ = ws.send(Message::text(json!({"type": "welcome"}).to_string())).await;
                while let Some(Ok(Message::Text(t))) = ws.next().await {
                    let req: Value = serde_json::from_str(t.as_str()).unwrap();
                    log.lock().unwrap().push(json!({"method": req["method"], "params": req["params"]}));
                    let reply = match answer {
                        Answer::Ok => json!({"type": "response", "id": req["id"], "result": {}}),
                        Answer::Refused => json!({"type": "error", "id": req["id"],
                            "error": {"code": "refused", "message": "agent.hook requires agent.hook"}}),
                        Answer::Never => continue,
                    };
                    let _ = ws.send(Message::text(reply.to_string())).await;
                }
            });
        }
    });
    seen
}

/// Runs `aloft hook <event>` with `stdin` (none: an empty pipe), and how long it took.
async fn hook(data: &Path, event: &str, stdin: Option<Vec<u8>>) -> (Output, Duration) {
    let (data, event) = (data.to_path_buf(), event.to_string());
    tokio::task::spawn_blocking(move || {
        let start = Instant::now();
        let mut child = Command::new(env!("CARGO_BIN_EXE_aloft"))
            .args(["hook", &event])
            .env("AGENTLOFT_DATA_DIR", &data)
            .env("AGENTLOFT_TOKEN", "a-token")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let writer = std::thread::spawn(move || {
            let _ = input.write_all(&stdin.unwrap_or_default());
        });
        let out = child.wait_with_output().unwrap();
        let _ = writer.join();
        (out, start.elapsed())
    })
    .await
    .unwrap()
}

fn silent_and_zero(out: &Output, took: Duration) {
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert!(out.stdout.is_empty(), "stdout: {:?}", String::from_utf8_lossy(&out.stdout));
    assert!(out.stderr.is_empty(), "stderr: {:?}", String::from_utf8_lossy(&out.stderr));
    assert!(took < Duration::from_millis(3500), "took {took:?}");
}

/// Waits (at most 5 s) until the stand-in has `n` requests.
async fn seen_n(seen: &Arc<Mutex<Vec<Value>>>, n: usize) -> Vec<Value> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let now = seen.lock().unwrap().clone();
        if now.len() >= n || Instant::now() > deadline {
            return now;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// The payload reaches the daemon as JSON with its event; whatever the daemon answers, nothing is printed.
#[tokio::test(flavor = "multi_thread")]
async fn hook_is_silent() {
    for answer in [Answer::Ok, Answer::Refused] {
        let folder = Folder::new();
        let seen = stand_in(&folder.0, answer);
        let payload = json!({"hook_event_name": "Stop", "last_assistant_message": "done"});
        let (out, took) = hook(&folder.0, "Stop", Some(payload.to_string().into_bytes())).await;
        silent_and_zero(&out, took);
        let seen = seen_n(&seen, 1).await;
        assert_eq!(seen, [json!({"method": "agent.hook", "params": {"event": "Stop", "payload": payload}})]);
    }
    // Not JSON: the event goes with no payload. A name outside the rule: nothing is sent at all.
    let folder = Folder::new();
    let seen = stand_in(&folder.0, Answer::Ok);
    let (out, took) = hook(&folder.0, "PreToolUse", Some(b"not json".to_vec())).await;
    silent_and_zero(&out, took);
    for bad in ["1Stop", "Stop now", "-x", &"S".repeat(65)] {
        let (out, took) = hook(&folder.0, bad, Some(b"{}".to_vec())).await;
        silent_and_zero(&out, took);
    }
    let seen = seen_n(&seen, 2).await;
    assert_eq!(seen, [json!({"method": "agent.hook", "params": {"event": "PreToolUse"}})]);
    // A daemon that never answers: still silent, and gone within the hook's 2 s.
    let folder = Folder::new();
    let _seen = stand_in(&folder.0, Answer::Never);
    let (out, took) = hook(&folder.0, "Stop", Some(b"{}".to_vec())).await;
    silent_and_zero(&out, took);
}

/// Standard input that is a terminal is never read: the hook neither waits on it nor sends what was typed there.
#[tokio::test(flavor = "multi_thread")]
async fn hook_ignores_a_tty() {
    let folder = Folder::new();
    let seen = stand_in(&folder.0, Answer::Ok);
    let (mut leader, mut follower) = (-1, -1);
    // SAFETY: openpty writes two descriptors into the two ints; no name, settings or size are passed.
    let r = unsafe {
        libc::openpty(&mut leader, &mut follower, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut())
    };
    assert_eq!(r, 0, "openpty");
    use std::os::fd::FromRawFd;
    // SAFETY: both descriptors were just opened by openpty and are owned here, once each.
    let (leader, follower) = unsafe { (std::fs::File::from_raw_fd(leader), std::fs::File::from_raw_fd(follower)) };
    let data = folder.0.clone();
    let (out, took) = tokio::task::spawn_blocking(move || {
        let start = Instant::now();
        let out = Command::new(env!("CARGO_BIN_EXE_aloft"))
            .args(["hook", "Stop"])
            .env("AGENTLOFT_DATA_DIR", &data)
            .env("AGENTLOFT_TOKEN", "a-token")
            .stdin(Stdio::from(follower))
            .output()
            .unwrap();
        (out, start.elapsed())
    })
    .await
    .unwrap();
    drop(leader);
    silent_and_zero(&out, took);
    let seen = seen_n(&seen, 1).await;
    assert_eq!(seen, [json!({"method": "agent.hook", "params": {"event": "Stop"}})]);
}

/// A CLI that never closes standard input: the hook stops reading, sends its event with no payload, and exits 0 in
/// time.
#[tokio::test(flavor = "multi_thread")]
async fn hook_with_stdin_held_open_still_reports() {
    let folder = Folder::new();
    let seen = stand_in(&folder.0, Answer::Ok);
    let data = folder.0.clone();
    let (out, took) = tokio::task::spawn_blocking(move || {
        let start = Instant::now();
        let mut child = Command::new(env!("CARGO_BIN_EXE_aloft"))
            .args(["hook", "Stop"])
            .env("AGENTLOFT_DATA_DIR", &data)
            .env("AGENTLOFT_TOKEN", "a-token")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // Written, never closed until the hook has exited.
        let mut input = child.stdin.take().unwrap();
        input.write_all(b"{\"partial\": ").unwrap();
        let out = child.wait_with_output().unwrap();
        drop(input);
        (out, start.elapsed())
    })
    .await
    .unwrap();
    silent_and_zero(&out, took);
    let seen = seen_n(&seen, 1).await;
    assert_eq!(seen, [json!({"method": "agent.hook", "params": {"event": "Stop"}})]);
}

/// No daemon (no socket, or no data folder at all): silent, exit 0, at once.
#[tokio::test(flavor = "multi_thread")]
async fn hook_with_no_daemon_exits_0() {
    let folder = Folder::new();
    let (out, took) = hook(&folder.0, "Stop", Some(b"{}".to_vec())).await;
    silent_and_zero(&out, took);
    assert!(took < Duration::from_secs(1), "no daemon is known at once: {took:?}");
    let (out, took) = hook(&folder.0.join("nowhere"), "Stop", None).await;
    silent_and_zero(&out, took);
}

/// Up to 1 MiB of JSON is sent whole (a long reply); more is sent as `cut` with no payload, so the event still counts.
#[tokio::test(flavor = "multi_thread")]
async fn a_payload_over_the_cap_is_cut() {
    let folder = Folder::new();
    let seen = stand_in(&folder.0, Answer::Ok);
    let cap = agentloft_protocol::MAX_HOOK_PAYLOAD;
    let fits = |n: usize| {
        let mut text = json!({"last_assistant_message": ""}).to_string();
        let pad = n - text.len();
        text.insert_str(text.len() - 2, &"x".repeat(pad));
        assert_eq!(text.len(), n);
        text.into_bytes()
    };
    let (out, took) = hook(&folder.0, "Stop", Some(fits(cap))).await;
    silent_and_zero(&out, took);
    let (out, took) = hook(&folder.0, "Stop", Some(fits(cap + 1))).await;
    silent_and_zero(&out, took);
    let seen = seen_n(&seen, 2).await;
    assert_eq!(seen.len(), 2, "{}", seen.len());
    let whole = seen[0]["params"]["payload"]["last_assistant_message"].as_str().unwrap();
    assert_eq!(whole.len(), cap - json!({"last_assistant_message": ""}).to_string().len());
    assert_eq!(seen[1], json!({"method": "agent.hook", "params": {"event": "Stop", "cut": true}}));
}
