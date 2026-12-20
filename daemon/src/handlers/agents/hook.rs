//! `agent.hook`: an agent's CLI reports a hook through `aloft hook`, for its own terminal. It is answered once the
//! hook is queued for the terminal's adapter, never after the adapter.

use agentloft_protocol::{AgentHook, Empty};

use crate::access::Identity;
use crate::agents::hook::HookIn;
use crate::handlers::plugin::not_built;
use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<AgentHook>(|state: &State, caller, p| {
        if !state.agents.is_wired() {
            return Err(not_built::<AgentHook>());
        }
        // The grant admits only an agent; anyone else changes nothing.
        let Identity::Agent { terminal } = caller.identity else { return Ok(Empty {}) };
        let Some(hook) = HookIn::new(p.event, p.payload, p.cut) else {
            return Err(HandlerError::bad_params("not a hook's event name"));
        };
        state.agents.hook(terminal, None, hook);
        Ok(Empty {})
    });
}

#[cfg(test)]
mod tests {
    use agentloft_protocol::{AgentStatus, ErrorCode, TerminalId, reason};
    use serde_json::json;

    use crate::agents::test_rig::{claim, rig};
    use crate::plugins::host_fake::Act;

    #[tokio::test(start_paused = true)]
    async fn a_hook_is_queued_for_the_caller_s_own_terminal() {
        let r = crate::router();
        let f = crate::state::fake_state(&["p1"], crate::terminal::fake::FakeScript::default()).0;
        let owner = caller(&f, crate::state::owner());
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        let opened = r.dispatch(&f, &owner, "terminal.open", open).expect("a tab");
        let terminal = TerminalId(opened["terminal"].as_u64().expect("its id") as u32);
        let agent = caller(&f, crate::access::Identity::Agent { terminal });
        // Not wired: never a success.
        let err = r.dispatch(&f, &agent, "agent.hook", json!({"event": "Stop"})).unwrap_err();
        assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Unavailable, Some(reason::NOT_BUILT)));
        let rig = rig();
        rig.wire_into(&f.agents);
        f.agents.started(terminal, 1, &claim("a.one", "one"));
        rig.on(|_| Act::Reply(Ok(json!({"status": "busy"}))));
        let err = r.dispatch(&f, &agent, "agent.hook", json!({"event": "1 bad"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::BadParams);
        r.dispatch(&f, &agent, "agent.hook", json!({"event": "Stop", "payload": {"a": 1}})).expect("queued");
        rig.until("the hook", |r| r.events() == ["Stop"]).await;
        let got = rig.got().remove(0);
        assert_eq!((got.terminal, got.payload), (terminal, Some(json!({"a": 1}))));
        for _ in 0..100 {
            if f.agents.view(terminal).map(|v| v.status) == Some(AgentStatus::Busy) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("the answer never applied");
    }

    fn caller(s: &std::sync::Arc<crate::state::State>, who: crate::access::Identity) -> crate::router::Caller {
        let outbox = crate::outbox::Outbox::new(who.clone(), s.clone(), crate::outbox::Limits::default());
        crate::router::Caller::new(who, crate::router::ConnectionId(1), outbox)
    }
}
