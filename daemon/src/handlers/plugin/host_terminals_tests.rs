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
    fn send(&self, connection: ConnectionId, effect: Effect, _: &PluginId) -> Result<bool, WireError> {
        self.0.lock().unwrap().push((connection.0, effect));
        Ok(true)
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
    CallFrom {
        principal,
        client: Some(client),
        project: Some(ProjectId("p1".into())),
        chain: Vec::new(),
        guest: None,
        handed: None,
        agent: None,
    }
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

/// A guest's act lists only the terminals a guest is shown, by the title it sees: none of a panel or the stack, and no
/// file opened in a terminal program.
#[tokio::test]
async fn a_guest_s_act_lists_only_what_a_guest_is_shown() {
    let (r, _) = rig_reading(true);
    let shell = terminal(&r);
    let new = || {
        crate::ports::NewTerminal::tab(
            &ProjectId("p1".into()),
            agentloft_protocol::Launch::Command { argv: vec!["nvim".into()] },
            None,
            &crate::access::Identity::LocalShell,
        )
    };
    let create = |new| r.state.records.create_terminal(new).unwrap().record().unwrap().id.0;
    let mut file = new();
    file.file = Some(agentloft_protocol::TabFile { path: "notes.md".into(), agent_opens: 0, typed_in: None });
    let file = create(file);
    let mut over = new();
    over.at = crate::ports::At::Overlay { size: None, opener: agentloft_protocol::Opener::Shell };
    let over = create(over);
    let guest = FromPrincipal::Guest { access: GuestAccess::Read };
    r.hosts.inner.pend(r.key(), CallId(5), from(FromPrincipal::Owner, 3));
    r.hosts.inner.pend(r.key(), CallId(6), from(guest, 4));
    let listed = async |cause: u32| {
        let list = r.call_for("host.terminals.list", json!({ "project": "p1" }), Some(cause)).await.unwrap();
        let ids = list["terminals"].as_array().unwrap().iter().map(|t| t["terminal"].as_u64().unwrap() as u32);
        ids.collect::<Vec<_>>()
    };
    assert_eq!(listed(5).await, [shell, file, over], "the owner's act: all");
    assert_eq!(listed(6).await, [shell]);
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
        install_with(r, id, if read { json!(["terminals.read"]) } else { json!([]) })
    }

    /// A project plugin `dev.t.<id>` on in both projects, with these protocol rights.
    fn install_with(r: &Rig, id: &str, protocol: Value) -> tempfile::TempDir {
        let pkg = tempfile::tempdir().unwrap();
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
        let install = Install {
            manifest: m,
            hash,
            source,
            package: None,
            enable_in: None,
            delete_old_data: false,
            open_types: true,
        };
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

    fn layout_of(r: &Rig, project: &ProjectId) -> agentloft_protocol::Layout {
        let full = r.state.model.snapshot(r.state.live_status().as_ref(), &mut || 0);
        full.layouts.into_iter().find(|l| &l.project == project).unwrap().layout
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
    async fn a_plugin_opens_a_terminal_where_it_asks() {
        let r = rig(&[]);
        let (_a, _b) = (install_with(&r, "opens", json!(["terminals.open"])), install(&r, "blind", true));
        let host = r.host("opens", &r.p1);
        let open = |extra: Value| {
            let mut p = json!({ "launch": { "kind": "shell" }, "title": "Build" });
            p.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            r.call(&host, "host.terminals.open", p)
        };
        let t = |v: &Value| TerminalId(u32::try_from(v["terminal"].as_u64().unwrap()).unwrap());
        let first = t(&open(json!({})).await.unwrap());
        let record = r.state.model.terminal_records().into_iter().find(|x| x.id == first).unwrap();
        assert_eq!((record.project, record.opened_by), (r.p1.clone(), host.clone()), "in its project, by it");
        assert_eq!(layout_of(&r, &r.p1).main.last(), Some(&agentloft_protocol::Top::Pane { terminal: first }));
        // A key answers the terminal it opened.
        let keyed = t(&open(json!({ "key": "k" })).await.unwrap());
        assert_eq!(t(&open(json!({ "key": "k" })).await.unwrap()), keyed);
        assert_ne!(t(&open(json!({ "key": "other" })).await.unwrap()), keyed);
        // Over the project: the stack's top, opened by the plugin.
        let over = t(&open(json!({ "place": { "kind": "overlay" } })).await.unwrap());
        let top = layout_of(&r, &r.p1).overlays.last().cloned().unwrap();
        assert_eq!(top.shows, agentloft_protocol::Docked::terminal(over));
        assert_eq!(top.opener, agentloft_protocol::Opener::Plugin { plugin: PluginId("dev.t.opens".into()) });
        let beside = t(&open(json!({ "place": { "kind": "beside", "terminal": first } })).await.unwrap());
        assert!(layout_of(&r, &r.p1).main.iter().all(|top| *top != agentloft_protocol::Top::Pane { terminal: beside }));
        let cwd = open(json!({ "cwd": { "root": { "kind": "project" }, "path": "" } })).await.unwrap_err();
        assert_eq!(cwd.reason.as_deref(), Some("noRoot"), "no files grant there");
        let blind = r.host("blind", &r.p1);
        let refused = r.call(&blind, "host.terminals.open", json!({ "launch": { "kind": "shell" } })).await;
        assert_eq!(refused.unwrap_err().code, ErrorCode::Refused, "without terminals.open");
    }

    #[tokio::test]
    async fn a_plugin_closes_only_its_untyped_terminal() {
        let r = rig(&[]);
        let _a = install_with(&r, "opens", json!(["terminals.open"]));
        let host = r.host("opens", &r.p1);
        let person = open(&r, &r.p1, &Identity::LocalShell);
        let close = |t: TerminalId| r.call(&host, "host.terminals.close", json!({ "terminal": t }));
        assert_eq!(close(person).await.unwrap_err().code, ErrorCode::Refused, "the person's");
        let mut agent = NewTerminal::tab(&r.p1, Launch::Shell, None, &host);
        agent.agent = Some(agentloft_protocol::AgentId("claude".into()));
        let typed = r.state.records.create_terminal(agent).unwrap().record().unwrap().id;
        r.state.records.opened(typed);
        assert_eq!(close(typed).await.unwrap_err().code, ErrorCode::Refused, "an agent's");
        let opened = r.call(&host, "host.terminals.open", json!({ "launch": { "kind": "shell" } })).await.unwrap();
        let own = TerminalId(u32::try_from(opened["terminal"].as_u64().unwrap()).unwrap());
        let sub = SubId(u32::try_from(opened["sub"].as_u64().unwrap()).unwrap());
        close(own).await.unwrap();
        let seen = wait_for(&r, sub, 1).await;
        assert_eq!(seen.last(), Some(&json!({ "closed": { "how": "closed" } })), "its outcome: {seen:?}");
        assert!(r.state.model.terminal_records().iter().all(|x| x.id != own));
    }

    /// D86: a `cwd` is a folder inside a grant, through the fence a child's `cwd` passes; the terminal runs there.
    #[tokio::test]
    async fn a_terminal_opens_in_a_granted_folder() {
        let r = rig(&[]);
        let pkg = tempfile::tempdir().unwrap();
        write_manifest(
            pkg.path(),
            &json!({
                "api": 2, "id": "dev.t.cwd", "name": "T", "version": "1.0.0", "sdk": "^1.0", "scope": "project",
                "main": "main.ts",
                "capabilities": { "protocol": ["terminals.open"], "files": [{ "root": "$project", "access": "read" }] }
            }),
        );
        let (m, hash) = read_manifest(pkg.path(), false).unwrap();
        let source = PluginSource::Linked { path: pkg.path().to_str().unwrap().into() };
        let install = Install {
            manifest: m,
            hash,
            source,
            package: None,
            enable_in: None,
            delete_old_data: false,
            open_types: true,
        };
        r.plugins.install(install).unwrap();
        r.plugins.enable(&PluginId("dev.t.cwd".into()), None, true).unwrap();
        let folder = r.state.model.project(&r.p1).unwrap().folder;
        std::fs::create_dir_all(folder.join("web/src")).unwrap();
        let host = r.host("cwd", &r.p1);
        let open = |path: &str| {
            let p = json!({ "launch": { "kind": "shell" }, "cwd": { "root": { "kind": "project" }, "path": path } });
            r.call(&host, "host.terminals.open", p)
        };
        let opened = open("web/src").await.unwrap();
        let id = TerminalId(u32::try_from(opened["terminal"].as_u64().unwrap()).unwrap());
        let record = r.state.model.terminal_records().into_iter().find(|x| x.id == id).unwrap();
        let want = std::fs::canonicalize(folder.join("web/src")).unwrap();
        assert_eq!(r.log.spawns().last().unwrap().cwd, want, "it runs there");
        assert_eq!(record.cwd, Some(want), "the record keeps it: a restart runs there too");
        for outside in ["../", "web/../../", "nope"] {
            let e = open(outside).await.unwrap_err();
            assert!(
                matches!(e.code, ErrorCode::Refused | ErrorCode::Failed | ErrorCode::BadParams),
                "{outside}: {e:?}"
            );
        }
        // Row 49: p1's backend reaches only p1, for the terminal and for its folder.
        std::fs::create_dir_all(r.state.model.project(&r.p2).unwrap().folder.join("web")).unwrap();
        let theirs = |cwd_project: &ProjectId, terminal_project: Option<&ProjectId>| {
            let mut p = json!({
                "launch": { "kind": "shell" },
                "cwd": { "root": { "kind": "project", "project": cwd_project }, "path": "web" }
            });
            if let Some(t) = terminal_project {
                p["project"] = json!(t);
            }
            r.call(&host, "host.terminals.open", p)
        };
        let e = theirs(&r.p2, None).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::Refused, "another project's folder: {e:?}");
        let e = theirs(&r.p2, Some(&r.p2)).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::Refused, "a terminal in another project: {e:?}");
        let unrooted = r.host("opens", &r.p1);
        let _b = install_with(&r, "opens", json!(["terminals.open"]));
        let p = json!({ "launch": { "kind": "shell" }, "cwd": { "root": { "kind": "project" }, "path": "" } });
        let e = r.call(&unrooted, "host.terminals.open", p).await.unwrap_err();
        assert_eq!(e.reason.as_deref(), Some("noRoot"), "no files grant on the project");
    }
}
