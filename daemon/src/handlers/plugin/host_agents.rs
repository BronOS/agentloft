//! `host.agents.{kinds,list,watch,open}`: a plugin's backend sees the agents it may start and those running where it
//! is on, and starts one as the person would from the + menu. It never sees a session id or what an agent shows; a
//! call a guest's act caused sees only that guest's project, and only what a guest sees of an agent.

use std::collections::BTreeSet;

use agentloft_protocol::{
    AgentInfo, AgentState, AgentSummary, AgentsListResult, CallFrom, ErrorCode, HostAgentsKinds, HostAgentsList,
    HostAgentsListResult, HostAgentsOpen, HostAgentsWatch, HostTerminalsOpenResult, LayoutItem, ListSignal, MoveTo,
    Opener, ProjectId, SubResult, TabKind, Target, TerminalPlace, WireError, reason,
};
use futures_util::FutureExt;

use super::files::host_of;
use crate::access::{Grant, Identity, Resolved, shown_to_guests};
use crate::layout::Place;
use crate::plugins::ports::HostKey;
use crate::ports::{At, Launch};
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// The projects a backend's call reaches: the one it named, else its own (a project backend) or every one it is on
/// in (an app backend); a guest's act reaches only that guest's project.
pub(super) fn reach(
    s: &State,
    who: &Identity,
    key: &HostKey,
    asked: Option<ProjectId>,
    cause: Option<&CallFrom>,
) -> BTreeSet<ProjectId> {
    let on: BTreeSet<ProjectId> = match s.model.grant(who) {
        Some(Grant::Plugin(p)) => p.on.iter().cloned().collect(),
        _ => BTreeSet::new(),
    };
    let mut reached: BTreeSet<ProjectId> = match asked.or_else(|| key.project.clone()) {
        Some(p) => on.into_iter().filter(|o| o == &p).collect(),
        None => on,
    };
    if let Some(from) = cause.filter(|c| c.is_guest()) {
        reached.retain(|p| from.project.as_ref() == Some(p));
    }
    // An agent's act reaches its own project alone, whatever the plugin asked: the project comes from the agent's tab.
    if let Some(agent) = agent_of(cause) {
        let own = match s.model.resolve(&Target::Terminal(agent)) {
            Some(Resolved::Terminal { project, .. }) => Some(project),
            _ => None,
        };
        reached.retain(|p| own.as_ref() == Some(p));
    }
    reached
}

/// The agent whose act a call is, when it is one.
pub(super) fn agent_of(cause: Option<&CallFrom>) -> Option<agentloft_protocol::TerminalId> {
    match cause.map(|c| &c.principal) {
        Some(agentloft_protocol::FromPrincipal::Agent { terminal }) => Some(*terminal),
        _ => None,
    }
}

/// Whether a call reaches the agent tab `terminal`: always, unless it is an agent's act; then only another agent tab of
/// the main area of that agent's project (a panel's or the overlay stack's terminal is the owner's alone), never the
/// agent itself, and by origin: one its own act opened, else one that is not isolated, from an agent that is not
/// isolated. A tab out of reach is answered as one that is not there. This is the backstop under a plugin's own rules:
/// the bundled `aloft agent` refuses an isolated agent before it asks anything, so no isolated agent opens or drives
/// another through it.
pub(crate) fn agent_reaches(s: &State, cause: Option<&CallFrom>, terminal: agentloft_protocol::TerminalId) -> bool {
    let Some(agent) = agent_of(cause) else { return true };
    let project_of = |t: agentloft_protocol::TerminalId| match s.model.resolve(&Target::Terminal(t)) {
        Some(Resolved::Terminal { project, place, .. }) => Some((project, place)),
        _ => None,
    };
    let placed = match (project_of(agent), project_of(terminal)) {
        (Some((own, _)), Some((there, place))) => terminal != agent && own == there && place == Place::Main,
        _ => false,
    };
    // By origin: an agent reaches a tab opened by its own act; otherwise only an agent that is not isolated, a tab that
    // is not isolated (an isolated agent reaches nothing it did not open, and no isolated tab is reached by another).
    let (Some(me), Some(them)) = (s.records.agent_row(agent), s.records.agent_row(terminal)) else { return false };
    let opened_by_me = them.origin == crate::access::AgentOrigin::Agent(agent);
    placed && (opened_by_me || (!me.isolated && !them.isolated))
}

/// The agents running in `projects`, in tab order, each with the title the person gave its tab; as a guest sees them when
/// `guest`: no title,
/// and only those a guest may watch ([`shown_to_guests`]).
#[cfg(test)]
fn summaries(s: &State, projects: &BTreeSet<ProjectId>, guest: bool) -> Vec<AgentSummary> {
    summaries_for(s, projects, guest, None)
}

/// [`summaries`] for a call's cause: an agent's act lists only the tabs it reaches ([`agent_reaches`]).
fn summaries_for(
    s: &State,
    projects: &BTreeSet<ProjectId>,
    guest: bool,
    cause: Option<&CallFrom>,
) -> Vec<AgentSummary> {
    let tabs = s.model.snapshot(s.live_status().as_ref(), &mut || 0).tabs;
    // The person's own titles: a program's (or its adapter's) and the default are never given, as a plugin may quote it.
    let named: std::collections::HashMap<_, _> = if guest {
        Default::default()
    } else {
        s.model.terminal_records().into_iter().filter_map(|r| Some((r.id, r.title?))).collect()
    };
    let shown = |t: &agentloft_protocol::TabInfo| {
        !guest || s.model.resolve(&Target::Terminal(t.terminal)).is_some_and(|at| shown_to_guests(&at))
    };
    tabs.into_iter()
        .filter(|t| t.kind == TabKind::Agent && projects.contains(&t.project) && shown(t))
        .filter(|t| agent_of(cause).is_none_or(|me| me == t.terminal || agent_reaches(s, cause, t.terminal)))
        .filter_map(|t| {
            let a = t.agent?;
            // A tab started without a title is named by its adapter's label: the adapter's word, never carried.
            let label = a.adapter.as_ref().and_then(|p| crate::agents::start::adapter_of(s, p)).map(|d| d.decl.label);
            let title = named.get(&t.terminal).filter(|n| Some(*n) != label.as_ref()).cloned();
            Some(AgentSummary {
                terminal: t.terminal,
                project: t.project,
                agent: a.agent,
                label: a.label,
                mark: a.mark,
                title,
                name: if guest { None } else { a.name },
                model: a.model,
                effort: if guest { None } else { a.effort },
                status: a.status,
                queued: if guest { 0 } else { a.queued },
                isolated: !guest && a.isolated,
            })
        })
        .collect()
}

/// The name a plugin gives an agent it opens, checked as a manifest's label: trimmed, one line of plain text (no
/// control or invisible character), at most 64 characters.
fn agent_name(asked: Option<String>) -> Result<Option<String>, HandlerError> {
    let Some(asked) = asked else { return Ok(None) };
    let name = asked.trim();
    let hidden = |c: char| c.is_control() || agentloft_protocol::is_invisible(c);
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(hidden) {
        return Err(HandlerError(WireError::new(
            ErrorCode::BadParams,
            "an agent's name is one line of plain text, at most 64 characters",
        )));
    }
    Ok(Some(name.to_string()))
}

/// The folder a plugin names for an agent. One answer for every refusal, so it learns nothing of what is outside.
fn folder_in(s: &State, project: &ProjectId, asked: &str) -> Result<std::path::PathBuf, HandlerError> {
    let folder = s.model.project(project).ok_or_else(|| refused("no such project"))?.folder;
    let found = crate::agents::start::inside(&folder, std::path::Path::new(asked)).filter(|_| !asked.is_empty());
    let why = "cwd is not a folder in the project's folder";
    found.ok_or_else(|| HandlerError(WireError::new(ErrorCode::BadParams, why)))
}

fn refused(why: &str) -> HandlerError {
    HandlerError(WireError::new(ErrorCode::Refused, why))
}

/// Starts an agent for a backend's call, as the person would from the + menu; `otherwise` is its place when the call
/// names none.
pub(super) async fn start_agent(
    s: &std::sync::Arc<State>,
    who: &Identity,
    cause: Option<&CallFrom>,
    p: agentloft_protocol::HostAgentsOpenParams,
    otherwise: MoveTo,
) -> Result<HostTerminalsOpenResult, HandlerError> {
    let key = host_of(who).map_err(HandlerError)?;
    let project = p
        .project
        .clone()
        .or_else(|| key.project.clone())
        .ok_or_else(|| HandlerError(WireError::new(ErrorCode::BadParams, "name a project")))?;
    if !reach(s, who, &key, Some(project.clone()), cause).contains(&project) {
        return Err(refused("the plugin is not on in that project"));
    }
    let at = match p.place {
        None => At::Main(otherwise),
        Some(TerminalPlace::Tab) => At::Main(MoveTo::Tab { before: None }),
        Some(TerminalPlace::Beside { terminal }) => {
            At::Main(MoveTo::Beside { pane: terminal.into(), side: agentloft_protocol::Side::Right })
        }
        Some(TerminalPlace::Into { terminal }) => {
            At::Main(MoveTo::Into { target: LayoutItem::Terminal { terminal }, before: None })
        }
        Some(TerminalPlace::Overlay { size }) => {
            At::Overlay { size, opener: Opener::Plugin { plugin: key.plugin.clone() } }
        }
    };
    let cwd = p.cwd.map(|c| folder_in(s, &project, &c)).transpose()?;
    let open = crate::state::Open {
        project,
        launch: Launch::Agent { agent: p.agent, model: p.model, effort: p.effort },
        title: None,
        frame_title: None,
        at,
        entry: None,
        size: None,
        colours: Default::default(),
        cwd,
        file: None,
        name: agent_name(p.name)?,
        mode: p.mode,
    };
    let (terminal, _) = crate::agents::start::open(s.clone(), who, cause, open).await?;
    let sub = super::host_terminals::outcome(s, &key, terminal)?;
    Ok(HostTerminalsOpenResult { terminal, sub })
}

pub fn register(r: &mut Router<State>) {
    r.add::<HostAgentsKinds>(|s, caller, _| {
        host_of(&caller.identity).map_err(HandlerError)?;
        // What a plugin can start: a bundled agent not approved yet is the person's to approve, from the + menu.
        // How agentloft installs an agent, and that it does now, is the person's.
        let agents = crate::agents::detect::list(s)
            .into_iter()
            .filter(|a| a.state != AgentState::NotApproved)
            .map(|a| AgentInfo { installer: None, found: None, installing: None, path_line: None, advice: None, ..a })
            .collect();
        Ok(AgentsListResult { agents, not_now: false })
    });
    r.add::<HostAgentsList>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let cause = caller.cause();
        let projects = reach(s, &caller.identity, &key, p.project, cause.as_ref());
        let guest = cause.as_ref().is_some_and(|c| c.is_guest());
        Ok(HostAgentsListResult { agents: summaries_for(s, &projects, guest, cause.as_ref()) })
    });
    // The list first, then again after each change to it.
    r.add_later::<HostAgentsWatch>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            let projects = reach(&s, &call.identity, &key, p.project.clone(), call.cause.as_ref());
            let guest = call.cause.as_ref().is_some_and(|c| c.is_guest());
            let subs = s.plugins.hosts.subs(&key).ok_or_else(|| {
                HandlerError(
                    WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN),
                )
            })?;
            let mut rx = s.model.terminal_changes();
            let mut plugins = s.plugins.registry.changes();
            let cause = call.cause.clone();
            let first = summaries_for(&s, &projects, guest, cause.as_ref());
            let (start, started) = tokio::sync::oneshot::channel::<agentloft_protocol::SubId>();
            let (hosts, k, state, who) = (s.plugins.hosts.clone(), key.clone(), s.clone(), call.identity.clone());
            let task = tokio::spawn(async move {
                let Ok(sub) = started.await else { return };
                let signal = |a: &Vec<AgentSummary>| {
                    serde_json::to_value(ListSignal::Snapshot(serde_json::to_value(a).unwrap_or_default()))
                        .unwrap_or_default()
                };
                hosts.signal(&k, sub, signal(&first));
                let (mut last, mut projects) = (first, projects);
                loop {
                    tokio::select! {
                        r = rx.changed() => if r.is_err() { return },
                        r = plugins.changed() => if r.is_err() { return },
                    }
                    // Reached again each time, only ever narrower: a project the plugin was turned off in since (an
                    // app plugin still on elsewhere) leaves the list, and once none is left the watch ends.
                    let still = reach(&state, &who, &k, p.project.clone(), cause.as_ref());
                    projects.retain(|p| still.contains(p));
                    let now = summaries_for(&state, &projects, guest, cause.as_ref());
                    if now != last {
                        hosts.signal(&k, sub, signal(&now));
                        last = now;
                    }
                    if projects.is_empty() {
                        if let Some(subs) = hosts.subs(&k) {
                            subs.remove(sub);
                        }
                        return;
                    }
                }
            });
            let abort = task.abort_handle();
            let Some(sub) = subs.add(move || abort.abort()) else {
                task.abort();
                return Err(HandlerError(crate::plugins::ports::subs_full()));
            };
            call.after_response(move || {
                let _ = start.send(sub);
            });
            Ok(SubResult { sub })
        }
        .boxed()
    });
    // Waits for the adapter (a cold start included); the whole start within its own limit.
    r.add_later::<HostAgentsOpen>(Limit::taking(crate::agents::start::START_CALL.as_secs()), |s, call, p| {
        let s = s.clone();
        async move { start_agent(&s, &call.identity, call.cause.as_ref(), p, MoveTo::Tab { before: None }).await }
            .boxed()
    });
}

#[cfg(test)]
#[path = "host_agents_tests.rs"]
mod tests;
