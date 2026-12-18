//! A backend's link served by the daemon's real connection loop: its pings and the silence rule.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use agentloft_protocol::{ActionTarget, CallPayload, HoldId, PluginId, PluginScope, ProjectId};

use super::DaemonWire;
use crate::outbox::Limits;
use crate::plugins::host_fake::{Act, FakeLaunch, ManyRecords, Script};
use crate::plugins::link::Links;
use crate::plugins::ports::{HoldGuard, HoldKind, HostKey, Hosts, PluginRecords as _};
use crate::plugins::record::test_record;
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::server::{Daemon, Open, SILENCE};
use crate::state::{Fake, State};

const APP: &str = "dev.example.app";

struct Rig {
    sup: Arc<Supervisor>,
    _fake: Fake,
    _daemon: Arc<Daemon<State>>,
}

/// An app plugin on in p1, its backend scripted: `go` is answered, `freeze` makes it silent, `trickle` silent but for
/// a byte frame every second for 40 s.
fn rig() -> Rig {
    let registry = Arc::new(ManyRecords::new("/data".into()));
    let record = test_record(APP, PluginScope::App, &["p1"], Default::default());
    registry.add(record.clone());
    let launch = Arc::new(FakeLaunch::default());
    *launch.script.lock().unwrap() = Script::on(|_, c| match &c.what {
        CallPayload::Action { action, .. } if action == "freeze" => Act::Freeze,
        CallPayload::Action { action, .. } if action == "trickle" => Act::Trickle(40),
        _ => Act::Reply(Ok(serde_json::json!({}))),
    });
    let late = Arc::new(OnceLock::new());
    let links = Arc::new(Links::default());
    let wire = Arc::new(DaemonWire { daemon: late.clone(), links: links.clone() });
    let sup = Supervisor::new(
        registry.clone(),
        launch,
        wire,
        Arc::new(crate::ports::SystemClock),
        Timings::from_knobs(&Default::default()),
    );
    let (r2, s2) = (registry.clone(), sup.clone());
    let fake = crate::state::fake_with(&[], crate::terminal::fake::FakeScript::default(), move |ports, _| {
        ports.plugins.registry = r2;
        ports.plugins.hosts = s2;
        ports.plugins.streams = links;
    });
    fake.mem.seed_project("p1", "p1", "/srv/p1".into());
    fake.mem.set_plugin(Arc::new(record));
    let daemon = Arc::new(Daemon::new(
        crate::router(),
        fake.state.clone(),
        HashMap::new(),
        Limits::default(),
        Arc::new(Open::default()),
    ));
    late.set(Arc::downgrade(&daemon)).unwrap();
    Rig { sup, _fake: fake, _daemon: daemon }
}

impl Rig {
    fn key(&self) -> HostKey {
        HostKey { plugin: PluginId(APP.into()), project: None }
    }

    async fn act(&self, action: &str) -> Result<serde_json::Value, agentloft_protocol::WireError> {
        let what = CallPayload::Action { action: action.into(), target: ActionTarget::Project(ProjectId("p1".into())) };
        self.sup.call(self.key(), what, None, Instant::now() + Duration::from_secs(2)).await
    }

    /// Started and held up (no idle stop while the test waits).
    async fn running(&self) -> HoldGuard {
        self.act("go").await.expect("the backend answers");
        self.sup.hold(&self.key(), HoldKind::Asked(HoldId(1))).expect("a hold")
    }

    fn last_exit(&self) -> Option<String> {
        self.sup.status(&PluginId(APP.into())).first().and_then(|s| s.last_exit.clone()).map(|e| e.why)
    }

    /// Waits on the tokio clock (paused: it moves only when everything waits) until the backend has ended once.
    async fn until_ended(&self, within: Duration) -> (String, Duration) {
        let start = tokio::time::Instant::now();
        while start.elapsed() < within {
            if let Some(why) = self.last_exit() {
                return (why, start.elapsed());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        panic!("the backend did not end within {within:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_silent_host_is_a_crash() {
    let r = rig();
    let _hold = r.running().await;
    let _ = r.act("freeze").await;
    let (why, after) = r.until_ended(Duration::from_secs(120)).await;
    assert_eq!(why, "its link was closed", "a crash, not a stop");
    assert!(after + Duration::from_secs(2) >= SILENCE, "not before the silence rule: {after:?}");
}

#[tokio::test(start_paused = true)]
async fn a_long_stream_is_not_silence() {
    let r = rig();
    let _hold = r.running().await;
    // Bytes only, for 40 s from the call: no pong, no JSON, and it stays up.
    let start = tokio::time::Instant::now();
    let _ = r.act("trickle").await;
    tokio::time::sleep_until(start + Duration::from_secs(38)).await;
    assert_eq!(r.last_exit(), None, "a host sending bytes is alive");
    // Once its bytes stop, silence ends it.
    let (why, _) = r.until_ended(Duration::from_secs(120)).await;
    assert_eq!(why, "its link was closed");
    assert!(start.elapsed() >= Duration::from_secs(40) + SILENCE - Duration::from_secs(2), "{:?}", start.elapsed());
}
