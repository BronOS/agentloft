//! Services between plugins: the rules a call or an event passes (who uses and provides what, the chain, the rates)
//! and the blobs it carries. The handlers are `handlers/plugin/services.rs`.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use agentloft_protocol::{BlobRef, CallFrom, ErrorCode, PluginId, PluginScope, ProjectId, ServicesDecl, WireError};
use serde_json::Value;

use super::ports::{Blobs, HostKey};
use super::record::PluginRecord;

/// The plugins a service call may pass through.
pub const CHAIN_MAX: usize = 8;
/// Calls in flight between one consumer and one provider.
pub const IN_FLIGHT_PER_PAIR: usize = 32;
/// Events one emitter may send a second.
pub const EVENTS_PER_SECOND: u32 = 50;

fn decl(record: &PluginRecord) -> Option<&ServicesDecl> {
    record.manifest.contributes.services.as_ref()
}

pub fn provides(record: &PluginRecord, name: &str) -> bool {
    decl(record).is_some_and(|d| d.provides.contains_key(name))
}

pub fn uses(record: &PluginRecord, name: &str) -> bool {
    decl(record).is_some_and(|d| d.uses.contains_key(name))
}

pub fn collects(record: &PluginRecord, name: &str) -> bool {
    decl(record).is_some_and(|d| d.collects.iter().any(|c| c == name))
}

/// The version a provider offers, as `ServiceProvider` names it.
pub fn version(record: &PluginRecord, name: &str) -> String {
    decl(record).and_then(|d| d.provides.get(name)).cloned().unwrap_or_default()
}

/// The backend that serves a plugin in a project: its app backend, or its backend for that project.
pub fn key_in(record: &PluginRecord, project: &ProjectId) -> HostKey {
    let project = (record.manifest.scope == PluginScope::Project).then(|| project.clone());
    HostKey { plugin: record.id.clone(), project }
}

/// The chain of a call `me` makes for `cause`: the cause's, then `me`; past [`CHAIN_MAX`], `limited`.
pub fn chain(cause: Option<&CallFrom>, me: &PluginId) -> Result<Vec<PluginId>, WireError> {
    let mut chain = cause.map(|c| c.chain.clone()).unwrap_or_default();
    chain.push(me.clone());
    if chain.len() > CHAIN_MAX {
        return Err(WireError::new(ErrorCode::Limited, format!("a service call passes at most {CHAIN_MAX} plugins"))
            .because("chain"));
    }
    Ok(chain)
}

/// The deepest a value read off the wire can be (serde_json's recursion limit).
const DEPTH_MAX: usize = 128;

/// Every blob ref in a value: an object of exactly `id`, `size` and `type`.
///
/// Walked by reference (a shaped object is read in place, never copied with what it holds) and no deeper than
/// [`DEPTH_MAX`]: one that deep is the deepest the wire carries; a blob deeper is not found, so not shared.
pub fn blobs_in(value: &Value) -> Vec<BlobRef> {
    use serde::Deserialize as _;
    let mut found = Vec::new();
    let mut stack = vec![(value, 0)];
    while let Some((v, depth)) = stack.pop() {
        if depth > DEPTH_MAX {
            continue;
        }
        match v {
            Value::Object(o) => {
                let shaped = o.len() == 3 && ["id", "size", "type"].iter().all(|k| o.contains_key(*k));
                if let (true, Ok(blob)) = (shaped, BlobRef::deserialize(v)) {
                    found.push(blob);
                } else {
                    stack.extend(o.values().map(|c| (c, depth + 1)));
                }
            }
            Value::Array(a) => stack.extend(a.iter().map(|c| (c, depth + 1))),
            _ => {}
        }
    }
    found
}

/// `to` may read every blob `value` carries from `from`; refused when one is not `from`'s to pass.
pub fn share_all(blobs: &dyn Blobs, value: &Value, from: &PluginId, to: &PluginId) -> Result<(), WireError> {
    for blob in blobs_in(value) {
        if !blobs.share(&blob, from, to) {
            return Err(
                WireError::new(ErrorCode::Refused, "a blob it carries is not the sender's to pass").because("blob")
            );
        }
    }
    Ok(())
}

/// An emitter's second so far: when it began, and the events in it.
type Window = (tokio::time::Instant, u32);

/// Each emitter's events this second, by daemon and plugin.
static EMITTED: LazyLock<Mutex<HashMap<(usize, PluginId), Window>>> = LazyLock::new(Mutex::default);

/// One more event from `emitter` (of the daemon `scope`): `limited` past [`EVENTS_PER_SECOND`] in a second.
pub fn may_emit(scope: usize, emitter: &PluginId) -> Result<(), WireError> {
    let now = tokio::time::Instant::now();
    let mut all = EMITTED.lock().expect("emitted lock");
    let (start, n) = all.entry((scope, emitter.clone())).or_insert((now, 0));
    if now.duration_since(*start) >= Duration::from_secs(1) {
        (*start, *n) = (now, 0);
    }
    if *n >= EVENTS_PER_SECOND {
        let left = Duration::from_secs(1).saturating_sub(now.duration_since(*start));
        let mut e = WireError::new(ErrorCode::Limited, format!("at most {EVENTS_PER_SECOND} events a second"));
        e.retry_ms = Some(u32::try_from(left.as_millis()).unwrap_or(1000).max(1));
        return Err(e);
    }
    *n += 1;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn blobs_are_found_wherever_they_are() {
        let b = |id: &str| json!({"id": id, "size": 3, "type": "text/plain"});
        let v = json!({"a": b("1"), "list": [b("2"), {"deep": b("3")}], "not": {"id": "4", "size": 1, "type": "x", "more": 1}});
        let mut ids: Vec<_> = blobs_in(&v).into_iter().map(|b| b.id).collect();
        ids.sort();
        assert_eq!(ids, ["1", "2", "3"]);
    }

    #[test]
    fn the_9th_hop_is_limited() {
        let me = PluginId("dev.example.me".into());
        let mut cause = CallFrom {
            principal: agentloft_protocol::FromPrincipal::Owner,
            client: None,
            project: None,
            chain: (0..7).map(|i| PluginId(format!("dev.example.p{i}"))).collect(),
            guest: None,
            handed: None,
            agent: None,
        };
        assert_eq!(chain(Some(&cause), &me).unwrap().len(), 8);
        cause.chain.push(PluginId("dev.example.p7".into()));
        assert_eq!(chain(Some(&cause), &me).unwrap_err().reason.as_deref(), Some("chain"));
        assert_eq!(chain(None, &me).unwrap(), vec![me]);
    }

    /// Past serde's depth (128, the deepest a value read off the wire can be) nothing is walked: a value built
    /// deeper (inside the daemon) costs no more than one that deep.
    #[test]
    fn the_walk_stops_at_serdes_depth() {
        let blob = json!({"id": "b1", "size": 1, "type": "t"});
        let nest = |depth: usize| (0..depth).fold(blob.clone(), |v, _| json!([v]));
        assert_eq!(blobs_in(&nest(super::DEPTH_MAX - 1)).len(), 1, "within the depth");
        assert!(blobs_in(&nest(super::DEPTH_MAX + 10)).is_empty(), "past it");
    }
}
