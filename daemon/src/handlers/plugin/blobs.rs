//! `host.blobs.*` (ADR 0025): bytes kept as blobs, each its plugin's (`plugins/blobs.rs`). A put reads the stream the
//! backend opened; a get answers a stream the daemon writes.

use std::time::Duration;

use agentloft_protocol::{BlobRef, ErrorCode, HostBlobsGet, HostBlobsGetResult, HostBlobsPut, WireError};
use futures_util::FutureExt;
use tokio::io::AsyncReadExt;

use super::files::{blocking, host_of};
use crate::plugins::blobs::{BLOB_MAX, BlobRefusal};
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// A blob of 64 MiB takes a while on the link.
const BLOB_LIMIT: Limit = Limit { default: Duration::from_secs(60), max: Duration::from_secs(60) };

pub fn register(r: &mut Router<State>) {
    r.add_later::<HostBlobsPut>(BLOB_LIMIT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            let size = u64::from(p.size);
            if size > BLOB_MAX {
                return Err(HandlerError(BlobRefusal::TooBig.wire()));
            }
            let mut src = s.plugins.streams.receive(&key, p.stream).map_err(HandlerError)?;
            let mut bytes = Vec::with_capacity(size as usize);
            (&mut src)
                .take(size + 1)
                .read_to_end(&mut bytes)
                .await
                .map_err(|_| HandlerError(BlobRefusal::Failed.wire()))?;
            if bytes.len() as u64 != size {
                return Err(HandlerError(BlobRefusal::TooBig.wire()));
            }
            let blobs = s.plugins.blobs.clone();
            let blob: BlobRef =
                blocking(move || blobs.put(&key.plugin, &p.kind, &bytes)).await.map_err(HandlerError)?;
            Ok(blob)
        }
        .boxed()
    });
    r.add_later::<HostBlobsGet>(BLOB_LIMIT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            // Another plugin's blob is the same answer as one that does not exist.
            let file =
                s.plugins.blobs.open(&key.plugin, &p.blob).ok_or_else(|| {
                    HandlerError(WireError::new(ErrorCode::Refused, "no such blob").because("notFound"))
                })?;
            let size = file.metadata().map(|m| m.len()).map_err(|_| HandlerError(BlobRefusal::Failed.wire()))?;
            let (_, stream) = answer_bytes_stream(&s, &key, file, size).await.map_err(HandlerError)?;
            Ok(HostBlobsGetResult { kind: p.blob.kind, size: size as u32, stream })
        }
        .boxed()
    });
}

/// A blob always goes as a stream, whatever its size.
async fn answer_bytes_stream(
    s: &State,
    key: &crate::plugins::ports::HostKey,
    file: std::fs::File,
    size: u64,
) -> Result<((), agentloft_protocol::StreamId), WireError> {
    let (id, mut sink) = s.plugins.streams.send(key)?;
    let mut src = tokio::fs::File::from_std(file).take(size);
    tokio::spawn(async move {
        let _ = tokio::io::copy(&mut src, &mut sink).await;
        let _ = tokio::io::AsyncWriteExt::shutdown(&mut sink).await;
    });
    Ok(((), id))
}
