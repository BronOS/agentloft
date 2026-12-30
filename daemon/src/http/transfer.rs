//! The byte routes (ADR 0058). `PUT /u/<token>`: the text of one save, a piece
//! of an upload, or a picture added beside a file, below. `GET /d/<token>`: the bytes of one file,
//! or a download, once. Every refusal is the same empty 204, so it tells a stranger nothing; only a good token's holder
//! can hear that too many files are read at once (429, and the token is spent). A plugin's picture goes the same way, to
//! an `<img>` of the window. The bytes are anybody's (a web page in
//! a project, say) on the client's own origin, so they never run there: their headers (`front_door::token_headers`)
//! make them a download, and only the window's own `fetch` reads them.

use std::sync::Arc;

use agentloft_protocol::{Capability, ErrorCode, FileReadOnly, Target, UPLOAD_PIECE_MAX, WireError};
use axum::body::Bytes;
use axum::extract::Request;
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::{Asker, Front, empty, plugin};
use crate::files::EDIT_MAX;
use crate::files::beside::PICTURE_MAX;
use crate::outbox::Outbox;
use crate::plugins::pictures::PictureFile;
use crate::transfers::Transfers;
use crate::transfers::download::Sending;
use crate::transfers::own::{self, OwnWriting};
use crate::transfers::read::guarded;
use crate::transfers::tokens::Held;
use crate::transfers::upload::{Adding, Why};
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
    if let Some(kept) = transfers.take_own(token, asker.place) {
        let headers = [
            (header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream")),
            (header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment")),
        ];
        return (headers, kept.0).into_response();
    }
    if let Some(held) = transfers.pictures.take(token, asker.place, tokio::time::Instant::now()) {
        return picture(front, held).await.unwrap_or_else(nothing);
    }
    // Taken in one step, before anything is waited for: of two requests with one token, one reads.
    let Some((held, near)) = transfers.take(token, asker.place) else {
        // The window hears on its socket how a download goes, and why it does not.
        let taken = transfers.downloads.start(token, asker.place);
        let Some(taken) = taken else { return nothing() };
        return taken.send(transfers.fence.clone()).await.map_or_else(nothing, downloaded);
    };
    // Pictures near an open file have a share of their own: a page of slow ones leaves the window's other reads theirs.
    let share = format!("{}{}", held.connection.0, if near { " near" } else { "" });
    let slot = match front.transfer_reads.take(&share, false) {
        Ok(slot) => slot,
        Err(busy) => return busy,
    };
    let (reading, outbox) = (held.of, held.outbox);
    let length = reading.length;
    let fence = transfers.fence.clone();
    let opened = tokio::task::spawn_blocking(move || {
        let file = reading.open(&*fence)?;
        Some((file.try_clone().ok()?, file, reading))
    });
    let Some((again, file, reading)) = opened.await.ok().flatten() else { return nothing() };
    // A body that nobody takes is not asked for more, and so hears nothing: its slot goes back by itself.
    let asker = outbox.clone();
    let gone = async move { asker.closed().await };
    let body =
        guarded(plugin::streamed(file, length, slot, gone), again, reading, outbox, move |of| transfers.gives(of));
    let headers = [
        (header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream")),
        (header::CONTENT_LENGTH, HeaderValue::from(length)),
        (header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment")),
    ];
    (headers, body).into_response()
}

/// The pictures read at once, across every window: each is held whole, 2 MiB at most.
pub(super) const PICTURES_AT_ONCE: usize = 4;

/// A plugin's picture (ADR 0074), for an `<img>` of the window that asked. They wait for each other rather than be
/// refused: a page asks for one of each plugin at once.
async fn picture(front: &Front, held: Held<PictureFile>) -> Option<Response> {
    let _slot = tokio::select! {
        biased;
        () = held.outbox.closed() => return None,
        slot = front.pictures.acquire() => slot.ok()?,
    };
    // A device removed while it waited.
    let may = held.outbox.may(Capability::PluginRead, &Target::None);
    let bytes = tokio::task::spawn_blocking(move || may.then(|| held.of.bytes()).flatten()).await.ok()??;
    let headers = [
        (header::CONTENT_TYPE, HeaderValue::from_static("image/png")),
        (header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment")),
    ];
    Some((headers, bytes).into_response())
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
        (_, Some("stale" | "kept" | "offset" | "moved")) => StatusCode::CONFLICT,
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
    if let Some((held, _arriving)) = transfers.uploads.coming(token, asker.place) {
        return piece(front, transfers, held, req).await;
    }
    if let Some(held) = transfers.take_own_write(token, asker.place) {
        return put_own(front, held, req).await;
    }
    if let Some(held) = transfers.take_picture(token, asker.place) {
        return put_picture(front, transfers, held, req).await;
    }
    // Spent in one step, whatever comes of it: of two requests with one token, one saves.
    let Some(held) = transfers.take_write(token, asker.place) else { return nothing() };
    let too_big = || not_saved(refused(crate::files::save::Refused::TooBig));
    let (slot, bytes) = match body(front, &front.saves, &held.outbox, req, EDIT_MAX, too_big).await {
        Ok(got) => got,
        Err(answer) => return answer,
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

/// [`put`], of a file a plugin keeps itself.
async fn put_own(front: &Front, held: Held<OwnWriting>, req: Request) -> Response {
    let too_big = || not_saved(refused(crate::files::save::Refused::TooBig));
    let (slot, bytes) = match body(front, &front.own_saves, &held.outbox, req, EDIT_MAX, too_big).await {
        Ok(got) => got,
        Err(answer) => return answer,
    };
    // A task of its own: it ends by itself, also when the window goes away.
    let done = tokio::spawn(async move {
        let _slot = slot;
        match std::str::from_utf8(&bytes) {
            Ok(text) => own::write(held, text).await,
            Err(_) => Some(Err(WireError { code: ErrorCode::BadParams, ..read_only(FileReadOnly::NotUtf8) })),
        }
    });
    match done.await {
        Ok(Some(Ok(saved))) => axum::Json(saved).into_response(),
        Ok(Some(Err(e))) => not_saved(e),
        Ok(None) => empty(StatusCode::NO_CONTENT),
        Err(_) => empty(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

/// The pictures taken in at once, across every window: 20 MB each at most.
pub(super) const ADDED_AT_ONCE: usize = 2;

/// [`put`], of a picture to add beside a file. All of it is there before the disk is touched, so one cut off half way
/// leaves nothing.
async fn put_picture(front: &Front, transfers: Arc<Transfers>, held: Held<Adding>, req: Request) -> Response {
    // Its size was looked at for the token: this one sends more than it said.
    let too_big = || not_saved(Why::Size.wire());
    let (slot, bytes) = match body(front, &front.added, &held.outbox, req, PICTURE_MAX, too_big).await {
        Ok(got) => got,
        Err(answer) => return answer,
    };
    // From here on it ends by itself, as a save does. That its page is loaded anew meanwhile changes nothing: the person's
    // picture is saved.
    let done = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        transfers.add_picture(&held, &bytes)
    });
    match done.await {
        Ok(Some(Ok(added))) => axum::Json(added).into_response(),
        Ok(Some(Err(e))) => not_saved(e),
        Ok(None) => empty(StatusCode::NO_CONTENT),
        Err(_) => empty(StatusCode::INTERNAL_SERVER_ERROR),
    }
}

/// The body of a `PUT`, whole, with the place it takes among those of `slots`; else the answer.
async fn body(
    front: &Front,
    slots: &Arc<Semaphore>,
    outbox: &Outbox,
    req: Request,
    most: u64,
    too_big: impl FnOnce() -> Response,
) -> Result<(OwnedSemaphorePermit, Bytes), Response> {
    let length = req.headers().get(header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
    let Some(length) = length else { return Err(empty(StatusCode::LENGTH_REQUIRED)) };
    if length > most {
        return Err(too_big());
    }
    let Ok(slot) = slots.clone().try_acquire_owned() else {
        let mut busy = WireError::new(ErrorCode::Limited, "too many files are coming in at once");
        busy.retry_ms = Some(1000);
        return Err(not_saved(busy));
    };
    let body = axum::body::to_bytes(req.into_body(), most as usize);
    let body = tokio::select! {
        biased;
        () = outbox.closed() => return Err(empty(StatusCode::NO_CONTENT)),
        body = tokio::time::timeout(front.body_deadline, body) => body,
    };
    match body {
        Err(_) => Err(empty(StatusCode::REQUEST_TIMEOUT)),
        Ok(Ok(bytes)) if bytes.len() as u64 == length => Ok((slot, bytes)),
        Ok(_) => Err(empty(StatusCode::BAD_REQUEST)),
    }
}

/// The pieces taken in at once, across every window: 4 MB each at most.
pub(super) const PIECES_AT_ONCE: usize = 8;

/// `PUT /u/<token>?at=<byte>`: one piece of an upload's file. Each is taken in whole before the disk is touched, so one
/// cut off half way was never there, and is sent again.
async fn piece(front: &Front, transfers: Arc<Transfers>, held: Held<(u32, u32)>, req: Request) -> Response {
    let at = req.uri().query().and_then(|q| q.strip_prefix("at=")?.parse::<u32>().ok());
    let Some(at) = at else { return empty(StatusCode::BAD_REQUEST) };
    let too_big = || not_saved(Why::Size.wire());
    let most = u64::from(UPLOAD_PIECE_MAX);
    let (slot, bytes) = match body(front, &front.pieces, &held.outbox, req, most, too_big).await {
        Ok(got) => got,
        Err(answer) => return answer,
    };
    let done = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        transfers.uploads.piece(&held, at.into(), &bytes)
    });
    match done.await {
        Ok(Ok(piece)) => axum::Json(piece).into_response(),
        // As for a token that is good for nothing any more.
        Ok(Err(Why::Ended)) => empty(StatusCode::NO_CONTENT),
        Ok(Err(Why::At(received))) => {
            let error = Why::At(received).wire();
            (StatusCode::CONFLICT, axum::Json(serde_json::json!({ "error": error, "received": received })))
                .into_response()
        }
        Ok(Err(why)) => not_saved(why.wire()),
        Err(_) => empty(StatusCode::INTERNAL_SERVER_ERROR),
    }
}
