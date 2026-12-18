//! `host.blobs.*` (ADR 0025): bytes kept as blobs, each its plugin's (`plugins/blobs.rs`). A put reads the stream the
//! backend opened straight into the blob's file, after the type, the size and the plugin's 256 MiB allowed it (nothing
//! is buffered); a get answers a stream the daemon writes.

use std::time::Duration;

use agentloft_protocol::{BlobRef, ErrorCode, HostBlobsGet, HostBlobsGetResult, HostBlobsPut, WireError};
use futures_util::FutureExt;
use tokio::io::AsyncReadExt;

use super::files::{Bridge, STREAM_GRACE, blocking, host_of, later};
use crate::plugins::blobs::{BLOB_MAX, BlobRefusal};
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// A blob of 64 MiB takes a while on the link.
const BLOB_LIMIT: Limit = Limit { default: Duration::from_secs(60), max: Duration::from_secs(60) };

pub fn register(r: &mut Router<State>) {
    // A put reads the backend's stream on a blocking thread: one of the backend's 16 file-call slots, and one of the
    // daemon's places for stream-fed work.
    r.add_later::<HostBlobsPut>(BLOB_LIMIT, |s, call, p| {
        let until = call.deadline;
        later(
            s,
            call,
            Box::new(move |s, key| {
                async move {
                    let size = u64::from(p.size);
                    if size > BLOB_MAX {
                        return Err(BlobRefusal::TooBig.wire());
                    }
                    let mut src = Bridge::open(&s, &key, p.stream, until)?;
                    let blobs = s.plugins.blobs.clone();
                    let blob: BlobRef = blocking(move || blobs.put_from(&key.plugin, &p.kind, size, &mut src)).await?;
                    Ok(blob)
                }
                .boxed()
            }),
        )
    });
    r.add_later::<HostBlobsGet>(BLOB_LIMIT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            // Another plugin's blob is the same answer as one that does not exist.
            let (file, stored) =
                s.plugins.blobs.open(&key.plugin, &p.blob).ok_or_else(|| {
                    HandlerError(WireError::new(ErrorCode::Refused, "no such blob").because("notFound"))
                })?;
            let stream =
                send_file(&s, &key, file, u64::from(stored.size), call.deadline).await.map_err(HandlerError)?;
            Ok(HostBlobsGetResult { kind: stored.kind, size: stored.size, stream })
        }
        .boxed()
    });
}

/// A blob always goes as a stream, whatever its size; aborted when it is not read by `until` (the call's deadline) and
/// [`STREAM_GRACE`].
async fn send_file(
    s: &State,
    key: &crate::plugins::ports::HostKey,
    file: std::fs::File,
    size: u64,
    until: tokio::time::Instant,
) -> Result<agentloft_protocol::StreamId, WireError> {
    let (id, mut sink) = s.plugins.streams.send_answer(key)?;
    let mut src = tokio::fs::File::from_std(file).take(size);
    // Dropped unfinished at the end of the time, the sink aborts the stream.
    tokio::spawn(tokio::time::timeout_at(until + STREAM_GRACE, async move {
        let _ = tokio::io::copy(&mut src, &mut sink).await;
        let _ = tokio::io::AsyncWriteExt::shutdown(&mut sink).await;
    }));
    Ok(id)
}
