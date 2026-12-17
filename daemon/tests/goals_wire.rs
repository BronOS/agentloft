//! Goal 4 on the wire, where no browser can look: a guest removed while its raw socket floods requests gets nothing
//! after the removal (design, Revoke: "close sockets (4403) … then commit"; v1 row 372: the socket never comes back).

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::Duration;

use common::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

/// What the flooding guest's socket received, in order.
#[derive(Default)]
struct Received {
    /// Request ids of the responses and errors, in arrival order.
    answered: Vec<u32>,
    /// Text frames after the close frame (there must be none).
    after_close: Vec<String>,
    closed: Option<u16>,
    /// When the close frame was read.
    closed_at: Option<tokio::time::Instant>,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_guest_removed_while_flooding_gets_no_frame_after_the_removal_response() {
    let folder = Folder::new("goalwire");
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let opened = owner
        .call(
            "terminal.open",
            json!({"project": project, "launch": {"kind": "shell"}, "title": "t1", "cols": 80, "rows": 24}),
        )
        .await;
    assert!(opened.get("result").is_some(), "{opened}");
    let invite = owner
        .call(
            "access.invite",
            json!({"project": project, "name": "Flood", "scope": "all", "tabs": [], "expires": "hour"}),
        )
        .await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let guest_credential = credential(&redeem(&d, "invite", &secret(&link)).await);

    let guest = tcp(&d).await;
    let mut ws = guest.ws;
    let hello = json!({"type": "hello", "token": guest_credential, "protocol": agentloft_protocol::PROTOCOL_VERSION});
    ws.send(Message::text(hello.to_string())).await.unwrap();
    let welcome: Value = loop {
        match tokio::time::timeout(WAIT, ws.next()).await.expect("a welcome within 10 s") {
            Some(Ok(Message::Text(t))) => break serde_json::from_str(t.as_str()).unwrap(),
            Some(Ok(_)) => continue,
            other => panic!("no welcome: {other:?}"),
        }
    };
    assert_eq!(welcome["principal"]["kind"], "guest", "{welcome}");
    let guest_id = welcome["principal"]["guest"].as_str().unwrap().to_string();
    let (mut sink, mut stream) = ws.split();

    // The flood: requests back to back. Until the removal at most 64 are in flight (the halves share one socket
    // behind a lock, so an unbounded writer would starve this test's own reader before anything is answered); after
    // it, no limit, so requests keep coming while nothing is answered. Each id is noted before it is written, so an
    // id above the one noted at the removal was written after it.
    let last_sent = Arc::new(AtomicU32::new(0));
    let answered = Arc::new(AtomicU32::new(0));
    let removed_now = Arc::new(AtomicBool::new(false));
    let stop = Arc::new(AtomicBool::new(false));
    let writer = {
        let (last_sent, answered, removed_now, stop) =
            (last_sent.clone(), answered.clone(), removed_now.clone(), stop.clone());
        tokio::spawn(async move {
            for id in 1..=200_000u32 {
                while id > answered.load(Ordering::SeqCst) + 64
                    && !removed_now.load(Ordering::SeqCst)
                    && !stop.load(Ordering::SeqCst)
                {
                    tokio::task::yield_now().await;
                }
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                let method = if id % 2 == 0 { "state.sync" } else { "system.ping" };
                let req = json!({"type": "request", "id": id, "method": method, "params": {}});
                last_sent.store(id, Ordering::SeqCst);
                if sink.send(Message::text(req.to_string())).await.is_err() {
                    // The socket is closed: only the daemon closes it.
                    return true;
                }
                tokio::task::yield_now().await;
            }
            false
        })
    };
    let reader = tokio::spawn({
        let answered = answered.clone();
        async move {
            let mut got = Received::default();
            loop {
                let Ok(next) = tokio::time::timeout(WAIT, stream.next()).await else { break };
                match next {
                    Some(Ok(Message::Text(t))) => {
                        if got.closed.is_some() {
                            got.after_close.push(t.as_str().to_string());
                            continue;
                        }
                        let v: Value = serde_json::from_str(t.as_str()).unwrap();
                        if let Some(id) = v["id"].as_u64() {
                            got.answered.push(id as u32);
                            answered.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        got.closed = Some(frame.map_or(1005, |f| u16::from(f.code)));
                        got.closed_at = Some(tokio::time::Instant::now());
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => break,
                }
            }
            got
        }
    });

    // Let the flood run until the daemon has answered a good part of it.
    let started = tokio::time::Instant::now();
    while answered.load(Ordering::SeqCst) < 300 {
        assert!(
            started.elapsed() < WAIT,
            "the flood is not being answered: {} answers to {} requests",
            answered.load(Ordering::SeqCst),
            last_sent.load(Ordering::SeqCst)
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let in_flight = last_sent.load(Ordering::SeqCst).saturating_sub(answered.load(Ordering::SeqCst));
    let removed = owner.call("access.removeGuest", json!({"guest": guest_id})).await;
    // Every id above this one was written after the owner was told the guest is gone.
    let sent_at_removal = last_sent.load(Ordering::SeqCst);
    let removed_at = tokio::time::Instant::now();
    removed_now.store(true, Ordering::SeqCst);
    assert!(removed.get("result").is_some(), "{removed}");

    // Keep flooding a little past the removal, then stop.
    tokio::time::sleep(Duration::from_millis(300)).await;
    stop.store(true, Ordering::SeqCst);
    let stopped_by_close = matches!(tokio::time::timeout(WAIT, writer).await, Ok(Ok(true)));
    let got = tokio::time::timeout(WAIT * 2, reader).await.expect("the reader ends").unwrap();

    let written_after = last_sent.load(Ordering::SeqCst).saturating_sub(sent_at_removal);
    let closed_first = got.closed_at.is_some_and(|at| at <= removed_at);
    let closed_under_writer = stopped_by_close && written_after == 0;
    eprintln!(
        "flood: {} answers, {in_flight} in flight when the removal was asked, closed {:?} {}, last id written at \
         removal {sent_at_removal}, {written_after} written after it{}",
        got.answered.len(),
        got.closed,
        if closed_first { "before the owner's answer" } else { "after the owner's answer" },
        if closed_under_writer { ", the writer stopped on the closed socket before the answer" } else { "" },
    );
    // Positive control for the check below: the guest was still sending when it was removed. Either a request went
    // out after the owner's answer, or there was nothing to send it on: the daemon closes the guest's sockets before
    // it answers the owner, so the writer may have stopped on that close first (seen by its failed send, or by the
    // reader's close coming first; under load the reader can note the close late, so both are taken).
    assert!(
        written_after >= 1 || closed_first || closed_under_writer,
        "the flood went on after the removal, or the socket was closed before the owner's answer: {written_after} \
         written after it, writer stopped by the close {stopped_by_close}, closed at {:?}, answer at {removed_at:?}",
        got.closed_at
    );
    assert!(
        got.answered.len() >= 10,
        "the flood was answered before the removal (positive control): {} answers",
        got.answered.len()
    );
    let late: Vec<u32> = got.answered.iter().copied().filter(|id| *id > sent_at_removal).collect();
    assert!(
        late.is_empty(),
        "answers to {} requests written after the removal response (first {:?}); last id written at removal {}",
        late.len(),
        &late[..late.len().min(5)],
        sent_at_removal
    );
    assert_eq!(got.closed, Some(agentloft_protocol::close::ACCESS_REMOVED), "the socket ends with 4403");
    assert!(
        got.after_close.is_empty(),
        "frames after the close: {:?}",
        &got.after_close[..got.after_close.len().min(3)]
    );

    // It never comes back: the credential is refused on a new socket.
    let mut again = tcp(&d).await;
    let answer = again.hello(&guest_credential).await;
    assert_eq!(answer["error"]["code"], "unauthenticated", "{answer}");
}

/// The owner's project with two shells, the second docked in the bottom panel; a guest of scope `all`, signed in.
async fn docked_world(folder: &Folder, d: &Daemon, argv: Value) -> (Ws<tokio::net::TcpStream>, String, u64, u64) {
    let mut owner = tcp(d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let launch = json!({"kind": "command", "argv": argv});
    let open = json!({"project": project, "launch": launch, "cols": 80, "rows": 24});
    let main = owner.call("terminal.open", open.clone()).await["result"]["terminal"].as_u64().unwrap();
    let panel = owner.call("terminal.open", open).await["result"]["terminal"].as_u64().unwrap();
    (owner, project, main, panel)
}

async fn guest_of(d: &Daemon, owner: &mut Ws<tokio::net::TcpStream>, project: &str) -> Ws<tokio::net::TcpStream> {
    let invite = json!({"project": project, "name": "Watcher", "scope": "all", "tabs": [], "expires": "hour"});
    let invite = owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let mut guest = tcp(d).await;
    let welcome = guest.hello(&credential(&redeem(d, "invite", &secret(&link)).await)).await;
    assert_eq!(welcome["principal"]["kind"], "guest", "{welcome}");
    guest
}

fn dock(project: &str, terminal: u64) -> Value {
    json!({"project": project, "item": {"kind": "terminal", "terminal": terminal}, "to": {"kind": "dock", "where": "bottom"}})
}

/// A terminal in a panel is the owner's alone: a guest of scope `all` is refused attaching to it, and its tab list
/// and layout do not show it; the main area's terminal stays open to it.
#[tokio::test]
async fn a_guest_cannot_attach_to_a_docked_terminal() {
    let folder = Folder::new("guest-docked");
    let d = Daemon::start(&folder.0);
    let (mut owner, project, main, panel) = docked_world(&folder, &d, json!(["sleep", "300"])).await;
    let docked = owner.call("layout.move", dock(&project, panel)).await;
    assert!(docked["result"]["rev"].is_number(), "{docked}");
    let mut guest = guest_of(&d, &mut owner, &project).await;
    let refused = guest.call("terminal.attach", json!({"terminal": panel, "cols": 80, "rows": 24})).await;
    assert_eq!(refused["error"]["code"], "refused", "{refused}");
    let attached = guest.call("terminal.attach", json!({"terminal": main, "cols": 80, "rows": 24})).await;
    assert!(attached["result"].is_object(), "{attached}");
    let sync = guest.call("state.sync", json!({})).await;
    let text = sync["result"].to_string();
    assert!(!sync["result"]["tabs"].as_array().unwrap().iter().any(|t| t["terminal"] == panel), "{text}");
    let layout = sync["result"]["layouts"][0]["layout"].to_string();
    assert!(!layout.contains(&format!("\"terminal\":{panel}")), "{layout}");
}

/// A guest watching a flooding terminal that the owner docks: after the `layout.changed` that hides it, not one binary
/// frame more reaches the guest.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn docking_mid_flood_cuts_the_guest() {
    let folder = Folder::new("guest-flood");
    let d = Daemon::start(&folder.0);
    let flood = json!(["sh", "-c", "while :; do echo flood-flood-flood-flood-flood; done"]);
    let (mut owner, project, flooding, _) = docked_world(&folder, &d, flood).await;
    let mut guest = guest_of(&d, &mut owner, &project).await;
    let attached = guest.call("terminal.attach", json!({"terminal": flooding, "cols": 80, "rows": 24})).await;
    assert!(attached["result"].is_object(), "{attached}");
    // Output is streaming to the guest before the dock.
    let mut frames_before = 0;
    while frames_before < 20 {
        match tokio::time::timeout(WAIT, guest.ws.next()).await.expect("output within 10 s") {
            Some(Ok(Message::Binary(_))) => frames_before += 1,
            Some(Ok(_)) => {}
            other => panic!("the socket ended: {other:?}"),
        }
    }
    let docked = owner.call("layout.move", dock(&project, flooding)).await;
    assert!(docked["result"]["rev"].is_number(), "{docked}");
    let mut hidden = false;
    let mut after = 0;
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        let wait = if hidden { Duration::from_millis(500).min(left) } else { left };
        let Ok(next) = tokio::time::timeout(wait, guest.ws.next()).await else { break };
        match next {
            Some(Ok(Message::Text(t))) => {
                let v: Value = serde_json::from_str(t.as_str()).unwrap();
                if v["topic"] == "layout.changed" && !v["data"]["layout"].to_string().contains(&format!(":{flooding}"))
                {
                    hidden = true;
                }
            }
            Some(Ok(Message::Binary(_))) if hidden => after += 1,
            Some(Ok(_)) => {}
            other => panic!("the socket ended: {other:?}"),
        }
    }
    assert!(hidden, "the guest was told its layout without the terminal");
    assert_eq!(after, 0, "binary frames after the layout that hid the terminal");
    let again = guest.call("terminal.attach", json!({"terminal": flooding, "cols": 80, "rows": 24})).await;
    assert_eq!(again["error"]["code"], "refused", "{again}");
    owner.call("terminal.close", json!({"terminal": flooding})).await;
}
