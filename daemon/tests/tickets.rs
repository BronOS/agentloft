//! A desktop window signs in with a one-time ticket from the app's own connection (the local socket), and widens
//! access only with an approval the person gave in the system's dialog, for exactly that call. Tickets and approvals
//! come from the local socket alone. Any owner device may stop the daemon; the port is told on the socket only.
//!
//! A late ticket or approval is refused too: that is in the unit tests (`auth::tickets`, `auth::approvals`,
//! `auth::socket`), which set the clock; these tests run no clock. An agent is refused in `router.rs`'s tests: this
//! build hands out no agent tokens.

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};

/// A window's ticket, from the local shell.
async fn ticket(d: &Daemon) -> String {
    let mut shell = unix(d).await;
    assert_eq!(shell.hello("").await["type"], "welcome");
    let t = shell.call("access.windowTicket", json!({})).await;
    t["result"]["ticket"].as_str().unwrap_or_else(|| panic!("{t}")).to_string()
}

/// A window signed in by a fresh ticket.
async fn window(d: &Daemon) -> Ws<tokio::net::TcpStream> {
    let mut w = tcp(d).await;
    let welcome = w.hello(&ticket(d).await).await;
    assert_eq!(welcome["principal"]["kind"], "owner", "{welcome}");
    w
}

fn refused(answer: &Value) {
    assert_eq!(answer["error"]["code"], "refused", "{answer}");
}

async fn project(owner: &mut Ws<tokio::net::TcpStream>, folder: &std::path::Path) -> String {
    let p = owner.call("project.add", json!({"folder": folder})).await;
    p["result"]["id"].as_str().unwrap_or_else(|| panic!("{p}")).to_string()
}

fn invite(project: &str, approval: Option<&str>) -> Value {
    json!({"project": project, "name": "Dana", "scope": "all", "tabs": [], "expires": "hour", "approval": approval})
}

#[tokio::test]
async fn a_ticket_on_the_socket_is_refused() {
    let folder = Folder::new("ticket-socket");
    let d = Daemon::start(&folder.0);
    let t = ticket(&d).await;
    let mut on_socket = unix(&d).await;
    let answer = on_socket.hello(&t).await;
    assert_eq!(answer["error"]["code"], "unauthenticated", "{answer}");

    let mut first = tcp(&d).await;
    let welcome = first.hello(&t).await;
    assert_eq!(welcome["type"], "welcome", "the socket did not use it up: {welcome}");
    assert_eq!(welcome["principal"]["device"], "local", "{welcome}");
    let mut again = tcp(&d).await;
    assert_eq!(again.hello(&t).await["error"]["code"], "unauthenticated", "once only");
}

#[tokio::test]
async fn widening_from_a_window_needs_its_own_approval() {
    let folder = Folder::new("ticket-widen");
    let (a, b) = (folder.0.join("a"), folder.0.join("b"));
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    let d = Daemon::start(&folder.0);
    let mut mac = tcp(&d).await;
    mac.hello(&d.token).await;
    let (pa, pb) = (project(&mut mac, &a).await, project(&mut mac, &b).await);
    let mut shell = unix(&d).await;
    shell.hello("").await;
    let mut approve = async |what: Value| {
        let a = shell.call("access.approve", json!({"what": what})).await;
        a["result"]["approval"].as_str().unwrap_or_else(|| panic!("{a}")).to_string()
    };
    let mut w = window(&d).await;

    refused(&w.call("access.pairLink", json!({})).await);
    refused(&w.call("access.invite", invite(&pa, None)).await);
    let to_a = approve(json!({"kind": "invite", "project": pa, "scope": "all", "tabs": [], "expires": "hour"})).await;
    refused(&w.call("access.pairLink", json!({"approval": to_a})).await);
    refused(&w.call("access.invite", invite(&pa, Some(&to_a))).await);
    let to_a = approve(json!({"kind": "invite", "project": pa, "scope": "all", "tabs": [], "expires": "hour"})).await;
    refused(&w.call("access.invite", invite(&pb, Some(&to_a))).await);
    refused(&w.call("access.pairLink", json!({"approval": "made-up"})).await);

    let pair = approve(json!({"kind": "pair"})).await;
    let linked = w.call("access.pairLink", json!({"approval": pair})).await;
    assert!(linked["result"]["link"].is_string(), "{linked}");
    refused(&w.call("access.pairLink", json!({"approval": pair})).await);
    let to_b = approve(json!({"kind": "invite", "project": pb, "scope": "all", "tabs": [], "expires": "hour"})).await;
    let invited = w.call("access.invite", invite(&pb, Some(&to_b))).await;
    assert!(invited["result"]["link"].is_string(), "{invited}");
    refused(&w.call("access.invite", invite(&pb, Some(&to_b))).await);

    // The token file's connection widens as in 3.1: an approval it sends is ignored.
    let plain = mac.call("access.pairLink", json!({"approval": "made-up"})).await;
    assert!(plain["result"]["link"].is_string(), "{plain}");
}

#[tokio::test]
async fn only_the_local_socket_approves() {
    let folder = Folder::new("ticket-only");
    let d = Daemon::start(&folder.0);
    let mut mac = tcp(&d).await;
    mac.hello(&d.token).await;
    let p = project(&mut mac, &folder.0).await;
    let link = mac.call("access.pairLink", json!({})).await["result"]["link"].as_str().unwrap().to_string();
    let mut browser = tcp(&d).await;
    browser.hello(&credential(&redeem(&d, "pair", &secret(&link)).await)).await;
    let invited = mac.call("access.invite", invite(&p, None)).await;
    let mut guest = tcp(&d).await;
    let guest_credential =
        credential(&redeem(&d, "invite", &secret(invited["result"]["link"].as_str().unwrap())).await);
    assert_eq!(guest.hello(&guest_credential).await["type"], "welcome");
    let mut w = window(&d).await;

    for ws in [&mut mac, &mut browser, &mut guest, &mut w] {
        refused(&ws.call("access.windowTicket", json!({})).await);
        refused(&ws.call("access.approve", json!({"what": {"kind": "pair"}})).await);
        refused(
            &ws.call(
                "access.approve",
                json!({"what": {"kind": "invite", "project": p, "scope": "all", "tabs": [], "expires": "hour"}}),
            )
            .await,
        );
    }
    let mut shell = unix(&d).await;
    shell.hello("").await;
    assert!(shell.call("access.approve", json!({"what": {"kind": "pair"}})).await["result"]["approval"].is_string());
    // The token file passes the grant and is refused by the handler: audited all the same.
    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap();
    let audited = log.lines().any(|l| {
        l.contains("\"event\":\"refused\"")
            && l.contains("access.windowTicket")
            && l.contains("\"who\":\"device local\"")
    });
    assert!(audited, "{log}");
}

#[tokio::test]
async fn any_owner_device_stops_the_daemon() {
    let folder = Folder::new("ticket-stop");
    let d = Daemon::start(&folder.0);
    let mut mac = tcp(&d).await;
    mac.hello(&d.token).await;
    let p = project(&mut mac, &folder.0).await;
    let invited = mac.call("access.invite", invite(&p, None)).await;
    let mut guest = tcp(&d).await;
    let guest_credential =
        credential(&redeem(&d, "invite", &secret(invited["result"]["link"].as_str().unwrap())).await);
    guest.hello(&guest_credential).await;
    refused(&guest.call("daemon.stop", json!({})).await);

    let link = mac.call("access.pairLink", json!({})).await["result"]["link"].as_str().unwrap().to_string();
    let mut browser = tcp(&d).await;
    browser.hello(&credential(&redeem(&d, "pair", &secret(&link)).await)).await;
    let mut shell = unix(&d).await;
    shell.hello("").await;
    let stopped = browser.call("daemon.stop", json!({})).await;
    assert_eq!(stopped["result"], json!({}), "the answer comes first: {stopped}");
    for (name, closed) in [
        ("the browser", {
            browser.drain(WAIT).await;
            browser.closed
        }),
        ("the Mac", {
            mac.drain(WAIT).await;
            mac.closed
        }),
        ("the guest", {
            guest.drain(WAIT).await;
            guest.closed
        }),
        ("the shell", {
            shell.drain(WAIT).await;
            shell.closed
        }),
    ] {
        assert_eq!(closed, Some(agentloft_protocol::close::DAEMON_STOPPED), "{name}");
    }
    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap();
    assert!(log.lines().any(|l| l.contains("\"stopped\"")), "{log}");
}

#[tokio::test]
async fn the_port_is_told_on_the_socket_only() {
    let folder = Folder::new("ticket-port");
    let d = Daemon::start(&folder.0);
    let mut shell = unix(&d).await;
    assert_eq!(shell.hello("").await["port"], json!(d.port));
    let mut mac = tcp(&d).await;
    let welcome = mac.hello(&d.token).await;
    assert_eq!(welcome["type"], "welcome");
    assert!(welcome.get("port").is_none(), "{welcome}");
    let mut w = window(&d).await;
    w.drain(Duration::from_millis(50)).await;
    assert!(w.seen.iter().all(|f| !f.contains("\"port\"")), "{:?}", w.seen);
}
