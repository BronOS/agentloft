//! Terminals a backend opens, lists and reveals (§7 `terminals`). A backend with `terminals.read` sees a project's
//! terminals by name and state, never what they show: the person's title, else its opener's, else the default (never
//! one a program set, which often names a path); in a guest's act only those that guest may watch, by the title it
//! sees. `open` runs a shell or a command as the person, in a tab, beside or
//! into a terminal, or over the project (the overlay places it shares with agents); a `key` answers the terminal it
//! opened while that lives; its outcome comes on the answered `sub`. `close` closes one it opened, never an agent's.
//! A `cwd` is a folder inside one of the plugin's grants, through the fence; none: the project's folder.

use std::collections::BTreeSet;

use agentloft_protocol::{
    CallFrom, Effect, ErrorCode, Focus, FromPrincipal, HandleOutcome, HostTerminalsClose, HostTerminalsList,
    HostTerminalsListResult, HostTerminalsOpen, HostTerminalsOpenResult, HostTerminalsReveal, HostTerminalsWatch,
    LayoutItem, ListSignal, MoveTo, Opener, PluginId, ProjectId, RevealTarget, SubResult, TabState, Target, TerminalId,
    TerminalPlace, TerminalSummary, WireError, reason,
};
use futures_util::FutureExt;

use super::files::host_of;
use crate::plugins::ports::HostKey;
use crate::ports::At;
use crate::router::{ConnectionId, HandlerError, Limit, Router};
use crate::state::State;

/// A subscription that hears the terminal's outcome: `ended { code }` when its program ends, then `closed` when it
/// is gone, and no more.
pub(super) fn outcome(
    s: &State,
    key: &HostKey,
    terminal: TerminalId,
) -> Result<agentloft_protocol::SubId, HandlerError> {
    let subs = s.plugins.hosts.subs(key).ok_or_else(|| {
        HandlerError(WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN))
    })?;
    let mut rx = s.model.terminal_changes();
    let (start, started) = tokio::sync::oneshot::channel::<agentloft_protocol::SubId>();
    let (hosts, k, model, status) = (s.plugins.hosts.clone(), key.clone(), s.model.clone(), s.live_status());
    let task = tokio::spawn(async move {
        let Ok(sub) = started.await else { return };
        let send = |o: HandleOutcome| hosts.signal(&k, sub, serde_json::to_value(o).unwrap_or_default());
        let mut ended = false;
        loop {
            let tab = model.snapshot(status.as_ref(), &mut || 0).tabs.into_iter().find(|t| t.terminal == terminal);
            match tab.map(|t| t.state) {
                None => {
                    send(HandleOutcome::Closed { how: "closed".into() });
                    return;
                }
                Some(TabState::Exited { code, .. }) if !ended => {
                    ended = true;
                    send(HandleOutcome::Ended { code });
                }
                Some(_) => {}
            }
            if rx.changed().await.is_err() {
                return;
            }
        }
    });
    let abort = task.abort_handle();
    let Some(sub) = subs.add(move || abort.abort()) else {
        task.abort();
        return Err(HandlerError(crate::plugins::ports::subs_full()));
    };
    let _ = start.send(sub);
    Ok(sub)
}

/// The project a list names: the one asked, else a project backend's own.
fn project_of(key: &HostKey, asked: Option<ProjectId>) -> Result<ProjectId, HandlerError> {
    asked
        .or_else(|| key.project.clone())
        .ok_or_else(|| HandlerError(WireError::new(ErrorCode::BadParams, "name a project")))
}

/// A project's terminals as `plugin` sees them, in tab order; for a `guest`'s act those that guest may watch, as it
/// sees them.
fn summaries(s: &State, plugin: &PluginId, project: &ProjectId, guest: bool) -> Vec<TerminalSummary> {
    let records: Vec<_> = s.model.terminal_records().into_iter().filter(|r| &r.project == project).collect();
    let mine: BTreeSet<TerminalId> =
        records.iter().filter(|r| r.opened_by.plugin() == Some(plugin)).map(|r| r.id).collect();
    let tabs = s.model.snapshot(s.live_status().as_ref(), &mut || 0).tabs;
    tabs.into_iter()
        .filter(|t| &t.project == project)
        .filter(|t| {
            !guest
                || s.model.resolve(&Target::Terminal(t.terminal)).is_some_and(|at| crate::access::shown_to_guests(&at))
        })
        .map(|t| {
            let record = records.iter().find(|r| r.id == t.terminal && !guest);
            let named = |n: &Option<String>| n.clone().filter(|n| !n.is_empty());
            let title = record
                .and_then(|r| named(&r.title).or_else(|| r.frame.as_ref().and_then(|f| named(&f.title))))
                .unwrap_or(t.guest_title);
            TerminalSummary {
                terminal: t.terminal,
                project: t.project,
                title,
                running: t.state == TabState::Running,
                mine: mine.contains(&t.terminal),
            }
        })
        .collect()
}

pub fn register(r: &mut Router<State>) {
    r.add::<HostTerminalsOpen>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let project = project_of(&key, p.project.clone())?;
        // A project's backend reaches only its own project, an app plugin only one it is on in (row 49).
        let refuse = |why: &str| HandlerError(WireError::new(ErrorCode::Refused, why));
        if key.project.as_ref().is_some_and(|mine| mine != &project) {
            return Err(refuse("another project's terminal"));
        }
        // The live grant (as the router judged it): the projects it is on in that still exist.
        let on = match s.model.grant(&caller.identity) {
            Some(crate::access::Grant::Plugin(p)) => p.on.contains(&project),
            _ => false,
        };
        if !on {
            return Err(refuse("the plugin is not on in that project"));
        }
        // Inside a grant, through the fence a child's `cwd` passes, and in the terminal's own project.
        let cwd = match p.cwd.as_ref() {
            Some(asked) => {
                let (agentloft_protocol::FileRoot::Project { project: named }
                | agentloft_protocol::FileRoot::Setting { project: named, .. }) = &asked.root;
                if named.as_ref().is_some_and(|n| n != &project) {
                    return Err(refuse("a terminal's folder is in its own project"));
                }
                Some(super::processes::cwd_of(s, &key, Some(&project), Some(asked)).map_err(HandlerError)?)
            }
            None => None,
        };
        let keyed = p.key.clone().map(|k| (key.plugin.clone(), project.clone(), k));
        let live = |t: TerminalId| s.model.terminal_records().iter().any(|r| r.id == t);
        let known = keyed.as_ref().and_then(|k| s.plugins.terminal_keys.lock().expect("keys lock").get(k).copied());
        let terminal = match known.filter(|t| live(*t)) {
            Some(t) => t,
            None => {
                let at = match p.place.unwrap_or(TerminalPlace::Tab) {
                    TerminalPlace::Tab => At::Main(MoveTo::Tab { before: None }),
                    TerminalPlace::Beside { terminal } => {
                        At::Main(MoveTo::Beside { pane: terminal.into(), side: agentloft_protocol::Side::Right })
                    }
                    TerminalPlace::Into { terminal } => {
                        At::Main(MoveTo::Into { target: LayoutItem::Terminal { terminal }, before: None })
                    }
                    TerminalPlace::Overlay { size } => {
                        At::Overlay { size, opener: Opener::Plugin { plugin: key.plugin.clone() } }
                    }
                };
                let open = crate::state::Open {
                    project,
                    launch: p.launch,
                    title: None,
                    frame_title: p.title,
                    at,
                    entry: None,
                    size: None,
                    colours: Default::default(),
                    cwd,
                    file: None,
                    name: None,
                    mode: None,
                };
                let (t, _) = s.open_at(caller, open)?;
                if let Some(k) = keyed {
                    s.plugins.terminal_keys.lock().expect("keys lock").insert(k, t);
                }
                t
            }
        };
        // Focus only in answer to the owner's act behind the call (the effects' gesture rule).
        if p.focus == Some(Focus::Take)
            && let Some(CallFrom { principal: FromPrincipal::Owner, client: Some(client), .. }) = caller.cause()
        {
            let reveal = Effect::Reveal { target: RevealTarget::Terminal(terminal) };
            let _ = s.plugins.effects.send(ConnectionId(client), reveal, &key.plugin);
        }
        let sub = outcome(s, &key, terminal)?;
        Ok(HostTerminalsOpenResult { terminal, sub })
    });
    // The router lets a backend name only a terminal it opened.
    r.add::<HostTerminalsClose>(|s, _, p| {
        let record = s.model.terminal_records().into_iter().find(|r| r.id == p.terminal);
        if record.is_some_and(|r| r.agent.is_some()) {
            return Err(HandlerError(WireError::new(
                ErrorCode::Refused,
                "an agent's terminal is the person's to close",
            )));
        }
        s.close(p.terminal)?;
        Ok(agentloft_protocol::Empty {})
    });
    r.add::<HostTerminalsList>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let project = project_of(&key, p.project)?;
        let guest = caller.cause().is_some_and(|c| c.is_guest());
        Ok(HostTerminalsListResult { terminals: summaries(s, &key.plugin, &project, guest) })
    });
    // The list first, then again after each change to it.
    r.add_later::<HostTerminalsWatch>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            let project = project_of(&key, p.project)?;
            let subs = s.plugins.hosts.subs(&key).ok_or_else(|| {
                HandlerError(
                    WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN),
                )
            })?;
            let mut rx = s.model.terminal_changes();
            let mut plugins = s.plugins.registry.changes();
            let guest = call.cause.as_ref().is_some_and(|c| c.is_guest());
            let first = summaries(&s, &key.plugin, &project, guest);
            let (start, started) = tokio::sync::oneshot::channel::<agentloft_protocol::SubId>();
            let (hosts, k, state, who) = (s.plugins.hosts.clone(), key.clone(), s.clone(), call.identity.clone());
            let task = tokio::spawn(async move {
                let Ok(sub) = started.await else { return };
                let signal = |t: &Vec<TerminalSummary>| {
                    serde_json::to_value(ListSignal::Snapshot(serde_json::to_value(t).unwrap_or_default()))
                        .unwrap_or_default()
                };
                hosts.signal(&k, sub, signal(&first));
                let mut last = first;
                loop {
                    tokio::select! {
                        r = rx.changed() => if r.is_err() { return },
                        r = plugins.changed() => if r.is_err() { return },
                    }
                    // The plugin turned off in the project since (an app plugin still on elsewhere): an empty list, and
                    // the watch ends.
                    let on =
                        super::host_agents::reach(&state, &who, &k, Some(project.clone()), None).contains(&project);
                    let now = if on { summaries(&state, &k.plugin, &project, guest) } else { Vec::new() };
                    if now != last {
                        hosts.signal(&k, sub, signal(&now));
                        last = now;
                    }
                    if !on {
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
    r.add::<HostTerminalsReveal>(|s, caller, p| {
        super::links::reveal(s, caller, p.client, agentloft_protocol::RevealTarget::Terminal(p.terminal))
    });
}

#[cfg(test)]
#[path = "host_terminals_tests.rs"]
mod tests;
