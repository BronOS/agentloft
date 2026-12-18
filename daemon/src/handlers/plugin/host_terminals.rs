//! Terminals a backend opens, lists and reveals (§7 `terminals`). A backend with `terminals.read` sees a project's
//! terminals by name and state, never what they show: the person's title, else its opener's, else the default (never
//! one a program set, which often names a path). `open` and `close` are not built yet: they answer `unavailable`.

use std::collections::BTreeSet;

use agentloft_protocol::{
    ErrorCode, HostTerminalsClose, HostTerminalsList, HostTerminalsListResult, HostTerminalsOpen, HostTerminalsReveal,
    HostTerminalsWatch, ListSignal, PluginId, ProjectId, SubResult, TabState, TerminalId, TerminalSummary, WireError,
    reason,
};
use futures_util::FutureExt;

use super::files::host_of;
use crate::plugins::ports::HostKey;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// The project a list names: the one asked, else a project backend's own.
fn project_of(key: &HostKey, asked: Option<ProjectId>) -> Result<ProjectId, HandlerError> {
    asked
        .or_else(|| key.project.clone())
        .ok_or_else(|| HandlerError(WireError::new(ErrorCode::BadParams, "name a project")))
}

/// A project's terminals as `plugin` sees them, in tab order.
fn summaries(s: &State, plugin: &PluginId, project: &ProjectId) -> Vec<TerminalSummary> {
    let records: Vec<_> = s.model.terminal_records().into_iter().filter(|r| &r.project == project).collect();
    let mine: BTreeSet<TerminalId> =
        records.iter().filter(|r| r.opened_by.plugin() == Some(plugin)).map(|r| r.id).collect();
    let tabs = s.model.snapshot(s.live_status().as_ref(), &mut || 0).tabs;
    tabs.into_iter()
        .filter(|t| &t.project == project)
        .map(|t| {
            let record = records.iter().find(|r| r.id == t.terminal);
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
    super::stub::<HostTerminalsOpen>(r);
    super::stub::<HostTerminalsClose>(r);
    r.add::<HostTerminalsList>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let project = project_of(&key, p.project)?;
        Ok(HostTerminalsListResult { terminals: summaries(s, &key.plugin, &project) })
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
            let first = summaries(&s, &key.plugin, &project);
            let (start, started) = tokio::sync::oneshot::channel::<agentloft_protocol::SubId>();
            let (hosts, k, state) = (s.plugins.hosts.clone(), key.clone(), s.clone());
            let task = tokio::spawn(async move {
                let Ok(sub) = started.await else { return };
                let signal = |t: &Vec<TerminalSummary>| {
                    serde_json::to_value(ListSignal::Snapshot(serde_json::to_value(t).unwrap_or_default()))
                        .unwrap_or_default()
                };
                hosts.signal(&k, sub, signal(&first));
                let mut last = first;
                while rx.changed().await.is_ok() {
                    let now = summaries(&state, &k.plugin, &project);
                    if now != last {
                        hosts.signal(&k, sub, signal(&now));
                        last = now;
                    }
                }
            });
            let abort = task.abort_handle();
            let Some(sub) = subs.add(move || abort.abort()) else {
                task.abort();
                return Err(HandlerError(WireError::new(ErrorCode::Failed, "no more subscriptions for this backend")));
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
