//! Kept timers (`ctx.timers.every`, `cancel`): kept by the daemon, which starts the backend when one is due. A
//! project backend's timers are its project's; an app backend's are the app's, or a project's it names.

use agentloft_protocol::{Empty, HostTimersCancel, HostTimersEvery};

use super::files::host_of;
use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<HostTimersEvery>(|s, c, p| {
        let key = host_of(&c.identity).map_err(HandlerError)?;
        let project = p.project.as_ref().or(key.project.as_ref());
        s.plugins
            .work
            .timers()
            .map_err(HandlerError)?
            .every(&key.plugin, project, &p.name, p.seconds)
            .map_err(HandlerError)?;
        Ok(Empty {})
    });
    r.add::<HostTimersCancel>(|s, c, p| {
        let key = host_of(&c.identity).map_err(HandlerError)?;
        let project = p.project.as_ref().or(key.project.as_ref());
        s.plugins.work.timers().map_err(HandlerError)?.cancel(&key.plugin, project, &p.name).map_err(HandlerError)?;
        Ok(Empty {})
    });
}

#[cfg(test)]
#[path = "timers_tests.rs"]
mod tests;
