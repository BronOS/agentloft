//! A backend's view placements: open, close, raise, set its words, list, and a message to one page (`post`).
//! `reveal` brings one to the front for an owner's act. `watch` follows their instances (which page, who, in sight):
//! the list first, then again after each change to it (D87).

use agentloft_protocol::{
    CallFrom, Effect, Empty, ErrorCode, Focus, FromPrincipal, HostViewsClose, HostViewsList, HostViewsListResult,
    HostViewsOpen, HostViewsPost, HostViewsRaise, HostViewsReveal, HostViewsSet, HostViewsWatch, ListSignal,
    RevealTarget, SubResult, ViewInstanceInfo, WireError, reason,
};

use futures_util::FutureExt;

use super::files::host_of;
use crate::router::{ConnectionId, HandlerError, Router};
use crate::state::State;

#[cfg(test)]
#[path = "host_views_tests.rs"]
mod tests;

pub fn register(r: &mut Router<State>) {
    r.add::<HostViewsOpen>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let (focus, asked) = (p.focus, p.client);
        let opened = s.plugins.views.open(&key, p).map_err(HandlerError)?;
        // Focus only in answer to the owner's act behind the call, in that act's client (the effects' gesture rule
        // asks first when it is older than 2 s); else it only opens.
        if focus == Some(Focus::Take)
            && let Some(CallFrom { principal: FromPrincipal::Owner, client: Some(client), .. }) = caller.cause()
            && asked.is_none_or(|a| a == client)
        {
            let reveal = Effect::Reveal { target: RevealTarget::Placement(opened.placement) };
            let _ = s.plugins.effects.send(ConnectionId(client), reveal, &key.plugin);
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
    r.add::<HostViewsSet>(|s, _, p| s.plugins.views.set(p).map(|()| Empty {}).map_err(HandlerError));
    r.add::<HostViewsList>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let project = p.project.as_ref().or(key.project.as_ref());
        Ok(HostViewsListResult { placements: s.plugins.views.list(&key.plugin, p.view.as_deref(), project) })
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
                return Err(HandlerError(WireError::new(ErrorCode::Failed, "no more subscriptions for this backend")));
            };
            call.after_response(move || {
                let _ = start.send(sub);
            });
            Ok(SubResult { sub })
        }
        .boxed()
    });
}
