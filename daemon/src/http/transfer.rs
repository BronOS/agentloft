//! The byte routes (ADR 0058). `PUT /u/<token>`: the text of one save, below. `GET /d/<token>`: the bytes of one file,
//! or a download, once. Every refusal is the same empty 204, so it tells a stranger nothing; only a good token's holder
//! can hear that too many files are read at once (429, and the token is spent). The bytes are anybody's (a web page in
//! a project, say) on the client's own origin, so they never run there: their headers (`front_door::token_headers`)
//! make them a download, and only the window's own `fetch` reads them.

use agentloft_protocol::{ErrorCode, FileReadOnly, WireError};
use axum::extract::Request;
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};

use super::{Asker, Front, empty, plugin};
use crate::files::EDIT_MAX;
use crate::transfers::download::Sending;
use crate::transfers::read::guarded;
use crate::transfers::write::{read_only, refused};

pub(super) async fn get(front: &Front, req: Request) -> Response {
    let nothing = || empty(StatusCode::NO_CONTENT);
    // A HEAD (a link's preview) spends nothing.
    if req.method() != Method::GET {
        return nothing();
    }
    let (Some(transfers), Some(asker)) = (front.transfers.clone(), req.extensions().get::<Asker>()) else {
        return nothing();
    };
    let token = req.uri().path().strip_prefix("/d/").unwrap_or_default();
    // Taken in one step, before anything is waited for: of two requests with one token, one reads.
    let Some(held) = transfers.take(token, asker.place) else {
        // The window hears on its socket how a download goes, and why it does not.
        let taken = transfers.downloads.start(token, asker.place);
        let Some(taken) = taken else { return nothing() };
        return taken.send(transfers.fence.clone()).await.map_or_else(nothing, downloaded);
    };
    let slot = match front.transfer_reads.take(&held.connection.0.to_string(), false) {
        Ok(slot) => slot,
        Err(busy) => return busy,
    };
    let (reading, outbox) = (held.of, held.outbox);
    let length = reading.length;
    let opened = tokio::task::spawn_blocking(move || {
        let file = reading.open(&*transfers.fence)?;
        Some((file.try_clone().ok()?, file, reading))
    });
    let Some((again, file, reading)) = opened.await.ok().flatten() else { return nothing() };
    // A body that nobody takes is not asked for more, and so hears nothing: its slot goes back by itself.
    let asker = outbox.clone();
    let gone = async move { asker.closed().await };
    let body = guarded(plugin::streamed(file, length, slot, gone), again, reading, outbox);
    let headers = [
        (header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream")),
        (header::CONTENT_LENGTH, HeaderValue::from(length)),
        (header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment")),
    ];
    (headers, body).into_response()
}

/// A download's answer.
fn downloaded(sending: Sending) -> Response {
    let mut answer = sending.body.into_response();
    let headers = answer.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
    headers.insert(header::CONTENT_DISPOSITION, attachment(&sending.name));
    if let Some(length) = sending.length {
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from(length));
    }
    answer
}

/// The name a download is saved as: in plain ASCII for whoever reads no more, then as it is (RFC 6266, RFC 8187). Both
/// hold only signs that mean nothing in a header.
pub(super) fn attachment(name: &str) -> HeaderValue {
    let plain = |c: char| c.is_ascii_alphanumeric() || " .-_()[]+,@=~!#$&^{}'".contains(c);
    let ascii: String = name.chars().map(|c| if plain(c) { c } else { '_' }).collect();
    let mut value = format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''");
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            value.push(b.into());
        } else {
            value.push_str(&format!("%{b:02X}"));
        }
    }
    HeaderValue::from_str(&value).unwrap_or(HeaderValue::from_static("attachment"))
}

/// The texts taken in at once, across every window: 5 MB each at most.
pub(super) const SAVES_AT_ONCE: usize = 8;

/// The answer to a save that was not done. The window needs the word to tell a conflict from a full disk, and the caller
/// holds a good token, so it learns nothing it may not know.
pub(super) fn not_saved(error: WireError) -> Response {
    let status = match (error.code, error.reason.as_deref()) {
        (_, Some("stale" | "kept")) => StatusCode::CONFLICT,
        (_, Some("tooBig")) => StatusCode::PAYLOAD_TOO_LARGE,
        (_, Some("noSpace")) => StatusCode::INSUFFICIENT_STORAGE,
        (ErrorCode::Limited, _) => StatusCode::TOO_MANY_REQUESTS,
        (ErrorCode::Refused, _) => StatusCode::FORBIDDEN,
        (ErrorCode::BadParams, _) => StatusCode::BAD_REQUEST,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (status, axum::Json(serde_json::json!({ "error": error }))).into_response()
}

/// `PUT /u/<token>`: the whole new text of a file, for the token `files.save` answered. The text is taken in whole before
/// the disk is touched, so one cut off half way changes nothing and leaves nothing.
pub(super) async fn put(front: &Front, req: Request) -> Response {
    let nothing = || empty(StatusCode::NO_CONTENT);
    let (Some(transfers), Some(asker)) = (front.transfers.clone(), req.extensions().get::<Asker>()) else {
        return nothing();
    };
    let token = req.uri().path().strip_prefix("/u/").unwrap_or_default();
    // Spent in one step, whatever comes of it: of two requests with one token, one saves.
    let Some(held) = transfers.take_write(token, asker.place) else { return nothing() };
    let length = req.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
    let Some(length) = length else { return empty(StatusCode::LENGTH_REQUIRED) };
    if length > EDIT_MAX {
        return not_saved(refused(crate::files::save::Refused::TooBig));
    }
    let Ok(slot) = front.saves.clone().try_acquire_owned() else {
        let mut busy = WireError::new(ErrorCode::Limited, "too many files are being saved at once");
        busy.retry_ms = Some(1000);
        return not_saved(busy);
    };
    let body = axum::body::to_bytes(req.into_body(), EDIT_MAX as usize);
    let body = tokio::select! {
        biased;
        () = held.outbox.closed() => return nothing(),
        body = tokio::time::timeout(front.body_deadline, body) => body,
    };
    let bytes = match body {
        Err(_) => return empty(StatusCode::REQUEST_TIMEOUT),
        Ok(Ok(bytes)) if bytes.len() as u64 == length => bytes,
        Ok(_) => return empty(StatusCode::BAD_REQUEST),
    };
    // From here on it ends by itself, also when the window goes away: the file is then the old one or the new one.
    let done = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let Ok(text) = std::str::from_utf8(&bytes) else {
            let why = read_only(FileReadOnly::NotUtf8);
            return Some(Err(WireError { code: ErrorCode::BadParams, ..why }));
        };
        transfers.write(&held, text)
    });
    match done.await {
        Ok(Some(Ok(saved))) => axum::Json(saved).into_response(),
        Ok(Some(Err(e))) => not_saved(e),
        Ok(None) => nothing(),
        Err(_) => empty(StatusCode::INTERNAL_SERVER_ERROR),
    }
}
