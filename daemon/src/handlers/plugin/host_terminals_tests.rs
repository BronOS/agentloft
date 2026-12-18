//! A backend's terminals through the router: reveal for an owner's act only.

use std::sync::{Arc, Mutex};

use agentloft_protocol::{
    CallFrom, CallId, Effect, ErrorCode, FromPrincipal, GuestAccess, PluginId, ProjectId, ProtocolRight, RevealTarget,
    WireError,
};
use serde_json::json;

use crate::access::Rights;
use crate::handlers::plugin::files::tests::{Rig, rig_full};
use crate::router::ConnectionId;

/// The effects sent, in order.
#[derive(Default)]
struct Sent(Mutex<Vec<(u32, Effect)>>);

impl crate::plugins::ports::Effects for Sent {
    fn send(&self, connection: ConnectionId, effect: Effect, _: &PluginId) -> Result<(), WireError> {
        self.0.lock().unwrap().push((connection.0, effect));
        Ok(())
    }
}

fn rig_reading(read: bool) -> (Rig, Arc<Sent>) {
    let sent = Arc::new(Sent::default());
    let s2 = sent.clone();
    let protocol = if read { [ProtocolRight::TerminalsRead].into() } else { Default::default() };
    let r = rig_full(Default::default(), Rights { protocol, ..Rights::default() }, move |hub| hub.effects = s2);
    (r, sent)
}

fn from(principal: FromPrincipal, client: u32) -> CallFrom {
    CallFrom { principal, client: Some(client), project: Some(ProjectId("p1".into())), chain: Vec::new(), guest: None }
}

/// A terminal in p1, opened by the person.
fn terminal(r: &Rig) -> u32 {
    let new = crate::ports::NewTerminal::tab(
        &ProjectId("p1".into()),
        agentloft_protocol::Launch::Shell,
        None,
        &crate::access::Identity::LocalShell,
    );
    r.state.records.create_terminal(new).unwrap().record().unwrap().id.0
}

#[tokio::test]
async fn reveal_needs_an_owner_gesture() {
    let (r, sent) = rig_reading(true);
    let t = terminal(&r);
    let reveal = |client: u32| json!({ "terminal": t, "client": client });
    r.hosts.inner.pend(r.key(), CallId(5), from(FromPrincipal::Owner, 3));
    r.hosts.inner.pend(r.key(), CallId(6), from(FromPrincipal::Guest { access: GuestAccess::Write }, 4));
    let alone = r.call("host.terminals.reveal", reveal(3)).await.unwrap_err();
    assert_eq!((alone.code, alone.reason.as_deref()), (ErrorCode::Refused, Some("noClient")), "on its own");
    let other = r.call_for("host.terminals.reveal", reveal(4), Some(5)).await.unwrap_err();
    assert_eq!(other.code, ErrorCode::Refused, "another client than the act's");
    let guest = r.call_for("host.terminals.reveal", reveal(4), Some(6)).await.unwrap_err();
    assert_eq!(guest.code, ErrorCode::Refused, "never for a guest's act");
    assert!(sent.0.lock().unwrap().is_empty());
    r.call_for("host.terminals.reveal", reveal(3), Some(5)).await.unwrap();
    let terminal = agentloft_protocol::TerminalId(t);
    assert_eq!(*sent.0.lock().unwrap(), vec![(3, Effect::Reveal { target: RevealTarget::Terminal(terminal) })]);
}

#[tokio::test]
async fn reveal_needs_the_read_right() {
    let (r, sent) = rig_reading(false);
    let t = terminal(&r);
    r.hosts.inner.pend(r.key(), CallId(5), from(FromPrincipal::Owner, 3));
    let e = r.call_for("host.terminals.reveal", json!({ "terminal": t, "client": 3 }), Some(5)).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused);
    assert!(sent.0.lock().unwrap().is_empty());
}

// ---- list and watch, over the real domain ----------------------------------------------------------------------

mod listing {
    use agentloft_protocol::{ErrorCode, Launch, PluginId, PluginSource, ProjectId, SubId, TerminalId};
    use serde_json::{Value, json};

    use crate::access::Identity;
    use crate::handlers::plugin::storage::tests::{Rig, rig, write_manifest};
    use crate::plugins::registry::{Install, read_manifest};
    use crate::ports::NewTerminal;

    /// A project plugin `dev.t.<id>` on in both projects, reading terminals when `read`.
    fn install(r: &Rig, id: &str, read: bool) -> tempfile::TempDir {
        let pkg = tempfile::tempdir().unwrap();
        let protocol = if read { json!(["terminals.read"]) } else { json!([]) };
        let id = format!("dev.t.{id}");
        write_manifest(
            pkg.path(),
            &json!({
                "api": 2, "id": id, "name": "T", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
                "main": "main.ts", "capabilities": { "protocol": protocol }
            }),
        );
        let (m, hash) = read_manifest(pkg.path(), false).unwrap();
        let source = PluginSource::Linked { path: pkg.path().to_str().unwrap().into() };
        let install = Install { manifest: m, hash, source, package: None, enable_in: None, delete_old_data: false };
        r.plugins.install(install).unwrap();
        r.plugins.enable(&PluginId(id), None, true).unwrap();
        pkg
    }

    fn open(r: &Rig, project: &ProjectId, by: &Identity) -> TerminalId {
        let new = NewTerminal::tab(project, Launch::Shell, None, by);
        let id = r.state.records.create_terminal(new).unwrap().record().unwrap().id;
        r.state.records.opened(id);
        id
    }

    fn names(list: &Value) -> Vec<(u64, String, bool)> {
        list.as_array()
            .unwrap()
            .iter()
            .map(|t| (t["terminal"].as_u64().unwrap(), t["title"].as_str().unwrap().into(), t["mine"] == true))
            .collect()
    }

    #[tokio::test]
    async fn a_backend_lists_names_never_content() {
        let r = rig(&[]);
        let (_a, _b) = (install(&r, "reads", true), install(&r, "blind", false));
        let host = r.host("reads", &r.p1);
        let person = open(&r, &r.p1, &Identity::LocalShell);
        r.state.records.set_program_title(person, "ann@box: ~/secret-plans".into());
        let own = open(&r, &r.p1, &host);
        let theirs = open(&r, &r.p1, &r.host("blind", &r.p1));
        open(&r, &r.p2, &Identity::LocalShell);
        let list = r.call(&host, "host.terminals.list", json!({})).await.unwrap();
        let seen = names(&list["terminals"]);
        assert_eq!(
            seen.iter().map(|(t, _, m)| (*t, *m)).collect::<Vec<_>>(),
            [(person.0.into(), false), (own.0.into(), true), (theirs.0.into(), false)]
        );
        assert!(!list.to_string().contains("secret-plans"), "a program's title is what it shows: {list}");
        assert_eq!(list["terminals"][0]["running"], json!(true), "the tab's state");
        let there = r.call(&host, "host.terminals.list", json!({ "project": r.p2 })).await.unwrap_err();
        assert_eq!(there.code, ErrorCode::Refused, "a project's backend names only its own");
        let blind = r.call(&r.host("blind", &r.p1), "host.terminals.list", json!({})).await.unwrap_err();
        assert_eq!(blind.code, ErrorCode::Refused, "without terminals.read");
    }

    #[tokio::test]
    async fn a_watch_follows_the_terminals() {
        let r = rig(&[]);
        let _a = install(&r, "reads", true);
        let host = r.host("reads", &r.p1);
        let first = open(&r, &r.p1, &Identity::LocalShell);
        let sub = r.call(&host, "host.terminals.watch", json!({})).await.unwrap();
        let sub = SubId(u32::try_from(sub["sub"].as_u64().unwrap()).unwrap());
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
        let seen = wait(1).await;
        assert_eq!(names(&seen[0]["snapshot"]).len(), 1, "the list first: {seen:?}");
        open(&r, &r.p2, &Identity::LocalShell);
        let second = open(&r, &r.p1, &Identity::LocalShell);
        let seen = wait(2).await;
        let last = names(&seen.last().unwrap()["snapshot"]);
        assert_eq!(last.iter().map(|(t, _, _)| *t).collect::<Vec<_>>(), [u64::from(first.0), u64::from(second.0)]);
        assert!(seen.iter().all(|s| names(&s["snapshot"]).len() <= 2), "never another project's: {seen:?}");
    }
}
