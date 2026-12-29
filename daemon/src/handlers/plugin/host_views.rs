//! A backend's view placements: open, close, raise, set its words and its send default, list, and a message to one page
//! (`post`).
//! `reveal` brings one to the front for an owner's act. `watch` follows their instances (which page, who, in sight):
//! the list first, then again after each change to it.

use agentloft_protocol::{
    AgentId, CallFrom, Effect, Empty, ErrorCode, Focus, FromPrincipal, HostViewsClose, HostViewsList,
    HostViewsListResult, HostViewsOpen, HostViewsPost, HostViewsRaise, HostViewsReveal, HostViewsSet, HostViewsWatch,
    ListSignal, PluginId, ProjectId, ProtocolRight, RevealTarget, SendTarget, SendTo, SubResult, Target, TerminalId,
    ViewInstanceInfo, WireError, reason,
};

use futures_util::FutureExt;

use super::files::host_of;
use crate::access::Resolved;
use crate::plugins::ports::HostKey;
use crate::router::{ConnectionId, HandlerError, Router};
use crate::state::State;

#[cfg(test)]
#[path = "host_views_tests.rs"]
mod tests;

pub fn register(r: &mut Router<State>) {
    r.add::<HostViewsOpen>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        if let Some(to) = &p.send_to {
            let project = p.project.as_ref().or(key.project.as_ref());
            let project = project.ok_or_else(|| HandlerError(bad("an app plugin names the project")))?;
            send_to_ok(s, &key, project, takes_notes(s, &key.plugin, &p.view), to).map_err(HandlerError)?;
        }
        let (focus, asked) = (p.focus, p.client);
        let opened = s.plugins.views.open(&key, p).map_err(HandlerError)?;
        // Focus only in answer to the owner's act behind the call, in that act's client (the effects' gesture rule
        // asks first when it is older than 2 s), or to a click that another plugin handed on, while it is good; else it
        // only opens.
        if focus == Some(Focus::Take) {
            let (cause, effects) = (caller.cause(), &s.plugins.effects);
            let target = RevealTarget::Placement(opened.placement);
            let reveal = Effect::Reveal { target: target.clone() };
            let at_once = if let Some((client, act)) =
                super::links::handed(s, &caller.identity, cause.as_ref(), caller.cause_call(), asked)
            {
                effects.send_handed(client, reveal, &key.plugin, &act).is_ok()
            } else if let Some(CallFrom { principal: FromPrincipal::Owner, client: Some(client), .. }) = cause
                && asked.is_none_or(|a| a == client)
            {
                effects.send(ConnectionId(client), reveal, &key.plugin).unwrap_or(false)
            } else {
                false
            };
            if at_once {
                super::links::to_the_top(s, cause.as_ref(), &target);
            }
        }
        Ok(opened)
    });
    // The router lets a backend name only its own placements.
    // The plugin cannot skip the question where a page has unsaved changes (S80).
    r.add_later::<HostViewsClose>(crate::router::Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            s.plugins
                .views
                .ask_close(p.placement, super::view::std_deadline(call.deadline))
                .await
                .map_err(HandlerError)?;
            s.plugins.views.close(p.placement, "plugin").map(|()| Empty {}).map_err(HandlerError)
        }
        .boxed()
    });
    r.add::<HostViewsRaise>(|s, _, p| s.plugins.views.raise(p.placement).map(|()| Empty {}).map_err(HandlerError));
    r.add::<HostViewsSet>(|s, caller, p| {
        if let Some(Some(to)) = &p.send_to {
            let key = host_of(&caller.identity).map_err(HandlerError)?;
            let project = match s.model.resolve(&Target::View(p.placement)) {
                Some(Resolved::View { project: Some(project), .. }) => project,
                Some(Resolved::View { project: None, .. }) => {
                    return Err(HandlerError(bad("a settings view has no send default")));
                }
                _ => return Err(HandlerError(WireError::new(ErrorCode::Refused, "no such placement"))),
            };
            let view = s.plugins.views.infos().into_iter().find(|i| i.placement == p.placement).map(|i| i.view);
            let notes = view.is_some_and(|view| takes_notes(s, &key.plugin, &view));
            send_to_ok(s, &key, &project, notes, to).map_err(HandlerError)?;
        }
        s.plugins.views.set(p).map(|()| Empty {}).map_err(HandlerError)
    });
    r.add::<HostViewsList>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let project = p.project.as_ref().or(key.project.as_ref());
        Ok(HostViewsListResult { placements: s.plugins.views.list(&key, p.view.as_deref(), project) })
    });
    r.add::<HostViewsReveal>(|s, caller, p| {
        super::links::reveal(s, caller, p.client, agentloft_protocol::RevealTarget::Placement(p.placement))
    });
    r.add::<HostViewsPost>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        s.plugins.views.deliver(&key, p).map(|()| Empty {}).map_err(HandlerError)
    });
    r.add_later::<HostViewsWatch>(crate::router::Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            let subs = s.plugins.hosts.subs(&key).ok_or_else(|| {
                HandlerError(
                    WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN),
                )
            })?;
            let (views, k) = (s.plugins.views.clone(), key.clone());
            // A project's backend sees its project's instances; an app backend, all of its plugin's.
            let list = move || views.instances(&key.plugin, p.view.as_deref(), key.project.as_ref());
            let mut rx = s.plugins.views.instance_changes();
            let first = list();
            let (start, started) = tokio::sync::oneshot::channel::<agentloft_protocol::SubId>();
            let hosts = s.plugins.hosts.clone();
            let task = tokio::spawn(async move {
                let Ok(sub) = started.await else { return };
                let signal = |now: &Vec<ViewInstanceInfo>| {
                    serde_json::to_value(ListSignal::Snapshot(serde_json::to_value(now).unwrap_or_default()))
                        .unwrap_or_default()
                };
                hosts.signal(&k, sub, signal(&first));
                let mut last = first;
                while rx.changed().await.is_ok() {
                    let now = list();
                    if now != last {
                        hosts.signal(&k, sub, signal(&now));
                        last = now;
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
}

/// An agent's id or a model's, at most, in characters.
const MAX_NAME: usize = 128;

fn bad(why: impl Into<String>) -> WireError {
    WireError::new(ErrorCode::BadParams, why)
}

/// The longest line a view declares for its send button, in characters.
const MAX_DECLARED: usize = 100;

/// Whether the plugin's manifest says `notes` of this view (ADR 0065).
pub(crate) fn takes_notes(s: &State, plugin: &PluginId, view: &str) -> bool {
    let record = s.plugins.registry.record(plugin);
    record.is_some_and(|r| r.manifest.contributes.views.iter().any(|d| d.id == view && d.notes))
}

/// [`check_send_to`] over the daemon's state: the backend's plugin, the tabs, the adapters on in `project`.
fn send_to_ok(s: &State, key: &HostKey, project: &ProjectId, notes: bool, to: &SendTo) -> Result<(), WireError> {
    let may_send =
        s.plugins.registry.record(&key.plugin).is_some_and(|r| r.rights.protocol.contains(&ProtocolRight::AgentsSend));
    let agent_tab = |t: TerminalId| s.tab(t).filter(|t| t.agent.is_some()).map(|t| t.project);
    let adapter = |agent: &str| crate::agents::start::adapter_for(s, &AgentId(agent.to_string()), project).ok();
    let offered = |agent: &str| adapter(agent).is_some();
    // As a start checks it: the adapter's last `detect` lists the model.
    let listed = |agent: &str, model: &str| {
        adapter(agent).is_some_and(|a| {
            let detected = crate::agents::detect::cached(s.records.as_ref(), a.id());
            crate::agents::detect::choice(detected.as_ref(), Some(model), None).is_ok()
        })
    };
    check_send_to(to, notes, may_send, project, agent_tab, offered, listed)
}

/// A view's send default names only what its plugin may send to: the plugin holds `agents.send`, and the default is an
/// agent tab in the view's project, or a new tab of an agent an adapter on there offers, with a model its adapter lists
/// (so a press never fails on it). Checked when it is set, never again: a tab that closes later stays named, and the
/// window offers the picker instead. With `notes` core sends what the view shows, by the person's press and with its own
/// line (ADR 0065): a new tab needs no right then, and a line is never the view's.
pub(crate) fn check_send_to(
    to: &SendTo,
    notes: bool,
    may_send: bool,
    project: &ProjectId,
    agent_tab: impl Fn(TerminalId) -> Option<ProjectId>,
    offered: impl Fn(&str) -> bool,
    listed: impl Fn(&str, &str) -> bool,
) -> Result<(), WireError> {
    if notes && to.typed.is_some() {
        return Err(bad("a view with notes declares no line: agentloft types its own"));
    }
    if !may_send && !(notes && matches!(to.target, SendTarget::NewTab { .. })) {
        return Err(bad("a send default needs the agents.send right"));
    }
    // The line a direct press types, on the rules every agent's send holds to (the adapter's own run at the send).
    if let Some(why) = to.typed.as_deref().and_then(crate::agents::gate::typed_fault) {
        return Err(bad(why));
    }
    // Shorter than a picker's: the caption beside the button shows the whole line, in at most two lines.
    if to.typed.as_deref().is_some_and(|line| line.chars().count() > MAX_DECLARED) {
        return Err(bad(format!("the button's line is over {MAX_DECLARED} characters")));
    }
    match &to.target {
        SendTarget::Terminal(terminal) => {
            if agent_tab(*terminal).as_ref() != Some(project) {
                return Err(bad(format!("terminal {} is not an agent tab in the view's project", terminal.0)));
            }
        }
        SendTarget::NewTab { agent, model } => {
            let long = |n: &str| n.is_empty() || n.chars().count() > MAX_NAME;
            if long(agent) || model.as_deref().is_some_and(long) {
                return Err(bad(format!("an agent's or a model's id is 1 to {MAX_NAME} characters")));
            }
            if !offered(agent) {
                return Err(bad("no adapter on in the view's project offers that agent"));
            }
            if let Some(model) = model
                && !listed(agent, model)
            {
                return Err(bad(format!("the agent's adapter does not list the model {model}")));
            }
        }
    }
    Ok(())
}
