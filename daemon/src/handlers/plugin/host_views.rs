//! A backend's view placements: open, close, raise, set its words, list, and a message to one page (`post`).
//! `reveal` brings one to the front for an owner's act. `watch` is not built yet: it answers `unavailable`.

use agentloft_protocol::{
    Empty, HostViewsClose, HostViewsList, HostViewsListResult, HostViewsOpen, HostViewsPost, HostViewsRaise,
    HostViewsReveal, HostViewsSet, HostViewsWatch,
};

use futures_util::FutureExt;

use super::files::host_of;
use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<HostViewsOpen>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        s.plugins.views.open(&key, p).map_err(HandlerError)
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
    super::stub::<HostViewsWatch>(r);
}
