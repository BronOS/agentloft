//! `daemon.stop`: "Stop agentloft and all sessions". The answer goes out first; then the stop signal fires and the
//! daemon ends as on SIGTERM (every terminal closed, every connection closed with `DAEMON_STOPPED`), exit code 0.

use std::sync::Arc;

use agentloft_protocol::{DaemonStop, Empty};

use crate::auth::Links;
use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>, links: Arc<Links>) {
    r.add::<DaemonStop>(move |_: &State, caller, _| {
        crate::audit::stopped(&caller.identity);
        let stop = links.stop.clone();
        // `notify_one` keeps the signal when the daemon is not waiting for it yet.
        caller.after_response(move || stop.notify_one());
        Ok(Empty {})
    });
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::*;
    use crate::outbox::{Limits, Outbox};
    use crate::router::{Caller, ConnectionId};
    use crate::state::{fake_state, owner};
    use crate::terminal::fake::FakeScript;

    /// The stop fires only once the answer is queued: a client always hears that its stop was taken.
    #[tokio::test]
    async fn the_stop_fires_after_the_answer() {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        let links = Arc::new(Links::default());
        let r = crate::router_with(links.clone());
        let c = Caller::new(owner(), ConnectionId(1), Outbox::new(owner(), s.clone(), Limits::default()));
        let fired = async || tokio::time::timeout(Duration::ZERO, links.stop.notified()).await.is_ok();
        assert_eq!(r.dispatch(&s, &c, "daemon.stop", json!({})).unwrap(), json!({}));
        assert!(!fired().await, "not before the answer");
        c.run_after_response();
        assert!(fired().await, "after it");
    }
}
