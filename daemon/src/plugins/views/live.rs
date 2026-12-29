//! The views runtime: each client's instances of the placements, the plugin's overlay rate, and the backend's side
//! (`view.connect`, `view.disconnect`, `view.shown`, `view.hidden`, the hold a connected instance keeps, the
//! `closed` outcome on the handle's `sub`). The placements themselves are the domain's ([`Placements`]).
//!
//! The inner mutex is a leaf: nothing under it calls the domain, the hosts or the fanout; what it hands out (a
//! replaced instance and its hold) is dropped after it is released.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::handlers::overlay::SIZES;

use agentloft_protocol::HostViewsPostParams;
use agentloft_protocol::{
    CallPayload, Effect, ErrorCode, FileInfo, FileOpener, HandleOutcome, HostChangedData, HostState, HostStatus,
    HostViewsOpenParams, HostViewsOpenResult, HostViewsSetParams, InstanceId, Manifest, OpenerDecl, PlacementId,
    PlacementInfo, PluginId, PluginScope, ProjectId, ProtocolRight, SendTarget, SendTo, SubId, Target, ViewAct,
    ViewAnswerCloseParams, ViewAskClose, ViewAskCloseData, ViewAttachResult, ViewChanged, ViewChangedData, ViewDecl,
    ViewDirtyParams, ViewFile, ViewHost, ViewInfo, ViewMessage, ViewMessageData, ViewNotes, ViewPostParams,
    ViewRemoved, ViewRemovedData, ViewShownParams, WireError, Zone, reason,
};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;

use super::{OpenRate, Seen, Spot, host_at};
use crate::access::{Identity, Resolved};
use crate::plugins::click::Click;
use crate::plugins::instances::{Instance, Instances, Link};
use crate::plugins::ports::{Attacher, Effects, HoldKind, HostKey, Hosts, PluginRecords, Subs, Views};
use crate::plugins::record::PluginRecord;
use crate::plugins::tickets::Tickets;
use crate::ports::{
    Clock, Fanout, InFile, LayoutError, Model, NewPlacement, Opened, PlacementChange, PlacementRecord, Placements,
    broadcast,
};
use crate::router::{ConnectionId, HandlerError};

/// How long a backend has to answer `view.connect`.
pub const CONNECT_DEADLINE: Duration = Duration::from_secs(10);
/// A placement's title, at most, in characters (as a frame's).
pub const MAX_TITLE: usize = 80;
/// A badge, at most, in characters.
pub const MAX_BADGE: usize = 8;
/// A meta line, at most, in characters.
pub const MAX_META: usize = 120;
/// The key of the item a view with `notes` shows, at most, in characters.
pub const MAX_ITEM_KEY: usize = 200;
/// The panel a zone view opens in when its manifest names none.
pub const DEFAULT_ZONE: Zone = Zone::Right;

#[derive(Clone)]
pub struct Live {
    pub placements: Arc<dyn Placements>,
    pub records: Arc<dyn PluginRecords>,
    pub hosts: Arc<dyn Hosts>,
    pub model: Arc<dyn Model>,
    pub fanout: Arc<dyn Fanout>,
    pub clock: Arc<dyn Clock>,
    pub tickets: Arc<Tickets>,
    /// Links and the clipboard for a page (`view.act`), and the gestures its messages carry.
    effects: Arc<dyn Effects>,
    inner: Arc<Mutex<Inner>>,
    /// Ticks after an instance starts, ends, or is shown or hidden (`host.views.watch`).
    changes: Arc<tokio::sync::watch::Sender<u64>>,
}

#[cfg(test)]
#[path = "live_tests.rs"]
mod tests;

#[derive(Default)]
struct Inner {
    instances: Instances,
    rate: OpenRate,
    /// Tabs, zones and slots opened, by plugin, in the last minute.
    placed: OpenRate,
    /// Each open placement's handle: the backend run that opened or re-took it, and the `sub` its `closed` outcome
    /// goes on. Dropped when that run ends.
    subs: HashMap<PlacementId, Handle>,
    /// Connections that attached as a guest, and who.
    guests: HashMap<ConnectionId, Identity>,
    /// The person's last act in a page of each window, by the window's own number for it.
    acts: HashMap<ConnectionId, (u32, Arc<Click>)>,
    /// The close questions waiting for an answer, by id.
    asks: HashMap<u32, Ask>,
    last_ask: u32,
    /// Each backend's state as last told, with its run's marks, to tell a crash (running, then absent) from a stop on
    /// purpose, and a new run from the one seen.
    hosts: HashMap<HostKey, Seen>,
    /// Backends that crashed and wait out their backoff: their views read `restarting`.
    crashed: HashSet<HostKey>,
    /// The number of the last `view.connect` attempt.
    last_link: u64,
    /// Each connect on its way, by instance: its attempt, and its end for a message to wait on.
    linking: HashMap<InstanceId, (u64, Linked)>,
}

/// A connect's end, for any number of waiters.
type Linked = futures_util::future::Shared<BoxFuture<'static, ()>>;

/// A placement's handle. Sub ids start again on each run, so a handle is good only on the run that took it.
struct Handle {
    key: HostKey,
    sub: SubId,
    run: std::sync::Weak<Subs>,
}

/// A close question while its call waits: dropped with the call, it takes the question away.
/// Its end reaches the windows asked.
struct PendingAsk {
    inner: Arc<Mutex<Inner>>,
    fanout: Arc<dyn Fanout>,
    ask: u32,
}

impl Drop for PendingAsk {
    fn drop(&mut self) {
        let gone = self.inner.lock().expect("views lock").asks.remove(&self.ask);
        let Some(gone) = gone else { return };
        let data = ViewAskCloseData { placement: gone.placement, ask: self.ask };
        for connection in gone.asked {
            self.fanout.to(connection, &mut |_, outbox| {
                outbox.send_event::<agentloft_protocol::ViewAskEnded>(&data);
            });
        }
    }
}

/// A close question: the placement, the clients asked, and where the first answer goes.
struct Ask {
    placement: PlacementId,
    asked: HashSet<ConnectionId>,
    answer: Option<tokio::sync::oneshot::Sender<bool>>,
}

/// How long a page's plain message (no `req`) waits for its backend's handler.
const MESSAGE_DEADLINE: Duration = Duration::from_secs(10);

/// What every message between a page and its backend obeys: no top-level `$` key in an object (S79: core's own
/// words), and the message cap.
fn message_rules(data: &serde_json::Value) -> Result<(), WireError> {
    if data.as_object().is_some_and(|o| o.keys().any(|k| k.starts_with('$'))) {
        return Err(bad("a message's top-level keys never start with $"));
    }
    crate::plugins::ports::within_message_cap(data)
}

fn refused(why: &str) -> WireError {
    WireError::new(ErrorCode::Refused, why)
}

fn bad(why: impl Into<String>) -> WireError {
    WireError::new(ErrorCode::BadParams, why.into())
}

/// Words a backend sets, cleaned; `None` past `max` characters.
fn words(raw: &str, max: usize, what: &str) -> Result<String, WireError> {
    let clean = crate::label::clean(raw);
    if clean.chars().count() > max {
        return Err(bad(format!("{what} is longer than {max} characters")));
    }
    Ok(clean)
}

/// What a window shows of a view's backend, from its host's state.
fn backend_of(status: Option<&HostStatus>) -> agentloft_protocol::Backend {
    match status {
        Some(s) if s.state == HostState::Failed => agentloft_protocol::Backend::Stopped,
        // `restarts` counts restarts after crashes in a row: a start by need or a person's Restart is not one.
        Some(s) if s.state == HostState::Starting && s.restarts > 0 => agentloft_protocol::Backend::Restarting,
        _ => agentloft_protocol::Backend::Up,
    }
}

/// The opener that put a view in a file's pane, while the plugin still has it with that view.
pub fn opener_of<'a>(record: &'a PluginRecord, r: &PlacementRecord) -> Option<&'a OpenerDecl> {
    let at = r.file.as_ref()?;
    record.manifest.contributes.openers.iter().find(|o| o.id == at.opener && o.view == r.view)
}

/// The send default a view's windows see: what its plugin may send to. A view with `notes` is sent by core, with core's
/// own line, so a new tab needs no right and no line is ever declared.
fn offered(to: Option<&SendTo>, notes: bool, may_send: bool) -> Option<SendTo> {
    let to = to.filter(|to| may_send || (notes && matches!(to.target, SendTarget::NewTab { .. })))?;
    Some(SendTo { target: to.target.clone(), typed: to.typed.clone().filter(|_| !notes) })
}

/// The backend a placement's view talks to: the app host, or its project's.
/// A plugin's panels: its views with the host `zone`, whatever other hosts they have (ADR 0072). Each is placed under its
/// own id as the key, so the plugin that opens it with that key gets the same one.
pub fn panels(m: &Manifest) -> impl Iterator<Item = &ViewDecl> {
    m.contributes.views.iter().filter(|d| d.hosts.contains(&ViewHost::Zone))
}

fn host_key(record: &PluginRecord, project: Option<&ProjectId>) -> HostKey {
    let project = match record.scope() {
        PluginScope::App => None,
        PluginScope::Project => project.cloned(),
    };
    HostKey { plugin: record.id.clone(), project }
}

impl Live {
    /// Ends each guest's instance of a placement that guest may no longer see: its closure shrank, its plugin is no
    /// longer marked, or the place left the main area (D9, §10). Runs before any message moves either way, so a
    /// hidden plugin's page and a guest never exchange another one; the backend hears `view.disconnect`.
    fn prune_guests(&self) {
        let theirs: Vec<(ConnectionId, PlacementId, InstanceId, Identity)> = {
            let inner = self.inner();
            inner
                .instances
                .of_all()
                .filter_map(|i| Some((i.connection, i.placement, i.id, inner.guests.get(&i.connection)?.clone())))
                .collect()
        };
        // Read outside the views lock: the model takes its own.
        let gone: Vec<_> =
            theirs.into_iter().filter(|(_, placement, _, who)| !self.guest_may(who, *placement)).collect();
        if gone.is_empty() {
            return;
        }
        let ended: Vec<Instance> = {
            let mut inner = self.inner();
            gone.into_iter().filter_map(|(c, placement, id, _)| inner.instances.detach(c, placement, id)).collect()
        };
        self.ended(ended);
    }

    /// Tickets whose holder may no longer load their plugin's pages die (S23): a device revoked, a guest removed or its
    /// closure shrunk, a plugin off everywhere or uninstalled. Access that comes back mints a fresh one.
    fn prune_tickets(&self) {
        // Read outside the tickets' lock: the model and the records take their own.
        let dead: Vec<(Identity, PluginId)> = self
            .tickets
            .holders()
            .into_iter()
            .filter(|(who, plugin)| {
                let Some(grant) = self.model.grant(who) else { return true };
                self.records.plugin(plugin).is_none_or(|r| !crate::plugins::page_files::may_see(&grant, &r))
            })
            .collect();
        if !dead.is_empty() {
            self.tickets.forget(|who, plugin| dead.iter().any(|(w, p)| w == who && p == plugin));
        }
    }

    /// Whether a guest may still see a placement: what `allows` decides for `view.use` from the live grant.
    fn guest_may(&self, who: &Identity, placement: PlacementId) -> bool {
        let Some(grant) = self.model.grant(who) else { return false };
        let Some(seen) = self.model.resolve(&Target::View(placement)) else { return false };
        crate::access::allows(&grant, agentloft_protocol::Capability::ViewUse, &seen)
    }

    pub fn new(
        placements: Arc<dyn Placements>,
        records: Arc<dyn PluginRecords>,
        hosts: Arc<dyn Hosts>,
        model: Arc<dyn Model>,
        fanout: Arc<dyn Fanout>,
        clock: Arc<dyn Clock>,
    ) -> Live {
        Live {
            placements,
            records,
            hosts,
            model,
            fanout,
            clock,
            tickets: Arc::default(),
            effects: Arc::new(crate::plugins::fake::NotBuilt),
            inner: Arc::default(),
            changes: Arc::new(tokio::sync::watch::channel(0).0),
        }
    }

    /// Follows the backends' state: each change reaches the windows as `view.changed` for every placement whose
    /// backend it is, with the state the change carries (the page's onReconnect).
    pub fn follow_hosts(&self, mut changes: tokio::sync::broadcast::Receiver<HostChangedData>) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
        let me = self.clone();
        rt.spawn(async move {
            loop {
                let change = match changes.recv().await {
                    Ok(change) => change,
                    // Some changes were missed: every backend's state now stands for them.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        me.resync_hosts();
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                };
                me.host_changed(&change);
            }
        });
    }

    /// Each backend's state as it is now, as if just told: what a follower that lagged missed.
    fn resync_hosts(&self) {
        for record in self.records.plugins() {
            for host in self.hosts.status(&record.id) {
                self.host_changed(&HostChangedData { plugin: record.id.clone(), host });
            }
        }
    }

    /// Follows the plugins' manifests: a linked folder's change is taken with no approval when it asks for nothing more,
    /// so an opener may be gone, or have another view, while a file is open with it. Its window hears `view.removed`
    /// and asks for the file's view again.
    pub fn follow_plugins(&self, mut plugins: tokio::sync::watch::Receiver<u64>) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
        let me = self.clone();
        rt.spawn(async move {
            while plugins.changed().await.is_ok() {
                me.files_changed();
            }
        });
    }

    fn host_changed(&self, change: &HostChangedData) {
        let Some(record) = self.records.plugin(&change.plugin) else { return };
        let key = HostKey { plugin: change.plugin.clone(), project: change.host.project.clone() };
        let placements: Vec<PlacementRecord> = self
            .placements
            .placements_of(&change.plugin)
            .into_iter()
            .filter(|r| host_key(&record, r.project.as_ref()) == key)
            .collect();
        let state = change.host.state;
        // The run now current, if any: a late "ended" leaves its handles alone.
        let current = self.hosts.subs(&key);
        let replay = {
            let mut inner = self.inner();
            let now = Seen::of(&change.host);
            let missed = inner.hosts.get(&key).is_some_and(|before| before.ended_unseen(&now));
            let before = inner.hosts.insert(key.clone(), now);
            let was_running = before.as_ref().is_some_and(Seen::running);
            if state == HostState::Absent && was_running {
                inner.crashed.insert(key.clone());
            } else if state != HostState::Absent {
                inner.crashed.remove(&key);
            }
            let ids: BTreeSet<PlacementId> = placements.iter().map(|r| r.id).collect();
            let mine: Vec<InstanceId> =
                inner.instances.of_all().filter(|i| ids.contains(&i.placement)).map(|i| i.id).collect();
            // A run ended or ends, seen or not: the next one knows none of its pages, nor its handles.
            if missed || matches!(state, HostState::Absent | HostState::Failed | HostState::Stopping) {
                let of_current = |h: &Handle| {
                    current.as_ref().is_some_and(|now| h.run.upgrade().is_some_and(|then| Arc::ptr_eq(now, &then)))
                };
                inner.subs.retain(|_, h| h.key != key || of_current(h));
                for id in &mine {
                    if let Some(i) = inner.instances.by_id(*id) {
                        i.link = Link::None;
                    }
                }
            }
            match state {
                // A run is ready: every page it does not know yet, however it got here (§3: instances stay mounted).
                HostState::Ready => mine
                    .into_iter()
                    .filter(|id| inner.instances.by_id(*id).is_some_and(|i| i.link == Link::None))
                    .collect(),
                HostState::Absent | HostState::Failed | HostState::Stopping | HostState::Starting => Vec::new(),
            }
        };
        for r in &placements {
            if let Some(view) = self.info_as(r, Some(&change.host)) {
                broadcast::<ViewChanged>(&*self.fanout, &ViewChangedData { view });
            }
        }
        for instance in replay {
            self.connect(&key, instance);
        }
    }

    /// Tells the backend one page: `view.connect` with its `From` and whether it is in sight, unless one is on its way.
    /// The page holds the backend either way, so "Start again" starts a backend a page waits for. A backend not ready
    /// drops notifications, so once the connect is answered what changed meanwhile follows: a page gone is
    /// disconnected, one shown or hidden is told so. A failed connect is tried again by the next run that is ready.
    fn connect(&self, key: &HostKey, instance: InstanceId) -> Option<Linked> {
        let (attempt, work) = self.linking(key, instance)?;
        let (done, ended) = tokio::sync::oneshot::channel::<()>();
        let ended: Linked = futures_util::FutureExt::shared(Box::pin(async move {
            let _ = ended.await;
        }) as BoxFuture<'static, ()>);
        self.inner().linking.insert(instance, (attempt, ended.clone()));
        let me = self.clone();
        // Its own task: a caller that waits on it and is cancelled never takes the connect with it (should 3).
        tokio::spawn(async move {
            work.await;
            let mut inner = me.inner();
            if inner.linking.get(&instance).is_some_and(|(a, _)| *a == attempt) {
                inner.linking.remove(&instance);
            }
            drop(inner);
            drop(done);
        });
        Some(ended)
    }

    /// The connect on its way for `instance`, if any.
    fn connecting(&self, instance: InstanceId) -> Option<Linked> {
        self.inner().linking.get(&instance).map(|(_, ended)| ended.clone())
    }

    /// [`connect`](Self::connect)'s work, as a future the caller runs: `None` when a connect is already on its way or
    /// failed at once.
    fn linking(&self, key: &HostKey, instance: InstanceId) -> Option<(u64, BoxFuture<'static, ()>)> {
        let found = {
            let mut inner = self.inner();
            inner.last_link += 1;
            let attempt = inner.last_link;
            let guest =
                inner.instances.of_all().find(|i| i.id == instance).map(|i| inner.guests.contains_key(&i.connection));
            match inner.instances.by_id(instance) {
                Some(i) if !matches!(i.link, Link::Connecting(_)) => {
                    i.link = Link::Connecting(attempt);
                    Some((i.placement, i.from.clone(), i.shown, guest == Some(true), attempt))
                }
                _ => None,
            }
        };
        let (placement, from, shown, guest, attempt) = found?;
        let r = self.placements.placement(placement);
        let host = r.as_ref().and_then(|r| self.host_of(r));
        let (Some(r), Some(host), Some(from)) = (r, host, from) else {
            self.link_failed(instance, attempt);
            return None;
        };
        let params = if guest { None } else { r.params.clone() };
        let what = CallPayload::ViewConnect { instance, placement, view: r.view.clone(), host, params, shown };
        let (me, key) = (self.clone(), key.clone());
        Some((
            attempt,
            Box::pin(async move {
                let answered =
                    me.hosts.call(key.clone(), what, Some(from), Instant::now() + CONNECT_DEADLINE).await.is_ok();
                let unheld = me.inner().instances.by_id(instance).is_some_and(|i| i.hold.is_none());
                let guard = if unheld { me.hosts.hold(&key, HoldKind::View(instance)).ok() } else { None };
                // Kept by the instance while it lives; dropped (released) here, outside the lock, when it ended meanwhile.
                let (now, unused) = {
                    let mut inner = me.inner();
                    match inner.instances.by_id(instance) {
                        None => (Some(None), guard),
                        Some(i) => {
                            let unused = if i.hold.is_none() {
                                i.hold = guard;
                                None
                            } else {
                                guard
                            };
                            // A run that ended meanwhile reset the link: the next ready run connects it.
                            let mine = i.link == Link::Connecting(attempt);
                            if mine {
                                i.link = if answered { Link::Connected } else { Link::None };
                            }
                            ((mine && answered).then_some(Some(i.shown)), unused)
                        }
                    }
                };
                drop(unused);
                match now {
                    Some(None) if answered => me.hosts.notify(&key, CallPayload::ViewDisconnect { instance }, None),
                    Some(Some(true)) if !shown => me.hosts.notify(&key, CallPayload::ViewShown { instance }, None),
                    Some(Some(false)) if shown => me.hosts.notify(&key, CallPayload::ViewHidden { instance }, None),
                    _ => {}
                }
            }),
        ))
    }

    fn link_failed(&self, instance: InstanceId, attempt: u64) {
        if let Some(i) = self.inner().instances.by_id(instance)
            && i.link == Link::Connecting(attempt)
        {
            i.link = Link::None;
        }
    }

    /// Follows the guests' closure: each view it gains reaches the connected guests as `view.changed` (ADR 0031); a
    /// shrink ends the guests' instances it hides at once (its backend no longer holds or lists them).
    pub fn follow_moves(&self, mut moves: tokio::sync::broadcast::Receiver<crate::ports::ClosureMove>) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else { return };
        let me = self.clone();
        rt.spawn(async move {
            loop {
                let moved = match moves.recv().await {
                    Ok(moved) => moved,
                    // Missed moves: the prune reads every guest's grant now; a missed gain is drawn on the next sync.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        me.prune_guests();
                        me.prune_tickets();
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                };
                if !moved.lost.is_empty() {
                    me.prune_guests();
                    me.prune_tickets();
                }
                for id in moved.gained {
                    if let Some(view) = me.placements.placement(id).and_then(|r| me.info(&r)) {
                        broadcast::<crate::access::GuestViewChanged>(&*me.fanout, &ViewChangedData { view });
                    }
                }
            }
        });
    }

    /// An instance started, ended, or was shown or hidden.
    fn tick(&self) {
        self.changes.send_modify(|n| *n = n.wrapping_add(1));
    }

    /// Links and the clipboard go through `effects` (the hub's limiter).
    pub fn with_effects(mut self, effects: Arc<dyn Effects>) -> Live {
        self.effects = effects;
        self
    }

    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().expect("views lock")
    }

    /// Where a placement is now, as a host; a settings placement is on its settings page, a file's in the file's pane.
    fn host_of(&self, r: &PlacementRecord) -> Option<ViewHost> {
        match self.model.resolve(&Target::View(r.id))? {
            Resolved::View { .. } if r.settings => Some(ViewHost::Settings),
            Resolved::View { .. } if r.file.is_some() => {
                self.records.plugin(&r.plugin).and_then(|p| opener_of(&p, r).map(|_| ViewHost::File))
            }
            Resolved::View { place, .. } => host_at(place),
            _ => None,
        }
    }

    fn info(&self, r: &PlacementRecord) -> Option<ViewInfo> {
        self.info_as(r, None)
    }

    /// [`Live::info`], with its backend's state as `known` says when given (a change being told), else as now.
    fn info_as(&self, r: &PlacementRecord, known: Option<&HostStatus>) -> Option<ViewInfo> {
        let record = self.records.plugin(&r.plugin)?;
        let decl = record.manifest.contributes.views.iter().find(|d| d.id == r.view)?;
        let place = self.host_of(r)?;
        let key = host_key(&record, r.project.as_ref());
        let now = || self.hosts.status(&r.plugin).into_iter().find(|s| s.project == key.project);
        let status = known.cloned().or_else(now);
        let absent = status.as_ref().is_none_or(|s| s.state == HostState::Absent);
        let backend = if absent && self.inner().crashed.contains(&key) {
            agentloft_protocol::Backend::Restarting
        } else {
            backend_of(status.as_ref())
        };
        let dirty = !self.inner().instances.dirty(r.id).is_empty();
        Some(ViewInfo {
            placement: r.id,
            project: r.project.clone(),
            plugin: r.plugin.clone(),
            plugin_name: record.manifest.name.clone(),
            plugin_icon: record.manifest.icon,
            view: r.view.clone(),
            place,
            // A file's view is called by its opener, which core's bar names: by the manifest, never by what the backend
            // says, which could be another plugin's name.
            title: match &r.file {
                Some(_) => opener_of(&record, r).map(|o| o.title.clone()),
                None => r.title.clone(),
            }
            .unwrap_or_else(|| decl.title.clone()),
            badge: r.badge.clone(),
            meta: r.meta.clone(),
            backend,
            dirty,
            hosts: decl.hosts.clone(),
            overlay_type: r.overlay.clone(),
            opener: None,
            keys: decl.keys.clone(),
            // Offered only while the plugin may send: a manifest that dropped `agents.send` (a linked folder's, taken
            // with no approval) keeps the view, not its default. Each backend change tells the windows again.
            send_to: offered(
                r.send_to.as_ref(),
                decl.notes,
                record.rights.protocol.contains(&ProtocolRight::AgentsSend),
            ),
            file: r.file.as_ref().map(|at| ViewFile {
                file: at.file,
                generation: at.generation,
                write: opener_of(&record, r).is_some_and(|o| o.write),
            }),
            // Its item's key: one opened before its manifest said `notes` may have none, and takes none.
            notes: r
                .key
                .clone()
                .filter(|_| decl.notes && matches!(place, ViewHost::Tab | ViewHost::Overlay))
                .map(|key| ViewNotes { key, kind: decl.title.clone() }),
        })
    }

    fn changed(&self, id: PlacementId) {
        if let Some(view) = self.placements.placement(id).and_then(|r| self.info(&r)) {
            broadcast::<ViewChanged>(&*self.fanout, &ViewChangedData { view });
        }
    }

    /// Tells the backend its instances ended; their holds go when they are dropped here.
    fn ended(&self, ended: Vec<Instance>) {
        if !ended.is_empty() {
            self.tick();
            self.settle_asks(&ended.iter().map(|i| i.placement).collect());
        }
        for i in ended {
            if let Some(key) = self.key_of(i.placement) {
                self.hosts.notify(&key, CallPayload::ViewDisconnect { instance: i.id }, None);
            }
        }
    }

    /// The close questions on `placements` follow what is left to ask about (row 31): a window whose unsaved page
    /// went clean, was detached or disconnected is asked no more, and hears the question end. A question with nobody
    /// left to ask is answered "close": nothing unsaved stands in the way.
    fn settle_asks(&self, placements: &BTreeSet<PlacementId>) {
        let mut told = Vec::new();
        {
            let mut inner = self.inner();
            let Inner { asks, instances, .. } = &mut *inner;
            for (&id, ask) in asks.iter_mut().filter(|(_, a)| placements.contains(&a.placement)) {
                let still: HashSet<ConnectionId> = instances.dirty(ask.placement).into_iter().collect();
                told.extend(ask.asked.iter().filter(|c| !still.contains(c)).map(|&c| (c, ask.placement, id)));
                ask.asked.retain(|c| still.contains(c));
                if ask.asked.is_empty()
                    && let Some(answer) = ask.answer.take()
                {
                    let _ = answer.send(true);
                }
            }
        }
        for (connection, placement, ask) in told {
            self.fanout.to(connection, &mut |_, outbox| {
                outbox.send_event::<agentloft_protocol::ViewAskEnded>(&ViewAskCloseData { placement, ask });
            });
        }
    }

    /// Closes `plugin`'s placements but those `keep` names (its settings pages too with `settings`); its backend hears
    /// `closed { how: "plugin" }`, and the guests who saw one hear it go.
    fn close_plugin(&self, plugin: &PluginId, keep: &dyn Fn(&PlacementRecord) -> bool, settings: bool) {
        let saw: BTreeSet<PlacementId> =
            self.placements.placements_of(plugin).iter().filter(|r| self.guests_see(r)).map(|r| r.id).collect();
        let mut closed = self.placements.close_plugin(plugin, keep);
        if settings {
            closed.extend(self.placements.forget_settings(plugin));
        }
        for r in closed {
            self.gone(&r, "plugin", saw.contains(&r.id));
        }
        self.prune_tickets();
    }

    /// The plugin's panel in the project: the one that is there, wherever the person moved it, else a new one, last on the
    /// strip of the panel its manifest names. Nothing starts its backend before a page of it is attached.
    fn place_panel(&self, plugin: &PluginId, project: &ProjectId, decl: &ViewDecl) -> Result<PlacementId, LayoutError> {
        let opened = self.placements.open_placement(NewPlacement {
            project: project.clone(),
            plugin: plugin.clone(),
            view: decl.id.clone(),
            key: Some(decl.id.clone()),
            params: None,
            title: None,
            hosts: decl.hosts.clone(),
            spot: Spot::Zone(decl.zone.unwrap_or(DEFAULT_ZONE)),
            overlay: None,
            send_to: None,
        })?;
        Ok(match opened {
            Opened::New(id) => {
                self.changed(id);
                id
            }
            Opened::Existing(id) => id,
        })
    }

    /// Of an updated plugin's placements, its panels that the new manifest still has, and still lets be where they are:
    /// those on a panel, whatever key its backend opened them under, and its one placed panel wherever the person moved it.
    fn panels_that_stay(&self, plugin: &PluginId) -> Vec<PlacementRecord> {
        let Some(record) = self.records.plugin(plugin) else { return Vec::new() };
        let mut placements = self.placements.placements_of(plugin);
        placements.retain(|r| {
            r.kept()
                && (self.host_of(r) == Some(ViewHost::Zone) || r.key.as_ref() == Some(&r.view))
                && r.project.as_ref().is_some_and(|p| record.on.contains(p))
                && panels(&record.manifest)
                    .any(|d| d.id == r.view && self.host_of(r).is_some_and(|at| d.hosts.contains(&at)))
        });
        placements
    }

    fn key_of(&self, id: PlacementId) -> Option<HostKey> {
        let r = self.placements.placement(id)?;
        let record = self.records.plugin(&r.plugin)?;
        Some(host_key(&record, r.project.as_ref()))
    }

    /// Whether the plugin's placement of this view under this key is already in the project.
    fn keyed_there(&self, by: &HostKey, project: &ProjectId, view: &str, key: Option<&str>) -> bool {
        key.is_some_and(|k| {
            self.placements
                .placements_of(&by.plugin)
                .iter()
                .any(|r| r.project.as_ref() == Some(project) && r.view == view && r.key.as_deref() == Some(k))
        })
    }

    /// The backend's handle on a placement: the one this run took while it is open, else a new one (true).
    fn handle(&self, by: &HostKey, id: PlacementId) -> Result<(SubId, bool), WireError> {
        let held = self.inner().subs.get(&id).filter(|h| &h.key == by).map(|h| (h.sub, h.run.clone()));
        if let Some((sub, run)) = held
            && let Some(subs) = self.run_of(&Handle { key: by.clone(), sub, run })
            && subs.is_open(sub)
        {
            return Ok((sub, false));
        }
        let subs = self.hosts.subs(by).ok_or_else(|| WireError::new(ErrorCode::Unavailable, "the backend stopped"))?;
        let sub = subs.add(|| {}).ok_or_else(|| WireError::new(ErrorCode::Unavailable, "no subscription ids left"))?;
        // Checked again under the lock: a caller that took this run's handle meanwhile wins, and the sub added here
        // goes, so no sub is left open that nothing would ever signal.
        let theirs = {
            let mut inner = self.inner();
            let current = inner.subs.get(&id).filter(|h| {
                &h.key == by && h.run.upgrade().is_some_and(|run| Arc::ptr_eq(&run, &subs)) && subs.is_open(h.sub)
            });
            match current {
                Some(h) => Some(h.sub),
                None => {
                    inner.subs.insert(id, Handle { key: by.clone(), sub, run: Arc::downgrade(&subs) });
                    None
                }
            }
        };
        if let Some(theirs) = theirs {
            subs.remove(sub);
            return Ok((theirs, false));
        }
        Ok((sub, true))
    }

    /// The run a handle belongs to, while it is the backend's current one.
    fn run_of(&self, h: &Handle) -> Option<Arc<Subs>> {
        let now = self.hosts.subs(&h.key)?;
        let then = h.run.upgrade()?;
        Arc::ptr_eq(&now, &then).then_some(now)
    }

    /// A placement closed: its instances end, its backend hears `closed { how }`, clients hear `view.removed`.
    /// Whether a project's guests may see a placement now: a main-area tab of a plugin in their closure. Read before
    /// it closes; only then does a guest hear its removal (D9: a hidden plugin's opens and closes never reach one).
    fn guests_see(&self, r: &PlacementRecord) -> bool {
        let Some(project) = &r.project else { return false };
        let records = self.records.plugins();
        let closure = crate::plugins::record::guest_plugins(records.iter().map(|r| r.as_ref()), project);
        closure.contains(&r.plugin) && self.info(r).is_some_and(|v| v.place == ViewHost::Tab)
    }

    fn gone(&self, r: &PlacementRecord, how: &str, guests_saw: bool) {
        let (ended, sub) = {
            let mut inner = self.inner();
            (inner.instances.closed_placement(r.id), inner.subs.remove(&r.id))
        };
        if !ended.is_empty() {
            self.tick();
        }
        if let Some(record) = self.records.plugin(&r.plugin) {
            let key = host_key(&record, r.project.as_ref());
            for i in &ended {
                self.hosts.notify(&key, CallPayload::ViewDisconnect { instance: i.id }, None);
            }
        }
        drop(ended);
        // Only to the run that holds the handle: another run's same id is another subscription.
        if let Some(h) = sub
            && let Some(subs) = self.run_of(&h)
        {
            let outcome = HandleOutcome::Closed { how: how.to_string() };
            self.hosts.signal(&h.key, h.sub, serde_json::to_value(outcome).expect("an outcome serializes"));
            subs.remove(h.sub);
        }
        if let Some(project) = r.project.clone() {
            let data = ViewRemovedData { project, placement: r.id };
            broadcast::<ViewRemoved>(&*self.fanout, &data);
            if guests_saw {
                broadcast::<crate::access::GuestViewRemoved>(&*self.fanout, &data);
            }
        }
    }

    /// One of the connection's own instances, changed by `f`; answers what `f` answers.
    fn with_mine<R>(
        &self,
        connection: ConnectionId,
        placement: PlacementId,
        instance: InstanceId,
        f: impl FnOnce(&mut Instance) -> R,
    ) -> Result<R, WireError> {
        let mut inner = self.inner();
        let i = inner.instances.mine(connection, placement, instance).ok_or_else(|| refused("not this client's"))?;
        Ok(f(i))
    }

    /// The act the window calls `n`, whichever of its pages the message is from. `now`: the person is still at it; a message
    /// after that only names an act that is known.
    fn act_of(&self, connection: ConnectionId, n: u32, now: bool) -> Option<Arc<Click>> {
        let at = self.clock.now();
        let mut inner = self.inner();
        match inner.acts.get(&connection) {
            Some((last, click)) if *last == n => {
                if now {
                    click.again(at);
                }
                Some(click.clone())
            }
            _ if !now => None,
            _ => {
                let before = inner.acts.remove(&connection).map(|(_, click)| click);
                let click = Arc::new(before.map_or_else(|| Click::new(at), |before| Click::after(before, at)));
                inner.acts.insert(connection, (n, click.clone()));
                Some(click)
            }
        }
    }
}

impl Live {
    /// The plugin's standing settings placement (S77): its manifest's view for the settings page, minted once; in
    /// `project` for a project plugin (on there), none for an app plugin. `None` without such a view.
    pub fn standing_settings(&self, plugin: &PluginId, project: Option<&ProjectId>) -> Option<PlacementId> {
        let record = self.records.plugin(plugin)?;
        let decl = record.manifest.contributes.views.iter().find(|d| d.hosts.contains(&ViewHost::Settings))?;
        match (record.scope(), project) {
            (PluginScope::App, None) => {}
            (PluginScope::Project, Some(p)) if record.on.contains(p) => {}
            _ => return None,
        }
        self.placements.settings_placement(plugin, project, &decl.id).ok()
    }
}

impl Views for Live {
    fn settings_view(&self, plugin: &PluginId, project: Option<&ProjectId>) -> Option<PlacementId> {
        self.standing_settings(plugin, project)
    }

    fn file_view(&self, file: &FileInfo) -> Result<PlacementId, WireError> {
        let FileOpener::Plugin { plugin, opener } = &file.opener else {
            return Err(refused("agentloft shows this file itself"));
        };
        let record = self.records.plugin(plugin).filter(|r| r.on.contains(&file.project));
        let record = record.ok_or_else(|| refused("the plugin that opens this file is off here"))?;
        let decl = record.manifest.contributes.openers.iter().find(|o| &o.id == opener);
        let decl = decl.ok_or_else(|| refused("the plugin no longer opens this file"))?;
        let at = InFile { file: file.id, generation: file.generation, opener: opener.clone() };
        let changed = |_| refused("this pane shows another file now").because(reason::CHANGED);
        let (id, new) = self.placements.file_placement(plugin, &decl.view, at).map_err(changed)?;
        if new {
            self.changed(id);
        }
        Ok(id)
    }

    fn files_changed(&self) {
        for r in self.placements.take_stale_files() {
            let opens = self.records.plugin(&r.plugin).is_some_and(|p| opener_of(&p, &r).is_some());
            self.gone(&r, if opens { "person" } else { "plugin" }, false);
        }
    }

    fn holder(&self, ticket: &str) -> Option<(crate::access::Identity, PluginId)> {
        self.tickets.holder(ticket)
    }

    fn shown_projects(&self) -> BTreeSet<ProjectId> {
        let shown: Vec<PlacementId> = {
            let inner = self.inner();
            let ids: BTreeSet<PlacementId> = inner
                .instances
                .of_all()
                .filter(|i| i.shown && !inner.guests.contains_key(&i.connection))
                .map(|i| i.placement)
                .collect();
            ids.into_iter().collect()
        };
        shown.into_iter().filter_map(|id| self.placements.placement(id)?.project).collect()
    }

    fn project_removed(&self, project: &ProjectId) {
        for record in self.records.plugins() {
            let elsewhere = |r: &PlacementRecord| r.project.as_ref() != Some(project);
            if self.placements.placements_of(&record.id).iter().all(elsewhere) {
                continue;
            }
            // Its guests are ended already: none hears these.
            for r in self.placements.close_plugin(&record.id, &elsewhere) {
                self.gone(&r, "project", false);
            }
        }
        self.prune_tickets();
    }

    fn removed(&self, plugin: &PluginId) {
        let record = self.records.plugin(plugin);
        let on = record.as_ref().map(|r| r.on.clone()).unwrap_or_default();
        self.close_plugin(plugin, &|r| r.project.as_ref().is_some_and(|p| on.contains(p)), record.is_none());
    }

    fn updated(&self, plugin: &PluginId) {
        let stay = self.panels_that_stay(plugin);
        let ids: BTreeSet<PlacementId> = stay.iter().map(|r| r.id).collect();
        self.close_plugin(plugin, &|r| ids.contains(&r.id), true);
        for r in stay {
            // To its pages and the old backend it closed, as every other view did; the windows are told it is there again,
            // and attach its new page.
            self.gone(&r, "plugin", self.guests_see(&r));
            let blank = PlacementChange {
                title: Some(String::new()),
                badge: Some(String::new()),
                meta: Some(String::new()),
                send_to: Some(None),
            };
            if self.placements.set_placement(r.id, blank).is_ok() {
                self.changed(r.id);
            }
        }
    }

    fn place_panels(&self, plugin: &PluginId, project: &ProjectId) {
        let Some(record) = self.records.plugin(plugin) else { return };
        for decl in panels(&record.manifest) {
            // No reason to fail what the plugin came on by (an install, a switch): its page in Settings can show it later.
            if let Err(e) = self.place_panel(plugin, project, decl) {
                eprintln!("agentloft-daemon: {} has no panel in {}: {e:?}", plugin.0, project.0);
            }
        }
    }

    fn panel(&self, plugin: &PluginId, project: &ProjectId, view: &str) -> Result<PlacementId, WireError> {
        let record = self.records.plugin(plugin).filter(|r| r.on.contains(project));
        let record = record.ok_or_else(|| refused("the plugin is off in this project"))?;
        let decl = panels(&record.manifest).find(|d| d.id == view);
        let decl = decl.ok_or_else(|| bad(format!("the plugin has no panel {view}")))?;
        self.place_panel(plugin, project, decl).map_err(|e| HandlerError::from(e).0)
    }

    fn open(&self, by: &HostKey, p: HostViewsOpenParams) -> Result<HostViewsOpenResult, WireError> {
        let record = self.records.plugin(&by.plugin).ok_or_else(|| refused("no such plugin"))?;
        let decl = record
            .manifest
            .contributes
            .views
            .iter()
            .find(|d| d.id == p.view)
            .ok_or_else(|| bad(format!("the manifest has no view {}", p.view)))?;
        let project = match (&by.project, p.project) {
            (Some(home), None) => home.clone(),
            (Some(home), Some(q)) if home == &q => q,
            (Some(_), Some(_)) => return Err(refused("a project's backend opens views in its own project")),
            (None, Some(q)) => q,
            (None, None) => return Err(bad("an app plugin names the project")),
        };
        let spot = match p.host {
            ViewHost::Tab => Spot::Tab,
            ViewHost::Zone => Spot::Zone(decl.zone.unwrap_or(DEFAULT_ZONE)),
            ViewHost::Slot => Spot::Slot,
            ViewHost::Overlay => {
                if p.size.is_some_and(|s| !SIZES.contains(&s)) {
                    return Err(bad(format!("an overlay's size is {} to {}", SIZES.start(), SIZES.end())));
                }
                Spot::Overlay { size: p.size, by: by.plugin.clone() }
            }
            ViewHost::Settings => return Err(bad("a settings view is on the plugin's settings page")),
            ViewHost::File => return Err(bad("a file's view opens with its file")),
        };
        let title = p.title.as_deref().map(|t| words(t, MAX_TITLE, "a title")).transpose()?;
        // The person's notes are kept under it.
        if decl.notes && !p.key.as_ref().is_some_and(|k| (1..=MAX_ITEM_KEY).contains(&k.chars().count())) {
            return Err(bad(format!(
                "a view with notes is opened with its item's key, of 1 to {MAX_ITEM_KEY} characters"
            )));
        }
        if let Some(typed) = &p.overlay {
            super::typed::check_open(&record, decl, p.host, typed)?;
        }
        let overlay = matches!(spot, Spot::Overlay { .. });
        if overlay {
            let now = self.clock.now();
            self.inner().rate.take(&by.plugin, now, super::OVERLAYS_PER_MINUTE).map_err(|retry_ms| {
                let mut e = WireError::new(ErrorCode::Limited, "10 overlays a minute");
                e.retry_ms = Some(retry_ms);
                e
            })?;
        }
        // Tabs, zones and slots: capped open per project and place, and opened per minute, like overlays (§16). A keyed
        // open of one already there counts for neither.
        let placed = !overlay && !self.keyed_there(by, &project, &p.view, p.key.as_deref());
        if placed {
            let open = self
                .placements
                .placements_of(&by.plugin)
                .iter()
                .filter(|r| r.project.as_ref() == Some(&project) && !r.settings && self.host_of(r) == Some(p.host))
                .count();
            if open >= super::PLACEMENTS_PER_HOST {
                let mut e = WireError::new(ErrorCode::Refused, format!("{} open there", super::PLACEMENTS_PER_HOST));
                e.refusal = Some(agentloft_protocol::LayoutRefusal::Full { cap: super::PLACEMENTS_PER_HOST as u32 });
                return Err(e);
            }
            let now = self.clock.now();
            self.inner().placed.take(&by.plugin, now, super::PLACEMENTS_PER_MINUTE).map_err(|retry_ms| {
                let mut e = WireError::new(ErrorCode::Limited, "30 tabs, zones and slots a minute");
                e.retry_ms = Some(retry_ms);
                e
            })?;
        }
        let again = p.send_to.clone();
        let new = NewPlacement {
            project,
            plugin: by.plugin.clone(),
            view: p.view,
            key: p.key,
            params: p.params,
            title,
            hosts: decl.hosts.clone(),
            spot,
            overlay: p.overlay,
            send_to: p.send_to,
        };
        let opened = self.placements.open_placement(new);
        if overlay && !matches!(opened, Ok(Opened::New(_))) {
            self.inner().rate.give_back(&by.plugin);
        }
        if placed && !matches!(opened, Ok(Opened::New(_))) {
            self.inner().placed.give_back(&by.plugin);
        }
        let (id, applied) = match opened.map_err(|e| HandlerError::from(e).0)? {
            Opened::New(id) => (id, false),
            // A keyed re-open changes nothing of the view but a send default it names (checked as at a first open).
            Opened::Existing(id) => match again {
                Some(to) => {
                    let change = PlacementChange { send_to: Some(Some(to)), ..Default::default() };
                    self.placements.set_placement(id, change).map_err(|_| refused("no such placement"))?;
                    (id, true)
                }
                None => (id, false),
            },
        };
        let (sub, taken) = self.handle(by, id)?;
        if taken || applied {
            self.changed(id);
        }
        Ok(HostViewsOpenResult { placement: id, sub })
    }

    fn close(&self, placement: PlacementId, how: &str) -> Result<(), WireError> {
        let saw = self.placements.placement(placement).is_some_and(|r| self.guests_see(&r));
        let r = self.placements.close_placement(placement).map_err(|_| refused("no such placement"))?;
        self.gone(&r, how, saw);
        Ok(())
    }

    fn raise(&self, placement: PlacementId) -> Result<(), WireError> {
        self.placements.raise_placement(placement).map_err(|e| HandlerError::from(e).0)?;
        Ok(())
    }

    fn set(&self, p: HostViewsSetParams) -> Result<(), WireError> {
        let change = PlacementChange {
            title: p.title.as_deref().map(|t| words(t, MAX_TITLE, "a title")).transpose()?,
            badge: p.badge.as_deref().map(|b| words(b, MAX_BADGE, "a badge")).transpose()?,
            meta: p.meta.as_deref().map(|m| words(m, MAX_META, "a meta line")).transpose()?,
            send_to: p.send_to,
        };
        self.placements.set_placement(p.placement, change).map_err(|_| refused("no such placement"))?;
        self.changed(p.placement);
        Ok(())
    }

    fn list(&self, by: &HostKey, view: Option<&str>, project: Option<&ProjectId>) -> Vec<PlacementInfo> {
        self.placements
            .placements_of(&by.plugin)
            .into_iter()
            .filter(|r| view.is_none_or(|v| v == r.view) && project.is_none_or(|p| r.project.as_ref() == Some(p)))
            .filter_map(|r| {
                Some(PlacementInfo {
                    placement: r.id,
                    view: r.view.clone(),
                    host: self.host_of(&r)?,
                    project: r.project,
                    key: r.key,
                    params: r.params,
                    sub: self.handle(by, r.id).ok().map(|(sub, _)| sub),
                })
            })
            .collect()
    }

    fn attach(&self, who: Attacher, placement: PlacementId) -> Result<ViewAttachResult, WireError> {
        let r = self.placements.placement(placement).ok_or_else(|| refused("no such placement"))?;
        let record = self.records.plugin(&r.plugin).ok_or_else(|| refused("no such placement"))?;
        let decl = record.manifest.contributes.views.iter().find(|d| d.id == r.view).ok_or_else(|| refused("gone"))?;
        self.host_of(&r).ok_or_else(|| refused("no such placement"))?;
        let nonce = format!("{:032x}", rand::random::<u128>());
        let (instance, old) = {
            let mut inner = self.inner();
            if who.guest {
                inner.guests.insert(who.connection, who.identity.clone());
            }
            let (instance, old) = inner
                .instances
                .attach(who.connection, placement, nonce.clone())
                .ok_or_else(|| WireError::new(ErrorCode::Unavailable, "no instance ids left"))?;
            if let Some(i) = inner.instances.by_id(instance) {
                i.from = Some(who.from.clone());
            }
            (instance, old)
        };
        self.ended(old.into_iter().collect());
        self.tick();
        let holder = who.identity.clone();
        let ticket = self.tickets.mint(&holder, &r.plugin);
        let (theme, scheme) = &who.look;
        let url =
            format!("/v/{ticket}/{}@{}/{}#al={nonce}.{theme}.{scheme}", r.plugin.0, record.manifest.version, decl.page);
        let params = if who.guest { None } else { r.params.clone() };
        self.connect(&host_key(&record, r.project.as_ref()), instance);
        // Of the very version whose page this is, as its address: the windows hear of an update's rights a moment later.
        let shown_tab = !who.guest && record.rights.protocol.contains(&ProtocolRight::TerminalsRead);
        Ok(ViewAttachResult { instance, url, nonce, params, from: who.from, shown_tab })
    }

    fn detach(&self, connection: ConnectionId, placement: PlacementId, instance: InstanceId) -> Result<(), WireError> {
        let (ended, was_dirty) = {
            let mut inner = self.inner();
            let i =
                inner.instances.detach(connection, placement, instance).ok_or_else(|| refused("not this client's"))?;
            let dirty = i.dirty;
            (i, dirty)
        };
        self.ended(vec![ended]);
        if was_dirty {
            self.changed(placement);
        }
        Ok(())
    }

    fn shown(&self, connection: ConnectionId, p: &ViewShownParams) -> Result<(), WireError> {
        let changed = self
            .with_mine(connection, p.placement, p.instance, |i| std::mem::replace(&mut i.shown, p.shown) != p.shown)?;
        if changed {
            self.tick();
        }
        if changed && let Some(key) = self.key_of(p.placement) {
            let what = if p.shown {
                CallPayload::ViewShown { instance: p.instance }
            } else {
                CallPayload::ViewHidden { instance: p.instance }
            };
            self.hosts.notify(&key, what, None);
        }
        Ok(())
    }

    fn act(&self, connection: ConnectionId, p: &agentloft_protocol::ViewActParams) -> Result<(), WireError> {
        let plugin =
            self.placements.placement(p.placement).map(|r| r.plugin).ok_or_else(|| refused("no such placement"))?;
        if self.inner().guests.contains_key(&connection) {
            return Err(refused("a guest's page opens no link and writes no clipboard").because(reason::NO_CLIENT));
        }
        self.with_mine(connection, p.placement, p.instance, |_| ())?;
        // Of the press the window says it is: one that went to another plugin opens and copies nothing at once here.
        let press = p.press.and_then(|n| self.act_of(connection, n, p.gesture));
        if p.gesture {
            self.effects.gesture(connection, &plugin, press.as_ref());
        }
        let effect = match &p.act {
            ViewAct::Open { url } => Effect::Open { url: url.clone() },
            ViewAct::Copy { text } => Effect::Copy { text: text.clone() },
        };
        self.effects.send_in(connection, effect, &plugin, Some(p.placement))
    }

    fn post(
        &self,
        connection: ConnectionId,
        p: ViewPostParams,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<(), WireError>> {
        self.prune_guests();
        let checked = (|| {
            message_rules(&p.data)?;
            let r = self.placements.placement(p.placement).ok_or_else(|| refused("no such placement"))?;
            let record = self.records.plugin(&r.plugin).ok_or_else(|| refused("no such placement"))?;
            let (from, known) = self.with_mine(connection, p.placement, p.instance, |i| (i.from.clone(), i.link))?;
            Ok((host_key(&record, r.project.as_ref()), from, known))
        })();
        let (key, from, known) = match checked {
            Ok(v) => v,
            Err(e) => return std::future::ready(Err(e)).boxed(),
        };
        let act = p.act.and_then(|n| self.act_of(connection, n, p.gesture));
        if p.gesture {
            self.effects.gesture(connection, &key.plugin, act.as_ref());
        }
        // A plain message waits at most 10 s for the handler; a request, the page's own deadline (S26).
        let deadline = if p.req.is_some() { deadline } else { deadline.min(Instant::now() + MESSAGE_DEADLINE) };
        let what = CallPayload::ViewMessage { instance: p.instance, data: p.data, gesture: p.gesture, req: p.req };
        // A run that does not know the page yet is told it first (should 6): the message would start a cold
        // backend, and reach it before the connect its ready sends. A connect on its way is waited for too. The
        // connect runs in its own task, so a cancelled message leaves it running (should 3).
        let linking = match known {
            Link::Connected => None,
            Link::None => self.connect(&key, p.instance),
            Link::Connecting(_) => self.connecting(p.instance),
        };
        let hosts = self.hosts.clone();
        async move {
            if let Some(linking) = linking {
                linking.await;
            }
            hosts.call_with(key, what, from, act, deadline).await.map(|_| ())
        }
        .boxed()
    }

    fn deliver(&self, by: &HostKey, p: HostViewsPostParams) -> Result<(), WireError> {
        message_rules(&p.data)?;
        self.prune_guests();
        let r = self.placements.placement(p.placement).filter(|r| r.plugin == by.plugin);
        r.ok_or_else(|| refused("no such placement"))?;
        let connection = {
            let inner = self.inner();
            let i = inner.instances.get(p.instance).filter(|i| i.placement == p.placement);
            i.map(|i| i.connection).ok_or_else(|| refused("that page is gone"))?
        };
        let data =
            ViewMessageData { placement: p.placement, instance: p.instance, data: p.data, re: p.re, error: p.error };
        let sent = self.fanout.to(connection, &mut |_, outbox| {
            outbox.send_event::<ViewMessage>(&data);
        });
        if sent { Ok(()) } else { Err(refused("that page is gone")) }
    }

    fn dirty(&self, connection: ConnectionId, p: &ViewDirtyParams) -> Result<(), WireError> {
        let changed = self
            .with_mine(connection, p.placement, p.instance, |i| std::mem::replace(&mut i.dirty, p.dirty) != p.dirty)?;
        if changed {
            self.changed(p.placement);
            if !p.dirty {
                self.settle_asks(&BTreeSet::from([p.placement]));
            }
        }
        Ok(())
    }

    fn ask_close(&self, placement: PlacementId, deadline: Instant) -> BoxFuture<'static, Result<(), WireError>> {
        if self.placements.placement(placement).is_none() {
            return std::future::ready(Err(refused("no such placement"))).boxed();
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        let (ask, asked) = {
            let mut inner = self.inner();
            // A guest's page never holds an owner's close.
            let asked: HashSet<ConnectionId> =
                inner.instances.dirty(placement).into_iter().filter(|c| !inner.guests.contains_key(c)).collect();
            if asked.is_empty() {
                return std::future::ready(Ok(())).boxed();
            }
            let Some(ask) = inner.last_ask.checked_add(1) else {
                return std::future::ready(Err(WireError::new(ErrorCode::Unavailable, "no question ids left"))).boxed();
            };
            inner.last_ask = ask;
            inner.asks.insert(ask, Ask { placement, asked: asked.clone(), answer: Some(tx) });
            (ask, asked)
        };
        let data = ViewAskCloseData { placement, ask };
        for connection in asked {
            self.fanout.to(connection, &mut |_, outbox| {
                outbox.send_event::<ViewAskClose>(&data);
            });
        }
        // The question goes with the call, answered, timed out or dropped (cancelled, its connection gone).
        let pending = PendingAsk { inner: self.inner.clone(), fanout: self.fanout.clone(), ask };
        async move {
            let answer = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), rx).await;
            drop(pending);
            let kept = || WireError::new(ErrorCode::Refused, "it has unsaved changes").because(reason::DIRTY);
            match answer {
                Ok(Ok(true)) => Ok(()),
                _ => Err(kept()),
            }
        }
        .boxed()
    }

    fn answer_close(&self, connection: ConnectionId, p: &ViewAnswerCloseParams) -> Result<(), WireError> {
        let mut inner = self.inner();
        let ask = inner.asks.get_mut(&p.ask).filter(|a| a.placement == p.placement && a.asked.contains(&connection));
        let tx = ask.and_then(|a| a.answer.take()).ok_or_else(|| refused("no such question"))?;
        let _ = tx.send(p.close);
        Ok(())
    }

    fn disconnected(&self, connection: ConnectionId) {
        let ended = {
            let mut inner = self.inner();
            inner.guests.remove(&connection);
            inner.acts.remove(&connection);
            inner.instances.closed_connection(connection)
        };
        let dirty: BTreeSet<PlacementId> = ended.iter().filter(|i| i.dirty).map(|i| i.placement).collect();
        self.ended(ended);
        for id in dirty {
            self.changed(id);
        }
        // A revoked device's or removed guest's sockets close: its tickets go with its grant.
        self.prune_tickets();
    }

    fn instances(
        &self,
        plugin: &PluginId,
        view: Option<&str>,
        project: Option<&ProjectId>,
    ) -> Vec<agentloft_protocol::ViewInstanceInfo> {
        // Read under the lock, matched to their placements outside it (the domain takes its own).
        let live: Vec<(PlacementId, InstanceId, agentloft_protocol::CallFrom, bool)> = {
            let inner = self.inner();
            inner.instances.of_all().filter_map(|i| Some((i.placement, i.id, i.from.clone()?, i.shown))).collect()
        };
        let mut placements: HashMap<PlacementId, Option<PlacementRecord>> = HashMap::new();
        live.into_iter()
            .filter_map(|(placement, instance, from, shown)| {
                let r = placements.entry(placement).or_insert_with(|| self.placements.placement(placement)).as_ref()?;
                let wanted = &r.plugin == plugin
                    && view.is_none_or(|v| r.view == v)
                    && project.is_none_or(|p| r.project.as_ref() == Some(p));
                wanted.then(|| agentloft_protocol::ViewInstanceInfo {
                    placement,
                    instance,
                    view: r.view.clone(),
                    from,
                    shown,
                })
            })
            .collect()
    }

    fn instance_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        self.changes.subscribe()
    }

    fn infos(&self) -> Vec<ViewInfo> {
        self.records
            .plugins()
            .iter()
            .flat_map(|record| self.placements.placements_of(&record.id))
            .filter_map(|r| self.info(&r))
            .collect()
    }
}
