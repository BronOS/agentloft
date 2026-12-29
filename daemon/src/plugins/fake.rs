//! The ports' stand-ins: [`NotBuilt`], what every area not built yet answers (it refuses, fail closed), and
//! [`RecordingHosts`], scripted backends for tests.

use std::collections::{BTreeSet, HashMap};
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use agentloft_protocol::{
    BlobRef, CallFrom, CallId, CallPayload, Effect, HoldId, HostPlugin, HostReadyResult, HostStatus,
    HostViewsOpenParams, HostViewsOpenResult, HostViewsSetParams, InstanceId, PlacementId, PlacementInfo, PluginId,
    ProjectId, SecretState, StopReason, StreamId, SubId, ViewAttachResult, ViewDirtyParams, ViewInfo, ViewShownParams,
    WireError,
};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use tokio::sync::{broadcast, watch};

use super::click::Click;
use super::ports::*;
use super::record::PluginRecord;
use crate::router::ConnectionId;

/// A port whose area is not built: every call refuses with `unavailable` / `notBuilt`; every lookup finds nothing.
#[derive(Debug, Default, Clone, Copy)]
pub struct NotBuilt;

impl Registry for NotBuilt {
    fn record(&self, _: &PluginId) -> Option<Arc<PluginRecord>> {
        None
    }
    fn on_in(&self, _: &ProjectId) -> Vec<PluginId> {
        Vec::new()
    }
    fn package_dir(&self, _: &PluginId) -> Option<PathBuf> {
        None
    }
    fn data_dir(&self, _: &PluginId, _: Option<&ProjectId>) -> Option<PathBuf> {
        None
    }
    fn setting_root(&self, _: &PluginId, _: Option<&ProjectId>, _: &str) -> Option<Granted> {
        None
    }
    fn project_root(&self, _: &PluginId, _: &ProjectId) -> Option<Granted> {
        None
    }
    fn provider(&self, _: &ProjectId, _: &str) -> Option<PluginId> {
        None
    }
    fn command(&self, _: &str) -> Option<PluginId> {
        None
    }
    fn reload_linked(&self, _: &PluginId) -> Result<Reloaded, WireError> {
        Err(not_built())
    }
    fn changes(&self) -> watch::Receiver<u64> {
        watch::channel(0).1
    }
}

impl Hosts for NotBuilt {
    fn call(
        &self,
        _: HostKey,
        _: CallPayload,
        _: Option<CallFrom>,
        _: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>> {
        std::future::ready(Err(not_built())).boxed()
    }
    fn notify(&self, _: &HostKey, _: CallPayload, _: Option<CallFrom>) {}
    fn signal(&self, _: &HostKey, _: SubId, _: serde_json::Value) {}
    fn pending(&self, _: &HostKey, _: CallId) -> Option<CallFrom> {
        None
    }
    fn hold(&self, _: &HostKey, _: HoldKind) -> Result<HoldGuard, WireError> {
        Err(not_built())
    }
    fn status(&self, _: &PluginId) -> Vec<HostStatus> {
        Vec::new()
    }
    fn changes(&self) -> broadcast::Receiver<agentloft_protocol::HostChangedData> {
        broadcast::channel(1).1
    }
    fn stop(&self, _: &PluginId, _: Option<&ProjectId>, _: StopReason) -> BoxFuture<'static, ()> {
        std::future::ready(()).boxed()
    }
    fn restart(&self, _: &PluginId, _: StopReason) -> BoxFuture<'static, ()> {
        std::future::ready(()).boxed()
    }
    fn stop_all(&self, _: Instant) -> BoxFuture<'static, ()> {
        std::future::ready(()).boxed()
    }
    fn subs(&self, _: &HostKey) -> Option<Arc<Subs>> {
        None
    }
}

impl Streams for NotBuilt {
    fn send(&self, _: &HostKey) -> Result<(StreamId, ByteSink), WireError> {
        Err(not_built())
    }
    fn receive(&self, _: &HostKey, _: StreamId) -> Result<ByteSource, WireError> {
        Err(not_built())
    }
}

impl Fence for NotBuilt {
    fn root(&self, _: &Granted) -> Result<crate::plugins::fence::Root, WireError> {
        Err(not_built())
    }
    fn open(&self, _: &Granted, _: &Path, _: Open) -> Result<OwnedFd, WireError> {
        Err(not_built())
    }
    fn dir(&self, _: &Granted, _: &Path) -> Result<PathBuf, WireError> {
        Err(not_built())
    }
    fn outside(&self, _: &Path) -> Result<OwnedFd, WireError> {
        Err(not_built())
    }
}

impl Blobs for NotBuilt {
    fn put_from(&self, _: &PluginId, _: &str, _: u64, _: &mut dyn std::io::Read) -> Result<BlobRef, WireError> {
        Err(not_built())
    }
    fn open(&self, _: &PluginId, _: &BlobRef) -> Option<(std::fs::File, BlobRef)> {
        None
    }
    fn share(&self, _: &BlobRef, _: &PluginId, _: &PluginId) -> bool {
        false
    }
    fn remove_plugin(&self, _: &PluginId) {}
    fn sweep(&self) {}
    fn clear(&self) {}
}

impl Effects for NotBuilt {
    fn send(&self, _: ConnectionId, _: Effect, _: &PluginId) -> Result<bool, WireError> {
        Err(not_built())
    }
}

impl Actions for NotBuilt {}

impl Views for NotBuilt {
    fn shown_projects(&self) -> BTreeSet<ProjectId> {
        BTreeSet::new()
    }
    fn removed(&self, _: &PluginId) {}
    fn open(&self, _: &HostKey, _: HostViewsOpenParams) -> Result<HostViewsOpenResult, WireError> {
        Err(not_built())
    }
    fn close(&self, _: PlacementId, _: &str) -> Result<(), WireError> {
        Err(not_built())
    }
    fn raise(&self, _: PlacementId) -> Result<(), WireError> {
        Err(not_built())
    }
    fn set(&self, _: HostViewsSetParams) -> Result<(), WireError> {
        Err(not_built())
    }
    fn list(&self, _: &HostKey, _: Option<&str>, _: Option<&ProjectId>) -> Vec<PlacementInfo> {
        Vec::new()
    }
    fn attach(&self, _: Attacher, _: PlacementId) -> Result<ViewAttachResult, WireError> {
        Err(not_built())
    }
    fn detach(&self, _: ConnectionId, _: PlacementId, _: InstanceId) -> Result<(), WireError> {
        Err(not_built())
    }
    fn shown(&self, _: ConnectionId, _: &ViewShownParams) -> Result<(), WireError> {
        Err(not_built())
    }
    fn dirty(&self, _: ConnectionId, _: &ViewDirtyParams) -> Result<(), WireError> {
        Err(not_built())
    }
    fn disconnected(&self, _: ConnectionId) {}
    fn infos(&self) -> Vec<ViewInfo> {
        Vec::new()
    }
}

impl SecretStore for NotBuilt {
    fn get(&self, _: &SecretKey) -> Result<Option<String>, WireError> {
        Err(not_built())
    }
    fn set(&self, _: &SecretKey, _: &str) -> Result<(), WireError> {
        Err(not_built())
    }
    fn delete(&self, _: &SecretKey) -> Result<(), WireError> {
        Err(not_built())
    }
    fn state(&self) -> SecretState {
        SecretState::Locked
    }
}

/// One call a [`RecordingHosts`] took.
#[derive(Debug, Clone, PartialEq)]
pub struct Recorded {
    pub key: HostKey,
    pub what: CallPayload,
    pub from: Option<CallFrom>,
}

/// Backends for tests: each call kind answers as scripted (unscripted: `notBuilt`), every call and stop is
/// recorded, and a test says which calls are pending to which backend (what a `for` may name).
#[derive(Default)]
pub struct RecordingHosts {
    pub calls: Mutex<Vec<Recorded>>,
    replies: Mutex<HashMap<String, Result<serde_json::Value, WireError>>>,
    pending: Mutex<HashMap<(HostKey, CallId), CallFrom>>,
    pub stops: Mutex<Vec<(PluginId, Option<ProjectId>, StopReason)>>,
    pub stopped_all: AtomicBool,
    asked: Mutex<u32>,
    /// Each backend's subscriptions: every scripted backend is running.
    subs: Mutex<HashMap<HostKey, Arc<Subs>>>,
    /// The person's acts that calls carried, and those of the calls pending.
    pub acts: Mutex<Vec<Option<Arc<Click>>>>,
    pub clicks: Mutex<HashMap<CallId, Arc<Click>>>,
    /// Not started yet: a notification is dropped, as a backend that is not ready drops it; a call starts it.
    pub cold: AtomicBool,
    /// The backends each hold was taken on.
    pub held: Mutex<Vec<HostKey>>,
    /// What `status` answers, by plugin (none: no backends).
    pub statuses: Mutex<HashMap<PluginId, Vec<HostStatus>>>,
}

/// A call's kind, as the wire names it (`view.connect`, `command`, …).
pub fn kind_of(what: &CallPayload) -> String {
    serde_json::to_value(what).ok().and_then(|v| v.get("kind")?.as_str().map(String::from)).unwrap_or_default()
}

impl RecordingHosts {
    /// Every call of `kind` answers `answer` from now on.
    pub fn reply(&self, kind: &str, answer: Result<serde_json::Value, WireError>) {
        self.replies.lock().expect("replies").insert(kind.into(), answer);
    }

    /// A call from `from` is pending to `key`.
    pub fn pend(&self, key: HostKey, call: CallId, from: CallFrom) {
        self.pending.lock().expect("pending").insert((key, call), from);
    }

    /// The backend's run ends and a new one starts: the old run's subscriptions end, and the new run's ids start
    /// again at 1.
    pub fn new_run(&self, key: &HostKey) {
        let old = self.subs.lock().expect("subs").insert(key.clone(), Arc::default());
        if let Some(old) = old {
            old.clear();
        }
    }

    /// The call was answered.
    pub fn answered(&self, key: &HostKey, call: CallId) {
        self.pending.lock().expect("pending").remove(&(key.clone(), call));
    }

    fn record(&self, key: HostKey, what: CallPayload, from: Option<CallFrom>) -> String {
        let kind = kind_of(&what);
        self.calls.lock().expect("calls").push(Recorded { key, what, from });
        kind
    }
}

impl Hosts for RecordingHosts {
    fn call(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<CallFrom>,
        _: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>> {
        self.cold.store(false, Ordering::SeqCst);
        let kind = self.record(key, what, from);
        let answer = self.replies.lock().expect("replies").get(&kind).cloned().unwrap_or_else(|| Err(not_built()));
        std::future::ready(answer).boxed()
    }
    fn call_with(
        &self,
        key: HostKey,
        what: CallPayload,
        from: Option<CallFrom>,
        act: Option<Arc<Click>>,
        deadline: Instant,
    ) -> BoxFuture<'static, Result<serde_json::Value, WireError>> {
        self.acts.lock().expect("acts").push(act);
        self.call(key, what, from, deadline)
    }
    fn click_of(&self, _: &HostKey, call: CallId) -> Option<Arc<Click>> {
        self.clicks.lock().expect("clicks").get(&call).cloned()
    }
    fn notify(&self, key: &HostKey, what: CallPayload, from: Option<CallFrom>) {
        if !self.cold.load(Ordering::SeqCst) {
            self.record(key.clone(), what, from);
        }
    }
    fn signal(&self, key: &HostKey, sub: SubId, data: serde_json::Value) {
        self.record(key.clone(), CallPayload::Signal { sub, data }, None);
    }
    fn pending(&self, key: &HostKey, call: CallId) -> Option<CallFrom> {
        self.pending.lock().expect("pending").get(&(key.clone(), call)).cloned()
    }
    fn hold(&self, key: &HostKey, _: HoldKind) -> Result<HoldGuard, WireError> {
        self.held.lock().expect("held").push(key.clone());
        Ok(HoldGuard::new(|| {}))
    }
    fn status(&self, plugin: &PluginId) -> Vec<HostStatus> {
        self.statuses.lock().expect("statuses").get(plugin).cloned().unwrap_or_default()
    }
    fn changes(&self) -> broadcast::Receiver<agentloft_protocol::HostChangedData> {
        broadcast::channel(1).1
    }
    fn stop(&self, plugin: &PluginId, project: Option<&ProjectId>, reason: StopReason) -> BoxFuture<'static, ()> {
        self.stops.lock().expect("stops").push((plugin.clone(), project.cloned(), reason));
        std::future::ready(()).boxed()
    }
    fn restart(&self, plugin: &PluginId, reason: StopReason) -> BoxFuture<'static, ()> {
        self.stop(plugin, None, reason)
    }
    fn stop_all(&self, _: Instant) -> BoxFuture<'static, ()> {
        self.stopped_all.store(true, Ordering::SeqCst);
        std::future::ready(()).boxed()
    }
    fn subs(&self, key: &HostKey) -> Option<Arc<Subs>> {
        Some(self.subs.lock().expect("subs").entry(key.clone()).or_default().clone())
    }
    fn ready(&self, key: &HostKey) -> Result<HostReadyResult, WireError> {
        Ok(HostReadyResult {
            plugin: HostPlugin { id: key.plugin.clone(), version: "0.0.0".into(), data_dir: String::new() },
            project: None,
            commands: Vec::new(),
        })
    }
    fn reply(&self, key: &HostKey, call: CallId, _: Result<serde_json::Value, WireError>) -> Result<(), WireError> {
        let was = self.pending.lock().expect("pending").remove(&(key.clone(), call));
        was.map(|_| ()).ok_or_else(|| WireError::new(agentloft_protocol::ErrorCode::Refused, "no such call pending"))
    }
    fn hold_asked(&self, _: &HostKey, _: String) -> Result<HoldId, WireError> {
        let mut n = self.asked.lock().expect("asked");
        *n += 1;
        Ok(HoldId(*n))
    }
    fn release(&self, _: &HostKey, _: HoldId) -> Result<(), WireError> {
        Ok(())
    }
}

/// Nobody is connected.
impl crate::ports::Fanout for NotBuilt {
    fn each(&self, _: &mut dyn FnMut(&crate::outbox::Outbox)) {}
    fn of(&self, _: &crate::access::Identity, _: &mut dyn FnMut(&crate::outbox::Outbox)) {}
}
