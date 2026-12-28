//! A backend for tests, with no Deno: an in-process host over in-memory pipes that speaks the real link, its
//! answers scripted per call kind ([`FakeLaunch`]); and [`DirectWire`], a daemon side for the supervisor's own tests
//! that answers `host.ready` and `host.reply` straight from the supervisor (the daemon's tests go through the real
//! connection loop and router instead).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use agentloft_protocol::{CallId, ClientMessage, ErrorCode, PluginCallData, ServerMessage, WireError};
use futures_util::future::BoxFuture;
use futures_util::{FutureExt, SinkExt, StreamExt};
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};

use super::link::{Side, Wired, wire};
use super::ports::{HostKey, Hosts};
use super::supervisor::{Exit, Launch, Launched, Process, Supervisor, Wire};

/// What a scripted backend does with one call.
#[derive(Debug, Clone)]
pub enum Act {
    Reply(Result<serde_json::Value, WireError>),
    /// Never answers.
    Ignore,
    /// The process exits with this code.
    Exit(i32),
    /// Writes a frame the link refuses.
    BadFrame,
    /// Goes silent: nothing it writes reaches the daemon any more (pongs included), its output still open.
    Freeze,
    /// Silent as [`Act::Freeze`], but for this many seconds it writes a small byte frame every second.
    Trickle(u32),
}

/// A scripted backend's answer to each call.
pub type OnCall = Arc<dyn Fn(&HostKey, &PluginCallData) -> Act + Send + Sync>;

/// How a scripted backend behaves.
#[derive(Clone)]
pub struct Script {
    pub ready: bool,
    /// A busy host: TERM and the end of its input do not end it, only KILL.
    pub ignore_term: bool,
    pub on: OnCall,
}

impl Default for Script {
    fn default() -> Script {
        Script { ready: true, ignore_term: false, on: Arc::new(|_, _| Act::Reply(Ok(json!({})))) }
    }
}

impl Script {
    pub fn on(f: impl Fn(&HostKey, &PluginCallData) -> Act + Send + Sync + 'static) -> Script {
        Script { on: Arc::new(f), ..Script::default() }
    }
}

/// Starts scripted backends; counts the starts.
#[derive(Default)]
pub struct FakeLaunch {
    pub script: Mutex<Script>,
    pub starts: Mutex<Vec<HostKey>>,
    /// The daemon's log lines, in order.
    pub notes: Mutex<Vec<String>>,
    /// Set: every launch fails (Deno gone, a broken linked manifest).
    pub fail: std::sync::atomic::AtomicBool,
    /// Held by a test: what a launch needs first takes that long.
    pub preparing: Mutex<()>,
}

struct FakeProcess {
    exit: watch::Sender<Option<Exit>>,
    ignore_term: bool,
}

impl Process for FakeProcess {
    fn signal(&self, kill: bool) {
        if kill || !self.ignore_term {
            let signal = if kill { libc::SIGKILL } else { libc::SIGTERM };
            self.exit
                .send_if_modified(|e| e.is_none() && e.replace(Exit { code: None, signal: Some(signal) }).is_none());
        }
    }

    fn exited(&self) -> BoxFuture<'static, Exit> {
        let mut rx = self.exit.subscribe();
        async move {
            let got = rx.wait_for(Option::is_some).await.map(|e| e.unwrap_or_default());
            got.unwrap_or_default()
        }
        .boxed()
    }
}

impl Launch for FakeLaunch {
    fn prepare(&self) -> Result<(), WireError> {
        drop(self.preparing.lock().expect("preparing"));
        Ok(())
    }

    fn note(&self, _: &HostKey, text: &str) {
        self.notes.lock().expect("notes").push(text.to_string());
    }

    fn launch(&self, key: &HostKey) -> Result<Launched, WireError> {
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(WireError::new(ErrorCode::Unavailable, "Deno did not start"));
        }
        self.starts.lock().expect("starts").push(key.clone());
        let script = self.script.lock().expect("script").clone();
        let (host_stdin, daemon_writes) = tokio::io::duplex(1 << 20);
        let (daemon_reads, host_stdout) = tokio::io::duplex(1 << 20);
        let exit = watch::channel(None).0;
        let process = Arc::new(FakeProcess { exit: exit.clone(), ignore_term: script.ignore_term });
        let key = key.clone();
        let mut ended = exit.subscribe();
        tokio::spawn(async move {
            // The host's own end of its pipes, raw, for a bad frame.
            let (raw_tx, mut raw_rx) = mpsc::unbounded_channel::<Vec<u8>>();
            // Frozen: only raw bytes still go out.
            let (freeze, mut frozen) = watch::channel(false);
            let (host_reads, host_writes) = (host_stdin, host_stdout);
            let (writes_a, writes_b) = tokio::io::duplex(1 << 20);
            let mut host = wire(host_reads, writes_b, Side::Host);
            // Frames from the link and raw bytes both reach the real stdout, in order of arrival.
            let mut stdout = host_writes;
            let (mut from_link, _) = tokio::io::split(writes_a);
            let pump = tokio::spawn(async move {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    tokio::select! {
                        n = tokio::io::AsyncReadExt::read(&mut from_link, &mut buf) => match n {
                            Ok(0) | Err(_) => break,
                            Ok(n) => if stdout.write_all(&buf[..n]).await.is_err() { break },
                        },
                        Some(raw) = raw_rx.recv() => if stdout.write_all(&raw).await.is_err() { break },
                        Ok(()) = frozen.changed() => {
                            let is = *frozen.borrow_and_update();
                            if !is {
                                continue;
                            }
                            while let Some(raw) = raw_rx.recv().await {
                                if stdout.write_all(&raw).await.is_err() {
                                    break;
                                }
                            }
                            break;
                        }
                    }
                }
            });
            if script.ready {
                let ready = json!({"type": "request", "id": 1, "method": "host.ready", "params": {"sdk": "1.0.0"}});
                let _ = host.tx.send(Message::text(ready.to_string())).await;
            }
            let mut id = 1u32;
            let code = loop {
                let msg = tokio::select! {
                    msg = host.rx.next() => msg,
                    _ = ended.wait_for(Option::is_some) => break None,
                };
                let Some(Ok(Message::Text(text))) = msg else {
                    match msg {
                        Some(Ok(_)) => continue,
                        // A busy host never reads the end of its input: only a signal ends it.
                        _ if script.ignore_term => {
                            let _ = ended.wait_for(Option::is_some).await;
                            break None;
                        }
                        _ => break Some(0),
                    }
                };
                let Ok(ServerMessage::Event { topic, data, .. }) = serde_json::from_str(text.as_str()) else {
                    continue;
                };
                if topic != "plugin.call" {
                    continue;
                }
                let Ok(call) = serde_json::from_value::<PluginCallData>(data) else { continue };
                match (script.on)(&key, &call) {
                    Act::Reply(answer) => {
                        if !call.what.answered() {
                            continue;
                        }
                        id += 1;
                        let params = match answer {
                            Ok(result) => json!({"call": call.call, "result": result}),
                            Err(e) => json!({"call": call.call, "error": {"code": e.code, "message": e.message}}),
                        };
                        let req = json!({"type": "request", "id": id, "method": "host.reply", "params": params});
                        let _ = host.tx.send(Message::text(req.to_string())).await;
                    }
                    Act::Ignore => {}
                    Act::Exit(code) => break Some(code),
                    Act::BadFrame => {
                        let _ = raw_tx.send(vec![0, 0, 0, 1, 9]);
                    }
                    Act::Freeze => {
                        freeze.send_replace(true);
                    }
                    Act::Trickle(seconds) => {
                        freeze.send_replace(true);
                        let raw_tx = raw_tx.clone();
                        tokio::spawn(async move {
                            // A byte frame (kind 1) of stream 1, the host's first id: 4 bytes of length, the kind,
                            // the stream, no flags, one byte.
                            let frame = [0, 0, 0, 7, 1, 0, 0, 0, 1, 0, 7];
                            for _ in 0..seconds {
                                if raw_tx.send(frame.to_vec()).is_err() {
                                    return;
                                }
                                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                            }
                        });
                    }
                }
            };
            if let Some(code) = code {
                exit.send_if_modified(|e| e.is_none() && e.replace(Exit { code: Some(code), signal: None }).is_none());
            }
            pump.abort();
        });
        Ok(Launched { input: Box::pin(daemon_reads), output: Box::pin(daemon_writes), pid: None, process })
    }
}

/// The daemon's side for the supervisor's tests: `host.ready` and `host.reply` go straight to the supervisor, calls go
/// out as `plugin.call` events, a close is a 4403.
#[derive(Default)]
pub struct DirectWire {
    pub supervisor: OnceLock<Weak<Supervisor>>,
    links: Mutex<HashMap<HostKey, mpsc::UnboundedSender<Message>>>,
    /// Set: closing a link panics (a stop that panics midway).
    pub panic_on_close: std::sync::atomic::AtomicBool,
}

impl Wire for DirectWire {
    fn serve(&self, key: &HostKey, link: Wired) -> Result<(), WireError> {
        let Wired { mut tx, mut rx, .. } = link;
        let (out, mut queue) = mpsc::unbounded_channel::<Message>();
        self.links.lock().expect("links").insert(key.clone(), out.clone());
        tokio::spawn(async move {
            while let Some(msg) = queue.recv().await {
                let close = matches!(msg, Message::Close(_));
                if tx.send(msg).await.is_err() || close {
                    break;
                }
            }
        });
        let sup = self.supervisor.get().cloned().ok_or_else(|| WireError::new(ErrorCode::Unavailable, "no daemon"))?;
        let key = key.clone();
        tokio::spawn(async move {
            while let Some(Ok(msg)) = rx.next().await {
                let Message::Text(text) = msg else { continue };
                let Ok(ClientMessage::Request { id, method, params, .. }) = serde_json::from_str(text.as_str()) else {
                    continue;
                };
                let Some(sup) = sup.upgrade() else { return };
                let answer: Result<serde_json::Value, WireError> = match method.as_str() {
                    "host.ready" => sup.ready(&key).map(|r| serde_json::to_value(r).expect("serializes")),
                    "host.reply" => {
                        let call = CallId(params["call"].as_u64().unwrap_or(0) as u32);
                        let answer = match params.get("error") {
                            Some(e) => Err(serde_json::from_value(e.clone())
                                .unwrap_or_else(|_| WireError::new(ErrorCode::Failed, "bad error"))),
                            None => Ok(params.get("result").cloned().unwrap_or_default()),
                        };
                        sup.reply(&key, call, answer).map(|()| json!({}))
                    }
                    _ => Err(WireError::new(ErrorCode::UnknownMethod, method)),
                };
                let reply = match answer {
                    Ok(result) => ServerMessage::Response { id, result },
                    Err(error) => ServerMessage::Error { id: Some(id), error },
                };
                let _ = out.send(Message::text(serde_json::to_string(&reply).expect("serializes")));
            }
        });
        Ok(())
    }

    fn send(&self, key: &HostKey, call: &PluginCallData) -> bool {
        let links = self.links.lock().expect("links");
        let Some(out) = links.get(key) else { return false };
        let event = ServerMessage::Event {
            topic: "plugin.call".into(),
            seq: 0,
            data: serde_json::to_value(call).expect("serializes"),
        };
        out.send(Message::text(serde_json::to_string(&event).expect("serializes"))).is_ok()
    }

    fn close(&self, key: &HostKey) {
        assert!(!self.panic_on_close.load(std::sync::atomic::Ordering::SeqCst), "a close that panics");
        if let Some(out) = self.links.lock().expect("links").remove(key) {
            let _ = out.send(Message::Close(Some(CloseFrame { code: CloseCode::from(4403), reason: "stop".into() })));
        }
    }
}

#[cfg(test)]
pub use testing::{ManyRecords, OneRecord};

#[cfg(test)]
mod testing {
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU32, Ordering};

    use agentloft_protocol::{PluginId, PluginScope, ProjectId, WireError};
    use tokio::sync::watch;

    use crate::plugins::ports::{Granted, Registry, Reloaded};
    use crate::plugins::record::{PluginRecord, test_record};

    /// A registry of one plugin, on in project `p1`, with its package and data folders; counts the linked reloads.
    pub struct OneRecord {
        pub record: Arc<PluginRecord>,
        pub package: PathBuf,
        pub data: PathBuf,
        pub reloads: AtomicU32,
        /// Runs inside each re-read of the linked folder.
        #[allow(clippy::type_complexity)]
        pub on_reload: std::sync::Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
        /// Set once the plugin is recorded removed: no record from then on.
        pub gone: std::sync::atomic::AtomicBool,
    }

    impl OneRecord {
        pub fn app(id: &str, package: PathBuf, data: PathBuf) -> OneRecord {
            let record = test_record(id, PluginScope::App, &["p1"], Default::default());
            OneRecord::of(record, package, data)
        }

        pub fn of(record: PluginRecord, package: PathBuf, data: PathBuf) -> OneRecord {
            OneRecord {
                record: Arc::new(record),
                package,
                data,
                reloads: AtomicU32::new(0),
                on_reload: Default::default(),
                gone: Default::default(),
            }
        }
    }

    impl Registry for OneRecord {
        fn record(&self, id: &PluginId) -> Option<Arc<PluginRecord>> {
            (id == &self.record.id && !self.gone.load(Ordering::SeqCst)).then(|| self.record.clone())
        }
        fn on_in(&self, _: &ProjectId) -> Vec<PluginId> {
            vec![self.record.id.clone()]
        }
        fn package_dir(&self, _: &PluginId) -> Option<PathBuf> {
            Some(self.package.clone())
        }
        fn data_dir(&self, _: &PluginId, project: Option<&ProjectId>) -> Option<PathBuf> {
            Some(project.map_or_else(|| self.data.join("app"), |p| self.data.join(&p.0)))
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
        fn command(&self, name: &str) -> Option<PluginId> {
            let has = self.record.manifest.contributes.commands.iter().any(|c| c.name == name);
            has.then(|| self.record.id.clone())
        }
        fn reload_linked(&self, _: &PluginId) -> Result<Reloaded, WireError> {
            self.reloads.fetch_add(1, Ordering::SeqCst);
            if let Some(hook) = self.on_reload.lock().expect("on_reload").as_ref() {
                hook();
            }
            Ok(Reloaded::Current)
        }
        fn changes(&self) -> watch::Receiver<u64> {
            watch::channel(0).1
        }
    }

    /// A registry of several plugins, their data under `data`; a pick per project and service, and a tick on each
    /// change.
    pub struct ManyRecords {
        pub records: std::sync::Mutex<std::collections::BTreeMap<PluginId, Arc<PluginRecord>>>,
        picks: std::sync::Mutex<std::collections::HashMap<(ProjectId, String), PluginId>>,
        data: PathBuf,
        tick: watch::Sender<u64>,
        /// What every `$project` and `$setting` root grants, when set.
        pub roots: std::sync::Mutex<Option<Granted>>,
    }

    impl ManyRecords {
        pub fn new(data: PathBuf) -> ManyRecords {
            ManyRecords {
                records: Default::default(),
                picks: Default::default(),
                data,
                tick: watch::channel(0).0,
                roots: Default::default(),
            }
        }

        fn root(&self) -> Option<Granted> {
            self.roots.lock().unwrap().clone()
        }

        pub fn add(&self, record: PluginRecord) {
            self.records.lock().unwrap().insert(record.id.clone(), Arc::new(record));
            self.tick.send_modify(|n| *n += 1);
        }

        pub fn pick(&self, project: &str, service: &str, plugin: &str) {
            self.picks.lock().unwrap().insert((ProjectId(project.into()), service.into()), PluginId(plugin.into()));
            self.tick.send_modify(|n| *n += 1);
        }
    }

    impl Registry for ManyRecords {
        fn record(&self, id: &PluginId) -> Option<Arc<PluginRecord>> {
            self.records.lock().unwrap().get(id).cloned()
        }
        fn on_in(&self, project: &ProjectId) -> Vec<PluginId> {
            self.records.lock().unwrap().values().filter(|r| r.on.contains(project)).map(|r| r.id.clone()).collect()
        }
        fn package_dir(&self, id: &PluginId) -> Option<PathBuf> {
            self.record(id).map(|_| self.data.join("packages").join(&id.0))
        }
        fn data_dir(&self, id: &PluginId, project: Option<&ProjectId>) -> Option<PathBuf> {
            let base = self.data.join("data").join(&self.record(id)?.id.0);
            Some(project.map_or_else(|| base.join("app"), |p| base.join(&p.0)))
        }
        fn setting_root(&self, _: &PluginId, _: Option<&ProjectId>, _: &str) -> Option<Granted> {
            self.root()
        }
        fn project_root(&self, _: &PluginId, _: &ProjectId) -> Option<Granted> {
            self.root()
        }
        fn provider(&self, project: &ProjectId, service: &str) -> Option<PluginId> {
            let records = self.records.lock().unwrap();
            let offers = |r: &PluginRecord| {
                r.on.contains(project)
                    && r.manifest.contributes.services.as_ref().is_some_and(|s| s.provides.contains_key(service))
            };
            let picked = self.picks.lock().unwrap().get(&(project.clone(), service.into())).cloned();
            match picked {
                Some(p) if records.get(&p).is_some_and(|r| offers(r)) => Some(p),
                _ => records.values().find(|r| offers(r)).map(|r| r.id.clone()),
            }
        }
        fn command(&self, name: &str) -> Option<PluginId> {
            let records = self.records.lock().unwrap();
            records
                .values()
                .find(|r| r.manifest.contributes.commands.iter().any(|c| c.name == name))
                .map(|r| r.id.clone())
        }
        fn reload_linked(&self, _: &PluginId) -> Result<Reloaded, WireError> {
            Ok(Reloaded::Current)
        }
        fn changes(&self) -> watch::Receiver<u64> {
            self.tick.subscribe()
        }
        fn kept(&self) -> Vec<PluginId> {
            self.records.lock().unwrap().values().filter(|r| r.keeps_running()).map(|r| r.id.clone()).collect()
        }
    }
}
