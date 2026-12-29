//! The plugin runtime's ports: each area of the runtime behind one trait, so the router, the handlers and the tests
//! reach them the same way, and an area not built yet is a stub that refuses ([`not_built`]). The hub
//! ([`super::hub::Hub`]) holds one of each.
//!
//! Every port answers with a [`WireError`] when it refuses, so a handler passes the refusal on as it is.

use std::collections::{BTreeSet, HashMap};
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use agentloft_protocol::{
    BlobRef, CallFrom, CallId, CallPayload, ChildId, Effect, ErrorCode, FileInfo, HoldId, HostReadyResult, HostStatus,
    HostViewsOpenParams, HostViewsOpenResult, HostViewsSetParams, InstanceId, PlacementId, PlacementInfo, PluginId,
    ProjectId, SecretState, StopReason, StreamId, SubId, ViewAttachResult, ViewDirtyParams, ViewInfo, ViewShownParams,
    WireError, reason,
};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use tokio::sync::{broadcast, watch};

use super::click::Click;
use super::record::PluginRecord;
use crate::router::ConnectionId;

/// The answer a part of the runtime this daemon does not have yet gives: `unavailable`, reason `notBuilt`.
pub fn not_built() -> WireError {
    WireError::new(ErrorCode::Unavailable, "not built yet").because(reason::NOT_BUILT)
}

/// The most a plugin's message may carry (a call's params or result, a post, a signal's data), serialized.
pub const MAX_PLUGIN_DATA: usize = agentloft_protocol::MAX_PLUGIN_MESSAGE;

/// The one size check every handler that takes plugin data runs: above the cap the call is `limited`, reason
/// `tooBig` (bigger goes by blob or stream); nothing is ever cut.
pub fn within_message_cap(data: &serde_json::Value) -> Result<(), WireError> {
    within_cap(data, MAX_PLUGIN_DATA)
}

/// [`within_message_cap`] with another cap (a command's answer carries its output, 1 MiB each way, as base64).
pub fn within_cap(data: &serde_json::Value, max: usize) -> Result<(), WireError> {
    let mut counter = Counter { n: 0, max };
    // Serializing into a counter: nothing is allocated for the size.
    let fits = serde_json::to_writer(&mut counter, data).is_ok() && counter.n <= max;
    if fits {
        Ok(())
    } else {
        Err(WireError::new(ErrorCode::Limited, "above 1 MiB: send it as a blob or a stream").because(reason::TOO_BIG))
    }
}

/// Counts bytes; refuses past the cap, so a huge value stops early.
struct Counter {
    n: usize,
    max: usize,
}

impl std::io::Write for Counter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.n += buf.len();
        if self.n > self.max {
            return Err(std::io::Error::other("above the cap"));
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// ---- the records ------------------------------------------------------------------------------------------------

/// The plugin records, kept in the domain's memory beside its other records (read by every grant check, never from
/// SQLite on a hot path). The registry is the one writer; [`Lookup::grant`](crate::access::Lookup) and `resolve`
/// read them.
pub trait PluginRecords: Send + Sync {
    /// Adds or replaces a record (installed, enabled or disabled somewhere, a grant changed).
    fn set_plugin(&self, record: Arc<PluginRecord>);
    /// The plugin is gone: nobody from the next call on.
    fn remove_plugin(&self, id: &PluginId);
    fn plugin(&self, id: &PluginId) -> Option<Arc<PluginRecord>>;
    fn plugins(&self) -> Vec<Arc<PluginRecord>>;
}

// ---- the registry -----------------------------------------------------------------------------------------------

/// A folder a grant covers, from the stored approval (for `$project` too): its canonical path, whether it may be
/// written, and the paths under it the write deny list lets through.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Granted {
    pub path: PathBuf,
    pub write: bool,
    pub also: Vec<String>,
}

/// What re-reading a linked plugin's manifest found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reloaded {
    /// Same or narrower: the record was updated.
    Current,
    /// Wider: the old manifest and grants stay in force until the person approves.
    NeedsApproval,
}

/// The installed plugins: a facade over [`PluginRecords`] plus what the package folders hold.
pub trait Registry: Send + Sync {
    fn record(&self, id: &PluginId) -> Option<Arc<PluginRecord>>;
    /// The plugins turned on in a project.
    fn on_in(&self, project: &ProjectId) -> Vec<PluginId>;
    /// Where its package is; none for an unknown plugin.
    fn package_dir(&self, id: &PluginId) -> Option<PathBuf>;
    /// Its data folder: the app host's, or a project host's.
    fn data_dir(&self, id: &PluginId, project: Option<&ProjectId>) -> Option<PathBuf>;
    /// The folder a `folder` setting grants.
    fn setting_root(&self, id: &PluginId, project: Option<&ProjectId>, key: &str) -> Option<Granted>;
    /// The project's folder as the plugin's `$project` grant covers it.
    fn project_root(&self, id: &PluginId, project: &ProjectId) -> Option<Granted>;
    /// The plugin picked to provide a service in a project.
    fn provider(&self, project: &ProjectId, service: &str) -> Option<PluginId>;
    /// The plugin a command name belongs to.
    fn command(&self, name: &str) -> Option<PluginId>;
    /// Re-reads a linked plugin's manifest before a start or a restart.
    fn reload_linked(&self, id: &PluginId) -> Result<Reloaded, WireError>;
    /// Ticks on every change to the records.
    fn changes(&self) -> watch::Receiver<u64>;
    /// The app plugins whose backend runs all the time ([`PluginRecord::keeps_running`]).
    fn kept(&self) -> Vec<PluginId> {
        Vec::new()
    }
    /// The hosts the plugin's `net` grant names for a backend: the manifest's own, and under each `$setting:<key>`
    /// it names, the hosts an owner saved in that setting (ADR 0027). Never `public`.
    fn net_hosts(&self, id: &PluginId, _project: Option<&ProjectId>) -> Vec<String> {
        self.record(id).map(|r| literal_hosts(&r.manifest.capabilities.net)).unwrap_or_default()
    }
    /// The plugin manager the `plugin.*` handlers act through; none when the registry is not built.
    fn manager(&self) -> Option<Arc<crate::plugins::registry::Plugins>> {
        None
    }
}

/// The host names a `net` list spells out: not `public` (the daemon's fetch) and not a `$setting:` entry.
pub fn literal_hosts(net: &[String]) -> Vec<String> {
    net.iter().filter(|h| *h != "public" && !h.starts_with('$')).cloned().collect()
}

// ---- the hosts --------------------------------------------------------------------------------------------------

/// One backend: an app plugin's, or a project plugin's in one project.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct HostKey {
    pub plugin: PluginId,
    pub project: Option<ProjectId>,
}

/// What keeps a backend running while it is idle.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum HoldKind {
    View(InstanceId),
    Watch(SubId),
    Timer(String),
    Process(ChildId),
    /// The backend's own `host.hold`.
    Asked(HoldId),
    /// An adapter's agent running in a terminal.
    Agent(agentloft_protocol::TerminalId),
    /// A sign-in that waits for the person: the call that began it is answered long before.
    SignIn,
    /// The plugin's own `keepRunning`, while it is on anywhere: it outlives a crash and a stop.
    Kept,
}

/// A hold, released when dropped.
pub struct HoldGuard(Option<Box<dyn FnOnce() + Send>>);

impl HoldGuard {
    pub fn new(release: impl FnOnce() + Send + 'static) -> HoldGuard {
        HoldGuard(Some(Box::new(release)))
    }
}

impl Drop for HoldGuard {
    fn drop(&mut self) {
        if let Some(release) = self.0.take() {
            release();
        }
    }
}

/// The most subscriptions (watches and handles, every kind together) one backend holds open at once.
pub const SUBS_MAX: usize = 256;

/// What a handler answers when [`Subs::add`] refuses: the backend holds [`SUBS_MAX`] open.
pub fn subs_full() -> WireError {
    let mut e = WireError::new(ErrorCode::Limited, format!("this backend holds {SUBS_MAX} open watches and handles"));
    e.retry_ms = Some(1000);
    e.because("busy")
}

/// A backend's open subscriptions (watches and handles): each has an id and what ends it on the daemon's side,
/// run when it is removed or when the backend ends.
#[derive(Default)]
pub struct Subs {
    inner: Mutex<SubsInner>,
}

#[derive(Default)]
struct SubsInner {
    last: u32,
    open: HashMap<SubId, Box<dyn FnOnce() + Send>>,
}

impl Subs {
    /// A new run's subscriptions, numbered on from `prev`'s: an id never repeats across a backend's runs, so a late
    /// signal or end of the old run's never lands on one of the new run's.
    pub fn after(prev: &Subs) -> Subs {
        let last = prev.inner.lock().expect("subs lock").last;
        Subs { inner: Mutex::new(SubsInner { last, open: HashMap::new() }) }
    }

    /// A new subscription; `on_drop` ends it on the daemon's side. None, with `on_drop` run at once, when the backend
    /// holds [`SUBS_MAX`] open (answer [`subs_full`]).
    pub fn add(&self, on_drop: impl FnOnce() + Send + 'static) -> Option<SubId> {
        let mut s = self.inner.lock().expect("subs lock");
        if s.open.len() >= SUBS_MAX {
            drop(s);
            on_drop();
            return None;
        }
        s.last = s.last.checked_add(1)?;
        let id = SubId(s.last);
        s.open.insert(id, Box::new(on_drop));
        Some(id)
    }

    /// Ends one; false when it was not open.
    pub fn remove(&self, sub: SubId) -> bool {
        let gone = self.inner.lock().expect("subs lock").open.remove(&sub);
        gone.map(|end| end()).is_some()
    }

    pub fn is_open(&self, sub: SubId) -> bool {
        self.inner.lock().expect("subs lock").open.contains_key(&sub)
    }

    /// Ends every one (the backend stopped).
    pub fn clear(&self) {
        let all: Vec<_> = self.inner.lock().expect("subs lock").open.drain().map(|(_, end)| end).collect();
        for end in all {
            end();
        }
    }
}

/// The backends: started on demand, called, held, stopped.
pub trait Hosts: Send + Sync {
    /// Calls a backend, starting it if needed; the answer or the error, by `deadline`.
    fn call(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<CallFrom>,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>>;
    /// [`Hosts::call`] with the act of the person's that it carries: its handler may use it, while the call is pending.
    fn call_with(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<CallFrom>,
        act: Option<Arc<Click>>,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>> {
        let _ = act;
        self.call(key, what, from, deadline)
    }
    /// The act a call still pending to this backend carries.
    fn click_of(&self, _key: &HostKey, _call: CallId) -> Option<Arc<Click>> {
        None
    }
    /// An unanswered call to a running backend; dropped when it is not running (never starts one).
    fn notify(&self, key: &HostKey, what: CallPayload, from: Option<CallFrom>);
    /// An answered call to a running backend, pending until its answer or `deadline` (so its handler's ctx calls
    /// name it); refused when it is not running (never starts one).
    fn call_running(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<CallFrom>,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>> {
        let _ = (key, what, from, deadline);
        async { Err(not_built()) }.boxed()
    }
    /// A watch's change or a handle's outcome, to a running backend.
    fn signal(&self, key: &HostKey, sub: SubId, data: serde_json::Value);
    /// Who caused a call still pending to this backend: what a `for` names.
    fn pending(&self, key: &HostKey, call: CallId) -> Option<CallFrom>;
    /// Keeps a running backend from its idle stop; refused when it is not running.
    fn hold(&self, key: &HostKey, kind: HoldKind) -> Result<HoldGuard, WireError>;
    fn status(&self, plugin: &PluginId) -> Vec<HostStatus>;
    /// Each backend's new state, with its plugin.
    fn changes(&self) -> broadcast::Receiver<agentloft_protocol::HostChangedData>;
    /// Stops a plugin's backends (one project's, or all of them).
    fn stop(&self, plugin: &PluginId, project: Option<&ProjectId>, reason: StopReason) -> BoxFuture<'static, ()>;
    /// While the guard lives, the backends a turn-off ends (one project's, or all of the plugin's) do not start: a
    /// trigger between the stop and the plugin recorded off starts nothing.
    fn turning_off(&self, plugin: &PluginId, project: Option<&ProjectId>) -> HoldGuard {
        let _ = (plugin, project);
        HoldGuard::new(|| {})
    }
    /// Stops a plugin's backends, then starts again those still held.
    fn restart(&self, plugin: &PluginId, reason: StopReason) -> BoxFuture<'static, ()>;
    /// As [`Hosts::restart`], narrowed to the backend that serves `project` (a project plugin's backend there, an app
    /// plugin's one backend); none: all of them.
    fn restart_where(
        &self,
        plugin: &PluginId,
        project: Option<&ProjectId>,
        reason: StopReason,
    ) -> BoxFuture<'static, ()> {
        let _ = project;
        self.restart(plugin, reason)
    }
    /// From now on the backends of the plugins that keep running ([`Registry::kept`]) are started, and started again.
    /// Answers at once: nobody waits for them.
    fn keep_running(&self) {}
    /// The daemon is exiting: stop every backend by `by`; none starts any more.
    fn stop_all(&self, by: Instant) -> BoxFuture<'static, ()>;
    /// A running backend's subscriptions.
    fn subs(&self, key: &HostKey) -> Option<Arc<Subs>>;

    // What the backend's own link calls (`host.*`). A stand-in that has no backends refuses.

    /// `host.ready` arrived on this backend's link: what it is answered with.
    fn ready(&self, _key: &HostKey) -> Result<HostReadyResult, WireError> {
        Err(not_built())
    }
    /// `host.reply`: the answer to a call still pending; `refused` for one that is not.
    fn reply(
        &self,
        _key: &HostKey,
        _call: CallId,
        _answer: Result<serde_json::Value, WireError>,
    ) -> Result<(), WireError> {
        Err(not_built())
    }
    /// `host.hold`: an explicit hold, kept until `host.release` or the backend ends (8 a backend: `limited`).
    fn hold_asked(&self, _key: &HostKey, _reason: String) -> Result<HoldId, WireError> {
        Err(not_built())
    }
    /// `host.release`.
    fn release(&self, _key: &HostKey, _hold: HoldId) -> Result<(), WireError> {
        Err(not_built())
    }
}

// ---- bytes ------------------------------------------------------------------------------------------------------

pub type ByteSink = Pin<Box<dyn tokio::io::AsyncWrite + Send>>;
pub type ByteSource = Pin<Box<dyn tokio::io::AsyncRead + Send>>;

/// Byte streams on a backend's link (above 1 MiB, and a child's input and output).
pub trait Streams: Send + Sync {
    /// A new stream the daemon writes to the backend.
    fn send(&self, key: &HostKey) -> Result<(StreamId, ByteSink), WireError>;
    /// A new stream that answers a call (a file's or a blob's bytes, a fetched body): the backend must have read it
    /// within the link's `ANSWER_DRAIN` of its opening, or it is aborted and the daemon drops what it holds.
    fn send_answer(&self, key: &HostKey) -> Result<(StreamId, ByteSink), WireError> {
        self.send(key)
    }
    /// A stream the backend opened and writes.
    fn receive(&self, key: &HostKey, id: StreamId) -> Result<ByteSource, WireError>;
}

// ---- files ------------------------------------------------------------------------------------------------------

/// How a file is opened under a grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Open {
    Read,
    /// A folder, to list or watch.
    Dir,
}

/// Every file a plugin reaches, opened under its grant and never outside it.
pub trait Fence: Send + Sync {
    /// A grant's folder, opened: every lookup beneath it goes through the fence, and agentloft's data folder (and the
    /// system trees) beneath it is refused.
    fn root(&self, root: &Granted) -> Result<super::fence::Root, WireError>;
    fn open(&self, root: &Granted, rel: &Path, how: Open) -> Result<OwnedFd, WireError>;
    /// A folder under the grant, as a path for a child's working folder.
    fn dir(&self, root: &Granted, rel: &Path) -> Result<PathBuf, WireError>;
    /// A file the person picked outside every grant.
    fn outside(&self, path: &Path) -> Result<OwnedFd, WireError>;
}

/// Blobs: bytes for pages and services, each its plugin's.
pub trait Blobs: Send + Sync {
    fn put(&self, plugin: &PluginId, kind: &str, bytes: &[u8]) -> Result<BlobRef, WireError> {
        self.put_from(plugin, kind, bytes.len() as u64, &mut &bytes[..])
    }
    /// A blob of `size` bytes read from `src` as they come (it blocks: off the async workers). The type, the size and
    /// the plugin's room are checked before the first byte is read, and nothing is held in memory.
    fn put_from(
        &self,
        plugin: &PluginId,
        kind: &str,
        size: u64,
        src: &mut dyn std::io::Read,
    ) -> Result<BlobRef, WireError>;
    /// `None`: unknown, or not this plugin's to read. The ref answered is the store's (its size and type), never the
    /// caller's.
    fn open(&self, plugin: &PluginId, blob: &BlobRef) -> Option<(std::fs::File, BlobRef)>;
    /// A blob passed from one plugin to another (in a service call, result or event): `to` may read it from now on.
    /// False when `from` may not read it itself.
    fn share(&self, blob: &BlobRef, from: &PluginId, to: &PluginId) -> bool;
    /// Uninstall: every blob of `plugin`'s is deleted (a plugin it shared one with loses it too), and every share with
    /// it is dropped, so a later install under the same id reads none of them. It deletes files: off the async workers.
    fn remove_plugin(&self, plugin: &PluginId);
    /// Deletes the blobs past their hour. It deletes files: off the async workers.
    fn sweep(&self);
    /// The daemon stops: every blob is deleted, for none outlives it.
    fn clear(&self);
}

// ---- clients ----------------------------------------------------------------------------------------------------

/// What core does in a client for a plugin: the one limiter of links and the clipboard.
pub trait Effects: Send + Sync {
    /// Whether it acts at once there (a recent gesture); without one the window asks the person first.
    fn send(&self, connection: ConnectionId, effect: Effect, by: &PluginId) -> Result<bool, WireError>;
    /// [`Effects::send`] for a page: its one-click notice shows in `placement`'s frame.
    fn send_in(
        &self,
        connection: ConnectionId,
        effect: Effect,
        by: &PluginId,
        _placement: Option<PlacementId>,
    ) -> Result<(), WireError> {
        self.send(connection, effect, by).map(|_| ())
    }
    /// A person's gesture in this connection, now, in one plugin's page or on its button (an action press, a page
    /// message stamped with one): it lets that plugin's effects act at once, not another's (S17). `act`: the one it is of,
    /// where that is known; handed on to another plugin (ADR 0063), it lets nothing act at once here any more.
    fn gesture(&self, _connection: ConnectionId, _plugin: &PluginId, _act: Option<&Arc<Click>>) {}
    /// [`Effects::send`] for what is done once for each act of the person's (a file opened or shown): `act` is the one
    /// the call answers, and is used up. Without one the window asks first.
    fn send_once(
        &self,
        connection: ConnectionId,
        effect: Effect,
        by: &PluginId,
        act: Option<&Click>,
    ) -> Result<(), WireError> {
        let _ = act;
        self.send(connection, effect, by).map(|_| ())
    }
    /// The one act of a click that another plugin handed on (`act`, which it uses up): the plugin's sign-in page, or its own
    /// view to the front, at once. Refused (`noClick`) for anything else, and where the click is no good any more.
    fn send_handed(
        &self,
        _connection: ConnectionId,
        _effect: Effect,
        _by: &PluginId,
        _act: &Click,
    ) -> Result<(), WireError> {
        Err(not_built())
    }
    /// Nothing came of a click that `by` was handed: its window counts it as used.
    fn nothing_came(&self, _connection: ConnectionId, _by: &PluginId) {}
}

/// Plugins' actions (§9): what clients draw, a person's press, a backend's state and watch.
pub trait Actions: Send + Sync {
    /// Every action with its targets and their state, as owners' clients draw them.
    fn infos(&self) -> Vec<agentloft_protocol::ActionInfo> {
        Vec::new()
    }
    /// `action.press` from an owner's client: refused unless the daemon shows that button there; else the backend's
    /// answer, by `deadline`.
    fn press(
        &self,
        _connection: ConnectionId,
        _from: CallFrom,
        _p: agentloft_protocol::ActionPressParams,
        _deadline: Instant,
    ) -> BoxFuture<'static, Result<(), WireError>> {
        Box::pin(std::future::ready(Err(not_built())))
    }
    /// `host.actions.update` from a backend.
    fn update(&self, _by: &HostKey, _p: agentloft_protocol::HostActionsUpdateParams) -> Result<(), WireError> {
        Err(not_built())
    }
    /// The targets one of the backend's actions shows on now (in its reach), hidden ones too.
    fn targets(&self, _by: &HostKey, _action: &str) -> Result<Vec<agentloft_protocol::ActionTarget>, WireError> {
        Err(not_built())
    }
    /// Ticks after any action's targets or state changed.
    fn changes(&self) -> watch::Receiver<u64> {
        watch::channel(0).1
    }
}

/// The client connection attaching to a placement, as `view.attach` sees it.
#[derive(Debug, Clone)]
pub struct Attacher {
    pub connection: ConnectionId,
    /// Who it is: its view ticket is this identity's.
    pub identity: crate::access::Identity,
    /// Its `From` (the principal, the connection as `client`).
    pub from: CallFrom,
    /// A guest's instance never gets `params`.
    pub guest: bool,
    /// The `#al=` fragment's theme and scheme words, as the client's settings name them.
    pub look: (String, String),
}

/// The views placed and shown: the placements (through the domain), each client's instances, the backend's side.
pub trait Views: Send + Sync {
    /// The projects where an owner client shows a view of some plugin.
    fn shown_projects(&self) -> BTreeSet<ProjectId>;
    /// A plugin was disabled, removed or updated: its placements close, except in the projects it is still on in
    /// with the same manifest (a disable in one project closes that project's).
    fn removed(&self, plugin: &PluginId);
    /// A plugin was updated: every placement of it closes (`closed { how: "plugin" }`), settings pages too, in every
    /// project it is still on in, so the new code's views start afresh. Its panels alone stay where the person has them
    /// (ADR 0072), with a new page and nothing of what the old code said of them; one they closed stays closed.
    fn updated(&self, _plugin: &PluginId) {}
    /// A project is being removed: every placement in it closes (`closed { how: "project" }`), while its layout is
    /// still there.
    fn project_removed(&self, _project: &ProjectId) {}
    /// Puts each of the plugin's panels (its views with the host `zone`) last on its strip, in a project the plugin just came
    /// on in (ADR 0072). One that is there already stays where it is; one that cannot be placed is left out.
    fn place_panels(&self, _plugin: &PluginId, _project: &ProjectId) {}
    /// One panel of a plugin that is on in the project, for the person who asks for it: where it is, else placed as
    /// [`Views::place_panels`] does.
    fn panel(&self, _plugin: &PluginId, _project: &ProjectId, _view: &str) -> Result<PlacementId, WireError> {
        Err(not_built())
    }
    /// `host.views.open` from a backend.
    fn open(&self, by: &HostKey, p: HostViewsOpenParams) -> Result<HostViewsOpenResult, WireError>;
    /// Closes a placement; `how` is what its backend's `closed` outcome says (`person`, `plugin`).
    fn close(&self, placement: PlacementId, how: &str) -> Result<(), WireError>;
    fn raise(&self, placement: PlacementId) -> Result<(), WireError>;
    fn set(&self, p: HostViewsSetParams) -> Result<(), WireError>;
    /// A backend's placements (of one view, in one project).
    fn list(&self, by: &HostKey, view: Option<&str>, project: Option<&ProjectId>) -> Vec<PlacementInfo>;
    fn attach(&self, who: Attacher, placement: PlacementId) -> Result<ViewAttachResult, WireError>;
    /// Ends one of the connection's instances (`view.detach`, or `view.left` when its frame navigated).
    fn detach(&self, connection: ConnectionId, placement: PlacementId, instance: InstanceId) -> Result<(), WireError>;
    fn shown(&self, connection: ConnectionId, p: &ViewShownParams) -> Result<(), WireError>;
    fn dirty(&self, connection: ConnectionId, p: &ViewDirtyParams) -> Result<(), WireError>;
    /// A page asks for a link or the clipboard (`view.act`), in its own client.
    fn act(&self, _connection: ConnectionId, _p: &agentloft_protocol::ViewActParams) -> Result<(), WireError> {
        Err(not_built())
    }
    /// `view.post`: a page's message to its backend, from this client's own instance; answered when the backend's
    /// handler returns (a request's answer comes back as `view.message` with `re`, through [`Views::deliver`]).
    fn post(
        &self,
        _connection: ConnectionId,
        _p: agentloft_protocol::ViewPostParams,
        _deadline: Instant,
    ) -> BoxFuture<'static, Result<(), WireError>> {
        Box::pin(std::future::ready(Err(not_built())))
    }
    /// `host.views.post`: the backend's message to one live instance of its placement, to that client only.
    fn deliver(&self, _by: &HostKey, _p: agentloft_protocol::HostViewsPostParams) -> Result<(), WireError> {
        Err(not_built())
    }
    /// Before a placement closes: when an owner's client marks it changed, ask each such client
    /// (`view.askClose`) and wait for the first answer; `Ok` when it may close (nothing unsaved, or the person said
    /// close), `refused` reason `dirty` when the person kept it or nobody answered by `deadline` (S80).
    /// The live instances of the plugin's views, in `project` when it names one, of `view` when it names one.
    fn instances(
        &self,
        _plugin: &PluginId,
        _view: Option<&str>,
        _project: Option<&ProjectId>,
    ) -> Vec<agentloft_protocol::ViewInstanceInfo> {
        Vec::new()
    }
    /// Ticks after an instance starts, ends, or is shown or hidden. None here: never ticks.
    fn instance_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        tokio::sync::watch::channel(0).1
    }
    fn ask_close(&self, _placement: PlacementId, _deadline: Instant) -> BoxFuture<'static, Result<(), WireError>> {
        Box::pin(std::future::ready(Ok(())))
    }
    /// `view.answerClose`: one asked client's answer.
    fn answer_close(
        &self,
        _connection: ConnectionId,
        _p: &agentloft_protocol::ViewAnswerCloseParams,
    ) -> Result<(), WireError> {
        Err(not_built())
    }
    /// The connection closed: its instances end.
    fn disconnected(&self, connection: ConnectionId);
    /// Every placement as clients draw it (the owner's snapshot; each connection projects it).
    fn infos(&self) -> Vec<ViewInfo>;
    /// The plugin's standing settings view, when its manifest has one hosted in settings: an app plugin's with no
    /// project, a project plugin's in `project`.
    fn settings_view(&self, _plugin: &PluginId, _project: Option<&ProjectId>) -> Option<PlacementId> {
        None
    }
    /// The view of a file's opener in its pane, placed there once for the pane's generation; refused while the plugin
    /// cannot show it (off, gone, or without that opener), and for core's own card.
    fn file_view(&self, _file: &FileInfo) -> Result<PlacementId, WireError> {
        Err(not_built())
    }
    /// A file's pane closed or shows another file, or a plugin's openers changed: the views that show nothing now close.
    fn files_changed(&self) {}
    /// Who holds a view ticket, for which plugin; `None` for an unknown one. Whether it may still be used is the
    /// caller's check, at each request.
    fn holder(&self, _ticket: &str) -> Option<(crate::access::Identity, PluginId)> {
        None
    }
}

// ---- secrets ----------------------------------------------------------------------------------------------------

/// A secret's place: the plugin, the scope, and the name with its namespace (`secret:`, `setting:`, `oauth:`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SecretKey {
    pub plugin: PluginId,
    pub project: Option<ProjectId>,
    pub name: String,
}

/// The system's secret store; refuses while locked.
pub trait SecretStore: Send + Sync {
    fn get(&self, key: &SecretKey) -> Result<Option<String>, WireError>;
    fn set(&self, key: &SecretKey, value: &str) -> Result<(), WireError>;
    fn delete(&self, key: &SecretKey) -> Result<(), WireError>;
    fn state(&self) -> SecretState;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_message_above_the_cap_is_refused() {
        let at = "x".repeat(MAX_PLUGIN_DATA - 2);
        assert!(within_message_cap(&json!(at)).is_ok(), "exactly the cap (with its quotes) fits");
        let over = "x".repeat(MAX_PLUGIN_DATA - 1);
        let err = within_message_cap(&json!(over)).unwrap_err();
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Limited, Some(reason::TOO_BIG)));
        let deep = json!({"a": ["x".repeat(MAX_PLUGIN_DATA / 2), "y".repeat(MAX_PLUGIN_DATA / 2)]});
        assert!(within_message_cap(&deep).is_err(), "counted across the whole value");
    }

    /// One backend holds at most SUBS_MAX open subscriptions of every kind together: a loop of watches makes no
    /// unbounded tasks. A closed one frees its place.
    #[test]
    fn subs_are_capped_per_backend() {
        let subs = Subs::default();
        let open: Vec<SubId> = (0..SUBS_MAX).map(|_| subs.add(|| {}).expect("a place")).collect();
        let ended = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let e = ended.clone();
        assert!(subs.add(move || e.store(true, std::sync::atomic::Ordering::SeqCst)).is_none(), "one past the cap");
        assert!(ended.load(std::sync::atomic::Ordering::SeqCst), "a refused one is ended at once");
        assert!(subs.remove(open[0]));
        assert!(subs.add(|| {}).is_some());
        assert_eq!(subs_full().code, ErrorCode::Limited);
    }

    #[test]
    fn subs_end_once() {
        let ended = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let subs = Subs::default();
        let e = ended.clone();
        let a = subs.add(move || {
            e.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        let a = a.unwrap();
        let e = ended.clone();
        subs.add(move || {
            e.fetch_add(10, std::sync::atomic::Ordering::SeqCst);
        });
        assert!(subs.remove(a));
        assert!(!subs.remove(a), "once");
        subs.clear();
        assert_eq!(ended.load(std::sync::atomic::Ordering::SeqCst), 11);
        assert!(!subs.is_open(a));
    }

    #[test]
    fn a_hold_is_released_when_dropped() {
        let released = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let r = released.clone();
        drop(HoldGuard::new(move || r.store(true, std::sync::atomic::Ordering::SeqCst)));
        assert!(released.load(std::sync::atomic::Ordering::SeqCst));
    }
}
