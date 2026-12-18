//! A plugin's running backends, as the owner sees them: restart, status and log.

use agentloft_protocol::{
    Empty, PluginLog, PluginLogResult, PluginRestart, PluginStatus, PluginStatusResult, StopReason,
};
use futures_util::FutureExt;

use crate::plugins::log::TAIL_MAX;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// A restart waits for the stop (5 s for the stop hook, 2 s after TERM) and the start.
pub const RESTART_LIMIT: Limit = Limit::taking(15);
/// `plugin.log`'s lines when it asks for no number.
pub const DEFAULT_LINES: usize = 200;

pub fn register(r: &mut Router<State>) {
    // The plugin's backends stop and start again where something still holds them; a failed one is cleared.
    // A linked plugin's folder is read again first, even when no backend runs (a refusal, such as a broken manifest,
    // is the answer and nothing restarts). With `project`, only the backend serving it: a project plugin's there, or
    // an app plugin's one backend.
    r.add_later::<PluginRestart>(RESTART_LIMIT, |s, _, p| {
        let s = s.clone();
        async move {
            super::manage::reread_linked(&s, &p.plugin).await.map_err(HandlerError)?;
            s.plugins.hosts.restart_where(&p.plugin, p.project.as_ref(), StopReason::Restart).await;
            Ok(Empty {})
        }
        .boxed()
    });
    r.add::<PluginStatus>(|s, _, p| Ok(PluginStatusResult { hosts: s.plugins.hosts.status(&p.plugin) }));
    r.add::<PluginLog>(|s, _, p| {
        let lines = p.lines.map_or(DEFAULT_LINES, |n| n as usize);
        if lines > TAIL_MAX {
            return Err(HandlerError::bad_params(format!("lines is at most {TAIL_MAX}")));
        }
        Ok(PluginLogResult { lines: s.plugins.work.log_tail(&p.plugin, lines) })
    });
}

#[cfg(test)]
#[path = "hosts_tests.rs"]
mod tests;
