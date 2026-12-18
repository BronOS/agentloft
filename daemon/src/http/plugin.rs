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
    let origin = front_door::canonical_origin(front.port());
    let got = tokio::task::spawn_blocking(move || files.get(&ticket, &rest)).await.ok().flatten();
    match got {
        Some(Got::Page { bytes, path, paths }) => {
            let csp = front_door::view_csp(&origin, Some(&paths));
            let csp = HeaderValue::from_str(&csp).expect("a CSP of our origin, hex and plugin words");
            let kind = HeaderValue::from_static(content_type(&path));
            ([(header::CONTENT_TYPE, kind), (header::CONTENT_SECURITY_POLICY, csp)], bytes).into_response()
        }
        Some(Got::Blob { bytes, kind }) => match HeaderValue::from_str(&kind) {
            Ok(kind) => ([(header::CONTENT_TYPE, kind)], bytes).into_response(),
            Err(_) => empty(StatusCode::NOT_FOUND),
        },
        None => empty(StatusCode::NOT_FOUND),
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

/// `POST /v/<ticket>/blob?type=<type/subtype>`: the body's bytes, kept for the ticket's plugin; answers the
/// `BlobRef`. A plain POST with no headers of its own, so an opaque page sends it without asking first.
pub(super) async fn blob_put(front: &Front, req: Request) -> Response {
    let (Some(files), Some((ticket, rest))) = (front.views.clone(), ticket_of(req.uri().path())) else {
        return empty(StatusCode::NOT_FOUND);
    };
    if rest != "blob" {
        return empty(StatusCode::NOT_FOUND);
    }
    let kind = req.uri().query().and_then(|q| query_value(q, "type")).unwrap_or_default();
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), BLOB_MAX as usize).await else {
        let too_big = agentloft_protocol::WireError::new(agentloft_protocol::ErrorCode::Refused, "above 64 MiB");
        return refused(too_big.because("tooBig"));
    };
    let put = tokio::task::spawn_blocking(move || files.put(&ticket, &kind, &bytes)).await;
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
