//! The front door end to end: a real listener on `127.0.0.1:0`, raw HTTP/1.1 requests (so the Host and Origin are
//! exactly what a test writes), and WebSocket clients through the upgrade.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use agentloft_protocol::routes::{HttpMethod, ROUTES};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use super::*;
use crate::auth::end::Revoker;
use crate::auth::testdir::TestDir;
use crate::auth::{AgentTokens, Credentials};
use crate::outbox::Limits;
use crate::ports::fake::MemModel;
use crate::server::Open;
use crate::state::{Ports, Spawner, State};
use crate::terminal::fake::{FakeBackend, FakeScript, ReplayGrid};

const WAIT: Duration = Duration::from_secs(10);

/// A daemon on a fresh port: the state over an in-memory model with project `p1`, the real revoker and credentials.
pub(crate) struct Live {
    pub addr: SocketAddr,
    pub port: u16,
    pub mem: Arc<MemModel>,
    pub links: Arc<Links>,
    /// The token file's token: the trusted device `local`.
    pub local: String,
    #[allow(dead_code)]
    pub state: Arc<State>,
    _dir: Option<TestDir>,
}

pub(crate) async fn start(files: Option<&[(&str, &str)]>) -> Live {
    start_with(files, Arc::new(crate::ports::SystemClock)).await
}

/// [`start`], with the front door's clock (what a redeem is checked against) given.
pub(crate) async fn start_with(files: Option<&[(&str, &str)]>, front_clock: Arc<dyn Clock>) -> Live {
    start_full(files, front_clock, None, None).await
}

/// [`start`], serving views' files from `views`.
pub(crate) async fn start_views(views: crate::plugins::page_files::PageFiles) -> Live {
    start_full(Some(CLIENT), Arc::new(crate::ports::SystemClock), Some(views), None).await
}

/// `start_views`, with an upload's body given `deadline` to arrive.
pub(crate) async fn start_views_within(views: crate::plugins::page_files::PageFiles, deadline: Duration) -> Live {
    start_full(Some(CLIENT), Arc::new(crate::ports::SystemClock), Some(views), Some(deadline)).await
}

async fn start_full(
    files: Option<&[(&str, &str)]>,
    front_clock: Arc<dyn Clock>,
    views: Option<crate::plugins::page_files::PageFiles>,
    body_deadline: Option<Duration>,
) -> Live {
    let dir = files.map(|files| {
        let dir = TestDir::new();
        for (path, body) in files {
            let file = dir.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, body).unwrap();
        }
        dir
    });
    let files = match &dir {
        Some(d) => Files::Dir(d.path().to_path_buf()),
        None => Files::Dir(std::path::PathBuf::from("/nonexistent/agentloft-client")),
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let links = Arc::new(Links::on(addr.port()));

    let mem = Arc::new(MemModel::default());
    mem.seed_project("p1", "p1", "/".into());
    let open = Arc::new(Open::default());
    let revoker = Arc::new(Revoker::new(mem.clone(), open.clone()));
    let agents = Arc::new(AgentTokens::default());
    let mut ports = Ports::mem(mem.clone(), open.clone());
    ports.revoke = revoker.clone();
    ports.agent_tokens = agents.clone();
    let spawner = Spawner {
        backend: Some(Arc::new(FakeBackend::new(FakeScript::default()))),
        grid: Arc::new(|c, r| Box::new(ReplayGrid::new(c, r))),
        env: std::sync::Arc::new(Vec::new),
    };
    let state = Arc::new(State::new(spawner, ports));
    mem.wire(open.clone(), state.live_status());
    let weak: std::sync::Weak<dyn Connections + Send + Sync> = Arc::downgrade(&state) as _;
    revoker.wire(weak);

    let local = Secret::mint().unwrap();
    let credentials = Arc::new(Credentials::new(local.hash(), mem.clone(), agents, links.tickets.clone()));
    let clock: Arc<dyn Clock> = Arc::new(crate::ports::SystemClock);
    let daemon = Arc::new(Daemon::with(
        crate::router_with(links.clone()),
        state.clone(),
        credentials,
        Limits::default(),
        open,
        mem.clone(),
        clock.clone(),
    ));
    let front = Front::new(links.clone(), mem.clone(), front_clock, files);
    let front = match views {
        Some(views) => front.with_views(views),
        None => front,
    };
    let front = front.with_transfers(state.transfers.clone());
    let front = Arc::new(match body_deadline {
        Some(d) => front.with_body_deadline(d),
        None => front,
    });
    tokio::spawn(crate::conns::serve(listener, app(daemon, front), Arc::default()));
    Live { addr, port: addr.port(), mem, links, local: local.text().to_string(), state, _dir: dir }
}

/// A raw response: status, headers (names lower-cased) and body.
#[derive(Debug)]
pub(crate) struct Raw {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// The whole response without its `date` header, for byte comparisons.
    pub bytes: Vec<u8>,
}

impl Raw {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }
}

/// Sends `head` (request line and headers, without the blank line) and `body`; the connection closes after.
pub(crate) async fn send(addr: SocketAddr, head: &str, body: &[u8]) -> Raw {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let mut req = format!("{head}\r\nConnection: close\r\n");
    let framed = head.to_ascii_lowercase().contains("\r\ncontent-length:")
        || head.to_ascii_lowercase().contains("\r\ntransfer-encoding:");
    if (!body.is_empty() || head.starts_with("POST")) && !framed {
        req.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    let mut out = Vec::new();
    // A server that answers before reading the body may reset the connection after its response: keep what came.
    let read = async {
        let mut buf = [0u8; 4096];
        while let Ok(n @ 1..) = stream.read(&mut buf).await {
            out.extend_from_slice(&buf[..n]);
        }
    };
    tokio::time::timeout(WAIT, read).await.expect("a response");
    let split = out.windows(4).position(|w| w == b"\r\n\r\n").expect("a header block") + 4;
    let head = String::from_utf8(out[..split].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let status = lines.next().unwrap().split(' ').nth(1).unwrap().parse().unwrap();
    let headers: Vec<(String, String)> = lines
        .filter(|l| !l.is_empty())
        .map(|l| {
            let (n, v) = l.split_once(':').unwrap();
            (n.trim().to_ascii_lowercase(), v.trim().to_string())
        })
        .collect();
    let without_date: String =
        head.split("\r\n").filter(|l| !l.to_ascii_lowercase().starts_with("date:")).collect::<Vec<_>>().join("\r\n");
    let mut bytes = without_date.into_bytes();
    bytes.extend_from_slice(&out[split..]);
    Raw { status, headers, body: out[split..].to_vec(), bytes }
}

pub(crate) fn get(live: &Live, path: &str) -> String {
    format!("GET {path} HTTP/1.1\r\nHost: localhost:{}", live.port)
}

pub(crate) async fn redeem_with(live: &Live, kind: &str, secret: &str, origin: Option<&str>) -> Raw {
    let body = json!({"kind": kind, "secret": secret}).to_string();
    let mut head =
        format!("POST /auth/redeem HTTP/1.1\r\nHost: localhost:{}\r\nContent-Type: application/json", live.port);
    if let Some(o) = origin {
        head.push_str(&format!("\r\nOrigin: {o}"));
    }
    head.push_str("\r\nUser-Agent: Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15");
    send(live.addr, &head, body.as_bytes()).await
}

pub(crate) async fn redeem(live: &Live, kind: &str, secret: &str) -> Raw {
    redeem_with(live, kind, secret, Some(&format!("http://localhost:{}", live.port))).await
}

pub(crate) type Ws = WebSocketStream<TcpStream>;

/// Opens `/ws` with our Host (and `origin`, when given) and says hello with `token`; returns the socket and the first
/// frame's JSON.
pub(crate) async fn hello_with(live: &Live, token: &str, origin: Option<&str>) -> (Ws, Value) {
    let mut req = format!("ws://localhost:{}/ws", live.port).into_client_request().unwrap();
    if let Some(o) = origin {
        req.headers_mut().insert("origin", o.parse().unwrap());
    }
    let stream = TcpStream::connect(live.addr).await.unwrap();
    let (mut ws, _) = tokio_tungstenite::client_async(req, stream).await.unwrap();
    let hello = json!({"type": "hello", "token": token, "protocol": agentloft_protocol::PROTOCOL_VERSION});
    ws.send(Message::text(hello.to_string())).await.unwrap();
    let first = next_text(&mut ws).await;
    (ws, first)
}

pub(crate) async fn hello(live: &Live, token: &str) -> (Ws, Value) {
    hello_with(live, token, None).await
}

pub(crate) async fn next_text(ws: &mut Ws) -> Value {
    loop {
        let msg = tokio::time::timeout(WAIT, ws.next()).await.expect("a frame").expect("open").unwrap();
        match msg {
            Message::Text(t) => return serde_json::from_str(t.as_str()).unwrap(),
            Message::Ping(_) | Message::Pong(_) => continue,
            other => panic!("expected text, got {other:?}"),
        }
    }
}

/// A request on `ws`; returns the response's `result` or the error.
pub(crate) async fn call(ws: &mut Ws, id: u32, method: &str, params: Value) -> Value {
    let req = json!({"type": "request", "id": id, "method": method, "params": params});
    ws.send(Message::text(req.to_string())).await.unwrap();
    loop {
        let v = next_text(ws).await;
        if v["id"] == id {
            return v;
        }
    }
}

/// The close frame's code, skipping anything before it; `None` when the socket ended without one.
pub(crate) async fn close_code(ws: &mut Ws) -> Option<u16> {
    loop {
        match tokio::time::timeout(WAIT, ws.next()).await.expect("the socket ends") {
            Some(Ok(Message::Close(frame))) => return frame.map(|f| u16::from(f.code)),
            Some(Ok(_)) => continue,
            _ => return None,
        }
    }
}

fn path_of(route: &str) -> String {
    match route {
        "/assets/{*rest}" => "/assets/app.js".into(),
        "/theme/{*rest}" => "/theme/dark.css".into(),
        "/sdk/{*rest}" => "/sdk/1/view.js".into(),
        p => p.replace("{*rest}", "x"),
    }
}

pub(crate) const CLIENT: &[(&str, &str)] = &[
    ("index.html", "<!doctype html><title>agentloft</title>"),
    ("boot.js", "/* boot */"),
    ("assets/app.js", "/* app */"),
    ("theme/dark.css", "/* dark */"),
];

/// Every declared route is served (none answers 404 or 405), and nothing else is.
#[tokio::test]
async fn served_routes_equal_declared_routes() {
    let live = start(Some(CLIENT)).await;
    for route in ROUTES {
        // A ticket route answers 404 to every ticket but a live one (`daemon/tests/plugins_routes.rs` serves them);
        // `handler` panics at start for a route it does not serve.
        if route.auth == agentloft_protocol::routes::Auth::Ticket {
            continue;
        }
        let path = path_of(route.path);
        let origin = format!("\r\nOrigin: http://localhost:{}", live.port);
        let raw = match route.method {
            HttpMethod::Get => send(live.addr, &get(&live, &path), b"").await,
            HttpMethod::Post => {
                let head = format!("POST {path} HTTP/1.1\r\nHost: localhost:{}{origin}", live.port);
                send(live.addr, &format!("{head}\r\nContent-Type: application/json"), b"{}").await
            }
            HttpMethod::Put => {
                send(live.addr, &format!("PUT {path} HTTP/1.1\r\nHost: localhost:{}{origin}", live.port), b"x").await
            }
        };
        assert!(![404, 405].contains(&raw.status), "{} {path}: {}", route.method.name(), raw.status);
    }
    for undeclared in ["/nope", "/auth/other", "/ws/x", "/assets", "/boot.js/x", "/index.html"] {
        assert_eq!(send(live.addr, &get(&live, undeclared), b"").await.status, 404, "{undeclared}");
    }
    let raw = send(live.addr, &get(&live, "/assets/app.js"), b"").await;
    assert_eq!(raw.body, b"/* app */");
    assert_eq!(raw.header("content-type"), Some("text/javascript; charset=utf-8"));
}

#[tokio::test]
async fn without_client_dist_the_how_to_build_page_is_served() {
    let live = start(None).await;
    let raw = send(live.addr, &get(&live, "/"), b"").await;
    assert_eq!(raw.status, 200);
    assert!(String::from_utf8_lossy(&raw.body).contains("pnpm -C client build"));
    assert_eq!(send(live.addr, &get(&live, "/boot.js"), b"").await.status, 404);
}

#[tokio::test]
async fn files_outside_the_client_are_never_served() {
    let live = start(Some(CLIENT)).await;
    for path in ["/assets/../index.html", "/assets/%2e%2e/index.html", "/assets/.hidden", "/theme/..%2fboot.js"] {
        let raw = send(live.addr, &get(&live, path), b"").await;
        assert_ne!(raw.status, 200, "{path}");
    }
}

/// Successes, refusals, redirects and misses all carry the headers; none sets a cookie or a CORS header.
async fn every_kind_of_response(live: &Live) -> Vec<(String, Raw)> {
    let p = live.port;
    let ours = format!("http://localhost:{p}");
    let mut out = Vec::new();
    for path in ["/", "/open", "/join", "/guest", "/settings/x", "/boot.js", "/assets/app.js", "/x"] {
        out.push((format!("GET {path}"), send(live.addr, &get(live, path), b"").await));
    }
    let foreign = format!("GET / HTTP/1.1\r\nHost: evil.example:{p}");
    out.push(("foreign host".into(), send(live.addr, &foreign, b"").await));
    let alias = format!("GET /open HTTP/1.1\r\nHost: 127.0.0.1:{p}");
    out.push(("alias".into(), send(live.addr, &alias, b"").await));
    out.push(("redeem unknown".into(), redeem(live, "pair", "nope").await));
    out.push(("redeem no origin".into(), redeem_with(live, "pair", "nope", None).await));
    let text =
        format!("POST /auth/redeem HTTP/1.1\r\nHost: localhost:{p}\r\nOrigin: {ours}\r\nContent-Type: text/plain");
    out.push(("redeem text".into(), send(live.addr, &text, b"x").await));
    let upgrade = format!(
        "GET /ws HTTP/1.1\r\nHost: localhost:{p}\r\nOrigin: http://evil.example\r\nUpgrade: websocket\r\n\
         Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="
    );
    out.push(("foreign upgrade".into(), send(live.addr, &upgrade, b"").await));
    out
}

#[tokio::test]
async fn every_response_has_the_security_headers() {
    let live = start(Some(CLIENT)).await;
    for (what, raw) in every_kind_of_response(&live).await {
        let csp = raw.header("content-security-policy").unwrap_or_else(|| panic!("{what}: no CSP"));
        assert!(csp.contains("frame-ancestors 'none'") && csp.contains("script-src 'self';"), "{what}: {csp}");
        assert!(!csp.contains("script-src 'self' 'unsafe-inline'"), "{what}: inline scripts");
        assert_eq!(raw.header("referrer-policy"), Some("no-referrer"), "{what}");
        assert_eq!(raw.header("x-content-type-options"), Some("nosniff"), "{what}");
        assert!(raw.header("cache-control").is_some(), "{what}: no cache-control");
    }
    let cache = |path: &'static str| {
        let live = &live;
        async move { send(live.addr, &get(live, path), b"").await.header("cache-control").map(str::to_string) }
    };
    assert_eq!(cache("/open").await.as_deref(), Some("no-store"));
    assert_eq!(cache("/join").await.as_deref(), Some("no-store"));
    assert_eq!(cache("/boot.js").await.as_deref(), Some("no-cache"));
    assert_eq!(cache("/theme/dark.css").await.as_deref(), Some("no-cache"));
    assert_eq!(cache("/assets/app.js").await.as_deref(), Some("public, max-age=31536000, immutable"));
    assert_eq!(redeem(&live, "pair", "nope").await.header("cache-control"), Some("no-store"));
}

/// `/theme/` and `/sdk/` (D48, D36) and `/v/` carry their own header set: readable from a sandboxed frame, framed
/// only by our origin, sandboxed when opened. `/v/` is never stored and never redirected.
#[tokio::test]
async fn theme_is_cross_origin_readable() {
    let live = start(Some(CLIENT)).await;
    let p = live.port;
    let sandboxed = |raw: &Raw, what: &str| {
        let csp = raw.header("content-security-policy").unwrap_or_else(|| panic!("{what}: no CSP"));
        assert!(csp.starts_with("sandbox allow-scripts; default-src 'none';"), "{what}: {csp}");
        assert!(csp.ends_with(&format!("frame-ancestors http://localhost:{p}")), "{what}: {csp}");
        assert_eq!(raw.header("cross-origin-resource-policy"), Some("cross-origin"), "{what}");
        assert_eq!(raw.header("access-control-allow-origin"), Some("*"), "{what}");
        assert_eq!(raw.header("x-frame-options"), None, "{what}");
        assert_eq!(raw.header("referrer-policy"), Some("no-referrer"), "{what}");
        assert_eq!(raw.header("x-content-type-options"), Some("nosniff"), "{what}");
        assert!(raw.headers.iter().all(|(n, _)| n != "set-cookie"), "{what}");
    };
    let theme = send(live.addr, &get(&live, "/theme/dark.css"), b"").await;
    assert_eq!((theme.status, theme.header("cache-control")), (200, Some("no-cache")));
    sandboxed(&theme, "theme");
    let view = send(live.addr, &get(&live, &format!("/v/{}/a@1.0.0/index.html", "0".repeat(32))), b"").await;
    assert_eq!((view.status, view.header("cache-control")), (404, Some("no-store")));
    sandboxed(&view, "a dead ticket");
    let alias =
        send(live.addr, &format!("GET /v/{}/a@1.0.0/x.html HTTP/1.1\r\nHost: 127.0.0.1:{p}", "0".repeat(32)), b"")
            .await;
    assert_eq!(alias.status, 403, "never redirected");
    sandboxed(&alias, "an alias host");
    if crate::plugins::sdk_files::get("1/view.js").is_none() {
        return; // No SDK release in this build.
    }
    let sdk = send(live.addr, &get(&live, "/sdk/1/view.js"), b"").await;
    assert_eq!((sdk.status, sdk.header("cache-control")), (200, Some("no-cache")), "the major alias revalidates");
    assert_eq!(sdk.header("content-type"), Some("text/javascript; charset=utf-8"));
    sandboxed(&sdk, "sdk");
    let etag = sdk.header("etag").expect("an etag").to_string();
    let again = send(live.addr, &format!("{}\r\nIf-None-Match: {etag}", get(&live, "/sdk/1/view.js")), b"").await;
    assert_eq!((again.status, again.body.len()), (304, 0));
    let release = etag.trim_matches('"').rsplit_once('-').unwrap().0.to_string();
    let pinned = send(live.addr, &get(&live, &format!("/sdk/{release}/view.js")), b"").await;
    assert_eq!(pinned.header("cache-control"), Some("public, max-age=31536000, immutable"), "a pinned release");
    assert_eq!(pinned.body, sdk.body);
    for miss in ["/sdk/9/view.js", "/sdk/1/../README.md", "/sdk/1/nope.js", "/sdk/README.md"] {
        assert_eq!(send(live.addr, &get(&live, miss), b"").await.status, 404, "{miss}");
    }
}

/// A view's page has an opaque origin (`null`): the socket refuses it.
#[tokio::test]
async fn a_view_cannot_open_the_socket() {
    let live = start(Some(CLIENT)).await;
    let upgrade = format!(
        "GET /ws HTTP/1.1\r\nHost: localhost:{}\r\nOrigin: null\r\nUpgrade: websocket\r\n\
         Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        live.port
    );
    assert_eq!(send(live.addr, &upgrade, b"").await.status, 403);
}

#[tokio::test]
async fn no_response_sets_a_cookie_or_cors() {
    let live = start(Some(CLIENT)).await;
    let (secret, _) = live
        .links
        .pairings
        .mint(crate::ports::Clock::now(&crate::ports::SystemClock).0, &crate::access::Identity::LocalShell, false)
        .unwrap();
    let mut all = every_kind_of_response(&live).await;
    all.push(("redeem ok".into(), redeem(&live, "pair", secret.text()).await));
    assert_eq!(all.last().unwrap().1.status, 200);
    for (what, raw) in all {
        for (name, _) in &raw.headers {
            assert!(name != "set-cookie" && !name.starts_with("access-control-"), "{what}: {name}");
        }
    }
}

#[tokio::test]
async fn an_alias_host_is_redirected_and_a_foreign_one_refused() {
    let live = start(Some(CLIENT)).await;
    let p = live.port;
    for alias in ["127.0.0.1", "[::1]"] {
        let raw = send(live.addr, &format!("GET /open?x=1 HTTP/1.1\r\nHost: {alias}:{p}"), b"").await;
        assert_eq!(raw.status, 308, "{alias}");
        assert_eq!(raw.header("location"), Some(format!("http://localhost:{p}/open?x=1").as_str()));
        // Asking to upgrade does not make a page's request an upgrade: it is redirected all the same.
        let head = format!("GET /open HTTP/1.1\r\nHost: {alias}:{p}\r\nUpgrade: websocket\r\nConnection: Upgrade");
        assert_eq!(send(live.addr, &head, b"").await.status, 308, "{alias}, asking to upgrade");
    }
    for host in [format!("evil.example:{p}"), format!("localhost:{}", p.wrapping_add(1)), "localhost".into()] {
        let raw = send(live.addr, &format!("GET / HTTP/1.1\r\nHost: {host}"), b"").await;
        assert_eq!(raw.status, 403, "{host}");
        assert!(raw.body.is_empty());
    }
}

/// Through a proxy on this computer that keeps the name: the public URL's page signs in there and nowhere else, and a
/// view's policy names the origin that asked.
#[tokio::test]
async fn the_public_url_is_served_and_named_in_a_view_s_policy() {
    let live = start(Some(CLIENT)).await;
    let page = |host: &str| format!("GET / HTTP/1.1\r\nHost: {host}\r\nX-Forwarded-For: 203.0.113.9");
    assert_eq!(send(live.addr, &page("example.com"), b"").await.status, 403, "not set yet");
    live.links.set_public(Some(front_door::Origin::public("https://example.com").unwrap()));
    assert_eq!(send(live.addr, &page("example.com"), b"").await.status, 200);
    let renamed = send(live.addr, &page(&format!("localhost:{}", live.port)), b"").await;
    assert_eq!(renamed.status, 403, "a proxy that changes the name");

    let now = crate::ports::Clock::now(&crate::ports::SystemClock).0;
    let (secret, _) = live.links.pairings.mint(now, &crate::access::Identity::LocalShell, false).unwrap();
    let ask = |origin: &str| {
        format!("POST /auth/redeem HTTP/1.1\r\nHost: example.com\r\nOrigin: {origin}\r\nContent-Type: application/json")
    };
    let body = format!(r#"{{"kind":"pair","secret":"{}"}}"#, secret.text());
    for origin in ["http://example.com".to_string(), format!("http://localhost:{}", live.port)] {
        assert_eq!(send(live.addr, &ask(&origin), body.as_bytes()).await.status, 403, "{origin}");
    }
    assert_eq!(send(live.addr, &ask("https://example.com"), body.as_bytes()).await.status, 200);

    let miss = send(live.addr, &format!("GET /v/{}/x HTTP/1.1\r\nHost: example.com", "0".repeat(32)), b"").await;
    let csp = miss.header("content-security-policy").unwrap();
    assert!(csp.ends_with("frame-ancestors https://example.com"), "{csp}");
}

/// A request naming two Hosts or two Origins is refused: no check gets to pick which it reads.
#[tokio::test]
async fn a_duplicate_host_or_origin_is_refused() {
    let live = start(Some(CLIENT)).await;
    let p = live.port;
    let ours = format!("http://localhost:{p}");
    let twice_host = format!("GET / HTTP/1.1\r\nHost: localhost:{p}\r\nHost: evil.example");
    assert_eq!(send(live.addr, &twice_host, b"").await.status, 400);
    let twice_origin = format!(
        "POST /auth/redeem HTTP/1.1\r\nHost: localhost:{p}\r\nOrigin: {ours}\r\nOrigin: http://evil.example\r\n\
         Content-Type: application/json"
    );
    let raw = send(live.addr, &twice_origin, br#"{"kind":"pair","secret":"x"}"#).await;
    assert_eq!(raw.status, 400);
    assert!(raw.body.is_empty());
    assert_eq!(raw.header("x-frame-options"), Some("DENY"), "with the security headers, as every response");
    assert_eq!(send(live.addr, &get(&live, "/"), b"").await.status, 200, "one of each is served");
}

#[tokio::test]
async fn redeem_without_or_with_a_foreign_origin_is_refused() {
    let live = start(None).await;
    let now = crate::ports::Clock::now(&crate::ports::SystemClock).0;
    let (secret, _) = live.links.pairings.mint(now, &crate::access::Identity::LocalShell, false).unwrap();
    let p = live.port;
    for origin in
        [None, Some("http://evil.example".to_string()), Some(format!("http://127.0.0.1:{p}")), Some("null".into())]
    {
        let raw = redeem_with(&live, "pair", secret.text(), origin.as_deref()).await;
        assert_eq!(raw.status, 403, "{origin:?}");
        assert!(raw.body.is_empty());
    }
    // None of those used the secret up.
    let raw = redeem(&live, "pair", secret.text()).await;
    assert_eq!(raw.status, 200);
    let credential = serde_json::from_slice::<Value>(&raw.body).unwrap()["credential"].as_str().unwrap().to_string();
    assert_eq!(credential.len(), 43);
}

#[tokio::test]
async fn redeem_limits_size_type_and_rate() {
    let live = start(None).await;
    let p = live.port;
    let head = |ct: &str| {
        format!(
            "POST /auth/redeem HTTP/1.1\r\nHost: localhost:{p}\r\nOrigin: http://localhost:{p}\r\nContent-Type: {ct}"
        )
    };
    let big = format!(r#"{{"kind":"pair","secret":"{}"}}"#, "a".repeat(REDEEM_MAX_BYTES));
    assert_eq!(send(live.addr, &head("application/json"), big.as_bytes()).await.status, 413);
    assert_eq!(send(live.addr, &head("text/plain"), b"{}").await.status, 415);
    assert_eq!(send(live.addr, &head("application/x-www-form-urlencoded"), b"a=b").await.status, 415);
    let mut statuses = Vec::new();
    for _ in 0..14 {
        let raw = redeem(&live, "pair", "not-a-secret").await;
        if raw.status == 429 {
            assert!(raw.body.is_empty(), "a 429 says nothing");
        }
        statuses.push(raw.status);
    }
    assert!(statuses[..10].iter().all(|s| *s == 404), "{statuses:?}");
    assert!(statuses.contains(&429), "{statuses:?}");
    // Bad JSON is a 400, once the bucket has room again.
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(send(live.addr, &head("application/json"), b"{\"kind\":\"pair\"}").await.status, 400);
}

/// Clients that open redeems and withhold their bodies hold no slot and charge nothing, and redeems that succeed
/// are never charged: a person's link works however busy others keep the door.
#[tokio::test]
async fn withheld_bodies_and_good_redeems_never_lock_out_a_real_one() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let live = start(None).await;
    let p = live.port;
    let mut held = Vec::new();
    for _ in 0..MAX_REDEEMS_AT_ONCE + 4 {
        let mut s = TcpStream::connect(live.addr).await.unwrap();
        let head = format!(
            "POST /auth/redeem HTTP/1.1\r\nHost: localhost:{p}\r\nOrigin: http://localhost:{p}\r\n\
             Content-Type: application/json\r\nContent-Length: 60\r\n\r\n"
        );
        s.write_all(head.as_bytes()).await.unwrap();
        held.push(s);
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let now = || crate::ports::Clock::now(&crate::ports::SystemClock).0;
    let (secret, _) = live.links.pairings.mint(now(), &crate::access::Identity::LocalShell, false).unwrap();
    let asked = tokio::time::Instant::now();
    assert_eq!(redeem(&live, "pair", secret.text()).await.status, 200, "a withheld body holds no slot");
    assert!(asked.elapsed() < REDEEM_BODY_WAIT, "it did not wait for theirs: {:?}", asked.elapsed());
    let mut answers = Vec::new();
    for mut s in held {
        let mut buf = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), s.read_to_end(&mut buf)).await.unwrap().ok();
        answers.push(String::from_utf8_lossy(&buf).lines().next().unwrap_or_default().to_string());
    }
    let timed_out = answers.iter().filter(|a| a.contains(" 408 ")).count();
    assert_eq!(timed_out, MAX_REDEEMS_AT_ONCE + 4, "{answers:?}");
    let (secret, _) = live.links.pairings.mint(now(), &crate::access::Identity::LocalShell, false).unwrap();
    assert_eq!(redeem(&live, "pair", secret.text()).await.status, 200, "the withheld bodies charged nothing");
    for _ in 0..REDEEM_BURST + 4 {
        let (secret, _) = live.links.pairings.mint(now(), &crate::access::Identity::LocalShell, false).unwrap();
        assert_eq!(redeem(&live, "pair", secret.text()).await.status, 200, "a redeem that succeeds is not charged");
    }
}

/// Clients that send redeems and withhold their bodies, one after another and three times as many as there are
/// slots, never keep a real redeem out: a withheld body holds no slot.
#[tokio::test]
async fn redeems_kept_withheld_in_a_loop_never_keep_a_real_one_out() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let live = start(None).await;
    let (addr, p) = (live.addr, live.port);
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut loops = Vec::new();
    for _ in 0..3 * MAX_REDEEMS_AT_ONCE {
        let stop = stop.clone();
        loops.push(tokio::spawn(async move {
            while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                let Ok(mut s) = TcpStream::connect(addr).await else { break };
                let head = format!(
                    "POST /auth/redeem HTTP/1.1\r\nHost: localhost:{p}\r\nOrigin: http://localhost:{p}\r\n\
                     Content-Type: application/json\r\nContent-Length: 60\r\nConnection: close\r\n\r\n"
                );
                if s.write_all(head.as_bytes()).await.is_err() {
                    break;
                }
                let mut buf = Vec::new();
                let _ = tokio::time::timeout(Duration::from_secs(10), s.read_to_end(&mut buf)).await;
            }
        }));
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let now = || crate::ports::Clock::now(&crate::ports::SystemClock).0;
    for _ in 0..3 {
        let (secret, _) = live.links.pairings.mint(now(), &crate::access::Identity::LocalShell, false).unwrap();
        let asked = tokio::time::Instant::now();
        assert_eq!(redeem(&live, "pair", secret.text()).await.status, 200, "a real redeem gets a slot");
        assert!(asked.elapsed() < REDEEM_BODY_WAIT, "it did not wait for theirs: {:?}", asked.elapsed());
    }
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    for l in loops {
        let _ = tokio::time::timeout(Duration::from_secs(10), l).await;
    }
}

/// A secret that matches redeems even while misses have emptied the bucket: the bucket gates only misses.
#[tokio::test]
async fn a_matching_secret_redeems_while_misses_have_emptied_the_bucket() {
    let live = start(None).await;
    let mut statuses = Vec::new();
    for _ in 0..REDEEM_BURST + 4 {
        statuses.push(redeem(&live, "invite", "not-a-secret").await.status);
    }
    assert_eq!(statuses.last(), Some(&429), "the misses emptied it: {statuses:?}");
    let now = || crate::ports::Clock::now(&crate::ports::SystemClock).0;
    let (secret, _) = live.links.pairings.mint(now(), &crate::access::Identity::LocalShell, false).unwrap();
    assert_eq!(redeem(&live, "pair", secret.text()).await.status, 200, "a pairing link");
    let invite = crate::auth::Secret::mint().unwrap();
    live.mem
        .create_invite(crate::ports::NewInvite {
            project: agentloft_protocol::ProjectId("p1".into()),
            name: "Ann".into(),
            scope: crate::access::Scope::All,
            hash: invite.hash(),
            expires: crate::ports::Time(now() + 60_000),
            by: crate::access::Identity::LocalShell,
        })
        .unwrap();
    assert_eq!(redeem(&live, "invite", invite.text()).await.status, 200, "an invite link");
    assert_eq!(redeem(&live, "invite", invite.text()).await.status, 429, "used now: a miss, and the bucket is empty");
}

#[tokio::test]
async fn no_route_takes_a_secret_in_the_path() {
    let live = start(Some(CLIENT)).await;
    let now = crate::ports::Clock::now(&crate::ports::SystemClock).0;
    let (secret, _) = live.links.pairings.mint(now, &crate::access::Identity::LocalShell, false).unwrap();
    for path in
        [format!("/open/{}", secret.text()), format!("/join/{}", secret.text()), format!("/open?{}", secret.text())]
    {
        let raw = send(live.addr, &get(&live, &path), b"").await;
        assert!(raw.status == 404 || raw.body == b"<!doctype html><title>agentloft</title>", "{path}: {}", raw.status);
    }
    assert_eq!(redeem(&live, "pair", secret.text()).await.status, 200, "still unused");
}

/// Pairing end to end: the trusted device asks for a link, a browser redeems it once, and its credential is an owner
/// device at hello. A second redeem is byte-equal to an unknown secret's.
#[tokio::test]
async fn a_pairing_link_signs_in_a_device_once() {
    let live = start(None).await;
    let (mut owner, welcome) = hello(&live, &live.local).await;
    assert_eq!(welcome["type"], "welcome", "{welcome}");
    let link = call(&mut owner, 1, "access.pairLink", json!({})).await;
    let link = link["result"]["link"].as_str().unwrap().to_string();
    let prefix = format!("http://localhost:{}/open#", live.port);
    assert!(link.starts_with(&prefix), "{link}");
    let secret = &link[prefix.len()..];

    let first = redeem(&live, "pair", secret).await;
    assert_eq!(first.status, 200);
    let credential = serde_json::from_slice::<Value>(&first.body).unwrap()["credential"].as_str().unwrap().to_string();
    let again = redeem(&live, "pair", secret).await;
    let unknown = redeem(&live, "pair", "never-minted").await;
    assert_eq!(again.status, 404);
    assert_eq!(again.bytes, unknown.bytes, "used and unknown answer the same bytes");

    let (_ws, welcome) = hello(&live, &credential).await;
    assert_eq!(welcome["type"], "welcome", "{welcome}");
    let device = live.mem.device_by_hash(&crate::auth::hash(&credential)).expect("the paired device");
    assert!(!device.trusted);
    assert_eq!(device.name, "Safari on Mac", "the browser's family, no day: the daemon's day is not the browser's");
    let listed =
        crate::ports::Model::snapshot(live.mem.as_ref(), &crate::domain::AllRunning, &mut || 0).access.unwrap();
    let row = listed.devices.iter().find(|d| d.id == device.id).unwrap();
    assert_eq!(row.paired_at.as_deref(), Some(device.created.rfc3339().as_str()), "the list carries when");

    // A paired browser may not pair another.
    let (mut browser, _) = hello(&live, &credential).await;
    let refused = call(&mut browser, 1, "access.pairLink", json!({})).await;
    assert_eq!(refused["error"]["code"], "refused", "{refused}");
}

/// An invite end to end, then its removal: the guest's socket gets 4403, and its credential at a new hello gets
/// `unauthenticated` (an error frame, then the close).
#[tokio::test]
async fn an_invite_makes_a_guest_and_removing_it_closes_the_guest_with_4403() {
    let live = start(None).await;
    let (mut owner, _) = hello(&live, &live.local).await;
    let invite = call(
        &mut owner,
        1,
        "access.invite",
        json!({"project": "p1", "name": "Dana", "scope": "all", "tabs": [], "expires": "hour"}),
    )
    .await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let secret = link.rsplit_once('#').unwrap().1;
    let raw = redeem(&live, "invite", secret).await;
    assert_eq!(raw.status, 200);
    let credential = serde_json::from_slice::<Value>(&raw.body).unwrap()["credential"].as_str().unwrap().to_string();
    assert_eq!(redeem(&live, "invite", secret).await.status, 404, "an invite works once");

    let (mut guest, welcome) = hello(&live, &credential).await;
    assert_eq!(welcome["type"], "welcome", "{welcome}");
    assert_eq!(welcome["principal"]["kind"], "guest", "{welcome}");
    let guest_record = live.mem.guest_by_hash(&crate::auth::hash(&credential)).unwrap();
    assert_eq!(guest_record.name, "Dana");
    let id = guest_record.id;

    let removed = call(&mut owner, 2, "access.removeGuest", json!({"guest": id.0})).await;
    assert!(removed.get("result").is_some(), "{removed}");
    assert_eq!(close_code(&mut guest).await, Some(agentloft_protocol::close::ACCESS_REMOVED));

    let (mut again, first) = hello(&live, &credential).await;
    assert_eq!(first["type"], "error", "{first}");
    assert_eq!(first["error"]["code"], "unauthenticated", "{first}");
    assert!(matches!(close_code(&mut again).await, None | Some(1000)), "then the socket closes, not with 4403");
}

#[tokio::test]
async fn the_trusted_device_cannot_be_removed() {
    let live = start(None).await;
    let (mut owner, _) = hello(&live, &live.local).await;
    let answer = call(&mut owner, 1, "access.removeDevice", json!({"device": "local"})).await;
    assert_eq!(answer["error"]["code"], "badParams", "{answer}");
}

#[tokio::test]
async fn an_upgrade_from_another_origin_is_refused_and_one_without_an_origin_proves_itself_at_hello() {
    let live = start(None).await;
    for origin in ["http://evil.example", "http://localhost:3000"] {
        let mut req = format!("ws://localhost:{}/ws", live.port).into_client_request().unwrap();
        req.headers_mut().insert("origin", origin.parse().unwrap());
        let stream = TcpStream::connect(live.addr).await.unwrap();
        let err = tokio_tungstenite::client_async(req, stream).await.expect_err(origin);
        assert!(err.to_string().contains("403"), "{origin}: {err}");
    }
    let ours = format!("http://localhost:{}", live.port);
    let (_ws, welcome) = hello_with(&live, &live.local, Some(&ours)).await;
    assert_eq!(welcome["type"], "welcome");
    let (_ws, nobody) = hello(&live, "").await;
    assert_eq!(nobody["error"]["code"], "unauthenticated", "an empty token on TCP names no one");
}

/// Invites a guest to `p1`; returns the invite's id and its secret.
async fn invite(owner: &mut Ws, id: u32) -> (String, String) {
    let params = json!({"project": "p1", "name": "Dana", "scope": "all", "tabs": [], "expires": "hour"});
    let answer = call(owner, id, "access.invite", params).await;
    let link = answer["result"]["link"].as_str().unwrap_or_else(|| panic!("{answer}")).to_string();
    (answer["result"]["invite"].as_str().unwrap().to_string(), link.rsplit_once('#').unwrap().1.to_string())
}

/// An invite that is unknown, used, expired or revoked answers the same bytes: the answer tells nothing.
#[tokio::test]
async fn invite_failures_answer_the_same_bytes() {
    let now = crate::ports::Clock::now(&crate::ports::SystemClock);
    let clock = Arc::new(crate::ports::fake::FixedClock(std::sync::Mutex::new(now)));
    let live = start_with(None, clock.clone()).await;
    let (mut owner, _) = hello(&live, &live.local).await;
    let (_, used) = invite(&mut owner, 1).await;
    let (_, expired) = invite(&mut owner, 2).await;
    let (revoked_id, revoked) = invite(&mut owner, 3).await;
    assert_eq!(redeem(&live, "invite", &used).await.status, 200);
    let revoke = call(&mut owner, 4, "access.revokeInvite", json!({"invite": revoked_id})).await;
    assert!(revoke.get("result").is_some(), "{revoke}");

    let unknown_answer = redeem(&live, "invite", "never-minted").await;
    let used_answer = redeem(&live, "invite", &used).await;
    let revoked_answer = redeem(&live, "invite", &revoked).await;
    *clock.0.lock().unwrap() = now.plus_ms(2 * 60 * 60 * 1000);
    let expired_answer = redeem(&live, "invite", &expired).await;
    assert_eq!(unknown_answer.status, 404);
    for (what, answer) in [("used", used_answer), ("revoked", revoked_answer), ("expired", expired_answer)] {
        assert_eq!(answer.bytes, unknown_answer.bytes, "{what}");
    }
}

/// The window tells a conflict by its status; the name of a text that was kept is in the words.
#[tokio::test]
async fn a_save_that_kept_another_s_text_names_it() {
    use crate::files::save::Refused;
    use crate::transfers::write::refused;
    let name = ".al-0123456789abcdef.tmp";
    for (why, word) in [(Refused::Changed, "stale"), (Refused::Kept(name.into()), "kept")] {
        let told = matches!(why, Refused::Kept(_));
        let answer = transfer::not_saved(refused(why));
        assert_eq!(answer.status(), StatusCode::CONFLICT);
        let body = axum::body::to_bytes(answer.into_body(), 4096).await.unwrap();
        let said: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(said["error"]["reason"], word);
        assert_eq!(said["error"]["message"].as_str().unwrap().contains(name), told, "{said}");
    }
}

/// Whatever a file is called, its name stays in its two places of the header, and says no more than a name.
#[test]
fn a_download_s_name_stays_in_its_header() {
    let of = |name: &str| transfer::attachment(name).to_str().unwrap().to_string();
    assert_eq!(of("a b.zip"), "attachment; filename=\"a b.zip\"; filename*=UTF-8''a%20b.zip");
    assert_eq!(of("Отчёт.md"), "attachment; filename=\"_____.md\"; filename*=UTF-8''%D0%9E%D1%82%D1%87%D1%91%D1%82.md");
    for name in ["a\"; filename=\"b.exe", "a\\\"b", "a\r\nSet-Cookie: x=1", "a;b", "a%22b", "\u{202E}exe.txt", "a'b"] {
        let value = of(name);
        let (plain, exact) =
            value.strip_prefix("attachment; filename=\"").unwrap().split_once("\"; filename*=UTF-8''").unwrap();
        assert!(!plain.contains(['"', '\\', '%', ';', '\r', '\n']) && plain.is_ascii(), "{name:?}: {plain}");
        assert!(exact.bytes().all(|b| b.is_ascii_alphanumeric() || b"%-._~".contains(&b)), "{name:?}: {exact}");
    }
}
