//! The daemon's network settings while it runs (design 017 §1 to §3): who may change them, a port that moves, a public
//! URL, and who is let in. Nothing here opens a port beyond this machine: the tests that listen on more than loopback
//! run in a network namespace of their own, which nothing outside can reach.

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};

fn settings(listen: &str, port: u16, allow: &str, url: &str) -> Value {
    json!({"settings": {"listen": listen, "port": port, "allow": allow, "publicUrl": url}})
}

async fn shell(d: &Daemon) -> Ws<tokio::net::UnixStream> {
    let mut shell = unix(d).await;
    assert_eq!(shell.hello("").await["type"], "welcome");
    shell
}

/// A request as it is written, to `at`: its status, or `None` when nothing answered.
async fn status(at: &str, head: &str) -> Option<u16> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let talk = async {
        let mut tcp = tokio::net::TcpStream::connect(at).await.ok()?;
        tcp.write_all(format!("{head}\r\nConnection: close\r\n\r\n").as_bytes()).await.ok()?;
        let mut answer = Vec::new();
        let _ = tcp.read_to_end(&mut answer).await;
        String::from_utf8_lossy(&answer).split(' ').nth(1)?.parse().ok()
    };
    tokio::time::timeout(WAIT, talk).await.ok().flatten()
}

async fn page(at: &str, host: &str) -> Option<u16> {
    status(at, &format!("GET / HTTP/1.1\r\nHost: {host}")).await
}

fn a_free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

#[tokio::test]
async fn only_this_computer_changes_the_settings_and_a_window_needs_approval_for_exactly_them() {
    let folder = Folder::new("net-who");
    let d = Daemon::start(&folder.0);
    let mut shell = shell(&d).await;
    let now = shell.call("network.get", json!({})).await["result"].clone();
    assert_eq!(
        (&now["settings"]["listen"], &now["state"]["kind"]),
        (&json!("127.0.0.1"), &json!("listening")),
        "{now}"
    );
    assert_eq!(now["links"], json!(d.origin()), "{now}");
    let want = settings("127.0.0.1", d.port, "", "https://example.com");

    // A paired browser reads and checks; it is told the command, and may not save.
    let link = shell.call("access.pairLink", json!({})).await["result"]["link"].as_str().unwrap().to_string();
    let paired = credential(&redeem(&d, "pair", secret(&link).as_str()).await);
    let mut browser = tcp(&d).await;
    browser.hello(&paired).await;
    let checked = browser.call("network.check", want.clone()).await["result"].clone();
    assert_eq!(checked["command"], "aloft remote set --public-url https://example.com", "{checked}");
    let wrong = browser.call("network.check", settings("x", d.port, "10.0.0/8", "")).await["result"].clone();
    assert_eq!(wrong["problems"].as_array().unwrap().len(), 2, "{wrong}");
    assert_eq!(browser.call("network.set", want.clone()).await["error"]["code"], "refused");

    // A desktop window: with an approval for these settings, not for others.
    let ticket = shell.call("access.windowTicket", json!({})).await["result"]["ticket"].as_str().unwrap().to_string();
    let mut window = tcp(&d).await;
    window.hello(&ticket).await;
    assert_eq!(window.call("network.set", want.clone()).await["error"]["code"], "refused", "no approval");
    let mut what = want.clone();
    what["kind"] = json!("network");
    what["was"] = now["settings"].clone();
    let mut stale = what.clone();
    stale["was"]["allow"] = json!("10.0.0.0/8");
    let approval = shell.call("access.approve", json!({"what": stale})).await["result"]["approval"].clone();
    let mut late = want.clone();
    late["approval"] = approval;
    assert_eq!(window.call("network.set", late).await["error"]["code"], "refused", "approved over other settings");
    let approval = shell.call("access.approve", json!({"what": what.clone()})).await["result"]["approval"].clone();
    let mut other = settings("127.0.0.1", d.port, "", "https://other.example");
    other["approval"] = approval;
    assert_eq!(window.call("network.set", other).await["error"]["code"], "refused", "approved for other settings");
    let approval = shell.call("access.approve", json!({"what": what})).await["result"]["approval"].clone();
    let mut same = want.clone();
    same["approval"] = approval;
    let set = window.call("network.set", same).await["result"].clone();
    assert_eq!(set["links"], "https://example.com", "{set}");

    // The browser hears of it, and may narrow.
    browser.drain(Duration::from_millis(200)).await;
    assert!(browser.seen.iter().any(|f| f.contains("network.changed") && f.contains("https://example.com")));
    let reset = browser.call("network.reset", json!({})).await["result"].clone();
    assert_eq!(reset["settings"]["publicUrl"], "", "{reset}");
}

/// The port moves while the daemon runs: the old one is closed, connections go on, and it is kept.
#[tokio::test]
async fn the_port_moves_and_a_taken_one_changes_nothing() {
    let folder = Folder::new("net-port");
    let mut d = Daemon::start(&folder.0);
    let old = d.port;
    let mut shell = shell(&d).await;
    let mut kept = tcp(&d).await;
    kept.hello(&d.token).await;

    let held = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let taken = held.local_addr().unwrap().port();
    let refused = shell.call("network.set", settings("127.0.0.1", taken, "", "")).await;
    assert!(refused["error"]["message"].as_str().unwrap().contains(&taken.to_string()), "{refused}");
    assert_eq!(page(&format!("127.0.0.1:{old}"), &format!("localhost:{old}")).await, Some(200));

    let new = a_free_port();
    let set = shell.call("network.set", settings("127.0.0.1", new, "", "")).await;
    assert_eq!(set["result"]["links"], format!("http://localhost:{new}"), "{set}");
    assert_eq!(page(&format!("127.0.0.1:{new}"), &format!("localhost:{new}")).await, Some(200));
    assert_eq!(page(&format!("127.0.0.1:{new}"), &format!("localhost:{old}")).await, Some(403));
    assert!(tokio::net::TcpStream::connect(("127.0.0.1", old)).await.is_err(), "the old port is closed");
    assert_eq!(kept.call("network.get", json!({})).await["error"], Value::Null, "an open window goes on");
    let mut again = unix(&d).await;
    assert_eq!(again.hello("").await["port"], new, "the desktop app learns it");

    d.stop();
    let d = Daemon::start(&folder.0);
    assert_eq!(d.port, new, "kept over a restart");
}

/// The public URL's name is let in while it is set; a reset ends what came by it and nothing else.
#[tokio::test]
async fn a_reset_ends_everybody_elsewhere() {
    let folder = Folder::new("net-reset");
    let d = Daemon::start(&folder.0);
    let at = format!("127.0.0.1:{}", d.port);
    let mut shell = shell(&d).await;
    assert_eq!(page(&at, "example.com").await, Some(403));
    let set = shell.call("network.set", settings("127.0.0.1", d.port, "", "https://example.com")).await;
    assert_eq!(set["error"], Value::Null, "{set}");
    assert_eq!(page(&at, "example.com").await, Some(200));

    let link = shell.call("access.pairLink", json!({})).await["result"]["link"].as_str().unwrap().to_string();
    let paired = credential(&redeem(&d, "pair", secret(&link).as_str()).await);
    // A change cuts those who came before it, a moment later: one who came by the new settings meanwhile stays.
    let set = shell.call("network.set", settings("127.0.0.1", d.port, "", "https://two.example")).await;
    assert_eq!(set["error"], Value::Null, "{set}");
    let mut soon = tcp_as(&d, "two.example").await;
    assert_eq!(soon.hello(&paired).await["type"], "welcome");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(soon.call("network.get", json!({})).await["error"], Value::Null, "cut with those before it");
    shell.call("network.set", settings("127.0.0.1", d.port, "", "https://example.com")).await;
    let mut away = tcp_as(&d, "example.com").await;
    assert_eq!(away.hello(&paired).await["type"], "welcome");
    let mut here = tcp(&d).await;
    assert_eq!(here.hello(&paired).await["type"], "welcome");
    let mut posing = tcp_as(&d, "example.com").await;
    assert_eq!(posing.hello(&d.token).await["error"]["code"], "unauthenticated", "the token file is for this computer");

    // The one elsewhere asks for it itself: it hears the answer, then its connection ends.
    let reset = away.call("network.reset", json!({})).await;
    assert_eq!(reset["result"]["settings"]["publicUrl"], "", "{reset}");
    tokio::time::timeout(WAIT, async { while away.next_text().await.is_some() {} }).await.expect("it is cut");
    assert_eq!(here.call("network.get", json!({})).await["error"], Value::Null, "this computer's goes on");
    assert_eq!(page(&at, "example.com").await, Some(403));
}

/// What stands in front of the daemon, on this computer: it passes each connection to `to` after `change` had its
/// first bytes (the request's head). Without `to` it is another server, which answers 200 itself.
async fn proxy(to: Option<u16>, change: fn(String) -> String) -> u16 {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (mut from, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let (mut head, mut buf) = (Vec::new(), [0; 4096]);
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = from.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    head.extend(&buf[..n]);
                }
                let Some(to) = to else {
                    let _ = from.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    return;
                };
                let mut up = tokio::net::TcpStream::connect(("127.0.0.1", to)).await.unwrap();
                up.write_all(change(String::from_utf8(head).unwrap()).as_bytes()).await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut from, &mut up).await;
            });
        }
    });
    port
}

fn as_it_is(head: String) -> String {
    head
}

/// Each header line of `head` by `keep`.
fn lines(head: String, keep: impl Fn(&str) -> Option<String>) -> String {
    let (request, rest) = head.split_once("\r\n").unwrap();
    let kept: Vec<String> = rest.trim_end().split("\r\n").filter_map(keep).collect();
    format!("{request}\r\n{}\r\n\r\n", kept.join("\r\n"))
}

/// As nginx does until it is told otherwise: the host is the daemon's own, and the hop's headers are dropped.
fn renames(head: String) -> String {
    lines(head, |l| {
        let name = l.split(':').next().unwrap().to_lowercase();
        Some(if name == "host" { "Host: 127.0.0.1:1".into() } else { l.to_string() })
    })
}

fn drops_the_upgrade(head: String) -> String {
    lines(head, |l| {
        let name = l.split(':').next().unwrap().to_lowercase();
        (name != "upgrade" && name != "connection").then(|| l.to_string())
    })
}

#[tokio::test]
async fn the_test_of_the_public_url_says_what_is_wrong() {
    let folder = Folder::new("net-test");
    let d = Daemon::start(&folder.0);
    let mut shell = shell(&d).await;
    assert_eq!(shell.call("network.test", json!({})).await["error"]["code"], "badParams", "nothing to test");
    for (front, kind) in [
        (proxy(Some(d.port), as_it_is).await, "works"),
        (proxy(Some(d.port), renames).await, "renamed"),
        (proxy(Some(d.port), drops_the_upgrade).await, "noUpgrade"),
        (proxy(None, as_it_is).await, "anotherServer"),
        (a_free_port(), "unreachable"),
    ] {
        let url = format!("http://127.0.0.1:{front}");
        let set = shell.call("network.set", settings("127.0.0.1", d.port, "", &url)).await;
        assert_eq!(set["error"], Value::Null, "{set}");
        let result = shell.call("network.test", json!({})).await["result"].clone();
        assert_eq!(result["kind"], kind, "{result}");
    }
}

/// A link for another client starts with the public URL, and signs in there.
#[tokio::test]
async fn a_client_s_link_is_for_elsewhere() {
    let folder = Folder::new("net-link");
    let d = Daemon::start(&folder.0);
    let mut shell = shell(&d).await;
    shell.call("network.set", settings("127.0.0.1", d.port, "", "https://example.com")).await;
    let made = shell.call("access.pairLink", json!({"client": true})).await["result"].clone();
    let link = made["link"].as_str().unwrap();
    assert!(link.starts_with("https://example.com/open#"), "{link}");
    let rows = made["qr"].as_array().unwrap();
    assert!(rows.len() >= 21 && rows.iter().all(|r| r.as_str().unwrap().len() == rows.len()), "{made}");
    let here = shell.call("access.pairLink", json!({})).await["result"].clone();
    assert!(here["link"].as_str().unwrap().starts_with(&d.origin()) && here["qr"].is_null(), "{here}");
}

/// A client let in by a link for another one is announced until the owner says it was seen, over a restart too; it
/// cannot say so itself. A browser that opened `aloft open`'s link is not.
#[tokio::test]
async fn a_new_client_is_announced_until_it_was_seen() {
    let folder = Folder::new("net-new");
    let mut d = Daemon::start(&folder.0);
    let mut owner = shell(&d).await;
    let mut signed_in = Vec::new();
    for params in [json!({}), json!({"client": true})] {
        let link = owner.call("access.pairLink", params).await["result"]["link"].as_str().unwrap().to_string();
        signed_in.push(credential(&redeem(&d, "pair", &secret(&link)).await));
    }
    async fn announced(ws: &mut Ws<tokio::net::UnixStream>) -> Vec<String> {
        let devices = ws.call("state.sync", json!({})).await["result"]["access"]["devices"].clone();
        let new = devices.as_array().unwrap().iter().filter(|d| d["announced"] == true);
        new.map(|d| d["id"].as_str().unwrap().to_string()).collect()
    }
    let new = announced(&mut owner).await;
    assert_eq!(new.len(), 1, "only the one for another client: {new:?}");
    d.stop();
    let d = Daemon::start(&folder.0);
    let mut owner = shell(&d).await;
    assert_eq!(announced(&mut owner).await, new, "kept over a restart");

    let mut itself = tcp(&d).await;
    itself.hello(&signed_in[1]).await;
    let refused = itself.call("access.deviceSeen", json!({"device": new[0]})).await;
    assert_eq!(refused["error"]["code"], "refused", "{refused}");
    let mut other = tcp(&d).await;
    other.hello(&signed_in[0]).await;
    let seen = other.call("access.deviceSeen", json!({"device": new[0]})).await;
    assert_eq!(seen["error"], Value::Null, "{seen}");
    assert!(announced(&mut owner).await.is_empty());
}

#[cfg(target_os = "linux")]
mod of_its_own {
    use super::*;

    const INSIDE: &str = "AGENTLOFT_TEST_NAMESPACE";

    /// Runs this file's test `name` in a network namespace with loopback and one made-up network, 192.168.77.0/24.
    fn run(name: &str) {
        let me = std::env::current_exe().unwrap();
        let script = "ip link set lo up && ip link add lan0 type dummy && ip addr add 192.168.77.1/24 dev lan0 && \
                      ip link set lan0 up && exec \"$0\" --ignored --exact \"$1\" --nocapture";
        let out = std::process::Command::new("unshare")
            .args(["-rn", "sh", "-c", script])
            .arg(me)
            .arg(name)
            .env(INSIDE, "1")
            .output()
            .expect("unshare (util-linux)");
        let text = String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success() && text.contains("1 passed"),
            "in a network namespace (it needs unprivileged user namespaces):\n{text}"
        );
    }

    /// Nothing runs unless this network is the made-up one.
    fn guard() {
        assert!(std::env::var_os(INSIDE).is_some(), "run by its outer test only");
        let out = std::process::Command::new("ip").args(["-o", "link"]).output().unwrap();
        let names = String::from_utf8_lossy(&out.stdout);
        assert!(names.lines().all(|l| l.contains(" lo:") || l.contains(" lan0:")), "{names}");
    }

    fn ip(args: &[&str]) {
        assert!(std::process::Command::new("ip").args(args).status().unwrap().success(), "ip {args:?}");
    }

    async fn until(shell: &mut Ws<tokio::net::UnixStream>, state: &str) -> Value {
        let mut last = Value::Null;
        for _ in 0..150 {
            last = shell.call("network.get", json!({})).await["result"].clone();
            if last["state"]["kind"] == state {
                return last;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("never {state}: {last}");
    }

    #[test]
    fn all_addresses_and_allowed_callers() {
        run("of_its_own::inside_all_addresses");
    }

    #[test]
    fn an_address_that_comes_and_goes() {
        run("of_its_own::inside_comes_and_goes");
    }

    #[tokio::test]
    #[ignore = "run by all_addresses_and_allowed_callers, in its namespace"]
    async fn inside_all_addresses() {
        guard();
        let folder = Folder::new("net-all");
        let d = Daemon::start(&folder.0);
        let port = d.port;
        let (local, lan) = (format!("127.0.0.1:{port}"), format!("192.168.77.1:{port}"));
        let localhost = format!("localhost:{port}");
        let mut shell = shell(&d).await;
        assert_eq!(page(&lan, &lan).await, None, "this computer only at first");

        for all in ["0.0.0.0", "::"] {
            let set = shell.call("network.set", settings(all, port, "", "")).await["result"].clone();
            assert_eq!(set["state"]["kind"], "listening", "{all}: {set}");
            assert_eq!(set["links"], format!("http://{lan}"), "{all}: {set}");
            assert_eq!(page(&lan, &lan).await, Some(200), "{all}");
            assert_eq!(page(&lan, &localhost).await, Some(403), "{all}: localhost from the network");
            assert_eq!(page(&lan, "evil.example").await, Some(403), "{all}");
            assert_eq!(page(&local, &localhost).await, Some(200), "{all}: localhost");
            assert_eq!(page(&format!("[::1]:{port}"), &localhost).await, Some(200), "{all}: localhost, IPv6");
        }

        // Only 10.0.0.0/8: the caller at 192.168.77.1 is dropped before anything is read; loopback stays.
        let mut away = tcp_at(&lan, &lan).await;
        let link = shell.call("access.pairLink", json!({})).await["result"]["link"].as_str().unwrap().to_string();
        let paired = credential(&redeem(&d, "pair", secret(&link).as_str()).await);
        assert_eq!(away.hello(&paired).await["type"], "welcome");
        let set = shell.call("network.set", settings("0.0.0.0", port, "10.0.0.0/8", "")).await["result"].clone();
        assert_eq!(set["settings"]["allow"], "10.0.0.0/8", "{set}");
        tokio::time::timeout(WAIT, async { while away.next_text().await.is_some() {} }).await.expect("it is cut");
        assert_eq!(page(&lan, &lan).await, None);
        assert_eq!(page(&local, &localhost).await, Some(200));

        let reset = shell.call("network.reset", json!({})).await["result"].clone();
        assert_eq!(reset["settings"]["listen"], "127.0.0.1", "{reset}");
        assert!(tokio::net::TcpStream::connect(&lan).await.is_err(), "closed to the network");
        assert_eq!(page(&local, &localhost).await, Some(200));
    }

    #[tokio::test]
    #[ignore = "run by an_address_that_comes_and_goes, in its namespace"]
    async fn inside_comes_and_goes() {
        guard();
        let folder = Folder::new("net-vpn");
        let mut d = Daemon::start(&folder.0);
        let (vpn, port) = (format!("100.64.0.7:{}", d.port), d.port);
        let localhost = format!("localhost:{port}");
        let mut sh = shell(&d).await;
        let set = sh.call("network.set", settings("100.64.0.7", port, "", "")).await["result"].clone();
        assert_eq!(set["state"]["kind"], "waiting", "{set}");
        assert_eq!(page(&format!("127.0.0.1:{port}"), &localhost).await, Some(200), "localhost meanwhile");
        ip(&["addr", "add", "100.64.0.7/32", "dev", "lan0"]);
        until(&mut sh, "listening").await;
        assert_eq!(page(&vpn, &vpn).await, Some(200));
        ip(&["addr", "del", "100.64.0.7/32", "dev", "lan0"]);
        until(&mut sh, "waiting").await;

        // Somebody else holds the port there: said, and localhost goes on.
        ip(&["addr", "add", "100.64.0.7/32", "dev", "lan0"]);
        let held = std::net::TcpListener::bind(&vpn).expect("before the daemon looks again");
        let failed = until(&mut sh, "failed").await;
        assert!(failed["state"]["why"].as_str().unwrap().contains("another program"), "{failed}");
        assert_eq!(page(&format!("127.0.0.1:{port}"), &localhost).await, Some(200));
        drop(held);
        d.stop();
        let d = Daemon::start(&folder.0);
        assert_eq!(d.port, port);
        until(&mut shell(&d).await, "listening").await;
        assert_eq!(page(&vpn, &vpn).await, Some(200), "as kept, after a restart");
    }
}
