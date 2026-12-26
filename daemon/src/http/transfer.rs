//! `GET /d/<token>` (ADR 0058): the bytes of one file, once. Every refusal is the same empty 204, so it tells a
//! stranger nothing; only a good token's holder can hear that too many files are read at once (429, and the token is
//! spent). The bytes are anybody's (a web page in a project, say) on the client's own origin, so they never run there:
//! their headers (`front_door::token_headers`) make them a download, and only the window's own `fetch` reads them.

use axum::extract::Request;
use axum::http::{HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};

use super::{Asker, Front, empty, plugin};
use crate::transfers::read::guarded;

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
    let Some(held) = transfers.take(token, asker.place) else { return nothing() };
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
