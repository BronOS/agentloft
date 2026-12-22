//! An agent's latest reply, from the adapter that claims it: what a view's "latest reply" shows.

use std::time::{Duration, Instant};

use agentloft_protocol::{AGENT_REPLY_MS, CallPayload, LatestReply, ReplyInput, TerminalId, WireError};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use serde_json::Value;

use super::{Agents, Readiness, adapter_key, readiness};
use crate::ports::Time;

/// The adapter's answer: `null` or `{}` (the host answers a handler's `null` as `{}`) is no reply; anything else
/// must be a whole reply.
pub fn read_reply(answer: Value) -> Option<LatestReply> {
    match answer {
        Value::Null => None,
        Value::Object(ref o) if o.is_empty() => None,
        other => serde_json::from_value(other).ok(),
    }
}

impl Agents {
    /// The tab's agent's latest reply, asked of its adapter (at most [`AGENT_REPLY_MS`]). None, without asking, for
    /// a tab no adapter claims, with no session, whose adapter keeps no replies or is off where the agent runs. After a
    /// hook its adapter never took, only a reply written since that hook came.
    pub fn latest_reply(&self, id: TerminalId) -> BoxFuture<'static, Result<Option<LatestReply>, WireError>> {
        let none = || async { Ok(None) }.boxed();
        let Some(w) = self.w() else { return none() };
        let (known, stale) = match self.lock().tabs.get(&id) {
            Some(t) => (Some((t.claim.clone(), t.project.clone())), t.reply_stale),
            None => (None, None),
        };
        let Some((claim, project)) = known.or_else(|| Some((w.tabs.claim(id)?, w.tabs.project(id)?))) else {
            return none();
        };
        let Some(session) = claim.session else { return none() };
        let replies =
            w.registry.record(&claim.adapter).and_then(|r| r.manifest.contributes.agent.as_ref().map(|a| a.replies));
        if replies != Some(true) {
            return none();
        }
        let key = adapter_key(&*w.registry, &claim.adapter, &project);
        if readiness(&*w.registry, &*w.hosts, &key, &project) == Readiness::Off {
            return none();
        }
        let ask = CallPayload::AgentReply(ReplyInput { session_id: session, terminal: id });
        let wait = Duration::from_millis(AGENT_REPLY_MS.into());
        let call = w.hosts.call(key, ask, None, Instant::now() + wait);
        // After a dropped hook only a reply written since it came is the agent's latest; one whose time cannot be read
        // is not shown either.
        let newer =
            move |r: &LatestReply| stale.is_none_or(|since| Time::parse_rfc3339(&r.at).is_some_and(|at| at > since));
        async move { call.await.map(|a| read_reply(a).filter(newer)) }.boxed()
    }
}

#[cfg(test)]
mod tests {
    use agentloft_protocol::{ErrorCode, SessionId, TerminalId};
    use serde_json::json;

    use super::*;
    use crate::agents::test_rig::{adapter_record, claim, rig};
    use crate::plugins::host_fake::Act;

    const T: TerminalId = TerminalId(1);

    fn replying(id: &str, agent: &str, on: &[&str]) -> crate::plugins::record::PluginRecord {
        let mut r = adapter_record(id, agent, on);
        let mut m = (*r.manifest).clone();
        if let Some(a) = m.contributes.agent.as_mut() {
            a.replies = true;
        }
        r.manifest = std::sync::Arc::new(m);
        r
    }

    #[test]
    fn null_and_an_empty_object_are_no_reply() {
        assert_eq!(read_reply(json!(null)), None);
        assert_eq!(read_reply(json!({})), None);
        assert_eq!(read_reply(json!({"markdown": "x"})), None, "half a reply is none");
        let whole = read_reply(json!({"markdown": "**done**", "at": "2026-12-20T10:00:00Z", "turnId": "t1"}));
        assert_eq!(whole.map(|r| r.markdown), Some("**done**".to_string()));
    }

    /// A hook the adapter never took (dropped after its retry) may be the new prompt that would have cleared its reply:
    /// from then on only a reply written after that hook came is shown. A waiting that ends no turn (an interrupt, a
    /// failed stop) leaves the earlier reply hidden.
    #[tokio::test(start_paused = true)]
    async fn a_dropped_hook_hides_the_old_reply_until_a_newer_one() {
        let r = rig();
        r.registry.add(replying("a.one", "one", &["p1"]));
        let mut c = claim("a.one", "one");
        c.session = SessionId::parse("s-1");
        r.agents.started(T, 1, &c);
        r.on_reply(|_| Act::Reply(Ok(json!({"markdown": "old", "at": "2026-12-20T10:00:00Z", "turnId": "t1"}))));
        assert_eq!(r.agents.latest_reply(T).await.unwrap().map(|g| g.markdown).as_deref(), Some("old"));
        r.on(|g| match g.event.as_str() {
            "submit" => Act::Reply(Err(WireError::new(ErrorCode::Failed, "busy elsewhere"))),
            "tool" => Act::Reply(Ok(json!({"status": "busy"}))),
            _ => Act::Reply(Ok(json!({"status": "waiting"}))),
        });
        r.agents.hook(T, None, crate::agents::test_rig::hook("submit", None));
        r.until("dropped", |r| r.notes.lock().unwrap().iter().any(|(_, n)| n.contains("dropped after a retry"))).await;
        assert_eq!(r.agents.latest_reply(T).await.unwrap(), None, "the old reply is not shown");
        r.agents.hook(T, None, crate::agents::test_rig::hook("tool", None));
        r.until("busy", |r| r.shows(1).0 == agentloft_protocol::AgentStatus::Busy).await;
        // The person interrupts: the adapter answers waiting, and keeps the old reply.
        r.agents.hook(T, None, crate::agents::test_rig::hook("interrupt", None));
        r.until("waiting", |r| r.shows(1).0 == agentloft_protocol::AgentStatus::Waiting).await;
        assert_eq!(r.agents.latest_reply(T).await.unwrap(), None, "an interrupt ends no turn's reply");
        // A turn that ends with a reply written now: shown.
        let now = crate::ports::Clock::now(&crate::ports::SystemClock).plus_ms(1_000).rfc3339();
        r.on_reply(move |_| Act::Reply(Ok(json!({"markdown": "new", "at": now, "turnId": "t2"}))));
        let got = r.agents.latest_reply(T).await.unwrap().map(|g| g.markdown);
        assert_eq!(got.as_deref(), Some("new"), "a reply written after the dropped hook");
    }

    #[tokio::test(start_paused = true)]
    async fn a_reply_is_asked_of_the_claiming_adapter_with_its_session() {
        let r = rig();
        r.registry.add(replying("a.one", "one", &["p1"]));
        let mut c = claim("a.one", "one");
        r.on_reply(|session| Act::Reply(Ok(json!({"markdown": session, "at": "2026-12-20T10:00:00Z", "turnId": "t"}))));
        r.agents.started(T, 1, &c);
        assert_eq!(r.agents.latest_reply(T).await.unwrap(), None, "no session: not asked");
        c.session = SessionId::parse("s-1");
        r.agents.started(T, 2, &c);
        let got = r.agents.latest_reply(T).await.unwrap().expect("a reply");
        assert_eq!(got.markdown, "s-1");
        // Off where the agent runs: none, without asking.
        r.registry.add(replying("a.one", "one", &[]));
        assert_eq!(r.agents.latest_reply(T).await.unwrap(), None);
        // An adapter that keeps no replies is never asked.
        r.registry.add(adapter_record("a.one", "one", &["p1"]));
        r.on_reply(|_| Act::Reply(Ok(json!({"markdown": "no", "at": "x", "turnId": "t"}))));
        assert_eq!(r.agents.latest_reply(T).await.unwrap(), None);
        // One that never answers: an error within its limit.
        r.registry.add(replying("a.one", "one", &["p1"]));
        r.on_reply(|_| Act::Ignore);
        let err = r.agents.latest_reply(T).await.unwrap_err();
        assert_ne!(err.code, ErrorCode::BadParams);
    }
}
