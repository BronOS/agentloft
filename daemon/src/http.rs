//! The TCP front door (foundations §2, "Front door"; ADR 0020): the web client's static files, `POST /auth/redeem`
//! and the `/ws` upgrade, exactly the routes in `agentloft_protocol::routes::ROUTES`. Every request and upgrade
//! passes [`front_door`] first (Host allowlist, exact Origin on a POST and on a browser's upgrade, the canonical
//! origin for pages), and every response, refusals and redirects included, carries the security headers. No route
//! sets a cookie or a CORS header.

use std::borrow::Cow;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use agentloft_protocol::routes::{Auth, HttpMethod, ROUTES};
use agentloft_protocol::{RedeemKind, RedeemRequest, RedeemResponse};
use axum::body::Body;
use axum::extract::Request;
use axum::extract::ws::{self, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{MethodRouter, get, post, put};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use crate::access::Lookup;
use crate::auth::front_door::{self, Asked, Bucket, Decision, Doors, Kind, Place};
use crate::auth::pairing::device_name;
use crate::auth::{Links, Secret, Transport};
use crate::conns::Conn;
use crate::ports::{AccessStore, Clock};
use crate::server::{self, Connections, Daemon};

/// The socket's route.
const SOCKET_PATH: &str = "/ws";
/// The largest redeem body: `{"kind":"invite","secret":"<43 characters>"}` with room to spare.
pub const REDEEM_MAX_BYTES: usize = 1024;
/// One bucket for the redeems whose secret matched nothing: 10 at once, then 1 a second. A redeem that succeeds is
/// not charged, so a person's link is never refused for others' guesses until they guess; its 429 says nothing
/// about the secret.
const REDEEM_BURST: u32 = 10;
const REDEEM_PER_SECOND: u32 = 1;
/// How long a redeem's body may take to arrive; a client that withholds it is answered 408.
const REDEEM_BODY_WAIT: std::time::Duration = std::time::Duration::from_secs(2);
/// How many redeems may match and store at once (their bodies are read before); past that, a redeem waits its turn
/// for [`REDEEM_SLOT_WAIT`], then 503.
pub const MAX_REDEEMS_AT_ONCE: usize = 8;
/// How long a redeem waits for a slot. A slot is held only for the match and the store's write, never while a body
/// is awaited.
const REDEEM_SLOT_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// The web client's build, embedded at compile time; empty when `client/dist` did not exist.
#[derive(rust_embed::Embed)]
#[folder = "../client/dist"]
#[allow_missing = true]
struct Embedded;

/// The embedded client build's id, sent in every `welcome`: a sha256, hex, over the embedded files' paths and their
/// compile-time sha256, in path order; empty when no client is embedded. A page that sees it change on a later
/// welcome knows the daemon was updated under it.
pub fn client_build() -> &'static str {
    static BUILD: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BUILD.get_or_init(|| {
        let mut files: Vec<(String, [u8; 32])> = Embedded::iter()
            .filter_map(|path| Some((path.to_string(), Embedded::get(&path)?.metadata.sha256_hash())))
            .collect();
        files.sort();
        build_digest(&files)
    })
}

/// The digest of a build's files, `(path, sha256 of the file)` in path order; empty for no files.
fn build_digest(files: &[(String, [u8; 32])]) -> String {
    use sha2::{Digest, Sha256};
    if files.is_empty() {
        return String::new();
    }
    let mut h = Sha256::new();
    for (path, hash) in files {
        // The path's length first, so no two lists of paths run together into the same bytes.
        h.update((path.len() as u64).to_be_bytes());
        h.update(path.as_bytes());
        h.update(hash);
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod build_tests {
    use super::*;

    fn dist(files: &[(&str, &str)]) -> String {
        use sha2::{Digest, Sha256};
        let mut list: Vec<(String, [u8; 32])> =
            files.iter().map(|(p, body)| (p.to_string(), Sha256::digest(body.as_bytes()).into())).collect();
        list.sort();
        build_digest(&list)
    }

    #[test]
    fn two_builds_with_different_files_have_different_ids() {
        let a = dist(&[("index.html", "<html>a"), ("assets/index-1.js", "one")]);
        let b = dist(&[("index.html", "<html>a"), ("assets/index-2.js", "one")]);
        let c = dist(&[("index.html", "<html>b"), ("assets/index-1.js", "one")]);
        assert_eq!(a.len(), 64);
        assert!(a != b && a != c && b != c, "a renamed file or a changed byte is another build");
        assert_eq!(a, dist(&[("assets/index-1.js", "one"), ("index.html", "<html>a")]), "the same files: the same id");
        assert_eq!(dist(&[]), "", "no client build: empty");
    }

    #[test]
    fn the_embedded_build_has_an_id_exactly_when_files_are_embedded() {
        assert_eq!(client_build().is_empty(), Embedded::iter().next().is_none());
        assert_eq!(client_build(), client_build(), "computed once");
    }
}

/// Where the client's files come from.
#[derive(Debug, Clone)]
pub enum Files {
    /// The build embedded in the binary (the daemon's own).
    Embedded,
    /// A folder read at each request: `--client-dir`, debug builds only, and tests.
    Dir(PathBuf),
}

impl Files {
    /// The file at `path` (relative, `/`-separated). Only plain names: no `..`, no hidden names, no `%`, no `\`.
    fn get(&self, path: &str) -> Option<Cow<'static, [u8]>> {
        let plain = !path.is_empty()
            && path.split('/').all(|seg| !seg.is_empty() && !seg.starts_with('.') && !seg.contains(['\\', '%', '\0']));
        if !plain {
            return None;
        }
        match self {
            Files::Embedded => Embedded::get(path).map(|f| f.data),
            Files::Dir(dir) => {
                let file = dir.join(path);
                // Symlinks out of the folder are not followed.
                let meta = std::fs::symlink_metadata(&file).ok()?;
                if !meta.is_file() {
                    return None;
                }
                std::fs::read(file).ok().map(Cow::Owned)
            }
        }
    }
}

/// Shown when there is no client build, so a daemon built without Node still says what to do.
const HOW_TO_BUILD: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>agentloft</title>\
</head><body><h1>The web client was not built</h1><p>Run <code>pnpm -C client build</code>, then rebuild the daemon.\
</p></body></html>";

fn content_type(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    match ext {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        "txt" | "md" => "text/plain; charset=utf-8",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "wav" => "audio/wav",
        "pdf" => "application/pdf",
        "ts" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// What the front door needs besides the daemon.
pub struct Front {
    pub links: Arc<Links>,
    pub access: Arc<dyn AccessStore>,
    pub clock: Arc<dyn Clock>,
    pub files: Files,
    /// Failed redeems: a secret that matched nothing takes a token, and an empty bucket answers 429.
    redeem: Mutex<Bucket>,
    redeeming: Arc<tokio::sync::Semaphore>,
    /// The views' files under their tickets; `None` (every `/v/` request 404) until the hub is wired.
    pub views: Option<Arc<crate::plugins::page_files::PageFiles>>,
    /// The uploads (`POST /v/<ticket>/blob`) read at once, across every page.
    uploads: Arc<tokio::sync::Semaphore>,
    /// How long an upload's body has to arrive once it is admitted.
    body_deadline: std::time::Duration,
    /// The `/v/` reads sent at once, across every page and per ticket.
    reads: Arc<plugin::Reads>,
    /// The open files' bytes; `None` (every `/d/` and `/u/` request an empty 204) until they are wired.
    pub transfers: Option<Arc<crate::transfers::Transfers>>,
    /// The `/d/` reads sent at once, across every window and per connection.
    transfer_reads: plugin::Reads,
    /// The `/u/` texts taken in at once: each is held whole until it is written.
    saves: Arc<tokio::sync::Semaphore>,
    /// The same for files that plugins keep: a slow plugin holds up no other save.
    own_saves: Arc<tokio::sync::Semaphore>,
    /// The pictures taken in at once by `/u/`, held whole as well.
    added: Arc<tokio::sync::Semaphore>,
    /// The `/u/` pieces of uploads taken in at once, held whole as well.
    pieces: Arc<tokio::sync::Semaphore>,
    /// The plugins' pictures read at once.
    pictures: tokio::sync::Semaphore,
}

impl Front {
    pub fn new(links: Arc<Links>, access: Arc<dyn AccessStore>, clock: Arc<dyn Clock>, files: Files) -> Front {
        Front {
            links,
            access,
            clock,
            files,
            redeem: Mutex::new(Bucket::new(REDEEM_BURST, REDEEM_PER_SECOND)),
            redeeming: Arc::new(tokio::sync::Semaphore::new(MAX_REDEEMS_AT_ONCE)),
            views: None,
            uploads: Arc::new(tokio::sync::Semaphore::new(plugin::UPLOADS_AT_ONCE)),
            body_deadline: plugin::BODY_DEADLINE,
            reads: Arc::new(plugin::Reads::new()),
            transfers: None,
            transfer_reads: plugin::Reads::new(),
            saves: Arc::new(tokio::sync::Semaphore::new(transfer::SAVES_AT_ONCE)),
            own_saves: Arc::new(tokio::sync::Semaphore::new(transfer::SAVES_AT_ONCE)),
            added: Arc::new(tokio::sync::Semaphore::new(transfer::ADDED_AT_ONCE)),
            pieces: Arc::new(tokio::sync::Semaphore::new(transfer::PIECES_AT_ONCE)),
            pictures: tokio::sync::Semaphore::new(transfer::PICTURES_AT_ONCE),
        }
    }

    /// An upload's body gets `deadline` to arrive (tests shorten it).
    pub fn with_body_deadline(mut self, deadline: std::time::Duration) -> Front {
        self.body_deadline = deadline;
        self
    }

    /// Serves the views' files under their tickets.
    pub fn with_views(mut self, views: crate::plugins::page_files::PageFiles) -> Front {
        self.views = Some(Arc::new(views));
        self
    }

    /// Serves the open files' bytes for their tokens.
    pub fn with_transfers(mut self, transfers: Arc<crate::transfers::Transfers>) -> Front {
        self.transfers = Some(transfers);
        self
    }

    fn doors(&self) -> Doors {
        self.links.doors().expect("the front door runs only once the port is bound")
    }
}

/// Who a routed request is from: which of our origins it asked for, and where it is.
#[derive(Debug, Clone)]
struct Asker {
    origin: String,
    place: Place,
}

fn empty(status: StatusCode) -> Response {
    status.into_response()
}

/// The axum app: one handler per declared route, the front door around all of them, 404 for anything else.
pub fn app<S: Lookup + Connections + 'static>(daemon: Arc<Daemon<S>>, front: Arc<Front>) -> axum::Router {
    let mut app = axum::Router::new();
    for route in ROUTES {
        app = app.route(route.path, handler(route.method, route.auth, route.path, &daemon, &front));
    }
    app.fallback(|| async { empty(StatusCode::NOT_FOUND) }).layer(middleware::from_fn_with_state(front, front_door))
}

/// The handler of one declared route. A route added to the protocol without a handler here stops the daemon at
/// start, like a method without one.
fn handler<S: Lookup + Connections + 'static>(
    method: HttpMethod,
    auth: Auth,
    path: &'static str,
    daemon: &Arc<Daemon<S>>,
    front: &Arc<Front>,
) -> MethodRouter {
    let front = front.clone();
    match (method, auth, path) {
        (HttpMethod::Get, Auth::Static, "/boot.js" | "/assets/{*rest}" | "/theme/{*rest}") => {
            get(move |req: Request| async move { file(&front, req.uri().path()) })
        }
        (HttpMethod::Get, Auth::Static, "/sdk/{*rest}") => get(move |req: Request| async move { plugin::sdk(&req) }),
        (HttpMethod::Get, Auth::Static, front_door::PAGE_FRAME) => get(|| async { page_frame() }),
        (HttpMethod::Get, Auth::Static, _) => get(move || async move { page(&front) }),
        (HttpMethod::Get, Auth::Ticket, "/v/{ticket}/{*rest}") => {
            get(move |req: Request| async move { plugin::view_get(&front, req).await })
        }
        (HttpMethod::Post, Auth::Ticket, "/v/{ticket}/blob") => {
            post(move |req: Request| async move { plugin::blob_put(&front, req).await })
        }
        (HttpMethod::Get, Auth::Token, "/d/{token}") => {
            get(move |req: Request| async move { transfer::get(&front, req).await })
        }
        (HttpMethod::Put, Auth::Token, "/u/{token}") => {
            put(move |req: Request| async move { transfer::put(&front, req).await })
        }
        (HttpMethod::Post, Auth::Redeem, "/auth/redeem") => {
            post(move |axum::Extension(asker): axum::Extension<Asker>, headers: HeaderMap, body: Body| async move {
                redeem(&front, asker.place, &headers, body).await
            })
        }
        (HttpMethod::Get, Auth::Socket, "/ws") => {
            let daemon = daemon.clone();
            get(move |axum::Extension(asker): axum::Extension<Asker>, upgrade: WebSocketUpgrade| async move {
                socket(daemon, upgrade, Transport::Tcp(asker.place))
            })
        }
        _ => panic!("no HTTP handler for {} {path}", method.name()),
    }
}

/// Every app route serves the one page; the client reads its route (and a link's fragment) itself.
fn page(front: &Front) -> Response {
    match front.files.get("index.html") {
        Some(html) => ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html.into_owned()).into_response(),
        None => ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], HOW_TO_BUILD).into_response(),
    }
}

/// The page the client frames a page of the Browser in: empty, the client adds the frame.
fn page_frame() -> Response {
    const HTML: &str = "<!doctype html><title>Page</title><body></body>";
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], HTML).into_response()
}

fn file(front: &Front, path: &str) -> Response {
    let rel = path.trim_start_matches('/');
    match front.files.get(rel) {
        Some(bytes) => ([(header::CONTENT_TYPE, content_type(rel))], bytes.into_owned()).into_response(),
        None => empty(StatusCode::NOT_FOUND),
    }
}

/// `application/json`, with or without parameters.
fn is_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|t| t.trim().eq_ignore_ascii_case("application/json"))
}

/// `POST /auth/redeem`: a one-time secret for a credential. Every failure is a bare status; an unknown, used,
/// expired or revoked secret is one 404.
async fn redeem(front: &Front, place: Place, headers: &HeaderMap, body: Body) -> Response {
    if !is_json(headers) {
        return empty(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    let declared = headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
    if declared.is_some_and(|n: usize| n > REDEEM_MAX_BYTES) {
        return empty(StatusCode::PAYLOAD_TOO_LARGE);
    }
    // The body first, under its own wait and without a slot: a client that withholds it holds nothing others need,
    // and charges no failure.
    let bytes = match tokio::time::timeout(REDEEM_BODY_WAIT, axum::body::to_bytes(body, REDEEM_MAX_BYTES)).await {
        Err(_) => return empty(StatusCode::REQUEST_TIMEOUT),
        Ok(Err(_)) => return empty(StatusCode::PAYLOAD_TOO_LARGE),
        Ok(Ok(bytes)) => bytes,
    };
    // Then a few at once for the match and the store's write, each over in moments. A redeem waits its turn (the
    // semaphore is first come, first served) rather than being turned away.
    let Ok(Ok(_slot)) = tokio::time::timeout(REDEEM_SLOT_WAIT, front.redeeming.clone().acquire_owned()).await else {
        crate::audit::front_door_refused("redeem", "busy");
        return empty(StatusCode::SERVICE_UNAVAILABLE);
    };
    let Ok(request) = serde_json::from_slice::<RedeemRequest>(&bytes) else {
        return empty(StatusCode::BAD_REQUEST);
    };
    // The secret is matched first: one that matches always redeems, however many misses came before it. Only a
    // miss is charged, and while too many have missed, a miss is answered 429 instead of 404.
    let Ok(credential) = Secret::mint() else {
        return empty(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let now = front.clock.now();
    let redeemed = match request.kind {
        RedeemKind::Pair => match front.links.pairings.redeem(&request.secret, now.0) {
            Some(made) => {
                let ua = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok());
                let name = device_name(ua);
                // A browser on this computer that opened `aloft open`'s link is no news to the person who ran it.
                let announced = made.client || place == Place::Elsewhere;
                match front.access.add_device(&name, credential.hash(), false, announced) {
                    Ok(device) => {
                        crate::audit::widened(&made.by, &device.id);
                        true
                    }
                    Err(e) => {
                        eprintln!("redeem: the device could not be stored: {e:?}");
                        return empty(StatusCode::INTERNAL_SERVER_ERROR);
                    }
                }
            }
            None => false,
        },
        RedeemKind::Invite => {
            // A read-only look first: a miss never waits on the store's write lock, or holds it from others.
            let hash = crate::auth::hash(&request.secret);
            if !front.access.invite_open(&hash, now) {
                return missed(front);
            }
            match front.access.redeem_invite(&hash, now, credential.hash()) {
                Ok(guest) => {
                    crate::audit::redeemed(&guest.id, &guest.name);
                    true
                }
                Err(_) => false,
            }
        }
    };
    if !redeemed {
        return missed(front);
    }
    let body = serde_json::to_vec(&RedeemResponse { credential: credential.text().to_string() })
        .expect("the response always serialises");
    ([(header::CONTENT_TYPE, "application/json")], body).into_response()
}

/// A redeem whose secret matched nothing: charged to the bucket, and 404, or 429 while the bucket is empty.
fn missed(front: &Front) -> Response {
    let mut bucket = front.redeem.lock().expect("redeem bucket");
    let now = tokio::time::Instant::now();
    if !bucket.has_room(now) {
        crate::audit::front_door_refused("redeem", "rate");
        return empty(StatusCode::TOO_MANY_REQUESTS);
    }
    let _ = bucket.take(now);
    crate::audit::front_door_refused("redeem", "unknown secret");
    empty(StatusCode::NOT_FOUND)
}

/// `GET /ws`: only so many connections wait for their hello ([`server::Daemon::before_hello`]); past that, 503.
fn socket<S: Lookup + Connections + 'static>(
    daemon: Arc<Daemon<S>>,
    upgrade: WebSocketUpgrade,
    transport: Transport,
) -> Response {
    let Some(waiting) = daemon.before_hello(transport) else {
        return empty(StatusCode::SERVICE_UNAVAILABLE);
    };
    upgrade.max_message_size(server::MAX_CLIENT_MESSAGE).max_frame_size(server::MAX_CLIENT_MESSAGE).on_upgrade(
        move |ws: WebSocket| async move {
            let (tx, rx) = ws.split();
            let tx = tx.with(|m: Message| std::future::ready(Ok::<_, axum::Error>(to_axum(m))));
            let rx = rx.map(|m| m.map(from_axum));
            if let Err(e) = server::connection(tx, rx, transport, &daemon, waiting).await {
                eprintln!("connection ended: {e}");
            }
        },
    )
}

fn to_axum(m: Message) -> ws::Message {
    match m {
        Message::Text(t) => ws::Message::Text(t.as_str().into()),
        Message::Binary(b) => ws::Message::Binary(b),
        Message::Ping(b) => ws::Message::Ping(b),
        Message::Pong(b) => ws::Message::Pong(b),
        Message::Close(c) => {
            ws::Message::Close(c.map(|c| ws::CloseFrame { code: u16::from(c.code), reason: c.reason.as_str().into() }))
        }
        // The daemon never sends raw frames.
        Message::Frame(_) => ws::Message::Close(None),
    }
}

fn from_axum(m: ws::Message) -> Message {
    match m {
        ws::Message::Text(t) => Message::text(t.as_str()),
        ws::Message::Binary(b) => Message::Binary(b),
        ws::Message::Ping(b) => Message::Ping(b),
        ws::Message::Pong(b) => Message::Pong(b),
        ws::Message::Close(c) => {
            Message::Close(c.map(|c| CloseFrame { code: CloseCode::from(c.code), reason: c.reason.as_str().into() }))
        }
    }
}

/// The front door: every request passes here first, and every response leaves through here.
async fn front_door(
    axum::extract::State(front): axum::extract::State<Arc<Front>>,
    axum::Extension(conn): axum::Extension<Conn>,
    mut req: Request,
    next: Next,
) -> Response {
    let headers = req.headers();
    // Two Hosts or two Origins: which one a check reads would decide what passes. Refused, whatever the route.
    let duplicate = [header::HOST, header::ORIGIN].into_iter().any(|h| headers.get_all(h).iter().nth(1).is_some());
    let text = |name: header::HeaderName| headers.get(name).and_then(|v| v.to_str().ok());
    let path = req.uri().path().to_string();
    // The socket's route is an upgrade whatever its headers say; any other GET is a page, so an alias Host is sent
    // to the canonical one even when the request asks to upgrade.
    let kind = match *req.method() {
        Method::GET | Method::HEAD if path == SOCKET_PATH => Kind::Upgrade,
        // A view's files and a page's blob upload: the ticket is the capability.
        Method::GET | Method::HEAD | Method::POST if path.starts_with("/v/") => Kind::Ticket,
        // A file's bytes: the token is the capability.
        Method::GET | Method::HEAD if path.starts_with("/d/") => Kind::Token,
        Method::GET | Method::HEAD => Kind::Static,
        // A POST, a PUT (`/u/`), and any other method (which no route takes) must prove our Origin.
        _ => Kind::Post,
    };
    let doors = front.doors();
    let decision = front_door::decide(
        &Asked {
            kind,
            host: text(header::HOST),
            origin: text(header::ORIGIN),
            forwarded: headers.keys().any(|name| front_door::is_forwarding(name.as_str())),
            path_and_query: req.uri().path_and_query().map_or("/", |p| p.as_str()),
            arrived: conn.arrived,
        },
        &doors,
    );
    // A test of the public URL is told how it arrived; then it is served as any request.
    if path == SOCKET_PATH
        && let Some(mark) = req.uri().query().and_then(crate::network::test::mark)
    {
        let upgrades = headers.get(header::UPGRADE).is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"));
        let host = text(header::HOST).unwrap_or_default().to_string();
        front.links.marks.arrived(mark, crate::network::test::Arrived { host, upgrades, passed: decision.passed() });
    }
    // The origin a view's policy names: the one that asked.
    let mut ours = front_door::canonical_origin(doors.port);
    let mut response = match decision {
        _ if duplicate => {
            crate::audit::front_door_refused("any", "duplicate header");
            empty(StatusCode::BAD_REQUEST)
        }
        Decision::Pass { place: Place::Elsewhere, .. } if !conn.elsewhere() => {
            crate::audit::front_door_refused("connection", "too many from elsewhere");
            let mut busy = empty(StatusCode::SERVICE_UNAVAILABLE);
            busy.headers_mut().insert(header::CONNECTION, HeaderValue::from_static("close"));
            busy
        }
        Decision::Pass { origin, place } => {
            ours.clone_from(&origin);
            req.extensions_mut().insert(Asker { origin, place });
            next.run(req).await
        }
        Decision::Redirect(location) => match HeaderValue::try_from(location) {
            Ok(location) => (StatusCode::PERMANENT_REDIRECT, [(header::LOCATION, location)]).into_response(),
            Err(_) => empty(StatusCode::BAD_REQUEST),
        },
        Decision::Refuse(why) => {
            let kind = match kind {
                Kind::Static => "static",
                Kind::Post => "post",
                Kind::Upgrade => "upgrade",
                Kind::Ticket => "ticket",
                Kind::Token => "token",
            };
            crate::audit::front_door_refused(kind, why.word());
            empty(StatusCode::FORBIDDEN)
        }
    };
    let out = response.headers_mut();
    match front_door::class(&path) {
        front_door::Class::App => {
            for (name, value) in front_door::security_headers(sees_a_secret(&path)) {
                out.insert(name, HeaderValue::from_static(value));
            }
        }
        front_door::Class::Bytes => {
            for (name, value) in front_door::token_headers() {
                out.insert(name, HeaderValue::from_static(value));
            }
        }
        front_door::Class::PageFrame => {
            for (name, value) in front_door::page_frame_headers() {
                out.insert(name, HeaderValue::from_static(value));
            }
        }
        class @ (front_door::Class::Shared | front_door::Class::View) => {
            for (name, value) in front_door::shared_headers(class) {
                out.insert(name, HeaderValue::from_static(value));
            }
            // A served page has its own CSP (its folder and blobs); anything else loads nothing.
            if !out.contains_key(header::CONTENT_SECURITY_POLICY) {
                let csp = front_door::view_csp(&ours, None);
                out.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_str(&csp).expect("an origin of ours"));
            }
        }
    }
    out.entry(header::CACHE_CONTROL).or_insert(HeaderValue::from_static(cache_control(&path)));
    response
}

/// The pages a link's secret lands on, and the redeem route: never stored by a cache.
fn sees_a_secret(path: &str) -> bool {
    path == "/open" || path == "/join" || path.starts_with("/auth/")
}

/// Hashed asset names never change; the boot script, the themes and the page keep stable names, so they are
/// revalidated every time.
fn cache_control(path: &str) -> &'static str {
    if path.starts_with("/assets/") { "public, max-age=31536000, immutable" } else { "no-cache" }
}

mod plugin;
mod transfer;

#[cfg(test)]
mod tests;
