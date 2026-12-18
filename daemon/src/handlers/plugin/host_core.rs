//! A backend's link: `host.ready`, answers to the daemon's calls, cancels, holds and watches. Each reaches the
//! supervisor through the `Hosts` port, as the backend the link signed in as.

use agentloft_protocol::{
    AgentloftError, Empty, ErrorCode, HostCancel, HostHold, HostHoldResult, HostProject, HostReady, HostRelease,
    HostReply, HostUnwatch, PluginErrorCode, WireError,
};

use super::files::host_of;
use crate::router::{HandlerError, Router};
use crate::state::State;

/// The most a hold's reason may say (it is shown on the plugin's page).
pub const HOLD_REASON_MAX: usize = 200;
/// The most of a backend's error message passed on (it is shown to people).
pub const ERROR_TEXT_MAX: usize = 300;
/// The most of a backend's error reason passed on (a word for code).
pub const ERROR_REASON_MAX: usize = 64;

pub fn register(r: &mut Router<State>) {
    r.add::<HostReady>(|s, c, _| {
        let key = host_of(&c.identity).map_err(HandlerError)?;
        let mut ready = s.plugins.hosts.ready(&key).map_err(HandlerError)?;
        // A project backend learns its project: the supervisor knows only the key.
        if let Some(id) = &key.project {
            let p = s.model.project(id).ok_or_else(|| HandlerError(refused("the project is gone")))?;
            ready.project =
                Some(HostProject { id: p.id, name: p.name, folder: p.folder.to_string_lossy().into_owned() });
        }
        Ok(ready)
    });
    r.add::<HostReply>(|s, c, p| {
        let key = host_of(&c.identity).map_err(HandlerError)?;
        let answer = match (p.result, p.error) {
            (_, Some(e)) => Err(from_plugin(e)),
            // The supervisor checks its size against the call's own cap, and answers the call when it is too big.
            (Some(v), None) => Ok(v),
            (None, None) => Ok(serde_json::Value::Null),
        };
        s.plugins.hosts.reply(&key, p.call, answer).map_err(HandlerError)?;
        Ok(Empty {})
    });
    // One of the backend's own deferred requests: answered `cancelled`. One already answered needs nothing.
    r.add::<HostCancel>(|_, c, p| {
        c.cancel(p.request);
        Ok(Empty {})
    });
    r.add::<HostHold>(|s, c, p| {
        let key = host_of(&c.identity).map_err(HandlerError)?;
        if p.reason.chars().count() > HOLD_REASON_MAX {
            return Err(HandlerError::bad_params(format!("a hold's reason is at most {HOLD_REASON_MAX} characters")));
        }
        let hold = s.plugins.hosts.hold_asked(&key, p.reason).map_err(HandlerError)?;
        Ok(HostHoldResult { hold })
    });
    r.add::<HostRelease>(|s, c, p| {
        let key = host_of(&c.identity).map_err(HandlerError)?;
        s.plugins.hosts.release(&key, p.hold).map_err(HandlerError)?;
        Ok(Empty {})
    });
    r.add::<HostUnwatch>(|s, c, p| {
        let key = host_of(&c.identity).map_err(HandlerError)?;
        let subs = s.plugins.hosts.subs(&key).ok_or_else(|| HandlerError(refused("no such watch")))?;
        if subs.remove(p.sub) { Ok(Empty {}) } else { Err(HandlerError(refused("no such watch"))) }
    });
}

fn refused(message: &str) -> WireError {
    WireError::new(ErrorCode::Refused, message)
}

/// A plugin's text as people see it: cleaned as a label (no controls, so no terminal escapes; no bidi or invisible
/// format characters), trimmed and cut to `max` characters, with "…" where it was cut.
fn shown(text: &str, max: usize) -> String {
    let clean = crate::label::clean(text);
    let clean = clean.trim();
    if clean.chars().count() <= max {
        return clean.to_string();
    }
    let mut cut: String = clean.chars().take(max).collect();
    cut.push('…');
    cut
}

/// A backend's error, as the daemon passes it on to whoever made the call: its text cleaned and cut once, here.
pub fn from_plugin(e: AgentloftError) -> WireError {
    let code = match e.code {
        PluginErrorCode::Refused => ErrorCode::Refused,
        PluginErrorCode::BadParams => ErrorCode::BadParams,
        PluginErrorCode::Limited => ErrorCode::Limited,
        PluginErrorCode::Failed => ErrorCode::Failed,
        PluginErrorCode::Timeout => ErrorCode::Timeout,
        PluginErrorCode::Cancelled => ErrorCode::Cancelled,
        PluginErrorCode::Unavailable => ErrorCode::Unavailable,
    };
    let mut w = WireError::new(code, shown(&e.message, ERROR_TEXT_MAX));
    w.reason = e.reason.map(|r| shown(&r, ERROR_REASON_MAX));
    w.retry_ms = if code == ErrorCode::Limited { e.retry_ms } else { None };
    w
}

#[cfg(test)]
#[path = "host_core_tests.rs"]
mod tests;
