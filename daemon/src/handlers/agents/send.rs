//! The send gate's methods: the person's own sends (`agents.*`) and a plugin's (`host.agents.send`, `cancel`), and the
//! gate's ports over the daemon's state.
//!
//! None of them takes a target: each resolves the terminal itself and asks the one grant rule about its project, so
//! an unknown terminal, one the sender cannot reach and one no adapter claims give the same answer, `notAnAgent`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use agentloft_protocol::plugin::{CallFrom, CallPayload, FromPrincipal, SEND_OUTCOME_MS};
use agentloft_protocol::{
    AgentsCancel, AgentsClear, AgentsOutcome, AgentsOutcomeData, AgentsQueue, AgentsQueueResult, AgentsSend,
    AgentsSendParams, AgentsSendResult, AgentsSendText, AgentsSendTextParams, AgentsSendTextResult, Capability,
    DropReason, Empty, ErrorCode, FileId, HostAgentsCancel, HostAgentsSend, Method, PlacementId, PluginId, PluginScope,
    ProjectId, SendOutcomeData, SendPress, SendRefusal, Target, TerminalId, WireError,
};
use futures_util::FutureExt;

use crate::access::{Identity, Resolved, allows};
use crate::agents::{AgentLine, BadSend, GatePorts, SendOrigin, SendRequest, Sent};
use crate::plugins::ports::HostKey;
use crate::router::{Caller, ConnectionId, HandlerError, Limit, Router};
use crate::state::State;

/// How long the view's backend has to give its text (`sendText`).
const SEND_TEXT: Limit = Limit { default: Duration::from_secs(10), max: Duration::from_secs(10) };

pub fn register(r: &mut Router<State>) {
    r.add_later::<AgentsSendText>(SEND_TEXT, |s, call, p| {
        let s = s.clone();
        async move { send_text(&s, call.connection, &call.identity, p).await.map_err(HandlerError) }.boxed()
    });
    r.add::<AgentsSend>(|s, caller, p| {
        let origin = SendOrigin::Person { conn: caller.connection };
        if let Some(file) = p.file {
            notes_of(s, &p, file)?;
        }
        let req = SendRequest {
            terminal: p.terminal,
            text: p.text,
            origin,
            send: p.send,
            placement: p.placement,
            typed: p.typed,
            notes: p.file.is_some(),
        };
        // The owner reaches every project.
        let sent = send(s, caller, AgentsSend::NAME, AgentsSend::CAPABILITY, req, &|_| true)?;
        Ok(AgentsSendResult { send: sent.id })
    });
    r.add::<AgentsCancel>(|s, _, p| {
        s.gate.cancel(&p.send, None);
        Ok(Empty {})
    });
    r.add::<AgentsClear>(|s, _, p| {
        s.gate.drop_all(p.terminal, DropReason::Cleared);
        Ok(Empty {})
    });
    r.add::<AgentsQueue>(|s, _, p| {
        // The queue first: a send that ends between the two is in one of them.
        let queued = s.gate.queue(p.terminal);
        Ok(AgentsQueueResult { queued, settled: s.gate.settled(p.terminal) })
    });
    r.add::<HostAgentsSend>(|s, caller, p| {
        if p.typed.is_some() {
            return Err(HandlerError(WireError::new(
                ErrorCode::BadParams,
                "a backend's send types no line: only a view's Send to agent, which the person sees, carries one",
            )));
        }
        let key = backend(caller)?;
        let sender = key.clone();
        // An agent's act reaches only another agent tab of its own project's main area: anything else is not an agent.
        let reached = crate::handlers::plugin::host_agents::agent_reaches(s, caller.cause().as_ref(), p.terminal);
        let may = |project: &ProjectId| reached && plugin_may_send(&*s.model, &sender, project);
        let req = SendRequest {
            terminal: p.terminal,
            text: p.text,
            origin: SendOrigin::Plugin(key),
            send: None,
            placement: None,
            typed: None,
            notes: false,
        };
        let sent = send(s, caller, HostAgentsSend::NAME, HostAgentsSend::CAPABILITY, req, &may)?;
        Ok(AgentsSendResult { send: sent.id })
    });
    r.add::<HostAgentsCancel>(|s, caller, p| {
        let key = backend(caller)?;
        s.gate.cancel(&p.send, Some(&key.plugin));
        Ok(Empty {})
    });
}

/// Notes on a file go to an agent of the project it is open in, and are no view's send.
fn notes_of(s: &State, p: &AgentsSendParams, file: FileId) -> Result<(), HandlerError> {
    let bad = |why: &str| Err(HandlerError(WireError::new(ErrorCode::BadParams, why)));
    if p.placement.is_some() || p.send.is_some() {
        return bad("a file's notes are no view's text");
    }
    let Some(open) = s.file_panes.file(file) else { return bad("no such open file") };
    // An unknown terminal is the gate's to refuse.
    let project = s.terminals.lock().expect("terminals lock").get(&p.terminal).map(|t| t.project.clone());
    if project.is_some_and(|x| x != open.project) {
        return bad("the file is open in another project");
    }
    Ok(())
}

/// A send through the gate, its ports set first. A refusal answers the id like any send; not an agent's is logged as a
/// refused call.
fn send(
    s: &State,
    caller: &Caller,
    method: &str,
    cap: Capability,
    req: SendRequest,
    may: &dyn Fn(&ProjectId) -> bool,
) -> Result<Sent, HandlerError> {
    wire(s);
    let terminal = req.terminal;
    let (sent, then) = s.gate.send_then(req, may).map_err(|e| {
        HandlerError(WireError::new(
            ErrorCode::BadParams,
            match e {
                BadSend::Blank => "the text is empty",
                BadSend::UnknownSend => "no such send: its id comes from agents.sendText, once",
                BadSend::TypedWithoutView => "a typed line goes only with a view's Send to agent or a file's notes",
                BadSend::BlankTyped => "the typed line is empty",
                BadSend::TypedNotGiven => "the typed line is not the one the view gave with this send",
            },
        ))
    })?;
    if sent.refused == Some(SendRefusal::NotAnAgent) {
        crate::audit::refused(caller.connection, &caller.identity, method, cap, &Target::Terminal(terminal), false);
    }
    // The outcome follows the answer: the sender knows the id before anything comes under it.
    caller.after_response(move || then.run());
    Ok(sent)
}

/// Whether a plugin's backend may send to an agent of `project`: its grant (on there, with the right) allows it. Asked
/// at the send and again at each try to deliver.
fn plugin_may_send(model: &dyn crate::ports::Model, key: &HostKey, project: &ProjectId) -> bool {
    let who = Identity::Plugin { id: key.plugin.clone(), project: key.project.clone() };
    model.grant(&who).is_some_and(|g| allows(&g, Capability::HostAgentsSend, &Resolved::Project(project.clone())))
}

/// The calling backend's key.
fn backend(caller: &Caller) -> Result<HostKey, HandlerError> {
    match &caller.identity {
        Identity::Plugin { id, project } => Ok(HostKey { plugin: id.clone(), project: project.clone() }),
        _ => Err(HandlerError(WireError::new(ErrorCode::Refused, "only a plugin's backend sends this way"))),
    }
}

/// The view's text for the popover, under an id the daemon mints: only this connection may send it, once.
async fn send_text(
    s: &Arc<State>,
    connection: ConnectionId,
    who: &Identity,
    p: AgentsSendTextParams,
) -> Result<AgentsSendTextResult, WireError> {
    let placement = p.placement;
    // A direct press types the line the view declares now, and only if it is the one the window showed beside it.
    let pressed = match &p.press {
        Some(press) => Some(pressed_line(press, declared_line(s, placement))?),
        None => None,
    };
    let (key, project) =
        placement_backend(s, placement).ok_or_else(|| WireError::new(ErrorCode::Refused, "no such view"))?;
    let principal = match who {
        Identity::LocalShell => FromPrincipal::LocalShell,
        _ => FromPrincipal::Owner,
    };
    let from =
        CallFrom { principal, client: Some(connection.0), project, chain: Vec::new(), guest: None, handed: None };
    let id = s.gate.mint(connection, placement);
    let deadline = Instant::now() + SEND_TEXT.max;
    let answer =
        s.plugins.hosts.call(key, CallPayload::SendText { id: id.clone(), placement }, Some(from), deadline).await?;
    let text = answer.get("text").and_then(|t| t.as_str()).map(str::to_string);
    let text = text.ok_or_else(|| WireError::new(ErrorCode::Failed, "the view's backend gave no text"))?;
    let typed = line_for(pressed, typed_of(&answer)?)?;
    // The send under this id types this line or none: a client cannot type one the backend never gave.
    s.gate.mint_typed(&id, typed.clone());
    Ok(AgentsSendTextResult { send: id, text, typed })
}

/// The line a view declares with its send default, as its windows see it (none while its plugin may not send).
fn declared_line(s: &State, placement: PlacementId) -> Option<String> {
    let info = s.plugins.views.infos().into_iter().find(|i| i.placement == placement)?;
    info.send_to?.typed
}

/// A direct press's line: the one the view declares, when the window showed that one beside the button.
fn pressed_line(press: &SendPress, declared: Option<String>) -> Result<Option<String>, WireError> {
    if press.typed != declared {
        let e = WireError::new(ErrorCode::Refused, "the view's line changed since it was shown: nothing was sent");
        return Err(e.because(agentloft_protocol::reason::CHANGED));
    }
    Ok(declared)
}

/// The line a send under the minted id types: on a press the declared one, which the backend's answer may repeat but
/// not change; else the one the answer gives.
fn line_for(pressed: Option<Option<String>>, given: Option<String>) -> Result<Option<String>, WireError> {
    match pressed {
        None => Ok(given),
        Some(declared) if given.is_none() || given == declared => Ok(declared),
        Some(_) => {
            Err(WireError::new(ErrorCode::Failed, "the view's backend gave another line than the one it declared"))
        }
    }
}

/// The line a backend's `sendText` answer asks to type, checked on the rules that hold for every agent before the
/// person sees it: a line no agent would take fails now, not after their Send.
fn typed_of(answer: &serde_json::Value) -> Result<Option<String>, WireError> {
    let bad = |why: &str| WireError::new(ErrorCode::Failed, format!("the view's backend gave a bad line: {why}"));
    match answer.get("typed") {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::String(line)) => match crate::agents::gate::typed_fault(line) {
            None => Ok(Some(line.clone())),
            Some(why) => Err(bad(why)),
        },
        Some(_) => Err(bad("the typed line is not text")),
    }
}

/// A placement's backend and its project.
fn placement_backend(s: &State, placement: PlacementId) -> Option<(HostKey, Option<ProjectId>)> {
    let Some(Resolved::View { plugin, project, .. }) = s.model.resolve(&Target::View(placement)) else { return None };
    let record = s.plugins.registry.record(&plugin)?;
    let key_project = if record.manifest.scope == PluginScope::Project { project.clone() } else { None };
    Some((HostKey { plugin, project: key_project }, project))
}

/// Sets the gate's ports once, from the daemon's state: at start, and again (a no-op then) before a send.
pub fn wire(s: &State) {
    s.gate.wire(|| Arc::new(ports(s)));
}

fn ports(s: &State) -> StatePorts {
    StatePorts {
        terminals: s.terminals.clone(),
        records: s.records.clone(),
        model: s.model.clone(),
        fanout: s.fanout.clone(),
        agents: s.agents.clone(),
        hub: s.plugins.clone(),
        desk: s.desk.clone(),
        // Captured here, on the daemon's runtime: a report or a drop may come from a thread that is not.
        rt: tokio::runtime::Handle::try_current().ok(),
    }
}

/// The gate's ports over the daemon's state.
struct StatePorts {
    terminals: crate::state::Terminals,
    records: Arc<dyn crate::ports::Records>,
    model: Arc<dyn crate::ports::Model>,
    fanout: Arc<dyn crate::ports::Fanout>,
    agents: Arc<crate::agents::Agents>,
    hub: crate::plugins::Hub,
    desk: Arc<crate::rooms::desk::Desk>,
    rt: Option<tokio::runtime::Handle>,
}

impl StatePorts {
    /// Whether a backend's plugin is on where that backend runs (an app plugin: anywhere).
    fn on(&self, key: &HostKey) -> bool {
        self.hub.registry.record(&key.plugin).is_some_and(|r| match &key.project {
            Some(p) => r.on.contains(p),
            None => !r.on.is_empty(),
        })
    }
}

impl GatePorts for StatePorts {
    fn agent(&self, id: TerminalId) -> Option<AgentLine> {
        let live = self.terminals.lock().expect("terminals lock").get(&id).cloned()?;
        if live.exited().is_some() {
            return None;
        }
        let claim = self.records.claim(id)?;
        let adapter = self.hub.registry.record(&claim.adapter)?;
        // On in the terminal's own project: on elsewhere only, the agent here has no adapter.
        if !adapter.on.contains(&live.project) {
            return None;
        }
        let refuses = adapter.manifest.contributes.agent.as_ref()?.refuses.clone();
        Some(AgentLine { project: live.project.clone(), run: live.run, refuses, line: live })
    }

    fn delivered(&self, id: TerminalId, run: u32) {
        self.agents.delivered(id, run);
    }

    fn not_started(&self, id: TerminalId, run: u32) {
        self.agents.not_started(id, run);
    }

    fn touch(&self, id: TerminalId) {
        self.agents.touch(id);
    }

    /// An answered call, so it starts a backend that idled out, as a timer's call does; at most once: a failed or late
    /// answer is not retried. A plugin that is off gets nothing.
    fn to_plugin(&self, key: &HostKey, data: SendOutcomeData) {
        if !self.on(key) {
            return;
        }
        let Some(rt) = &self.rt else { return };
        let deadline = Instant::now() + Duration::from_millis(u64::from(SEND_OUTCOME_MS));
        let call = self.hub.hosts.call(key.clone(), CallPayload::SendOutcome(data), None, deadline);
        rt.spawn(async move {
            let _ = call.await;
        });
    }

    fn to_person(&self, connection: ConnectionId, data: AgentsOutcomeData) {
        self.fanout.to(connection, &mut |who, outbox| {
            if matches!(who, Identity::Owner { .. } | Identity::LocalShell) {
                outbox.send_event::<AgentsOutcome>(&data);
            }
        });
    }

    fn view_of(&self, placement: PlacementId) -> Option<(HostKey, String)> {
        let Some(Resolved::View { plugin, project, .. }) = self.model.resolve(&Target::View(placement)) else {
            return None;
        };
        let record = self.hub.registry.record(&plugin)?;
        let key_project = if record.manifest.scope == PluginScope::Project { project.clone() } else { None };
        let key = HostKey { plugin, project: key_project };
        let view =
            self.hub.views.list(&key, None, project.as_ref()).into_iter().find(|p| p.placement == placement)?.view;
        Some((key, view))
    }

    fn plugin_name(&self, plugin: &PluginId) -> String {
        self.hub.registry.record(plugin).map_or_else(|| plugin.0.clone(), |r| r.manifest.name.clone())
    }

    fn spawn(&self, work: futures_util::future::BoxFuture<'static, ()>) {
        if let Some(rt) = &self.rt {
            rt.spawn(work);
        }
    }

    fn may_send(&self, key: &HostKey, project: &ProjectId) -> bool {
        plugin_may_send(&*self.model, key, project)
    }

    fn room_line(&self, id: TerminalId, typed: bool) {
        if !typed {
            return self.desk.dropped(id);
        }
        self.desk.typed(id, &|t| {
            let live = self.terminals.lock().expect("terminals lock").get(&t).cloned()?;
            Some(crate::agents::gate::Line::view(&*live).submit?.at)
        });
    }

    fn room_sync(&self, id: TerminalId) {
        self.desk.sync(id);
    }

    fn sends_per_minute(&self) -> u32 {
        self.hub.knobs.sends_per_minute.unwrap_or(crate::agents::gate::SENDS_PER_MINUTE)
    }

    fn now(&self) -> Instant {
        Instant::now()
    }
}

#[cfg(test)]
#[path = "send_tests.rs"]
mod tests;
