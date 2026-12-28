//! The two plugin route classes (design §8 "The iframe", §13): `/sdk/…`, the SDK's released files, and `/v/<ticket>/…`,
//! a view's page files and blobs. Their headers (a sandboxing CSP, readable cross-origin) are the front door's; the
//! page CSP, which names the page's own folder and blobs, is set here.

use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

use super::{Front, content_type, empty};
use crate::auth::front_door;
use crate::plugins::blobs::BLOB_MAX;
use crate::plugins::page_files::{Got, PutRefused};
use crate::plugins::sdk_files;

/// `GET /sdk/<version or major>/<path>`.
pub(super) fn sdk(req: &Request) -> Response {
    let rest = req.uri().path().strip_prefix("/sdk/").unwrap_or_default();
    let Some(file) = sdk_files::get(rest) else { return empty(StatusCode::NOT_FOUND) };
    let cache = if file.alias { "no-cache" } else { "public, max-age=31536000, immutable" };
    let etag = HeaderValue::from_str(&file.etag).expect("an etag is hex and a version");
    let seen = req.headers().get_all(header::IF_NONE_MATCH).iter().any(|v| v.as_bytes() == file.etag.as_bytes());
    if seen {
        return (
            StatusCode::NOT_MODIFIED,
            [(header::ETAG, etag), (header::CACHE_CONTROL, HeaderValue::from_static(cache))],
        )
            .into_response();
    }
    let kind = HeaderValue::from_static(content_type(rest));
    let headers =
        [(header::CONTENT_TYPE, kind), (header::ETAG, etag), (header::CACHE_CONTROL, HeaderValue::from_static(cache))];
    (headers, Body::from(file.bytes.into_owned())).into_response()
}

/// `/v/<ticket>/<rest>` split; `None` for anything else.
fn ticket_of(path: &str) -> Option<(String, String)> {
    let (ticket, rest) = path.strip_prefix("/v/")?.split_once('/')?;
    Some((ticket.to_string(), rest.to_string()))
}

/// `GET /v/<ticket>/…`: a page file, or one of the plugin's blobs. Anything that is not there for this ticket now
/// is 404, the same way.
pub(super) async fn view_get(front: &Front, req: Request) -> Response {
    let (Some(files), Some((ticket, rest))) = (front.views.clone(), ticket_of(req.uri().path())) else {
        return empty(StatusCode::NOT_FOUND);
    };
    let Some(origin) = req.extensions().get::<super::Asker>().map(|a| a.origin.clone()) else {
        return empty(StatusCode::NOT_FOUND);
    };
    // A slot per read, across every page and within its ticket's share, held until its body is sent (V1, P1).
    let slot = match front.reads.take(&ticket, files.guest(&ticket)) {
        Ok(slot) => slot,
        Err(busy) => return busy,
    };
    let got = tokio::task::spawn_blocking(move || files.get(&ticket, &rest)).await.ok().flatten();
    match got {
        Some(Got::Page { file, path, paths }) => {
            let csp = front_door::view_csp(&origin, Some(&paths));
            let csp = HeaderValue::from_str(&csp).expect("a CSP of our origin, hex and plugin words");
            let kind = HeaderValue::from_static(content_type(&path));
            let Ok(size) = file.metadata().map(|m| m.len()) else { return empty(StatusCode::NOT_FOUND) };
            let headers = [
                (header::CONTENT_TYPE, kind),
                (header::CONTENT_SECURITY_POLICY, csp),
                (header::CONTENT_LENGTH, HeaderValue::from(size)),
            ];
            (headers, streamed(file, size, slot, std::future::pending())).into_response()
        }
        Some(Got::Blob { file, size, kind }) => match HeaderValue::from_str(&kind) {
            Ok(kind) => {
                let length = HeaderValue::from(size);
                (
                    [(header::CONTENT_TYPE, kind), (header::CONTENT_LENGTH, length)],
                    streamed(file, size, slot, std::future::pending()),
                )
                    .into_response()
            }
            Err(_) => empty(StatusCode::NOT_FOUND),
        },
        None => empty(StatusCode::NOT_FOUND),
    }
}

/// The `/v/` reads (page files and blobs) sent at once, across every page: past it one is told to wait.
pub(super) const READS_AT_ONCE: usize = 32;
/// A ticket's share of them (P1): slow reads on one ticket, a guest's say, never starve every other page.
pub(super) const READS_PER_TICKET: usize = 8;
/// The guests' tickets' share of them all together (r3-2): a guest that sees many plugins, a ticket each, never takes
/// the owner's pages' reads.
pub(super) const GUEST_READS: usize = 8;
/// A read's time to be sent: this, and more for a bigger file (`READ_MIN_RATE`).
const READ_BASE: std::time::Duration = std::time::Duration::from_secs(30);
/// The slowest a read may go, in bytes a second, before it gives its slot back.
const READ_MIN_RATE: u64 = 64 * 1024;

/// How long a read of `size` bytes may hold its slot.
fn read_deadline(size: u64) -> std::time::Duration {
    READ_BASE + std::time::Duration::from_secs(size / READ_MIN_RATE)
}

/// The `/v/` reads' slots: the cap across every page, the guests' pool in it, and each ticket's share.
pub(super) struct Reads {
    all: std::sync::Arc<tokio::sync::Semaphore>,
    guests: std::sync::Arc<tokio::sync::Semaphore>,
    by_ticket: std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Semaphore>>>,
}

/// One read's slot: in the cap, in the guests' pool for a guest's ticket, and in its ticket's share. Given back when
/// dropped.
pub(super) struct ReadSlot {
    _all: tokio::sync::OwnedSemaphorePermit,
    _guests: Option<tokio::sync::OwnedSemaphorePermit>,
    _mine: tokio::sync::OwnedSemaphorePermit,
}

impl Reads {
    pub(super) fn new() -> Reads {
        Reads {
            all: std::sync::Arc::new(tokio::sync::Semaphore::new(READS_AT_ONCE)),
            guests: std::sync::Arc::new(tokio::sync::Semaphore::new(GUEST_READS)),
            by_ticket: Default::default(),
        }
    }

    /// A slot for one read on `ticket` (a guest's, or one nobody holds, when `guest`), or the answer that there is
    /// none free now.
    pub(super) fn take(&self, ticket: &str, guest: bool) -> Result<ReadSlot, Response> {
        let busy = || {
            let mut busy =
                agentloft_protocol::WireError::new(agentloft_protocol::ErrorCode::Limited, "too many reads at once");
            busy.retry_ms = Some(1000);
            refused(busy)
        };
        let mine = {
            let mut by_ticket = self.by_ticket.lock().expect("reads lock");
            // Shares no read holds are forgotten: the map holds the tickets reading now.
            by_ticket.retain(|_, s| s.available_permits() < READS_PER_TICKET);
            let share = by_ticket
                .entry(ticket.to_string())
                .or_insert_with(|| std::sync::Arc::new(tokio::sync::Semaphore::new(READS_PER_TICKET)));
            share.clone().try_acquire_owned().map_err(|_| busy())?
        };
        let guests = match guest {
            true => Some(self.guests.clone().try_acquire_owned().map_err(|_| busy())?),
            false => None,
        };
        let all = self.all.clone().try_acquire_owned().map_err(|_| busy())?;
        Ok(ReadSlot { _all: all, _guests: guests, _mine: mine })
    }

    #[cfg(test)]
    fn free(&self) -> usize {
        self.all.available_permits()
    }
}

/// A file's bytes as a body, read a chunk at a time as it is sent (V1, S15): a page file or a blob is never held
/// whole, and what was added to the file since is not sent. `slot` is held until the body ends or is dropped, or until
/// the read's deadline (P1): a client too slow to take it gives the slot back then, even while it reads nothing, and
/// the body ends there. The slot goes back as early once `gone` is over: who asked is no longer there.
pub(super) fn streamed(
    file: std::fs::File,
    size: u64,
    slot: ReadSlot,
    gone: impl Future<Output = ()> + Send + 'static,
) -> Body {
    let deadline = tokio::time::Instant::now() + read_deadline(size);
    let held = std::sync::Arc::new(std::sync::Mutex::new(Some(slot)));
    let (done, ended) = tokio::sync::oneshot::channel::<()>();
    let timer = held.clone();
    tokio::spawn(async move {
        tokio::select! {
            () = tokio::time::sleep_until(deadline) => {}
            _ = ended => {}
            () = gone => {}
        }
        timer.lock().expect("read slot").take();
    });
    let file = tokio::io::AsyncReadExt::take(tokio::fs::File::from_std(file), size);
    let state = Some((file, held, done));
    let chunks = futures_util::stream::unfold(state, move |state| async move {
        let (mut f, held, done) = state?;
        if tokio::time::Instant::now() >= deadline {
            held.lock().expect("read slot").take();
            return Some((Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "the read took too long")), None));
        }
        let mut buf = vec![0u8; 64 * 1024];
        match tokio::io::AsyncReadExt::read(&mut f, &mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(buf)), Some((f, held, done))))
            }
            Err(e) => Some((Err(e), None)),
        }
    });
    Body::from_stream(chunks)
}

/// An upload's body as a blocking reader over the chunks the route forwards: an error once the body was cut or
/// its deadline passed, the end when the body ended.
struct Arriving {
    rx: tokio::sync::mpsc::Receiver<Result<axum::body::Bytes, ()>>,
    held: axum::body::Bytes,
}

impl std::io::Read for Arriving {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.held.is_empty() {
            match self.rx.blocking_recv() {
                Some(Ok(chunk)) => self.held = chunk,
                Some(Err(())) => {
                    return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "the body did not arrive"));
                }
                None => return Ok(0),
            }
        }
        let n = buf.len().min(self.held.len());
        buf[..n].copy_from_slice(&self.held.split_to(n));
        Ok(n)
    }
}

/// The value of `name` in a query, percent-decoded; `None` when absent or not UTF-8.
fn query_value(query: &str, name: &str) -> Option<String> {
    let raw = query.split('&').find_map(|pair| pair.strip_prefix(name)?.strip_prefix('='))?;
    let mut out = Vec::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn refused(error: agentloft_protocol::WireError) -> Response {
    use agentloft_protocol::ErrorCode as C;
    let status = match error.code {
        C::BadParams => StatusCode::BAD_REQUEST,
        C::Refused => StatusCode::FORBIDDEN,
        C::Limited => StatusCode::TOO_MANY_REQUESTS,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, axum::Json(serde_json::json!({ "error": error }))).into_response()
}

/// Uploads read at once, across every page.
pub(super) const UPLOADS_AT_ONCE: usize = 4;
/// How long an admitted upload's body has to arrive: a slow one would hold its slot.
pub(super) const BODY_DEADLINE: std::time::Duration = std::time::Duration::from_secs(60);

/// Whether an upload may be read now, before a byte of its body is: a declared length within the cap, and a free
/// slot among the uploads read at once (held while it is read). Answers the slot and the length.
fn admit(
    uploads: &std::sync::Arc<tokio::sync::Semaphore>,
    headers: &axum::http::HeaderMap,
) -> Result<(tokio::sync::OwnedSemaphorePermit, usize), Response> {
    use agentloft_protocol::{ErrorCode, WireError};
    let length = headers.get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
    let Some(length) = length else { return Err(empty(StatusCode::LENGTH_REQUIRED)) };
    if length > BLOB_MAX {
        return Err(refused(WireError::new(ErrorCode::Refused, "above 64 MiB").because("tooBig")));
    }
    let slot = uploads.clone().try_acquire_owned().map_err(|_| {
        let mut busy = WireError::new(ErrorCode::Limited, "too many uploads at once");
        busy.retry_ms = Some(1000);
        refused(busy)
    })?;
    Ok((slot, usize::try_from(length).unwrap_or(usize::MAX)))
}

/// `POST /v/<ticket>/blob?type=<type/subtype>`: the body's bytes, kept for the ticket's plugin; answers the
/// `BlobRef`. A plain POST with no headers of its own, so an opaque page sends it without asking first.
pub(super) async fn blob_put(front: &Front, req: Request) -> Response {
    let (Some(files), Some((ticket, rest))) = (front.views.clone(), ticket_of(req.uri().path())) else {
        return empty(StatusCode::NOT_FOUND);
    };
    if rest != "blob" {
        return empty(StatusCode::NOT_FOUND);
    }
    // Judged before a byte of the body is read: any page the person visits may post here (no preflight, by design).
    match files.may_put(&ticket) {
        Ok(()) => {}
        Err(PutRefused::Unknown) => return empty(StatusCode::NOT_FOUND),
        Err(PutRefused::Refused(e)) => return refused(e),
    }
    let (slot, length) = match admit(&front.uploads, req.headers()) {
        Ok(admitted) => admitted,
        Err(answer) => return answer,
    };
    let kind = req.uri().query().and_then(|q| query_value(q, "type")).unwrap_or_default();
    // Streamed into the blob as it comes (the connection frames the body by its declared length), a few chunks in
    // flight at most; a body that does not arrive by the deadline ends the upload, and nothing is kept.
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<axum::body::Bytes, ()>>(4);
    let size = length as u64;
    let put = tokio::task::spawn_blocking(move || {
        let mut src = Arriving { rx, held: axum::body::Bytes::new() };
        files.put_from(&ticket, &kind, size, &mut src)
    });
    let mut body = req.into_body().into_data_stream();
    let fed = tokio::time::timeout(front.body_deadline, async {
        while let Some(chunk) = futures_util::StreamExt::next(&mut body).await {
            let cut = chunk.is_err();
            if tx.send(chunk.map_err(|_| ())).await.is_err() || cut {
                return;
            }
        }
    })
    .await;
    if fed.is_err() {
        // The writer stops at this mark, whatever it read so far.
        let _ = tx.try_send(Err(()));
        drop(tx);
        let _ = put.await;
        return empty(StatusCode::REQUEST_TIMEOUT);
    }
    drop(tx);
    let put = put.await;
    // The slot covers the upload until it is kept.
    drop(slot);
    match put {
        Ok(Ok(blob)) => axum::Json(blob).into_response(),
        Ok(Err(PutRefused::Unknown)) => empty(StatusCode::NOT_FOUND),
        Ok(Err(PutRefused::Refused(e))) => refused(e),
        Err(_) => empty(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::tests::{Raw, get, send, start_views};
    use crate::plugins::page_files::tests::{guest, owner, pid, world};

    /// A page is served with its own CSP and the view header set; the page's blob is read back.
    #[tokio::test]
    async fn view_routes_have_their_own_headers() {
        let w = world();
        let t = w.tickets.mint(&owner(), &pid("a"));
        let p = parts(w);
        let live = start_views(p.files).await;
        let o = format!("http://localhost:{}", live.port);
        let raw = send(live.addr, &get(&live, &format!("/v/{t}/a@1.0.0/views/v/index.html")), b"").await;
        assert_eq!((raw.status, raw.body.as_slice()), (200, &b"<p>a</p>"[..]));
        let paths = front_door::PagePaths { package: format!("/v/{t}/a@1.0.0/"), blobs: format!("/v/{t}/blob") };
        assert_eq!(raw.header("content-security-policy"), Some(front_door::view_csp(&o, Some(&paths)).as_str()));
        assert_eq!(raw.header("content-type"), Some("text/html; charset=utf-8"));
        assert_eq!(raw.header("cache-control"), Some("no-store"));
        assert_eq!(raw.header("cross-origin-resource-policy"), Some("cross-origin"));
        assert_eq!(raw.header("access-control-allow-origin"), Some("*"));
        assert_eq!(raw.header("x-frame-options"), None);
        assert_eq!(raw.header("location"), None);
        drop(p.grants);
    }

    struct PageFilesParts {
        files: crate::plugins::page_files::PageFiles,
        grants:
            std::sync::Arc<std::sync::Mutex<std::collections::HashMap<crate::access::Identity, crate::access::Grant>>>,
        _root: tempfile::TempDir,
    }

    fn parts(w: crate::plugins::page_files::tests::World) -> PageFilesParts {
        PageFilesParts { files: w.files, grants: w.grants, _root: w.root }
    }

    fn post(live: &crate::http::tests::Live, path: &str, origin: &str, host: &str) -> String {
        format!("POST {path} HTTP/1.1\r\nHost: {host}:{}\r\nOrigin: {origin}", live.port)
    }

    /// A sandboxed page's POST: Origin `null`, no Content-Type of its own, the type in the query.
    #[tokio::test]
    async fn a_blob_post_from_an_opaque_frame_is_accepted() {
        let w = world();
        let t = w.tickets.mint(&owner(), &pid("a"));
        let p = parts(w);
        let live = start_views(p.files).await;
        let path = format!("/v/{t}/blob?type=image%2Fpng");
        let raw = send(live.addr, &post(&live, &path, "null", "localhost"), b"png bytes").await;
        assert_eq!(raw.status, 200, "{}", String::from_utf8_lossy(&raw.body));
        let blob: agentloft_protocol::BlobRef = serde_json::from_slice(&raw.body).unwrap();
        assert_eq!((blob.size, blob.kind.as_str()), (9, "image/png"));
        let read = send(live.addr, &get(&live, &format!("/v/{t}/blob/{}", blob.id)), b"").await;
        assert_eq!((read.status, read.body.as_slice()), (200, &b"png bytes"[..]));
        assert_eq!(read.header("content-type"), Some("image/png"));
        assert_eq!(send(live.addr, &post(&live, &path, "null", "127.0.0.1"), b"x").await.status, 403, "alias host");
        let bad = send(live.addr, &post(&live, &format!("/v/{t}/blob?type=png"), "null", "localhost"), b"x").await;
        assert_eq!(bad.status, 400);
        let error: serde_json::Value = serde_json::from_slice(&bad.body).unwrap();
        assert_eq!(error["error"]["code"], "badParams", "{error}");
        drop(p.grants);
    }

    #[tokio::test]
    async fn a_guest_ticket_cannot_post() {
        let w = world();
        let g = w.tickets.mint(&guest(), &pid("a"));
        let p = parts(w);
        let live = start_views(p.files).await;
        let raw =
            send(live.addr, &post(&live, &format!("/v/{g}/blob?type=text%2Fplain"), "null", "localhost"), b"x").await;
        assert_eq!(raw.status, 403);
        let error: serde_json::Value = serde_json::from_slice(&raw.body).unwrap();
        assert_eq!(error["error"]["code"], "refused", "{error}");
        let page = send(live.addr, &get(&live, &format!("/v/{g}/a@1.0.0/views/v/index.html")), b"").await;
        assert_eq!(page.status, 200, "a guest's page reads");
    }

    /// A ticket that died answers exactly what one that never was does.
    #[tokio::test]
    async fn a_dead_ticket_looks_like_an_unknown_one() {
        let w = world();
        let t = w.tickets.mint(&owner(), &pid("a"));
        let p = parts(w);
        let live = start_views(p.files).await;
        let at = |ticket: &str| get(&live, &format!("/v/{ticket}/a@1.0.0/views/v/index.html"));
        assert_eq!(send(live.addr, &at(&t), b"").await.status, 200);
        p.grants.lock().unwrap().remove(&owner());
        let dead: Raw = send(live.addr, &at(&t), b"").await;
        let unknown = send(live.addr, &at(&"0".repeat(32)), b"").await;
        assert_eq!(dead.status, 404);
        assert_eq!(dead.bytes, unknown.bytes);
        let post_dead =
            send(live.addr, &post(&live, &format!("/v/{t}/blob?type=a%2Fb"), "null", "localhost"), b"x").await;
        assert_eq!((post_dead.status, post_dead.body.len()), (404, 0));
    }

    /// An upload is judged before a byte of its body is read: an unknown ticket, a guest's, a declared length over
    /// the cap and no declared length at all are answered at once, with the body still on its way.
    #[tokio::test]
    async fn an_upload_is_judged_before_its_body_is_read() {
        let w = world();
        let t = w.tickets.mint(&owner(), &pid("a"));
        let g = w.tickets.mint(&guest(), &pid("a"));
        let p = parts(w);
        let live = start_views(p.files).await;
        let declared = |ticket: &str, length: u64| {
            format!(
                "{}\r\nContent-Length: {length}",
                post(&live, &format!("/v/{ticket}/blob?type=a%2Fb"), "null", "localhost")
            )
        };
        // Ten bytes of a declared mebibyte: a server reading first would wait for the rest.
        let unknown = send(live.addr, &declared(&"0".repeat(32), 1 << 20), &[b'x'; 10]).await;
        assert_eq!((unknown.status, unknown.body.len()), (404, 0));
        assert_eq!(send(live.addr, &declared(&g, 1 << 20), &[b'x'; 10]).await.status, 403, "a guest's");
        let big = send(live.addr, &declared(&t, BLOB_MAX + 1), &[b'x'; 10]).await;
        let error: serde_json::Value = serde_json::from_slice(&big.body).unwrap();
        assert_eq!((big.status, error["error"]["reason"].as_str()), (403, Some("tooBig")));
        let chunked = format!(
            "{}\r\nTransfer-Encoding: chunked",
            post(&live, &format!("/v/{t}/blob?type=a%2Fb"), "null", "localhost")
        );
        assert_eq!(send(live.addr, &chunked, b"a\r\n0123456789\r\n").await.status, 411, "no declared length");
        drop(p.grants);
    }

    /// S15: a body that does not arrive in time ends the upload: its slot frees, and nothing is kept.
    #[tokio::test]
    async fn a_slow_upload_ends_at_its_deadline() {
        let w = world();
        let t = w.tickets.mint(&owner(), &pid("a"));
        let p = parts(w);
        let live = crate::http::tests::start_views_within(p.files, std::time::Duration::from_millis(300)).await;
        let path = format!("/v/{t}/blob?type=a%2Fb");
        let slow = format!("{}\r\nContent-Length: 1000", post(&live, &path, "null", "localhost"));
        let started = std::time::Instant::now();
        let answer = send(live.addr, &slow, &[b'x'; 10]).await;
        assert_eq!(answer.status, 408, "ended at its deadline");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        let whole = send(live.addr, &post(&live, &path, "null", "localhost"), b"hello").await;
        assert_eq!(whole.status, 200, "a whole one is kept: {:?}", String::from_utf8_lossy(&whole.body));
        drop(p.grants);
    }

    /// V1: `/v/` reads at once are capped across every page, and a read's slot lasts as long as its streamed body,
    /// not only until the handler returns.
    #[tokio::test]
    async fn reads_at_once_are_capped_for_as_long_as_their_bodies() {
        let reads = Reads::new();
        let tickets: Vec<String> = (0..READS_AT_ONCE).map(|i| format!("t{i}")).collect();
        let held: Vec<_> = tickets[1..].iter().map(|t| reads.take(t, false).ok().unwrap()).collect();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.bin");
        let bytes: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(&path, &bytes).unwrap();
        let slot = reads.take(&tickets[0], false).ok().unwrap();
        let Err(busy) = reads.take("another", false) else { panic!("over the cap") };
        assert_eq!(busy.status(), StatusCode::TOO_MANY_REQUESTS);
        drop(held);
        let body = streamed(std::fs::File::open(&path).unwrap(), bytes.len() as u64, slot, std::future::pending());
        assert_eq!(reads.free(), READS_AT_ONCE - 1, "held while the body is unread");
        let read = axum::body::to_bytes(body, usize::MAX).await.unwrap();
        assert_eq!(read.as_ref(), bytes.as_slice(), "the whole file, chunk by chunk");
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        assert_eq!(reads.free(), READS_AT_ONCE, "freed with the body");
    }

    /// P1: one ticket (a guest's, say) holds at most its share of the reads, so slow reads on it never starve every
    /// other page.
    #[test]
    fn one_ticket_holds_only_its_share_of_the_reads() {
        let reads = Reads::new();
        let mine: Vec<_> = (0..READS_PER_TICKET).map(|_| reads.take("slow", false).ok().unwrap()).collect();
        let Err(busy) = reads.take("slow", false) else { panic!("past its share") };
        assert_eq!(busy.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(reads.take("other", false).is_ok(), "another page still reads");
        drop(mine);
        assert!(reads.take("slow", false).is_ok(), "its share frees with its reads");
    }

    /// r3-2: guests' tickets together hold at most `GUEST_READS`: a guest that sees many plugins (a ticket each) never
    /// takes the owner's reads.
    #[test]
    fn guests_together_hold_only_their_pool() {
        let reads = Reads::new();
        let mut guests = Vec::new();
        for ticket in ["g1", "g2", "g3", "g4"] {
            for _ in 0..READS_PER_TICKET {
                if let Ok(slot) = reads.take(ticket, true) {
                    guests.push(slot);
                }
            }
        }
        assert_eq!(guests.len(), GUEST_READS, "the guests' pool");
        let owner: Vec<_> = (0..READS_PER_TICKET).map(|_| reads.take("owner", false).ok().unwrap()).collect();
        assert_eq!(owner.len(), READS_PER_TICKET, "the owner's pages still read");
        drop(guests);
        assert!(reads.take("g1", true).is_ok(), "the pool frees with its reads");
    }

    /// P1: a read that is not sent by its deadline (a base, and more for a bigger file) gives its slot back, even
    /// while the client reads nothing; its body ends there.
    #[tokio::test(start_paused = true)]
    async fn a_slow_read_gives_its_slot_back_at_its_deadline() {
        let reads = Reads::new();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("page.js");
        std::fs::write(&path, vec![b'x'; 300_000]).unwrap();
        let body = {
            let slot = reads.take("slow", false).ok().unwrap();
            streamed(std::fs::File::open(&path).unwrap(), 300_000, slot, std::future::pending())
        };
        tokio::time::sleep(read_deadline(300_000) - std::time::Duration::from_secs(1)).await;
        assert_eq!(reads.free(), READS_AT_ONCE - 1, "held before its deadline");
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        assert_eq!(reads.free(), READS_AT_ONCE, "given back at its deadline, the body unread");
        assert!(axum::body::to_bytes(body, usize::MAX).await.is_err(), "the body ends there");
        assert!(read_deadline(8 << 20) > read_deadline(1000), "a bigger file gets longer");
    }

    /// Uploads read at once are capped across every page: past the cap one is told to wait.
    #[test]
    fn uploads_at_once_are_capped() {
        let uploads = std::sync::Arc::new(tokio::sync::Semaphore::new(UPLOADS_AT_ONCE));
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("5"));
        let held: Vec<_> = (0..UPLOADS_AT_ONCE).map(|_| admit(&uploads, &headers).ok().unwrap()).collect();
        assert_eq!(held[0].1, 5, "the declared length");
        let Err(busy) = admit(&uploads, &headers) else { panic!("over the cap") };
        assert_eq!(busy.status(), StatusCode::TOO_MANY_REQUESTS);
        drop(held);
        assert!(admit(&uploads, &headers).is_ok(), "a slot frees when an upload ends");
    }

    #[test]
    fn a_query_value_is_decoded() {
        assert_eq!(query_value("type=image%2Fpng", "type").as_deref(), Some("image/png"));
        assert_eq!(query_value("x=1&type=text/plain", "type").as_deref(), Some("text/plain"));
        assert_eq!(query_value("types=a/b", "type"), None);
        assert_eq!(query_value("type=%zz", "type"), None);
        assert_eq!(query_value("type=%2", "type"), None);
        assert_eq!(ticket_of("/v/abc/a@1.0.0/x.html"), Some(("abc".into(), "a@1.0.0/x.html".into())));
        assert_eq!(ticket_of("/v/abc"), None);
    }
}
