//! `aloft hook <event>`: an agent's CLI reports one of its hooks to the daemon, for the terminal it runs in (its
//! `AGENTLOFT_TOKEN`, or the daemon finds the terminal from the connecting process). The daemon answers once the hook
//! is queued. `aloft` prints nothing, on stdout or stderr, and exits 0 whatever happens (no daemon, a refusal, no
//! answer), within [`DEADLINE`]: a hook never stops or stalls the agent, and nothing it prints reaches the agent.
//!
//! Standard input is read only when it is not a terminal, and only for [`READ_BUDGET`]; up to [`MAX_HOOK_PAYLOAD`] of
//! JSON is sent. More is sent as `cut` with no payload, so the event still counts; what was cut is never kept.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use agentloft_protocol::MAX_HOOK_PAYLOAD;
use serde_json::{Value, json};

/// Everything `aloft hook` does, from start to exit.
pub const DEADLINE: Duration = Duration::from_secs(2);

/// Reading standard input, within [`DEADLINE`]: a CLI that never closes it still has its event sent, with no payload.
pub const READ_BUDGET: Duration = Duration::from_millis(1500);

/// What standard input held.
#[derive(Debug, Clone, PartialEq)]
pub enum Payload {
    /// Nothing, a terminal, or not JSON.
    None,
    Json(Value),
    /// Over the cap.
    Cut,
}

/// A hook's event name: `^[A-Za-z][A-Za-z0-9_.-]{0,63}$`.
pub fn event_ok(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= 64
        && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Reads `input` to its end, keeping at most one byte past the cap (the rest is read and dropped, so the CLI writing
/// it is never stopped by a closed pipe).
pub fn read_payload(mut input: impl Read) -> Payload {
    let mut bytes = Vec::new();
    let cap = u64::try_from(MAX_HOOK_PAYLOAD).unwrap_or(u64::MAX).saturating_add(1);
    if input.by_ref().take(cap).read_to_end(&mut bytes).is_err() {
        return Payload::None;
    }
    if bytes.len() > MAX_HOOK_PAYLOAD {
        let _ = std::io::copy(&mut input, &mut std::io::sink());
        return Payload::Cut;
    }
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Payload::None;
    }
    serde_json::from_slice(&bytes).map_or(Payload::None, Payload::Json)
}

/// The request's params.
pub fn params(event: &str, payload: Payload) -> Value {
    match payload {
        Payload::None => json!({ "event": event }),
        Payload::Json(p) => json!({ "event": event, "payload": p }),
        Payload::Cut => json!({ "event": event, "cut": true }),
    }
}

/// Reads standard input (unless it is a terminal) and sends the hook; every failure is silent. The caller bounds it
/// by [`DEADLINE`].
pub async fn run(socket: PathBuf, token: String, event: String) {
    use std::io::IsTerminal;
    let payload = if std::io::stdin().is_terminal() {
        Payload::None
    } else {
        let read = tokio::task::spawn_blocking(|| read_payload(std::io::stdin().lock()));
        tokio::time::timeout(READ_BUDGET, read).await.ok().and_then(Result::ok).unwrap_or(Payload::None)
    };
    send(&socket, &token, &event, payload).await;
}

async fn send(socket: &Path, token: &str, event: &str, payload: Payload) {
    let Ok(mut ws) = crate::connect(socket, token).await else { return };
    let _ = crate::call_with(&mut ws, "agent.hook", params(event, payload), DEADLINE).await;
    let _ = futures_util::SinkExt::close(&mut ws).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_names_follow_the_rule() {
        for ok in ["Stop", "PreToolUse", "a", "x.y-z_1", &"S".repeat(64)] {
            assert!(event_ok(ok), "{ok}");
        }
        for bad in ["", "1Stop", "_x", "Stop now", "a/b", "é", &"S".repeat(65)] {
            assert!(!event_ok(bad), "{bad}");
        }
    }

    #[test]
    fn a_payload_is_json_or_nothing() {
        assert_eq!(read_payload(&b"{\"a\":1}"[..]), Payload::Json(json!({"a": 1})));
        assert_eq!(read_payload(&b"  \n"[..]), Payload::None);
        assert_eq!(read_payload(&b"nope"[..]), Payload::None);
        assert_eq!(read_payload(&vec![b' '; MAX_HOOK_PAYLOAD + 1][..]), Payload::Cut);
        assert_eq!(params("Stop", Payload::Cut), json!({"event": "Stop", "cut": true}));
    }
}
