//! A backend's views through the router: `watch` sends the instances first, then again after each change (D87).

use std::sync::{Arc, Mutex};

use agentloft_protocol::{
    CallFrom, FromPrincipal, InstanceId, PlacementId, PluginId, PluginSource, ProjectId, SubId, ViewInstanceInfo,
};
use serde_json::{Value, json};

use crate::handlers::plugin::storage::tests::{Rig, rig_full, write_manifest};
use crate::plugins::registry::{Install, read_manifest};

type Asked = (PluginId, Option<String>, Option<ProjectId>);

/// Views whose instances a test sets, and that say what they were asked.
#[derive(Default)]
struct Watched {
    now: Mutex<Vec<ViewInstanceInfo>>,
    asked: Mutex<Vec<Asked>>,
    changes: Arc<tokio::sync::watch::Sender<u64>>,
}

impl Watched {
    fn set(&self, now: Vec<ViewInstanceInfo>) {
        *self.now.lock().unwrap() = now;
        self.changes.send_modify(|n| *n += 1);
    }
}

mod views {
    use std::collections::BTreeSet;

    use agentloft_protocol::*;

    use crate::plugins::fake::NotBuilt;
    use crate::plugins::ports::*;
    use crate::router::ConnectionId;

    impl Views for super::Watched {
        fn instances(
            &self,
            plugin: &PluginId,
            view: Option<&str>,
            project: Option<&ProjectId>,
        ) -> Vec<ViewInstanceInfo> {
            self.asked.lock().unwrap().push((plugin.clone(), view.map(String::from), project.cloned()));
            self.now.lock().unwrap().clone()
        }
        fn instance_changes(&self) -> tokio::sync::watch::Receiver<u64> {
            self.changes.subscribe()
        }
        fn shown_projects(&self) -> BTreeSet<ProjectId> {
            Views::shown_projects(&NotBuilt)
        }
        fn removed(&self, p: &PluginId) {
            Views::removed(&NotBuilt, p)
        }
        /// Every open places placement 9.
        fn open(&self, _: &HostKey, _: HostViewsOpenParams) -> Result<HostViewsOpenResult, WireError> {
            Ok(HostViewsOpenResult { placement: PlacementId(9), sub: SubId(1) })
        }
        fn close(&self, at: PlacementId, how: &str) -> Result<(), WireError> {
            Views::close(&NotBuilt, at, how)
        }
        fn raise(&self, at: PlacementId) -> Result<(), WireError> {
            Views::raise(&NotBuilt, at)
        }
        fn set(&self, p: HostViewsSetParams) -> Result<(), WireError> {
            Views::set(&NotBuilt, p)
        }
        fn list(&self, plugin: &PluginId, view: Option<&str>, project: Option<&ProjectId>) -> Vec<PlacementInfo> {
            Views::list(&NotBuilt, plugin, view, project)
        }
        fn attach(&self, who: Attacher, at: PlacementId) -> Result<ViewAttachResult, WireError> {
            Views::attach(&NotBuilt, who, at)
        }
        fn detach(&self, c: ConnectionId, at: PlacementId, i: InstanceId) -> Result<(), WireError> {
            Views::detach(&NotBuilt, c, at, i)
        }
        fn shown(&self, c: ConnectionId, p: &ViewShownParams) -> Result<(), WireError> {
            Views::shown(&NotBuilt, c, p)
        }
        fn dirty(&self, c: ConnectionId, p: &ViewDirtyParams) -> Result<(), WireError> {
            Views::dirty(&NotBuilt, c, p)
        }
        fn disconnected(&self, c: ConnectionId) {
            Views::disconnected(&NotBuilt, c)
        }
        fn infos(&self) -> Vec<ViewInfo> {
            Views::infos(&NotBuilt)
        }
    }
}

fn instance(n: u32, shown: bool) -> ViewInstanceInfo {
    let from =
        CallFrom { principal: FromPrincipal::Owner, client: Some(n), project: None, chain: Vec::new(), guest: None };
    ViewInstanceInfo { placement: PlacementId(1), instance: InstanceId(n), view: "v".into(), from, shown }
}

/// A project plugin `dev.t.<id>` on in both projects.
fn install(r: &Rig, id: &str) -> tempfile::TempDir {
    let pkg = tempfile::tempdir().unwrap();
    let id = format!("dev.t.{id}");
    write_manifest(
        pkg.path(),
        &json!({ "api": 2, "id": id, "name": "T", "version": "1.0.0", "sdk": "^1.0", "scope": "project", "main": "main.ts" }),
    );
    let (m, hash) = read_manifest(pkg.path(), false).unwrap();
    let source = PluginSource::Linked { path: pkg.path().to_str().unwrap().into() };
    let install = Install { manifest: m, hash, source, package: None, enable_in: None, delete_old_data: false };
    r.plugins.install(install).unwrap();
    r.plugins.enable(&PluginId(id), None, true).unwrap();
    pkg
}

async fn wait_for(r: &Rig, sub: SubId, n: usize) -> Vec<Value> {
    for _ in 0..400 {
        let seen = r.hosts.signals(sub);
        if seen.len() >= n {
            return seen;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    r.hosts.signals(sub)
}

#[tokio::test]
async fn a_watch_sends_the_instances_then_each_change() {
    let views = Arc::new(Watched::default());
    views.set(vec![instance(1, false)]);
    let r = rig_full(&[], false, None, Some(views.clone()));
    let _pkg = install(&r, "w");
    let host = r.host("w", &r.p1);
    let sub = r.call(&host, "host.views.watch", json!({ "view": "v" })).await.unwrap();
    let sub = SubId(u32::try_from(sub["sub"].as_u64().unwrap()).unwrap());
    let seen = wait_for(&r, sub, 1).await;
    assert_eq!(seen[0], json!({ "snapshot": [serde_json::to_value(instance(1, false)).unwrap()] }));
    assert_eq!(
        views.asked.lock().unwrap()[0],
        (PluginId("dev.t.w".into()), Some("v".into()), Some(r.p1.clone())),
        "its own plugin's, of that view, in its own project"
    );
    // A tick that changes nothing sends nothing; a change sends the whole list again.
    views.set(vec![instance(1, false)]);
    for _ in 0..400 {
        if views.asked.lock().unwrap().len() >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(views.asked.lock().unwrap().len(), 2, "the watch looked again");
    views.set(vec![instance(1, true), instance(2, false)]);
    let seen = wait_for(&r, sub, 2).await;
    assert_eq!(seen.len(), 2, "{seen:?}");
    let want: Vec<Value> = [instance(1, true), instance(2, false)].map(|i| serde_json::to_value(i).unwrap()).into();
    assert_eq!(seen[1], json!({ "snapshot": want }));
}

// ---- focus on open ---------------------------------------------------------------------------------------------

/// The effects sent, in order.
#[derive(Default)]
struct Sent(Mutex<Vec<(u32, agentloft_protocol::Effect)>>);

impl crate::plugins::ports::Effects for Sent {
    fn send(
        &self,
        connection: crate::router::ConnectionId,
        effect: agentloft_protocol::Effect,
        _: &PluginId,
    ) -> Result<(), agentloft_protocol::WireError> {
        self.0.lock().unwrap().push((connection.0, effect));
        Ok(())
    }
}

/// §8: "it never focuses except in answer to a gesture": `focus: take` reveals the view in the client of the owner's
/// act behind the call, through the effects (which ask first when that act is older than 2 s); else it only opens.
#[tokio::test]
async fn an_open_without_a_gesture_does_not_focus() {
    use agentloft_protocol::{CallId, Effect, GuestAccess, RevealTarget};
    let sent = Arc::new(Sent::default());
    let (s2, v2) = (sent.clone(), Arc::new(Watched::default()));
    let r = crate::handlers::plugin::files::tests::rig_full(Default::default(), Default::default(), move |hub| {
        hub.effects = s2;
        hub.views = v2;
    });
    let from = |principal, client| CallFrom {
        principal,
        client: Some(client),
        project: Some(ProjectId("p1".into())),
        chain: Vec::new(),
        guest: None,
    };
    r.hosts.inner.pend(r.key(), CallId(5), from(FromPrincipal::Owner, 3));
    r.hosts.inner.pend(r.key(), CallId(6), from(FromPrincipal::Guest { access: GuestAccess::Write }, 4));
    let open = |focus: &str, client: Option<u32>| {
        let mut p = json!({ "view": "v", "host": "tab", "focus": focus });
        if let Some(c) = client {
            p["client"] = json!(c);
        }
        p
    };
    for (params, cause, why) in [
        (open("take", None), None, "on its own"),
        (open("take", None), Some(6), "a guest's act"),
        (open("mark", None), Some(5), "only marked"),
        (open("take", Some(4)), Some(5), "another client than the act's"),
    ] {
        let opened = r.call_for("host.views.open", params, cause).await.unwrap();
        assert_eq!(opened["placement"], 9, "{why}: it opens all the same");
        assert!(sent.0.lock().unwrap().is_empty(), "{why}: no focus");
    }
    r.call_for("host.views.open", open("take", Some(3)), Some(5)).await.unwrap();
    r.call_for("host.views.open", open("take", None), Some(5)).await.unwrap();
    let reveal = (3, Effect::Reveal { target: RevealTarget::Placement(PlacementId(9)) });
    assert_eq!(*sent.0.lock().unwrap(), vec![reveal.clone(), reveal]);
}
