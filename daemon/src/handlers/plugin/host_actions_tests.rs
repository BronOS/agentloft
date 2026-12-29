//! Actions through the router: a person's press reaches the backend, a backend's watch follows its targets.

use agentloft_protocol::{
    CallFrom, CallId, CallPayload, ErrorCode, FromPrincipal, GuestAccess, PluginId, PluginSource, SubId,
};
use serde_json::json;

use crate::handlers::plugin::storage::tests::{Rig, rig, write_manifest};
use crate::plugins::ports::HostKey;
use crate::plugins::registry::{Install, read_manifest};
use crate::router::{Answer, Ask};

/// A project plugin `dev.t.act` with a palette action, on in both projects.
fn with_action(r: &Rig) -> tempfile::TempDir {
    let pkg = tempfile::tempdir().unwrap();
    let id = "dev.t.act";
    write_manifest(
        pkg.path(),
        &json!({
            "api": 2, "id": id, "name": "A", "version": "1.0.0", "sdk": "^1.0", "scope": "project", "main": "main.ts",
            "contributes": { "actions": [{ "id": "pal", "label": "Pal", "place": "palette" }] }
        }),
    );
    let (m, hash) = read_manifest(pkg.path(), false).unwrap();
    let source = PluginSource::Linked { path: pkg.path().to_str().unwrap().into() };
    let install =
        Install { manifest: m, hash, source, package: None, enable_in: None, delete_old_data: false, open_types: true };
    r.plugins.install(install).unwrap();
    r.plugins.enable(&PluginId(id.into()), None, true).unwrap();
    pkg
}

#[tokio::test]
async fn a_press_reaches_the_backend_with_the_persons_from() {
    let r = rig(&[]);
    let _pkg = with_action(&r);
    r.hosts.inner.reply("action", Ok(serde_json::Value::Null));
    let press = |project: &agentloft_protocol::ProjectId| json!({ "project": project, "plugin": "dev.t.act", "action": "pal", "target": { "project": project } });
    let refused = r.call(&crate::state::guest(1), "action.press", press(&r.p1)).await.unwrap_err();
    assert_eq!(refused.code, ErrorCode::Refused, "a guest presses nothing");
    let wrong = json!({ "project": r.p1, "plugin": "dev.t.act", "action": "pal", "target": { "project": r.p2 } });
    assert_eq!(r.call(&crate::state::owner(), "action.press", wrong).await.unwrap_err().code, ErrorCode::Refused);
    r.call(&crate::state::owner(), "action.press", press(&r.p1)).await.unwrap();
    let calls = r.hosts.inner.calls.lock().unwrap();
    let pressed: Vec<_> = calls.iter().filter(|c| matches!(c.what, CallPayload::Action { .. })).collect();
    assert_eq!(pressed.len(), 1);
    assert_eq!(pressed[0].key.project.as_ref(), Some(&r.p1), "the project's backend");
    let from = pressed[0].from.as_ref().unwrap();
    assert_eq!((from.client, from.project.as_ref()), (Some(7), Some(&r.p1)));
}

#[tokio::test]
async fn a_watch_follows_the_targets() {
    let r = rig(&[]);
    let _pkg = with_action(&r);
    let host = crate::state::plugin("dev.t.act", Some(&r.p1.0));
    let sub = r.call(&host, "host.actions.watch", json!({ "action": "pal" })).await.unwrap();
    let sub = SubId(u32::try_from(sub["sub"].as_u64().unwrap()).unwrap());
    let off = json!({ "plugin": "dev.t.act", "project": r.p1, "on": false });
    let wait = |n: usize| {
        let r = &r;
        async move {
            for _ in 0..400 {
                let seen = r.hosts.signals(sub);
                if seen.len() >= n {
                    return seen;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            r.hosts.signals(sub)
        }
    };
    assert_eq!(wait(1).await, vec![json!({ "snapshot": [{ "project": r.p1 }] })]);
    let no = r.call(&host, "host.actions.watch", json!({ "action": "nope" })).await.unwrap_err();
    assert_eq!(no.code, ErrorCode::BadParams);
    let update = json!({ "action": "pal", "state": { "badge": "2" } });
    r.call(&host, "host.actions.update", update).await.unwrap();
    r.call(&crate::state::owner(), "plugin.enable", off).await.unwrap();
    let seen = wait(2).await;
    assert_eq!(seen.len(), 2, "a state change is no new target list: {seen:?}");
    assert_eq!(seen[1], json!({ "snapshot": [] }), "turned off in its project");
}

/// Its list names every terminal of the project, also those a guest is never shown.
#[tokio::test]
async fn a_guest_s_act_watches_no_targets() {
    let r = rig(&[]);
    let _pkg = with_action(&r);
    let host = r.caller(&crate::state::plugin("dev.t.act", Some(&r.p1.0)));
    let key = HostKey { plugin: PluginId("dev.t.act".into()), project: Some(r.p1.clone()) };
    let from = |principal| CallFrom {
        principal,
        client: Some(3),
        project: Some(r.p1.clone()),
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    };
    r.hosts.inner.pend(key.clone(), CallId(5), from(FromPrincipal::Owner));
    r.hosts.inner.pend(key, CallId(6), from(FromPrincipal::Guest { access: GuestAccess::Read }));
    let watch = async |cause: u32| {
        let ask = Ask { cause: Some(cause), timeout_ms: None };
        match r.router.handle(&r.state, &host, "host.actions.watch", json!({ "action": "pal" }), ask).answer {
            Answer::Now(a) => a,
            Answer::Later { future, .. } => future.await.0,
        }
    };
    watch(5).await.unwrap();
    let no = watch(6).await.unwrap_err();
    assert_eq!((no.code, no.reason.as_deref()), (ErrorCode::Refused, Some("guestCause")));
}
