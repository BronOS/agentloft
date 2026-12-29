//! `host.files.*` (ADR 0025, ADR 0026): files under the folders a plugin was granted, through the fence, and a file
//! the person picked outside every grant. The file work runs off the async workers, at most 16 calls at once per
//! backend; up to 1 MiB travels inline as base64, more as a stream on the backend's link (64 MiB a file).
//!
//! The grant check is the router's (`FilesRead`, `FilesWrite`, `FilesOutside`; a guest's cause never writes); the
//! root is the stored grant's (`Registry::project_root`, `setting_root`); the fence keeps every path beneath it.

use std::io::Read;
use std::sync::{Arc, LazyLock};

use agentloft_protocol::{
    CallId, Effect, Empty, ErrorCode, FileRoot, HostFilesList, HostFilesListParams, HostFilesListResult,
    HostFilesMakeFolder, HostFilesOpen, HostFilesOpenOwn, HostFilesOpenWith, HostFilesOwnChanged, HostFilesPathParams,
    HostFilesRead, HostFilesReadOutside, HostFilesReadOutsideParams, HostFilesReadParams, HostFilesReadResult,
    HostFilesRemove, HostFilesRename, HostFilesRenameParams, HostFilesReveal, HostFilesSaveOwn, HostFilesSearch,
    HostFilesSearchParams, HostFilesSearchResult, HostFilesShowParams, HostFilesShowTypes, HostFilesStat,
    HostFilesStatResult, HostFilesTrash, HostFilesTrashParams, HostFilesTrashResult, HostFilesWatch, HostFilesWrite,
    HostFilesWriteParams, PLUGIN_FILE, ProjectId, RevisionResult, StreamId, SubId, SubResult, TrashAnswer,
    TrashAskData, WireError,
};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::links::cause_client;
use crate::access::Identity;
use crate::files::own::{self, Own};
use crate::plugins::click::{Click, Use};
use crate::plugins::fence::{FILE_MAX, Refusal, RelPath, Root};
use crate::plugins::fetch::Slots;
use crate::plugins::files::Stop;
use crate::plugins::ports::HostKey;
use crate::plugins::{files, search, trash, watch};
use crate::router::{Call, Caller, ConnectionId, HandlerError, Limit, Router};
use crate::state::State;

/// Up to this many bytes travel inline; more go as a stream.
pub const INLINE_MAX: u64 = 1 << 20;
/// File calls a backend may have running at once.
pub const FILES_IN_FLIGHT: usize = 16;
/// The most an outside read takes.
pub const OUTSIDE_MAX: u64 = 16 << 20;
/// Searches a backend may have running at once: each reads the whole project.
pub const SEARCHES_AT_ONCE: usize = 2;
/// How long a search looks before it answers what it has.
const SEARCH_TIME: std::time::Duration = std::time::Duration::from_secs(5);
/// How long the files in a folder are counted for the question about the Trash.
const COUNT_TIME: std::time::Duration = std::time::Duration::from_secs(1);
/// How long that question waits for the person, in seconds.
const PERSONS_ANSWER: u64 = 300;
/// How long past its call's deadline a stream the daemon sends may take to be read: then it is aborted, so a backend
/// that hands credit back a byte at a time holds no file or body for longer.
pub const STREAM_GRACE: std::time::Duration = crate::plugins::link::STALL;

static IN_FLIGHT: LazyLock<Slots> = LazyLock::new(|| Slots::new(FILES_IN_FLIGHT));
static SEARCHES: LazyLock<Slots> = LazyLock::new(|| Slots::new(SEARCHES_AT_ONCE));
static WATCHES: LazyLock<Slots> = LazyLock::new(|| Slots::new(watch::WATCH_MAX));
/// Each plugin's share of the daemon's places for stream-fed work.
static STREAM_FED_PER_PLUGIN_SLOTS: LazyLock<Slots> =
    LazyLock::new(|| Slots::new(crate::plugins::hub::STREAM_FED_PER_PLUGIN));

pub fn register(r: &mut Router<State>) {
    r.add_later::<HostFilesRead>(Limit::DEFAULT, |s, call, p| {
        let until = call.deadline;
        later(s, call, read(p, until))
    });
    r.add_later::<HostFilesWrite>(Limit::DEFAULT, |s, call, p| {
        let until = call.deadline;
        later(s, call, write(p, until))
    });
    r.add_later::<HostFilesList>(Limit::DEFAULT, |s, call, p| stoppable(s, call, |stop| list(p, stop)));
    r.add_later::<HostFilesSearch>(Limit::DEFAULT, |s, call, p| stoppable(s, call, |stop| search(p, stop)));
    r.add_later::<HostFilesStat>(Limit::DEFAULT, |s, call, p| later(s, call, stat(p)));
    r.add_later::<HostFilesRemove>(Limit::DEFAULT, |s, call, p| later(s, call, remove(p)));
    r.add_later::<HostFilesRename>(Limit::DEFAULT, |s, call, p| later(s, call, rename(p)));
    r.add_later::<HostFilesMakeFolder>(Limit::DEFAULT, |s, call, p| later(s, call, make_folder(p)));
    // The question waits for a person, not a program.
    r.add_later::<HostFilesTrash>(Limit::taking(PERSONS_ANSWER), |s, call, p| {
        let s = s.clone();
        // Now: the handler may return before this has got to the question, and its act goes with it.
        let act = click_of(&s, &call.identity, call.cause_call);
        async move { trash(&s, &call, act, p).await.map_err(HandlerError) }.boxed()
    });
    r.add::<TrashAnswer>(|s, caller, p| {
        s.plugins.trash.asks.answer(caller.connection, p.ask, p.trash).map(|()| Empty {}).map_err(HandlerError)
    });
    r.add::<HostFilesOpen>(|s, caller, p| {
        show(s, caller, p.file, |project, path| Effect::OpenFile {
            project,
            path,
            line: p.line,
            place: p.place,
            keep: p.keep,
        })
    });
    r.add::<HostFilesOpenWith>(|s, caller, p| {
        show(s, caller, p, |project, path| Effect::OpenFileWith { project, path })
    });
    r.add::<HostFilesOpenOwn>(|s, caller, p| {
        let (place, keep) = (p.place, p.keep);
        own_effect(s, caller, p.project, &p.key, p.client, |project, path| Effect::OpenFile {
            project,
            path,
            line: None,
            place,
            keep,
        })
    });
    r.add::<HostFilesSaveOwn>(|s, caller, p| {
        own_effect(s, caller, p.project, &p.key, p.client, |project, path| Effect::DownloadFile { project, path })
    });
    r.add::<HostFilesOwnChanged>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        own::tell(s, &Own { plugin: key.plugin, key: p.key }, key.project.as_ref(), None);
        Ok(Empty {})
    });
    r.add::<HostFilesReveal>(|s, caller, p| show(s, caller, p, |project, path| Effect::RevealFile { project, path }));
    r.add::<HostFilesShowTypes>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let client = cause_client(caller.cause().as_ref(), p.client).map_err(HandlerError)?;
        let act = click_of(s, &caller.identity, caller.cause_call());
        s.plugins
            .effects
            .send_once(ConnectionId(client), Effect::ShowFileTypes {}, &key.plugin, act.as_deref())
            .map_err(HandlerError)?;
        Ok(Empty {})
    });
    r.add_later::<HostFilesReadOutside>(Limit::DEFAULT, |s, call, p| {
        let until = call.deadline;
        later(s, call, read_outside(p, until))
    });
    r.add_later::<HostFilesWatch>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move { watch_folder(&s, &call, p).await.map_err(HandlerError) }.boxed()
    });
}

/// What a file call does, given the state and the backend it runs for.
pub(super) type Work<R> = Box<dyn FnOnce(Arc<State>, HostKey) -> BoxFuture<'static, Result<R, WireError>> + Send>;

/// Runs a file call (or a blob put): the backend's key, one of its 16 slots, the work.
pub(super) fn later<R: Send + 'static>(
    s: &Arc<State>,
    call: Call,
    work: Work<R>,
) -> BoxFuture<'static, Result<R, HandlerError>> {
    let s = s.clone();
    async move {
        let key = host_of(&call.identity).map_err(HandlerError)?;
        let slot = IN_FLIGHT.try_take(&slot_key(&key)).ok_or_else(|| HandlerError(busy()))?;
        // The work is its own task, holding the slot: a call that is dropped (timed out, its connection gone) keeps
        // its slot until the work, bounded by the call's deadline, has ended on its blocking thread.
        let work = tokio::spawn(async move {
            let _slot = slot;
            work(s, key).await
        });
        work.await
            .map_err(|_| HandlerError(WireError::new(ErrorCode::Failed, "the file call failed")))?
            .map_err(HandlerError)
    }
    .boxed()
}

/// [`later`], for work that ends when nobody waits for its answer any more.
fn stoppable<R: Send + 'static>(
    s: &Arc<State>,
    call: Call,
    work: impl FnOnce(Stop) -> Work<R>,
) -> BoxFuture<'static, Result<R, HandlerError>> {
    let stop = Stop::at(call.deadline.into_std());
    let waits = stop.with_me();
    let done = later(s, call, work(stop));
    async move {
        let _waits = waits;
        done.await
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
    // A root's project is reached as a call's `project` is: the backend's own (for a project backend), and one the
    // plugin is on in. Otherwise P1's backend could read P2's folder, or a plugin turned off in P2 use P2's setting.
    let record = registry.record(&key.plugin).ok_or_else(|| WireError::new(ErrorCode::Refused, "no such plugin"))?;
    let reached =
        |p: &agentloft_protocol::ProjectId| key.project.as_ref().is_none_or(|mine| mine == p) && record.on.contains(p);
    let granted = match root {
        FileRoot::Project { project } => {
            let project = project.as_ref().or(key.project.as_ref()).ok_or_else(|| {
                WireError::new(ErrorCode::BadParams, "an app plugin names the project").because("noProject")
            })?;
            registry.project_root(&key.plugin, project).filter(|_| reached(project))
        }
        FileRoot::Setting { key: setting, project } => {
            let p = project.as_ref().or(key.project.as_ref());
            registry.setting_root(&key.plugin, p, setting).filter(|_| p.is_none_or(reached))
        }
    };
    let granted =
        granted.ok_or_else(|| WireError::new(ErrorCode::Refused, "no folder is granted there").because("noRoot"))?;
    s.plugins.fence.root(&granted)
}

fn rel(path: &str) -> Result<RelPath, WireError> {
    if path.is_empty() || path == "." { Ok(RelPath::root()) } else { RelPath::parse(path).map_err(Refusal::wire) }
}

fn read(p: HostFilesReadParams, until: tokio::time::Instant) -> Work<HostFilesReadResult> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let rel = rel(&p.path)?;
            let max = p.max_bytes.map_or(FILE_MAX, |m| u64::from(m).min(FILE_MAX));
            let (file, st) = blocking(move || files::read(&root, &rel, max).map_err(Refusal::wire)).await?;
            let (bytes, stream) = answer_bytes(&s, &key, file, st.size as u64, until).await?;
            Ok(HostFilesReadResult { revision: st.revision, size: st.size, bytes, stream })
        }
        .boxed()
    })
}

/// A file's bytes as an answer carries them: inline up to 1 MiB, else a stream the daemon writes on the link, aborted
/// when it is not read by `until` (the call's deadline) and [`STREAM_GRACE`].
pub(super) async fn answer_bytes(
    s: &State,
    key: &HostKey,
    file: std::fs::File,
    size: u64,
    until: tokio::time::Instant,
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
    let (id, mut sink) = s.plugins.streams.send_answer(key)?;
    let mut src = tokio::fs::File::from_std(file).take(size);
    // Dropped unfinished at the end of the time, the sink aborts the stream.
    tokio::spawn(tokio::time::timeout_at(until + STREAM_GRACE, async move {
        let _ = tokio::io::copy(&mut src, &mut sink).await;
        let _ = sink.shutdown().await;
    }));
    Ok((None, Some(id)))
}

/// Bytes kept in memory (a fetch's body) as an answer carries them; a stream as [`answer_bytes`] sends it.
pub(super) async fn answer_vec(
    s: &State,
    key: &HostKey,
    bytes: Vec<u8>,
    until: tokio::time::Instant,
) -> Result<(Option<String>, Option<StreamId>), WireError> {
    if bytes.len() as u64 <= INLINE_MAX {
        return Ok((Some(b64::encode(&bytes)), None));
    }
    let (id, mut sink) = s.plugins.streams.send_answer(key)?;
    tokio::spawn(tokio::time::timeout_at(until + STREAM_GRACE, async move {
        let _ = sink.write_all(&bytes).await;
        let _ = sink.shutdown().await;
    }));
    Ok((None, Some(id)))
}

/// A stream the backend writes, read on a blocking thread as a plain reader, until the call's deadline: a stream that
/// stalls fails the read then, so it never holds the thread longer than the call.
/// It holds one of the daemon's [`STREAM_FED_MAX`](crate::plugins::hub::STREAM_FED_MAX) places while it lives.
pub(super) struct Bridge {
    src: crate::plugins::ports::ByteSource,
    rt: tokio::runtime::Handle,
    until: tokio::time::Instant,
    _place: tokio::sync::OwnedSemaphorePermit,
    _mine: crate::plugins::fetch::Slot,
}

impl Bridge {
    /// The backend's stream `id`, on the current runtime (call it from the async handler, before going to a blocking
    /// thread); refused `busy` when the daemon already runs as much stream-fed work as it allows.
    pub fn open(s: &State, key: &HostKey, id: StreamId, until: tokio::time::Instant) -> Result<Bridge, WireError> {
        let busy = |message: &str| {
            let mut e = WireError::new(ErrorCode::Limited, message).because("busy");
            e.retry_ms = Some(100);
            e
        };
        let mine = STREAM_FED_PER_PLUGIN_SLOTS
            .try_take(&key.plugin.0)
            .ok_or_else(|| busy("this plugin is sending as many streams as it may"))?;
        let place = s
            .plugins
            .stream_fed
            .clone()
            .try_acquire_owned()
            .map_err(|_| busy("the daemon is reading as many streams as it allows"))?;
        let src = s.plugins.streams.receive(key, id)?;
        Ok(Bridge { src, rt: tokio::runtime::Handle::current(), until, _place: place, _mine: mine })
    }
}

impl Read for Bridge {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let (src, until) = (&mut self.src, self.until);
        self.rt.block_on(async move {
            tokio::time::timeout_at(until, src.read(buf))
                .await
                .unwrap_or_else(|_| Err(std::io::ErrorKind::TimedOut.into()))
        })
    }
}

fn write(p: HostFilesWriteParams, until: tokio::time::Instant) -> Work<RevisionResult> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let rel = rel(&p.path)?;
            let if_revision = files::IfRevision::from_wire(p.if_revision);
            let private = p.private.unwrap_or(false);
            let mut src: Box<dyn Read + Send> = match (p.bytes, p.stream) {
                (Some(text), None) => Box::new(std::io::Cursor::new(b64::decode(&text)?)),
                (None, Some(id)) => Box::new(Bridge::open(&s, &key, id, until)?),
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

fn list(p: HostFilesListParams, stop: Stop) -> Work<HostFilesListResult> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let rel = rel(&p.path)?;
            let limit = p.limit.map_or(files::LIST_PAGE, |l| l as usize);
            let listing = blocking(move || {
                files::list(&root, &rel, p.after.as_deref(), limit, p.ignored, &stop).map_err(Refusal::wire)
            })
            .await?;
            Ok(listing.into())
        }
        .boxed()
    })
}

fn search(p: HostFilesSearchParams, stop: Stop) -> Work<HostFilesSearchResult> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let slot = SEARCHES.try_take(&slot_key(&key)).ok_or_else(|| {
                let mut e = busy();
                e.message = "2 searches are running for this backend".into();
                e
            })?;
            // What was found by then is an answer; the call's own end would be none.
            let stop = stop.sooner(std::time::Instant::now() + SEARCH_TIME);
            blocking(move || {
                let _slot = slot;
                let limit = p.limit.map_or(search::FOUND_MAX, |l| l as usize);
                let what = search::Search { words: &p.words, limit, ignored: p.ignored };
                search::search(&root, &what, &stop).map_err(Refusal::wire)
            })
            .await
        }
        .boxed()
    })
}

fn make_folder(p: HostFilesPathParams) -> Work<Empty> {
    Box::new(move |s, key| {
        async move {
            let root = root_of(&s, &key, &p.root)?;
            let rel = rel(&p.path)?;
            blocking(move || files::make_folder(&root, &rel).map_err(Refusal::wire)).await?;
            Ok(Empty {})
        }
        .boxed()
    })
}

/// The act of the person's that the call `cause` brought to this backend, while its handler runs.
pub(super) fn click_of(s: &State, who: &Identity, cause: Option<CallId>) -> Option<Arc<Click>> {
    s.plugins.hosts.click_of(&host_of(who).ok()?, cause?)
}

/// Asks the person in the window of their click, and moves to the Trash what they were asked about.
async fn trash(
    s: &Arc<State>,
    call: &Call,
    act: Option<Arc<Click>>,
    p: HostFilesTrashParams,
) -> Result<HostFilesTrashResult, WireError> {
    let key = host_of(&call.identity)?;
    let connection = ConnectionId(cause_client(call.cause.as_ref(), p.client)?);
    let (root, rel) = (root_of(s, &key, &p.root)?, rel(&p.path)?);
    let folder = root.real().display().to_string();
    let slot = IN_FLIGHT.try_take(&slot_key(&key)).ok_or_else(busy)?;
    let clicked = s.plugins.clock.now();
    let act = act.filter(|act| act.is_good(clicked, &Use::Other)).ok_or_else(trash::no_click)?;
    let named = rel.clone();
    let since = s.transfers.replaced.now();
    let counting = Stop::at(std::time::Instant::now() + COUNT_TIME);
    let item = blocking(move || {
        let _slot = slot;
        trash::look(&root, &named, &counting).map_err(Refusal::wire)
    })
    .await?;
    let (project, folder) = match &p.root {
        FileRoot::Project { project } => (project.clone().or_else(|| key.project.clone()), None),
        FileRoot::Setting { .. } => (None, Some(folder)),
    };
    let ask = TrashAskData {
        ask: 0,
        plugin: key.plugin.clone(),
        path: item.path.clone(),
        project,
        folder,
        kind: item.kind,
        files: item.files,
        more: item.more,
    };
    // One act, one question: whichever call gets there first has it, and a "no" does not give it back.
    if !s.plugins.trash.asks.ask(connection, ask, || act.take(clicked, Use::Other)).await? {
        return Ok(HostFilesTrashResult { trashed: false });
    }
    // Minutes may have gone by: the grant is asked for again, and whether this is what the person was asked about.
    // The person's own text, saved as the keys left it for the question, makes no other file of it.
    let (root, bin) = (root_of(s, &key, &p.root)?, s.plugins.trash.bin.clone());
    let item = item.followed(&s.transfers.replaced, since);
    blocking(move || trash::put(&root, &rel, &item, &bin).map_err(Refusal::wire)).await?;
    Ok(HostFilesTrashResult { trashed: true })
}

/// An effect on a file the plugin itself keeps (ADR 0070), in the window of the person's click: one file for one click.
fn own_effect(
    s: &State,
    caller: &Caller,
    project: Option<ProjectId>,
    key: &str,
    client: u32,
    effect: impl FnOnce(ProjectId, String) -> Effect,
) -> Result<Empty, HandlerError> {
    let me = host_of(&caller.identity).map_err(HandlerError)?;
    if !own::is_key(key) {
        return Err(HandlerError::bad_params("a file's key is 1 to 100 letters, digits, dots, dashes or underscores"));
    }
    let client = cause_client(caller.cause().as_ref(), client).map_err(HandlerError)?;
    let project = project.or(me.project).ok_or_else(|| {
        HandlerError(WireError::new(ErrorCode::BadParams, "an app plugin names the project").because("noProject"))
    })?;
    let path = Own { plugin: me.plugin.clone(), key: key.to_string() }.address();
    let act = click_of(s, &caller.identity, caller.cause_call());
    s.plugins
        .effects
        .send_once(ConnectionId(client), effect(project, path), &me.plugin, act.as_deref())
        .map_err(HandlerError)?;
    Ok(Empty {})
}

/// Has the window of the person's click do something with a file of the project. The path goes to that window as the
/// plugin gave it: the window asks the daemon about it as the person, and the plugin does not hear what came of it.
pub(super) fn show(
    s: &State,
    caller: &Caller,
    p: HostFilesShowParams,
    effect: impl FnOnce(ProjectId, String) -> Effect,
) -> Result<Empty, HandlerError> {
    let key = host_of(&caller.identity).map_err(HandlerError)?;
    // Only a file beneath the project, whatever a window would take: a file some plugin keeps itself is asked for by its own
    // plugin alone, by its key.
    if p.path.starts_with(PLUGIN_FILE) {
        return Err(HandlerError(Refusal::Outside.wire()));
    }
    RelPath::parse(&p.path).map_err(|e| HandlerError(e.wire()))?;
    let client = cause_client(caller.cause().as_ref(), p.client).map_err(HandlerError)?;
    let project = p.project.or(key.project).ok_or_else(|| {
        HandlerError(WireError::new(ErrorCode::BadParams, "an app plugin names the project").because("noProject"))
    })?;
    let act = click_of(s, &caller.identity, caller.cause_call());
    s.plugins
        .effects
        .send_once(ConnectionId(client), effect(project, p.path), &key.plugin, act.as_deref())
        .map_err(HandlerError)?;
    Ok(Empty {})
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
            blocking(move || crate::files::moved::rename(&s, &root, &from, &to).map_err(Refusal::wire)).await?;
            Ok(Empty {})
        }
        .boxed()
    })
}

fn read_outside(p: HostFilesReadOutsideParams, until: tokio::time::Instant) -> Work<HostFilesReadResult> {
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
            let (bytes, stream) = answer_bytes(&s, &key, file, st.size as u64, until).await?;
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
    let sub = subs.add(move || abort.abort()).ok_or_else(crate::plugins::ports::subs_full)?;
    let _ = sub_tx.send(sub);
    Ok(SubResult { sub })
}

/// Base64 (RFC 4648, with padding), as the wire carries bytes.
pub(super) mod b64 {
    use agentloft_protocol::{ErrorCode, WireError};
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;

    pub fn encode(bytes: &[u8]) -> String {
        STANDARD.encode(bytes)
    }

    pub fn decode(text: &str) -> Result<Vec<u8>, WireError> {
        STANDARD.decode(text).map_err(|_| WireError::new(ErrorCode::BadParams, "not base64"))
    }
}

#[cfg(test)]
#[path = "files_tests.rs"]
pub(crate) mod tests;
