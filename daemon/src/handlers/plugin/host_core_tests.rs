use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol::{ActionTarget, CallId, CallPayload, ErrorCode, PluginId, PluginScope, ProjectId};

use crate::access::Rights;
use serde_json::{Value, json};

use crate::outbox::{Limits, Outbox};
use crate::plugins::fake::RecordingHosts;
use crate::plugins::host_fake::{Act, DirectWire, FakeLaunch, OneRecord, Script};
use crate::plugins::ports::{HostKey, Hosts};
use crate::plugins::record::test_record;
use crate::plugins::supervisor::{Supervisor, Timings};
use crate::router::{Caller, ConnectionId, Router};
use crate::state::{Fake, State, fake_with_plugins};

const APP: &str = "dev.example.t";

struct Rig {
    fake: Fake,
    router: Router<State>,
    sup: Option<Arc<Supervisor>>,
    /// The calls the backend saw, by id.
    seen: Arc<Mutex<Vec<CallId>>>,
}

impl Rig {
    /// An app backend under the real supervisor; it answers no call (the test replies through `host.reply`).
    fn supervised() -> Rig {
        let registry = Arc::new(OneRecord::app(APP, "/pkg".into(), "/data/app".into()));
        let launch = Arc::new(FakeLaunch::default());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s2 = seen.clone();
        *launch.script.lock().unwrap() = Script::on(move |_, c| {
            s2.lock().unwrap().push(c.call);
            Act::Ignore
        });
        let wire = Arc::new(DirectWire::default());
        let timings = Timings::from_knobs(&Default::default());
        let sup = Supervisor::new(registry, launch, wire.clone(), Arc::new(crate::ports::SystemClock), timings);
        let _ = wire.supervisor.set(Arc::downgrade(&sup));
        let record = test_record(APP, PluginScope::App, &["p1"], Rights::default());
        let fake = fake_with_plugins(&["p1"], vec![record], sup.clone());
        Rig { fake, router: router(), sup: Some(sup), seen }
    }

    /// A project plugin `a` on in `p1`, its backends recorded.
    fn recorded() -> Rig {
        let record = test_record("a", PluginScope::Project, &["p1"], Rights::default());
        let fake = fake_with_plugins(&["p1"], vec![record], Arc::new(RecordingHosts::default()));
        Rig { fake, router: router(), sup: None, seen: Arc::default() }
    }

    fn as_who(&self, who: crate::access::Identity) -> Caller {
        Caller::new(who.clone(), ConnectionId(7), Outbox::new(who, self.fake.state.clone(), Limits::default()))
    }

    fn call(
        &self,
        who: crate::access::Identity,
        method: &str,
        params: Value,
    ) -> Result<Value, agentloft_protocol::WireError> {
        self.router.dispatch(&self.fake.state, &self.as_who(who), method, params)
    }

    fn app(&self, method: &str, params: Value) -> Result<Value, agentloft_protocol::WireError> {
        self.call(crate::state::plugin(APP, None), method, params)
    }

    fn key(&self) -> HostKey {
        HostKey { plugin: PluginId(APP.into()), project: None }
    }

    fn sup(&self) -> &Arc<Supervisor> {
        self.sup.as_ref().expect("supervised")
    }

    /// Starts the backend with a call it never answers; the call is pending.
    async fn pending_call(&self) -> tokio::task::JoinHandle<Result<Value, agentloft_protocol::WireError>> {
        let sup = self.sup().clone();
        let key = self.key();
        let what = CallPayload::Action { action: "go".into(), target: ActionTarget::Project(ProjectId("p1".into())) };
        let call =
            tokio::spawn(async move { sup.call(key, what, None, Instant::now() + Duration::from_secs(30)).await });
        for _ in 0..1000 {
            if !self.seen.lock().unwrap().is_empty() {
                return call;
            }
            tokio::task::yield_now().await;
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        panic!("the backend never saw the call");
    }
}

fn router() -> Router<State> {
    let mut r = Router::default();
    super::register(&mut r);
    r
}

#[tokio::test(start_paused = true)]
async fn a_project_backend_learns_its_project() {
    let r = Rig::recorded();
    let ready = r.call(crate::state::plugin("a", Some("p1")), "host.ready", json!({"sdk": "1.0.0"})).unwrap();
    assert_eq!(ready["plugin"]["id"], "a");
    assert_eq!(ready["project"]["id"], "p1");
    assert_eq!(ready["project"]["name"], "p1");
    assert_eq!(ready["project"]["folder"], "/");
    // An app backend has none.
    let r = Rig::recorded();
    let record = test_record("b", PluginScope::App, &["p1"], Rights::default());
    use crate::plugins::ports::PluginRecords as _;
    r.fake.mem.set_plugin(Arc::new(record));
    let ready = r.call(crate::state::plugin("b", None), "host.ready", json!({"sdk": "1.0.0"})).unwrap();
    assert!(ready.get("project").is_none(), "{ready}");
}

#[tokio::test(start_paused = true)]
async fn only_a_backend_calls_its_link_methods() {
    let r = Rig::recorded();
    for (method, params) in [
        ("host.ready", json!({"sdk": "1.0.0"})),
        ("host.reply", json!({"call": 1, "result": {}})),
        ("host.hold", json!({"reason": "r"})),
        ("host.release", json!({"hold": 1})),
        ("host.unwatch", json!({"sub": 1})),
    ] {
        let err = r.call(crate::state::owner(), method, params).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused, "{method}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_reply_answers_the_pending_call_with_the_backends_error() {
    let r = Rig::supervised();
    let call = r.pending_call().await;
    let id = r.seen.lock().unwrap()[0];
    let error = json!({"code": "limited", "message": "slow down", "reason": "busy", "retryMs": 50});
    r.app("host.reply", json!({"call": id, "error": error})).unwrap();
    let err = tokio::time::timeout(Duration::from_secs(5), call).await.unwrap().unwrap().unwrap_err();
    assert_eq!((err.code, err.reason.as_deref(), err.retry_ms), (ErrorCode::Limited, Some("busy"), Some(50)));
    // Once: the call is no longer pending.
    let again = r.app("host.reply", json!({"call": id, "result": {}})).unwrap_err();
    assert_eq!(again.code, ErrorCode::Refused);
}

#[tokio::test(start_paused = true)]
async fn a_reply_answers_the_pending_call_with_its_result() {
    let r = Rig::supervised();
    let call = r.pending_call().await;
    let id = r.seen.lock().unwrap()[0];
    r.app("host.reply", json!({"call": id, "result": {"did": "go"}})).unwrap();
    let answer = tokio::time::timeout(Duration::from_secs(5), call).await.unwrap().unwrap().unwrap();
    assert_eq!(answer, json!({"did": "go"}));
}

#[tokio::test(start_paused = true)]
async fn a_reply_past_the_message_cap_is_limited_and_answers_the_call() {
    let r = Rig::supervised();
    let call = r.pending_call().await;
    let id = r.seen.lock().unwrap()[0];
    let big = "x".repeat(agentloft_protocol::MAX_PLUGIN_MESSAGE + 1);
    let err = r.app("host.reply", json!({"call": id, "result": big})).unwrap_err();
    assert_eq!((err.code, err.reason.as_deref()), (ErrorCode::Limited, Some("tooBig")));
    // The caller gets the same refusal at once, not a wait until its deadline; the call is no longer pending.
    let answered = call.await.unwrap().unwrap_err();
    assert_eq!((answered.code, answered.reason.as_deref()), (ErrorCode::Limited, Some("tooBig")));
    assert_eq!(r.app("host.reply", json!({"call": id, "result": {}})).unwrap_err().code, ErrorCode::Refused);
}

#[tokio::test(start_paused = true)]
async fn holds_through_the_link() {
    let r = Rig::supervised();
    // No backend running: nothing to hold.
    assert!(r.app("host.hold", json!({"reason": "r"})).is_err());
    let _call = r.pending_call().await;
    let long = "x".repeat(super::HOLD_REASON_MAX + 1);
    assert_eq!(r.app("host.hold", json!({"reason": long})).unwrap_err().code, ErrorCode::BadParams);
    let mut holds = Vec::new();
    for i in 0..8 {
        holds.push(r.app("host.hold", json!({"reason": format!("h{i}")})).unwrap()["hold"].clone());
    }
    assert_eq!(r.app("host.hold", json!({"reason": "one more"})).unwrap_err().code, ErrorCode::Limited);
    let status = r.sup().status(&r.key().plugin);
    assert!(status[0].holds.iter().any(|h| h.reason.as_deref() == Some("h3")), "{status:?}");
    r.app("host.release", json!({"hold": holds[0]})).unwrap();
    assert_eq!(r.app("host.release", json!({"hold": holds[0]})).unwrap_err().code, ErrorCode::Refused);
    r.app("host.hold", json!({"reason": "again"})).unwrap();
}

#[tokio::test(start_paused = true)]
async fn unwatch_ends_a_watch_once() {
    let r = Rig::supervised();
    let _call = r.pending_call().await;
    let ended = Arc::new(AtomicBool::new(false));
    let e2 = ended.clone();
    let sub = r.sup().subs(&r.key()).unwrap().add(move || e2.store(true, Ordering::SeqCst)).unwrap();
    r.app("host.unwatch", json!({"sub": sub})).unwrap();
    assert!(ended.load(Ordering::SeqCst));
    assert_eq!(r.app("host.unwatch", json!({"sub": sub})).unwrap_err().code, ErrorCode::Refused);
}

#[test]
fn a_backends_error_keeps_its_code_reason_and_retry() {
    use agentloft_protocol::{AgentloftError, PluginErrorCode};
    let e = |code, retry_ms| AgentloftError { code, message: "m".into(), reason: Some("w".into()), retry_ms };
    let w = super::from_plugin(e(PluginErrorCode::Unavailable, Some(9)));
    assert_eq!(
        (w.code, w.reason.as_deref(), w.retry_ms),
        (ErrorCode::Unavailable, Some("w"), None),
        "retry only with limited"
    );
    let w = super::from_plugin(e(PluginErrorCode::Limited, Some(9)));
    assert_eq!((w.code, w.retry_ms), (ErrorCode::Limited, Some(9)));
}

/// A plugin's error text reaches people (aloft prints it, the client shows it): it is cleaned of controls (no
/// terminal escapes: a window title, the clipboard, a link) and cut, once, where the daemon takes it in.
#[test]
fn a_backends_error_text_is_cleaned_and_cut() {
    use agentloft_protocol::{AgentloftError, PluginErrorCode};
    let e = AgentloftError {
        code: PluginErrorCode::Failed,
        message: format!("X\x1b]0;PWNED\x07\x1b[31mRED\u{202e}{}", "y".repeat(10_000)),
        reason: Some(format!("why\x1b[2J{}", "z".repeat(1000))),
        retry_ms: None,
    };
    let w = super::from_plugin(e);
    assert!(
        !w.message.contains('\x1b') && !w.message.contains('\x07') && !w.message.contains('\u{202e}'),
        "{:?}",
        w.message
    );
    assert!(w.message.starts_with("X"), "{:?}", w.message);
    assert!(w.message.chars().count() <= super::ERROR_TEXT_MAX + 1, "{}", w.message.chars().count());
    let reason = w.reason.unwrap();
    assert!(!reason.contains('\x1b') && reason.chars().count() <= super::ERROR_REASON_MAX + 1, "{reason:?}");
}
