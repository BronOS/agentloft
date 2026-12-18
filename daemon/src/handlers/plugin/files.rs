//! `host.files.*` (ADR 0025, ADR 0026): files under the folders a plugin was granted, through the fence, and a file
//! the person picked outside every grant. The file work runs off the async workers, at most 16 calls at once per
//! backend; up to 1 MiB travels inline as base64, more as a stream on the backend's link (64 MiB a file).
//!
//! The grant check is the router's (`FilesRead`, `FilesWrite`, `FilesOutside`; a guest's cause never writes); the
//! root is the stored grant's (`Registry::project_root`, `setting_root`); the fence keeps every path beneath it.

use std::io::Read;
use std::sync::{Arc, LazyLock};

use agentloft_protocol::{
    Empty, ErrorCode, FileRoot, HostFilesList, HostFilesListParams, HostFilesListResult, HostFilesPathParams,
    HostFilesRead, HostFilesReadOutside, HostFilesReadOutsideParams, HostFilesReadParams, HostFilesReadResult,
    HostFilesRemove, HostFilesRename, HostFilesRenameParams, HostFilesStat, HostFilesStatResult, HostFilesWatch,
    HostFilesWrite, HostFilesWriteParams, RevisionResult, StreamId, SubId, SubResult, WireError,
};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::access::Identity;
use crate::plugins::fence::{FILE_MAX, Refusal, RelPath, Root};
use crate::plugins::fetch::Slots;
use crate::plugins::ports::HostKey;
use crate::plugins::{fence, files, watch};
use crate::router::{Call, HandlerError, Limit, Router};
use crate::state::State;

/// Up to this many bytes travel inline; more go as a stream.
pub const INLINE_MAX: u64 = 1 << 20;
/// File calls a backend may have running at once.
pub const FILES_IN_FLIGHT: usize = 16;
/// The most an outside read takes.
pub const OUTSIDE_MAX: u64 = 16 << 20;

static IN_FLIGHT: LazyLock<Slots> = LazyLock::new(|| Slots::new(FILES_IN_FLIGHT));
static WATCHES: LazyLock<Slots> = LazyLock::new(|| Slots::new(watch::WATCH_MAX));

pub fn register(r: &mut Router<State>) {
    r.add_later::<HostFilesRead>(Limit::DEFAULT, |s, call, p| later(s, call, read(p)));
    r.add_later::<HostFilesWrite>(Limit::DEFAULT, |s, call, p| later(s, call, write(p)));
    r.add_later::<HostFilesList>(Limit::DEFAULT, |s, call, p| later(s, call, list(p)));
    r.add_later::<HostFilesStat>(Limit::DEFAULT, |s, call, p| later(s, call, stat(p)));
    r.add_later::<HostFilesRemove>(Limit::DEFAULT, |s, call, p| later(s, call, remove(p)));
    r.add_later::<HostFilesRename>(Limit::DEFAULT, |s, call, p| later(s, call, rename(p)));
    r.add_later::<HostFilesReadOutside>(Limit::DEFAULT, |s, call, p| later(s, call, read_outside(p)));
    r.add_later::<HostFilesWatch>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move { watch_folder(&s, &call, p).await.map_err(HandlerError) }.boxed()
    });
}

/// What a file call does, given the state and the backend it runs for.
type Work<R> = Box<dyn FnOnce(Arc<State>, HostKey) -> BoxFuture<'static, Result<R, WireError>> + Send>;

/// Runs a file call: the backend's key, one of its 16 slots, the work.
fn later<R: Send + 'static>(s: &Arc<State>, call: Call, work: Work<R>) -> BoxFuture<'static, Result<R, HandlerError>> {
    let s = s.clone();
    async move {
        let key = host_of(&call.identity).map_err(HandlerError)?;
        let _slot = IN_FLIGHT.try_take(&slot_key(&key)).ok_or_else(|| HandlerError(busy()))?;
        work(s, key).await.map_err(HandlerError)
    }
    .boxed()
}

fn busy() -> WireError {
    let mut e = WireError::new(ErrorCode::Limited, "16 file calls are running for this backend").because("busy");
    e.retry_ms = Some(100);
    e
}

/// The backend a `host.*` call comes from (the router lets only a backend's link call them).
pub(super) fn host_of(who: &Identity) -> Result<HostKey, WireError> {
    match who {
        Identity::Plugin { id, project } => Ok(HostKey { plugin: id.clone(), project: project.clone() }),
        _ => Err(WireError::new(ErrorCode::Refused, "only a plugin's backend calls this")),
    }
}

pub(super) fn slot_key(key: &HostKey) -> String {
    format!("{}\u{0}{}", key.plugin.0, key.project.as_ref().map(|p| p.0.as_str()).unwrap_or(""))
}

/// Runs file work off the async workers.
pub(super) async fn blocking<R: Send + 'static>(
    f: impl FnOnce() -> Result<R, WireError> + Send + 'static,
) -> Result<R, WireError> {
    tokio::task::spawn_blocking(f)
        .await
        .unwrap_or_else(|_| Err(WireError::new(ErrorCode::Failed, "the file work stopped")))
}

/// The folder a call names, as the plugin's stored grant has it, opened through the fence.
fn root_of(s: &State, key: &HostKey, root: &FileRoot) -> Result<Root, WireError> {
    let registry = &s.plugins.registry;
    let granted = match root {
        FileRoot::Project { project } => {
            let project = project.as_ref().or(key.project.as_ref()).ok_or_else(|| {
                WireError::new(ErrorCode::BadParams, "an app plugin names the project").because("noProject")
            })?;
            registry.project_root(&key.plugin, project)
        }
        FileRoot::Setting { key: setting, project } => {
            registry.setting_root(&key.plugin, project.as_ref().or(key.project.as_ref()), setting)
        }
    };
    let granted =
        granted.ok_or_else(|| WireError::new(ErrorCode::Refused, "no folder is granted there").because("noRoot"))?;
    fence::granted(&granted).map_err(Refusal::wire)
}

fn rel(path: &str) -> Result<RelPath, WireError> {
    if path.is_empty() || path == "." { Ok(RelPath::root()) } else { RelPath::parse(path).map_err(Refusal::wire) }
}

fn read(p: HostFilesReadParams) -> Work<HostFilesReadResult> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let rel = rel(&p.path)?;
            let max = p.max_bytes.map_or(FILE_MAX, |m| u64::from(m).min(FILE_MAX));
            let (file, st) = blocking(move || files::read(&root, &rel, max).map_err(Refusal::wire)).await?;
            let (bytes, stream) = answer_bytes(&s, &key, file, st.size as u64).await?;
            Ok(HostFilesReadResult { revision: st.revision, size: st.size, bytes, stream })
        }
        .boxed()
    })
}

/// A file's bytes as an answer carries them: inline up to 1 MiB, else a stream the daemon writes on the link.
pub(super) async fn answer_bytes(
    s: &State,
    key: &HostKey,
    file: std::fs::File,
    size: u64,
) -> Result<(Option<String>, Option<StreamId>), WireError> {
    if size <= INLINE_MAX {
        let bytes = blocking(move || {
            let mut out = Vec::new();
            file.take(INLINE_MAX + 1).read_to_end(&mut out).map_err(|_| Refusal::Failed.wire())?;
            Ok(out)
        })
        .await?;
        return Ok((Some(b64::encode(&bytes)), None));
    }
    let (id, mut sink) = s.plugins.streams.send(key)?;
    let mut src = tokio::fs::File::from_std(file).take(size);
    tokio::spawn(async move {
        let _ = tokio::io::copy(&mut src, &mut sink).await;
        let _ = sink.shutdown().await;
    });
    Ok((None, Some(id)))
}

/// Bytes kept in memory (a fetch's body) as an answer carries them.
pub(super) async fn answer_vec(
    s: &State,
    key: &HostKey,
    bytes: Vec<u8>,
) -> Result<(Option<String>, Option<StreamId>), WireError> {
    if bytes.len() as u64 <= INLINE_MAX {
        return Ok((Some(b64::encode(&bytes)), None));
    }
    let (id, mut sink) = s.plugins.streams.send(key)?;
    tokio::spawn(async move {
        let _ = sink.write_all(&bytes).await;
        let _ = sink.shutdown().await;
    });
    Ok((None, Some(id)))
}

/// A stream the backend writes, read on a blocking thread as a plain reader.
pub(super) struct Bridge {
    pub src: crate::plugins::ports::ByteSource,
    pub rt: tokio::runtime::Handle,
}

impl Read for Bridge {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.rt.block_on(self.src.read(buf))
    }
}

fn write(p: HostFilesWriteParams) -> Work<RevisionResult> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let rel = rel(&p.path)?;
            let if_revision = files::IfRevision::from_wire(p.if_revision);
            let private = p.private.unwrap_or(false);
            let mut src: Box<dyn Read + Send> = match (p.bytes, p.stream) {
                (Some(text), None) => Box::new(std::io::Cursor::new(b64::decode(&text)?)),
                (None, Some(id)) => Box::new(Bridge {
                    src: s.plugins.streams.receive(&key, id)?,
                    rt: tokio::runtime::Handle::current(),
                }),
                _ => return Err(WireError::new(ErrorCode::BadParams, "bytes or a stream, one of them")),
            };
            let revision = blocking(move || {
                files::write(&root, &rel, &mut src, FILE_MAX, &if_revision, private).map_err(Refusal::wire)
            })
            .await?;
            Ok(RevisionResult { revision })
        }
        .boxed()
    })
}

fn list(p: HostFilesListParams) -> Work<HostFilesListResult> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let rel = rel(&p.path)?;
            let limit = p.limit.map_or(files::LIST_PAGE, |l| l as usize);
            let listing =
                blocking(move || files::list(&root, &rel, p.after.as_deref(), limit).map_err(Refusal::wire)).await?;
            Ok(listing.into())
        }
        .boxed()
    })
}

fn stat(p: HostFilesPathParams) -> Work<HostFilesStatResult> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let rel = rel(&p.path)?;
            let st = blocking(move || files::stat(&root, &rel).map_err(Refusal::wire)).await?;
            Ok(HostFilesStatResult { stat: st.map(Into::into) })
        }
        .boxed()
    })
}

fn remove(p: HostFilesPathParams) -> Work<Empty> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let rel = rel(&p.path)?;
            blocking(move || files::remove(&root, &rel).map_err(Refusal::wire)).await?;
            Ok(Empty {})
        }
        .boxed()
    })
}

fn rename(p: HostFilesRenameParams) -> Work<Empty> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let (from, to) = (rel(&p.from)?, rel(&p.to)?);
            blocking(move || files::rename(&root, &from, &to).map_err(Refusal::wire)).await?;
            Ok(Empty {})
        }
        .boxed()
    })
}

fn read_outside(p: HostFilesReadOutsideParams) -> Work<HostFilesReadResult> {
    Box::new(move |s, key| {
        async move {
            let max = p.max_bytes.map_or(OUTSIDE_MAX, |m| u64::from(m).min(OUTSIDE_MAX));
            let fence = s.plugins.fence.clone();
            let (file, st) = blocking(move || {
                let file = std::fs::File::from(fence.outside(std::path::Path::new(&p.path))?);
                let st = files::stat_file(&file).map_err(Refusal::wire)?;
                if st.size as u64 > max {
                    return Err(Refusal::TooBig.wire());
                }
                Ok((file, st))
            })
            .await?;
            let (bytes, stream) = answer_bytes(&s, &key, file, st.size as u64).await?;
            Ok(HostFilesReadResult { revision: st.revision, size: st.size, bytes, stream })
        }
        .boxed()
    })
}

/// Watches one folder for the backend: its changes come as `signal`s on the sub. A watch does not keep the backend
/// running; when the backend stops, its subs end and the watch with them. 128 folders a backend.
async fn watch_folder(s: &Arc<State>, call: &Call, p: HostFilesPathParams) -> Result<SubResult, WireError> {
    let key = host_of(&call.identity)?;
    let root = Arc::new(root_of(s, &key, &p.root)?);
    let dir = rel(&p.path)?;
    let subs = s.plugins.hosts.subs(&key).ok_or_else(|| {
        WireError::new(ErrorCode::Unavailable, "the backend is not running")
            .because(agentloft_protocol::reason::BACKEND_DOWN)
    })?;
    let slot = WATCHES.try_take(&slot_key(&key)).ok_or_else(|| {
        WireError::new(ErrorCode::Limited, "128 folders are watched for this backend").because("tooMany")
    })?;
    let (watcher, mut rx) = watch::start(&root, &dir).map_err(Refusal::wire)?;
    let (sub_tx, sub_rx) = tokio::sync::oneshot::channel::<SubId>();
    let hosts = s.plugins.hosts.clone();
    let task = tokio::spawn(async move {
        let Ok(sub) = sub_rx.await else { return };
        let _held = (watcher, slot);
        while let Some(signal) = rx.recv().await {
            let gone = signal == watch::Signal::Gone;
            let (root, dir) = (root.clone(), dir.clone());
            let Ok(data) = blocking(move || Ok(signal.wire(&root, &dir))).await else { return };
            for d in data {
                hosts.signal(&key, sub, d);
            }
            if gone {
                if let Some(subs) = hosts.subs(&key) {
                    subs.remove(sub);
                }
                return;
            }
        }
    });
    let abort = task.abort_handle();
    let sub = subs
        .add(move || abort.abort())
        .ok_or_else(|| WireError::new(ErrorCode::Failed, "no more subscriptions for this backend"))?;
    let _ = sub_tx.send(sub);
    Ok(SubResult { sub })
}

/// Base64 (RFC 4648, with padding), as the wire carries bytes.
pub(super) mod b64 {
    use agentloft_protocol::{ErrorCode, WireError};

    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn encode(bytes: &[u8]) -> String {
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for chunk in bytes.chunks(3) {
            let n = chunk.iter().enumerate().fold(0u32, |n, (i, &b)| n | u32::from(b) << (16 - 8 * i));
            for i in 0..4 {
                out.push(if i <= chunk.len() { ABC[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
            }
        }
        out
    }

    pub fn decode(text: &str) -> Result<Vec<u8>, WireError> {
        let bad = || WireError::new(ErrorCode::BadParams, "not base64");
        let t = text.as_bytes();
        if !t.len().is_multiple_of(4) {
            return Err(bad());
        }
        let value = |c: u8| ABC.iter().position(|&a| a == c).map(|v| v as u32);
        let mut out = Vec::with_capacity(t.len() / 4 * 3);
        for (q, chunk) in t.chunks(4).enumerate() {
            let last = q == t.len() / 4 - 1;
            let pad = chunk.iter().rev().take_while(|&&c| c == b'=').count();
            if pad > 2 || (pad > 0 && !last) {
                return Err(bad());
            }
            let mut n = 0u32;
            for (i, &c) in chunk[..4 - pad].iter().enumerate() {
                n |= value(c).ok_or_else(bad)? << (18 - 6 * i);
            }
            let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
            out.extend_from_slice(&bytes[..3 - pad]);
        }
        Ok(out)
    }
}

#[cfg(test)]
#[path = "files_tests.rs"]
mod tests;
