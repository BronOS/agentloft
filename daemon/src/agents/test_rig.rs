//! The status's and the hooks' tests run against the real supervisor over scripted backends (the link, the holds, a
//! crash and its restart are real), a registry of adapters, and fakes of the tabs and the gate that keep what they
//! are told.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::{
    AgentId, AgentNote, AgentStatus, CallPayload, DropReason, PluginId, ProjectId, SessionId, TerminalId,
};
use serde_json::{Value, json};

use super::{AgentClaim, AgentOrigin, Agents, AgentsWiring, Effective, GatePort, Tabs};
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, ManyRecords, Script};
use crate::plugins::record::PluginRecord;
use crate::plugins::supervisor::{Supervisor, Timings};

pub const NO_STATUS: Duration = Duration::from_secs(30);
pub const HOOK_WAIT: Duration = Duration::from_secs(2);

/// An app-scoped adapter of `agent`, on in these projects.
pub fn adapter_record(id: &str, agent: &str, on: &[&str]) -> PluginRecord {
    let manifest = json!({
        "api": 2, "id": id, "name": id, "version": "1.0.0", "sdk": "^1.0.0", "scope": "app", "main": "main.ts",
        "contributes": {"agent": {"id": agent, "label": format!("Agent {agent}"), "mark": "A"}},
    });
    PluginRecord {
        id: PluginId(id.into()),
        manifest: Arc::new(serde_json::from_value(manifest).expect("an adapter's manifest")),
        linked: false,
        on: on.iter().map(|p| ProjectId(p.to_string())).collect(),
        guests: Default::default(),
        rights: Default::default(),
    }
}

pub fn claim(adapter: &str, agent: &str) -> AgentClaim {
    AgentClaim {
        adapter: PluginId(adapter.into()),
        agent: AgentId(agent.into()),
        model: None,
        effort: None,
        origin: AgentOrigin::Owner,
        isolated: false,
        session: None,
        run: 1,
    }
}

/// Every tab is in `p1`.
#[derive(Default)]
pub struct FakeTabs {
    pub claims: Mutex<HashMap<TerminalId, AgentClaim>>,
    pub sessions: Mutex<Vec<(TerminalId, u32, SessionId)>>,
    pub titles: Mutex<Vec<(TerminalId, String)>>,
    /// The tabs kept, besides those with a claim.
    pub kept: Mutex<Vec<TerminalId>>,
    /// A tab's project, when not `p1`.
    pub projects: Mutex<HashMap<TerminalId, ProjectId>>,
}

impl Tabs for FakeTabs {
    fn claim(&self, id: TerminalId) -> Option<AgentClaim> {
        self.claims.lock().unwrap().get(&id).cloned()
    }
    fn project(&self, id: TerminalId) -> Option<ProjectId> {
        Some(self.projects.lock().unwrap().get(&id).cloned().unwrap_or_else(|| ProjectId("p1".into())))
    }
    fn set_session(&self, id: TerminalId, run: u32, session: SessionId) {
        self.sessions.lock().unwrap().push((id, run, session));
    }
    fn set_title(&self, id: TerminalId, title: String) {
        self.titles.lock().unwrap().push((id, title));
    }
    fn terminals(&self) -> Vec<TerminalId> {
        let mut all = self.kept.lock().unwrap().clone();
        all.extend(self.claims.lock().unwrap().keys());
        all
    }
}

#[derive(Default)]
pub struct FakeGate {
    pub reports: Mutex<Vec<(TerminalId, u32, Effective)>>,
    pub drops: Mutex<Vec<(TerminalId, DropReason)>>,
    pub senders: Mutex<Vec<PluginId>>,
    /// The tabs whose text the draft holds.
    pub held: Mutex<std::collections::HashSet<TerminalId>>,
    /// Each report's hook arrival, as given (none: by the gate's clock), in the order of `reports`.
    pub stamps: Mutex<Vec<Option<std::time::Instant>>>,
}

impl GatePort for FakeGate {
    fn report(&self, id: TerminalId, run: u32, eff: Effective) {
        self.report_at(id, run, eff, None);
    }
    fn report_at(&self, id: TerminalId, run: u32, eff: Effective, at: Option<std::time::Instant>) {
        let mut reports = self.reports.lock().unwrap();
        reports.push((id, run, eff));
        self.stamps.lock().unwrap().push(at);
    }
    fn drop_all(&self, id: TerminalId, why: DropReason) {
        self.drops.lock().unwrap().push((id, why));
    }
    fn drop_sender(&self, plugin: &PluginId, _: DropReason) {
        self.senders.lock().unwrap().push(plugin.clone());
    }
    fn queued(&self, _: TerminalId) -> u16 {
        0
    }
    fn held(&self, id: TerminalId) -> Option<agentloft_protocol::AgentNote> {
        self.held.lock().unwrap().contains(&id).then_some(agentloft_protocol::AgentNote::WaitingForDraft)
    }
}

/// A hook an adapter got.
#[derive(Debug, Clone, PartialEq)]
pub struct Got {
    pub adapter: PluginId,
    pub terminal: TerminalId,
    pub event: String,
    pub payload: Option<Value>,
    pub cut: bool,
}

/// What a scripted adapter does with a hook.
pub type OnHook = Arc<dyn Fn(&Got) -> Act + Send + Sync>;
/// What it does when asked for a session's latest reply.
pub type OnReply = Arc<dyn Fn(&str) -> Act + Send + Sync>;

pub struct Rig {
    pub agents: Arc<Agents>,
    pub sup: Arc<Supervisor>,
    pub launch: Arc<FakeLaunch>,
    pub registry: Arc<ManyRecords>,
    pub tabs: Arc<FakeTabs>,
    pub gate: Arc<FakeGate>,
    pub notes: Arc<Mutex<Vec<(PluginId, String)>>>,
    /// Every hook every adapter got, in order.
    pub got: Arc<Mutex<Vec<Got>>>,
    pub on_hook: Arc<Mutex<OnHook>>,
    pub on_reply: Arc<Mutex<OnReply>>,
    /// The data folder.
    pub data: Arc<tempfile::TempDir>,
    /// Whether every tab's terminal has bracketed paste on.
    pub paste: Arc<std::sync::atomic::AtomicBool>,
}

/// Adapters `a.one` (agent `one`) and `a.two` (agent `two`), on in `p1`; each answers a hook `{}` until told
/// otherwise.
pub fn rig() -> Rig {
    let data = Arc::new(tempfile::tempdir().expect("a data folder"));
    let registry = Arc::new(ManyRecords::new(data.path().to_path_buf()));
    registry.add(adapter_record("a.one", "one", &["p1"]));
    registry.add(adapter_record("a.two", "two", &["p1"]));
    let launch = Arc::new(FakeLaunch::default());
    let wire = Arc::new(DirectWire::default());
    let timings = Timings::from_knobs(&Default::default());
    let sup =
        Supervisor::new(registry.clone(), launch.clone(), wire.clone(), Arc::new(crate::ports::SystemClock), timings);
    let _ = wire.supervisor.set(Arc::downgrade(&sup));
    let got: Arc<Mutex<Vec<Got>>> = Arc::default();
    let on_hook: Arc<Mutex<OnHook>> = Arc::new(Mutex::new(Arc::new(|_| Act::Reply(Ok(json!({}))))));
    let on_reply: Arc<Mutex<OnReply>> = Arc::new(Mutex::new(Arc::new(|_| Act::Reply(Ok(json!(null))))));
    let (seen, act, reply) = (got.clone(), on_hook.clone(), on_reply.clone());
    *launch.script.lock().unwrap() = Script::on(move |key, call| match &call.what {
        CallPayload::AgentHook(h) => {
            let g = Got {
                adapter: key.plugin.clone(),
                terminal: h.terminal,
                event: h.event.clone(),
                payload: h.payload.clone(),
                cut: h.cut,
            };
            seen.lock().unwrap().push(g.clone());
            let f = act.lock().unwrap().clone();
            f(&g)
        }
        CallPayload::AgentReply(q) => {
            let f = reply.lock().unwrap().clone();
            f(q.session_id.as_str())
        }
        _ => Act::Reply(Ok(json!({}))),
    });
    let (tabs, gate) = (Arc::new(FakeTabs::default()), Arc::new(FakeGate::default()));
    let notes: Arc<Mutex<Vec<(PluginId, String)>>> = Arc::default();
    let agents = Arc::new(Agents::default());
    let paste = Arc::default();
    let rig = Rig { agents, sup, launch, registry, tabs, gate, notes, got, on_hook, on_reply, data, paste };
    rig.wire_into(&rig.agents);
    rig
}

impl Rig {
    /// Wires `agents` to this rig's backends, records, tabs and gate.
    pub fn wire_into(&self, agents: &Arc<Agents>) {
        let log = self.notes.clone();
        agents.wire(AgentsWiring {
            data: self.data.path().to_path_buf(),
            tabs: self.tabs.clone(),
            hosts: self.sup.clone(),
            registry: self.registry.clone(),
            gate: self.gate.clone(),
            changed: Arc::new(|_| {}),
            note: Arc::new(move |p, t| log.lock().unwrap().push((p.clone(), t.to_string()))),
            no_status: NO_STATUS,
            hook_wait: HOOK_WAIT,
            paste_on: {
                let paste = self.paste.clone();
                Arc::new(move |_, _| paste.load(std::sync::atomic::Ordering::SeqCst))
            },
        });
    }

    /// From now on the adapters do this with each hook.
    pub fn on(&self, f: impl Fn(&Got) -> Act + Send + Sync + 'static) {
        *self.on_hook.lock().unwrap() = Arc::new(f);
    }

    /// From now on the adapters answer a latest-reply call so.
    pub fn on_reply(&self, f: impl Fn(&str) -> Act + Send + Sync + 'static) {
        *self.on_reply.lock().unwrap() = Arc::new(f);
    }

    pub fn got(&self) -> Vec<Got> {
        self.got.lock().unwrap().clone()
    }

    pub fn events(&self) -> Vec<String> {
        self.got().into_iter().map(|g| g.event).collect()
    }

    pub fn shows(&self, id: u32) -> (AgentStatus, Option<AgentNote>) {
        let v = self.agents.view(TerminalId(id)).expect("an agent's tab");
        (v.status, v.why)
    }

    /// Waits (on the paused clock) until `done`, at most a minute.
    pub async fn until(&self, what: &str, done: impl Fn(&Rig) -> bool) {
        for _ in 0..6000 {
            if done(self) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("never {what}: got {:?}, notes {:?}", self.events(), self.notes.lock().unwrap());
    }

    /// Lets every task run that can, without the clock moving far.
    pub async fn settle(&self) {
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
    }
}

/// A hook as `aloft hook` sends it.
pub fn hook(event: &str, payload: Option<Value>) -> super::hook::HookIn {
    super::hook::HookIn::new(event.into(), payload, false).expect("a good event")
}
