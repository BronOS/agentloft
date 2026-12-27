//! A backend's actions: their state per target (`host.actions.update`), and the targets one shows on
//! (`host.actions.watch`: the list first, then again after each change to it; never for a guest's act, for whom no action
//! shows and whose list would name terminals it may not see).

use agentloft_protocol::{
    Empty, ErrorCode, HostActionsUpdate, HostActionsWatch, ListSignal, SubResult, WireError, reason,
};
use futures_util::FutureExt;

use super::files::host_of;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

#[cfg(test)]
#[path = "host_actions_tests.rs"]
mod tests;

pub fn register(r: &mut Router<State>) {
    r.add::<HostActionsUpdate>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        s.plugins.actions.update(&key, p).map(|()| Empty {}).map_err(HandlerError)
    });
    r.add_later::<HostActionsWatch>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let key = host_of(&call.identity).map_err(HandlerError)?;
            if call.cause.as_ref().is_some_and(|c| c.is_guest()) {
                return Err(HandlerError(
                    WireError::new(ErrorCode::Refused, "no action shows to a guest").because("guestCause"),
                ));
            }
            let actions = s.plugins.actions.clone();
            let first = actions.targets(&key, &p.action).map_err(HandlerError)?;
            let subs = s.plugins.hosts.subs(&key).ok_or_else(|| {
                HandlerError(
                    WireError::new(ErrorCode::Unavailable, "the backend is not running").because(reason::BACKEND_DOWN),
                )
            })?;
            let mut rx = actions.changes();
            let (start, started) = tokio::sync::oneshot::channel::<agentloft_protocol::SubId>();
            let (hosts, k) = (s.plugins.hosts.clone(), key.clone());
            let task = tokio::spawn(async move {
                let Ok(sub) = started.await else { return };
                let signal = |t: &Vec<agentloft_protocol::ActionTarget>| {
                    serde_json::to_value(ListSignal::Snapshot(serde_json::to_value(t).unwrap_or_default()))
                        .unwrap_or_default()
                };
                hosts.signal(&k, sub, signal(&first));
                let mut last = first;
                while rx.changed().await.is_ok() {
                    let Ok(now) = actions.targets(&k, &p.action) else { return };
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
