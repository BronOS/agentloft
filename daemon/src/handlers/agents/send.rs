//! The send gate's methods: the person's own sends (`agents.*`) and a plugin's (`host.agents.send`, `cancel`), and the
//! gate's ports over the daemon's state.
//!
//! None of them takes a target: each resolves the terminal itself and asks the one grant rule about its project, so
//! an unknown terminal, one the sender cannot reach and one no adapter claims give the same answer, `notAnAgent`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use agentloft_protocol::plugin::{CallFrom, CallPayload, FromPrincipal, SEND_OUTCOME_MS};
use agentloft_protocol::{
    AgentsCancel, AgentsClear, AgentsItemText, AgentsItemTextParams, AgentsItemTextResult, AgentsOutcome,
    AgentsOutcomeData, AgentsQueue, AgentsQueueResult, AgentsSend, AgentsSendParams, AgentsSendResult, AgentsSendText,
    AgentsSendTextParams, AgentsSendTextResult, Capability, DropReason, Empty, ErrorCode, FileId, HostAgentsCancel,
    HostAgentsSend, ITEM_LINE, ITEM_MAX, ITEM_NOTES_LINE, Method, PlacementId, PluginId, PluginScope, ProjectId,
    SendOutcomeData, SendPress, SendRefusal, Target, TerminalId, ViewInfo, WireError,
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
    r.add_later::<AgentsItemText>(SEND_TEXT, |s, call, p| {
        let s = s.clone();
        async move { item_text(&s, call.connection, &call.identity, p).await.map_err(HandlerError) }.boxed()
    });
    r.add::<AgentsSend>(|s, caller, p| {
        let origin = SendOrigin::Person { conn: caller.connection };
        if let Some(file) = p.file {
            notes_of(s, &p, file)?;
        }
        // The item of a view with `notes`: the words are the window's own, so the send is no view's, as a file's.
        let item = p.placement.and_then(|placement| notes_view(s, placement));
        if let Some(view) = &item {
            item_send(s, &p, view)?;
        }
        let req = SendRequest {
            terminal: p.terminal,
            text: p.text,
            origin,
            send: p.send,
            placement: p.placement.filter(|_| item.is_none()),
            typed: p.typed,
            notes: p.file.is_some() || item.is_some(),
        };
        // The owner reaches every project.
        // Before it goes: a plugin that lets this agent go now leaves the tab.
        s.keep_typed(p.terminal);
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
        // The person's own command, through a plugin (`aloft agent send` in their shell).
        let by = caller.cause().filter(|c| !c.is_guest()).map(|c| c.principal);
        if reached && matches!(by, Some(FromPrincipal::Owner | FromPrincipal::LocalShell)) {
            s.keep_typed(p.terminal);
        }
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
    if crate::files::own::Own::of(&open.path).is_some() {
        return bad("what a plugin keeps itself goes to no agent");
    }
    if elsewhere(s, p.terminal, &open.project) {
        return bad("the file is open in another project");
    }
    Ok(())
}

/// Whether a terminal is of another project. An unknown one is the gate's to refuse.
fn elsewhere(s: &State, terminal: TerminalId, project: &ProjectId) -> bool {
    s.terminals.lock().expect("terminals lock").get(&terminal).is_some_and(|t| &t.project != project)
}

/// A view whose manifest says `notes` (ADR 0065), as it is now; none for any other view, and for no view.
fn notes_view(s: &State, placement: PlacementId) -> Option<ViewInfo> {
    let info = s.plugins.views.infos().into_iter().find(|i| i.placement == placement)?;
    crate::handlers::plugin::host_views::takes_notes(s, &info.plugin, &info.view).then_some(info)
}

/// The item of a view with `notes` goes to an agent of the view's own project, with one of core's two lines.
fn item_send(s: &State, p: &AgentsSendParams, view: &ViewInfo) -> Result<(), HandlerError> {
    let refuse = |why: &str| Err(HandlerError(WireError::new(ErrorCode::BadParams, why)));
    if p.send.is_some() {
        return refuse("a view with notes has no send of its own");
    }
    if view.notes.is_none() {
        return refuse(NO_ITEM);
    }
    if !p.typed.as_deref().is_some_and(is_item_line) {
        return refuse("only agentloft's own line is typed after what such a view shows");
    }
    if view.project.as_ref().is_none_or(|project| elsewhere(s, p.terminal, project)) {
        return refuse("the view is open in another project");
    }
    Ok(())
}

const NO_ITEM: &str = "the view was opened without its item's key: nothing of it is sent";

/// All that is ever typed with a view that has `notes`: the item is other people's words, its title too, and a typed
/// line reads as the person's own (ADR 0040).
fn is_item_line(typed: &str) -> bool {
    typed == ITEM_LINE || typed == ITEM_NOTES_LINE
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
    if notes_view(s, placement).is_some() {
        return Err(WireError::new(ErrorCode::Refused, "a view with notes has no send of its own"));
    }
    // A direct press types the line the view declares now, and only if it is the one the window showed beside it.
    let pressed = match &p.press {
        Some(press) => Some(pressed_line(press, declared_line(s, placement))?),
        None => None,
    };
    let (key, project) =
        placement_backend(s, placement).ok_or_else(|| WireError::new(ErrorCode::Refused, "no such view"))?;
    let from = from_person(connection, who, project);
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

/// The text of the item a view with `notes` shows, from its backend, for the person's own send of it.
async fn item_text(
    s: &Arc<State>,
    connection: ConnectionId,
    who: &Identity,
    p: AgentsItemTextParams,
) -> Result<AgentsItemTextResult, WireError> {
    let placement = p.placement;
    let refused = |why: &str| WireError::new(ErrorCode::Refused, why);
    let view = notes_view(s, placement).ok_or_else(|| refused("no such view with notes"))?;
    let item = view.notes.ok_or_else(|| refused(NO_ITEM))?;
    let (key, project) = placement_backend(s, placement).ok_or_else(|| refused("no such view"))?;
    let deadline = Instant::now() + SEND_TEXT.max;
    let call = CallPayload::ItemText { placement, view: view.view, key: item.key };
    let answer = s.plugins.hosts.call(key, call, Some(from_person(connection, who, project)), deadline).await?;
    item_of(&answer)
}

/// The item's text in a backend's answer, at most [`ITEM_MAX`] bytes of it, cut between two characters.
fn item_of(answer: &serde_json::Value) -> Result<AgentsItemTextResult, WireError> {
    let text = answer.get("text").and_then(|t| t.as_str()).filter(|t| !t.trim().is_empty());
    let text = text.ok_or_else(|| WireError::new(ErrorCode::Failed, "the view's backend gave no text"))?;
    let end = text.floor_char_boundary(ITEM_MAX);
    Ok(AgentsItemTextResult { text: text[..end].to_string(), cut: end < text.len() })
}

/// Who a call to a view's backend comes from: the person, in this window.
fn from_person(connection: ConnectionId, who: &Identity, project: Option<ProjectId>) -> CallFrom {
    let principal = match who {
        Identity::LocalShell => FromPrincipal::LocalShell,
        _ => FromPrincipal::Owner,
    };
    CallFrom {
        principal,
        client: Some(connection.0),
        project,
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    }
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
