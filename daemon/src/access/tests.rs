use agentloft_protocol::{
    AccessInfo, MenuScope, ProjectColor, ProjectInfo, Settings, TabKind, TabState, TerminalSize, TerminalSizeData,
};
use proptest::prelude::*;

use super::*;

fn p(id: &str) -> ProjectId {
    ProjectId(id.into())
}

fn project(id: &str) -> Resolved {
    Resolved::Project(p(id))
}

fn terminal(id: u32, project: &str) -> Resolved {
    Resolved::Terminal { id: TerminalId(id), project: p(project) }
}

fn guest(project: &str, scope: Scope) -> Grant {
    Grant::Guest { project: p(project), scope }
}

fn only(ids: &[u32]) -> Scope {
    Scope::Only(ids.iter().copied().map(TerminalId).collect())
}

fn every_grant() -> Vec<Grant> {
    vec![
        Grant::Owner { trusted: true },
        Grant::Owner { trusted: false },
        Grant::LocalShell,
        guest("p1", Scope::All),
        guest("p1", only(&[1])),
        guest("p1", only(&[])),
        Grant::Agent { terminal: TerminalId(1), project: p("p1") },
    ]
}

fn every_target() -> Vec<Resolved> {
    vec![Resolved::None, project("p1"), project("p2"), terminal(1, "p1"), terminal(2, "p1"), terminal(3, "p2")]
}

/// The grant rule written a second way, as a table of who holds what, for the property test to compare with.
fn oracle(who: &Grant, cap: Capability, target: &Resolved) -> bool {
    #[derive(PartialEq)]
    enum On {
        Nothing,
        Project,
        Terminal,
    }
    let on = match target {
        Resolved::None => On::Nothing,
        Resolved::Project(_) => On::Project,
        Resolved::Terminal { .. } => On::Terminal,
    };
    let target_project = match target {
        Resolved::None => None,
        Resolved::Project(p) | Resolved::Terminal { project: p, .. } => Some(p),
    };
    // Which targets each capability takes at all.
    let takes = match cap {
        Capability::Connected => vec![On::Nothing, On::Project, On::Terminal],
        Capability::ProjectRead | Capability::ProjectEdit | Capability::AccessInvite => vec![On::Project],
        Capability::ProjectManage => vec![On::Nothing, On::Project],
        Capability::TerminalManage => vec![On::Project, On::Terminal],
        Capability::TerminalRead | Capability::TerminalWrite => vec![On::Terminal],
        Capability::SettingsRead
        | Capability::SettingsEdit
        | Capability::AccessRead
        | Capability::AccessNarrow
        | Capability::AccessWiden => vec![On::Nothing],
    };
    if !takes.contains(&on) {
        return false;
    }
    match who {
        Grant::LocalShell | Grant::Owner { trusted: true } => true,
        Grant::Owner { trusted: false } => cap != Capability::AccessWiden,
        Grant::Guest { project, scope } => match cap {
            Capability::Connected => true,
            Capability::ProjectRead => target_project == Some(project),
            Capability::TerminalRead => {
                let Resolved::Terminal { id, .. } = target else { return false };
                target_project == Some(project) && scope.contains(*id)
            }
            _ => false,
        },
        Grant::Agent { .. } => cap == Capability::Connected,
    }
}

fn any_grant() -> impl Strategy<Value = Grant> {
    let scope = prop_oneof![
        Just(Scope::All),
        proptest::collection::btree_set(1u32..6, 0..4)
            .prop_map(|s| Scope::Only(s.into_iter().map(TerminalId).collect())),
    ];
    prop_oneof![
        any::<bool>().prop_map(|trusted| Grant::Owner { trusted }),
        Just(Grant::LocalShell),
        (prop_oneof![Just("p1"), Just("p2")], scope).prop_map(|(proj, scope)| guest(proj, scope)),
        (1u32..6, prop_oneof![Just("p1"), Just("p2")])
            .prop_map(|(t, proj)| Grant::Agent { terminal: TerminalId(t), project: p(proj) }),
    ]
}

fn any_target() -> impl Strategy<Value = Resolved> {
    prop_oneof![
        Just(Resolved::None),
        prop_oneof![Just("p1"), Just("p2"), Just("p3")].prop_map(project),
        (1u32..6, prop_oneof![Just("p1"), Just("p2")]).prop_map(|(t, proj)| terminal(t, proj)),
    ]
}

proptest! {
    /// `allows` agrees with the table above for every grant, capability and target.
    #[test]
    fn grant_matrix_property(who in any_grant(), cap in proptest::sample::select(Capability::ALL.to_vec()), target in any_target()) {
        prop_assert_eq!(allows(&who, cap, &target), oracle(&who, cap, &target), "{:?} {:?} on {:?}", who, cap, target);
    }
}

#[test]
fn the_matrix_holds_for_every_listed_case() {
    for who in every_grant() {
        for cap in Capability::ALL {
            for target in every_target() {
                assert_eq!(allows(&who, cap, &target), oracle(&who, cap, &target), "{who:?} {cap:?} on {target:?}");
            }
        }
    }
}

/// Guests are read-only in 3.1: never typing, fitting, managing terminals or projects, settings or access, on any
/// target, their own project included.
#[test]
fn a_guest_never_holds_write_or_manage() {
    let never = [
        Capability::ProjectManage,
        Capability::ProjectEdit,
        Capability::TerminalManage,
        Capability::TerminalWrite,
        Capability::SettingsRead,
        Capability::SettingsEdit,
        Capability::AccessRead,
        Capability::AccessInvite,
        Capability::AccessNarrow,
        Capability::AccessWiden,
    ];
    for scope in [Scope::All, only(&[1, 2])] {
        let who = guest("p1", scope);
        for cap in never {
            for target in every_target() {
                assert!(!allows(&who, cap, &target), "{who:?} {cap:?} on {target:?}");
            }
        }
    }
}

#[test]
fn only_scope_terminals_are_readable() {
    let who = guest("p1", only(&[1]));
    assert!(allows(&who, Capability::TerminalRead, &terminal(1, "p1")));
    assert!(!allows(&who, Capability::TerminalRead, &terminal(2, "p1")), "outside the scope");
    assert!(!allows(&who, Capability::TerminalRead, &terminal(1, "p2")), "the same id in another project");
    let all = guest("p1", Scope::All);
    assert!(allows(&all, Capability::TerminalRead, &terminal(2, "p1")), "all includes tabs opened later");
    assert!(!allows(&all, Capability::TerminalRead, &terminal(3, "p2")));
    assert!(!allows(&guest("p1", only(&[])), Capability::TerminalRead, &terminal(1, "p1")), "an empty list: nothing");
}

#[test]
fn only_the_trusted_owner_widens_access() {
    assert!(allows(&Grant::Owner { trusted: true }, Capability::AccessWiden, &Resolved::None));
    assert!(allows(&Grant::LocalShell, Capability::AccessWiden, &Resolved::None));
    assert!(!allows(&Grant::Owner { trusted: false }, Capability::AccessWiden, &Resolved::None));
    assert!(allows(&Grant::Owner { trusted: false }, Capability::AccessInvite, &project("p1")), "any device invites");
    assert!(allows(&Grant::Owner { trusted: false }, Capability::AccessNarrow, &Resolved::None), "and narrows");
}

#[test]
fn an_agent_holds_only_connected() {
    let who = Grant::Agent { terminal: TerminalId(1), project: p("p1") };
    for cap in Capability::ALL {
        for target in every_target() {
            assert_eq!(allows(&who, cap, &target), cap == Capability::Connected, "{cap:?} on {target:?}");
        }
    }
}

// ---- projections ------------------------------------------------------------------------------------------------

const FOLDER: &str = "/Users/someone/secret-folder";

fn tab(id: u32, project: &str) -> TabInfo {
    TabInfo {
        terminal: TerminalId(id),
        project: p(project),
        // A program's title, as a shell sets it: `user@host: ~/path`.
        title: format!("someone@mac: {FOLDER}"),
        kind: TabKind::Command,
        argv: Some(vec!["deploy".into(), "--token".into(), FOLDER.into()]),
        run: 1,
        state: TabState::Running,
        guest_title: format!("tab {id}"),
    }
}

/// A guest is shown the person's title, else the default, never the one the program set; the owner sees it.
#[test]
fn a_guest_never_sees_a_program_s_title() {
    use crate::ports::{Launch, TerminalRecord, tab_info};
    let record = |title: Option<&str>| TerminalRecord {
        id: TerminalId(1),
        project: p("p1"),
        launch: Launch::Shell,
        title: title.map(String::from),
        opened_by: crate::access::Identity::LocalShell,
    };
    let program = format!("someone@mac: {FOLDER}");
    let shown = |r: &TerminalRecord, who: &Grant| {
        let info = tab_info(r, Some(&program), (1, TabState::Running));
        TerminalChanged::view(who, &info).unwrap().title
    };
    let owner = Grant::Owner { trusted: true };
    assert_eq!(shown(&record(None), &owner), program);
    assert_eq!(shown(&record(None), &guest("p1", Scope::All)), "Shell");
    assert_eq!(shown(&record(Some("Build")), &guest("p1", Scope::All)), "Build", "the person's title is shared");
}

fn info(id: &str) -> ProjectInfo {
    ProjectInfo {
        id: p(id),
        name: id.into(),
        color: ProjectColor::Blue,
        open: true,
        folder: Some(format!("{FOLDER}/{id}")),
    }
}

fn full_snapshot() -> StateSnapshot {
    StateSnapshot {
        seq: 7,
        me: PrincipalKind::LocalShell,
        projects: vec![info("p1"), info("p2")],
        tabs: vec![tab(1, "p1"), tab(2, "p1"), tab(3, "p2")],
        settings: Some(Settings {
            theme: agentloft_protocol::Theme::Hearth,
            scheme: agentloft_protocol::Scheme::System,
            term_font: "x".into(),
            term_size: 13,
            cursor_blink: true,
            new_tab_menu: vec![agentloft_protocol::MenuEntry {
                id: "e".into(),
                label: "e".into(),
                launch: agentloft_protocol::Launch::Command { argv: vec![FOLDER.into()] },
                scope: MenuScope::Project(p("p1")),
            }],
            new_tab_default: "e".into(),
            switch_to_opened: true,
            close_on_exit: agentloft_protocol::CloseOnExit::Success,
        }),
        access: Some(AccessInfo::default()),
        recent: Some(vec![FOLDER.into()]),
    }
}

#[test]
fn tabs_changed_is_projected_to_scope() {
    let data = TabsChangedData { project: p("p1"), tabs: vec![tab(1, "p1"), tab(2, "p1")] };
    let seen = TabsChanged::view(&guest("p1", only(&[2])), &data).unwrap();
    assert_eq!(seen.tabs.iter().map(|t| t.terminal).collect::<Vec<_>>(), vec![TerminalId(2)]);
    assert!(seen.tabs.iter().all(|t| t.argv.is_none()), "a guest never sees a command line");
    let all = TabsChanged::view(&guest("p1", Scope::All), &data).unwrap();
    assert_eq!(all.tabs.len(), 2);
    assert_eq!(TabsChanged::view(&guest("p2", Scope::All), &data), None, "another project's list");
    assert_eq!(TabsChanged::view(&Grant::Owner { trusted: false }, &data), Some(data.clone()));
    assert_eq!(TabsChanged::view(&Grant::Agent { terminal: TerminalId(1), project: p("p1") }, &data), None);
    assert_eq!(TerminalChanged::view(&guest("p1", only(&[2])), &tab(1, "p1")), None, "outside the scope");
    assert_eq!(TerminalChanged::view(&guest("p1", only(&[1])), &tab(1, "p1")).unwrap().argv, None);
}

fn any_snapshot() -> impl Strategy<Value = StateSnapshot> {
    let projects = proptest::sample::subsequence(vec!["p1", "p2", "p3"], 0..=3);
    let tabs = proptest::collection::vec((1u32..8, prop_oneof![Just("p1"), Just("p2"), Just("p3")]), 0..8);
    (projects, tabs, any::<u32>(), any::<bool>()).prop_map(|(projects, tabs, seq, open)| {
        let mut full = full_snapshot();
        full.seq = seq;
        full.projects = projects.into_iter().map(|id| ProjectInfo { open, ..info(id) }).collect();
        full.tabs = tabs.into_iter().map(|(id, project)| tab(id, project)).collect();
        full
    })
}

fn any_guest() -> impl Strategy<Value = Grant> {
    any_grant().prop_filter("a guest", |g| matches!(g, Grant::Guest { .. }))
}

proptest! {
    /// Over random snapshots and guests: one project at most (its own), no folder, only the tabs of its project in
    /// its scope, no argv, and no settings, access or recent folders.
    #[test]
    fn a_guest_snapshot_has_one_project_no_folder_no_argv_no_settings_no_access(
        full in any_snapshot(),
        who in any_guest(),
    ) {
        let Grant::Guest { project, scope } = &who else { unreachable!() };
        let seen = view_snapshot(&who, &full);
        prop_assert!(seen.projects.len() <= 1);
        prop_assert!(seen.projects.iter().all(|p| &p.id == project && p.folder.is_none()));
        prop_assert_eq!(seen.projects.len(), full.projects.iter().filter(|p| &p.id == project).count());
        let expected: Vec<TerminalId> =
            full.tabs.iter().filter(|t| &t.project == project && scope.contains(t.terminal)).map(|t| t.terminal).collect();
        prop_assert_eq!(seen.tabs.iter().map(|t| t.terminal).collect::<Vec<_>>(), expected);
        prop_assert!(seen.tabs.iter().all(|t| t.argv.is_none()));
        prop_assert!(seen.settings.is_none() && seen.access.is_none() && seen.recent.is_none());
        prop_assert_eq!(seen.seq, full.seq, "the seq is the connection's, whoever asks");
        prop_assert!(!serde_json::to_string(&seen).unwrap().contains(FOLDER));
    }
}

#[test]
fn an_agent_snapshot_is_empty_and_an_owner_s_is_whole() {
    let agent = view_snapshot(&Grant::Agent { terminal: TerminalId(1), project: p("p1") }, &full_snapshot());
    assert!(agent.projects.is_empty() && agent.tabs.is_empty() && agent.settings.is_none() && agent.recent.is_none());
    assert_eq!(view_snapshot(&Grant::Owner { trusted: false }, &full_snapshot()), full_snapshot());
}

/// Whatever a guest or an agent is shown, serialised, never contains a host folder or a command line.
#[test]
fn no_projection_leaks_a_folder_string() {
    let grants = [guest("p1", Scope::All), guest("p1", only(&[1])), guest("p2", Scope::All)]
        .into_iter()
        .chain([Grant::Agent { terminal: TerminalId(1), project: p("p1") }]);
    for who in grants {
        let mut shown = vec![serde_json::to_string(&view_snapshot(&who, &full_snapshot())).unwrap()];
        let tabs = TabsChangedData { project: p("p1"), tabs: vec![tab(1, "p1"), tab(2, "p1")] };
        shown.extend(TabsChanged::view(&who, &tabs).map(|d| serde_json::to_string(&d).unwrap()));
        shown.extend(TerminalChanged::view(&who, &tab(1, "p1")).map(|d| serde_json::to_string(&d).unwrap()));
        shown.extend(ProjectChanged::view(&who, &info("p1")).map(|d| serde_json::to_string(&d).unwrap()));
        shown.extend(ProjectChanged::view(&who, &info("p2")).map(|d| serde_json::to_string(&d).unwrap()));
        shown.extend(
            SettingsChanged::view(&who, &full_snapshot().settings.unwrap()).map(|d| serde_json::to_string(&d).unwrap()),
        );
        shown.extend(AccessChanged::view(&who, &AccessInfo::default()).map(|d| serde_json::to_string(&d).unwrap()));
        for text in shown {
            assert!(!text.contains(FOLDER), "{who:?} was shown {text}");
        }
    }
}

#[test]
fn size_and_exit_go_to_whoever_watches() {
    let data = TerminalSizeData { terminal: TerminalId(1), cols: 80, rows: 24, owner: None };
    assert_eq!(TerminalSize::view(&guest("p1", Scope::All), &data), Some(data.clone()));
}

#[test]
fn the_welcome_kind_reads_trust_from_the_grant() {
    let me = Identity::Owner { device: DeviceId("d1".into()) };
    assert_eq!(
        principal_kind(&me, &Grant::Owner { trusted: false }),
        PrincipalKind::Owner { device: DeviceId("d1".into()), trusted: false }
    );
}
