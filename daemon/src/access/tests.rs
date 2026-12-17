use agentloft_protocol::Layout;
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
    Resolved::Terminal { id: TerminalId(id), project: p(project), opener: Identity::LocalShell, place: Place::Main }
}

/// A terminal somewhere else than the main area, or opened by someone else than the local shell.
fn placed(id: u32, project: &str, place: Place, opener: Identity) -> Resolved {
    Resolved::Terminal { id: TerminalId(id), project: p(project), opener, place }
}

fn agent(terminal: u32, project: &str) -> Grant {
    Grant::Agent { terminal: TerminalId(terminal), project: p(project) }
}

fn by_agent(terminal: u32) -> Identity {
    Identity::Agent { terminal: TerminalId(terminal) }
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
        agent(1, "p1"),
        agent(2, "p1"),
        agent(1, "p2"),
    ]
}

fn every_target() -> Vec<Resolved> {
    vec![
        Resolved::None,
        project("p1"),
        project("p2"),
        terminal(1, "p1"),
        terminal(2, "p1"),
        terminal(3, "p2"),
        placed(1, "p1", Place::Panel, Identity::LocalShell),
        placed(1, "p1", Place::Overlay, Identity::LocalShell),
        placed(1, "p1", Place::Nowhere, Identity::LocalShell),
        placed(2, "p1", Place::Overlay, by_agent(1)),
        placed(2, "p1", Place::Overlay, by_agent(2)),
        placed(3, "p2", Place::Overlay, by_agent(1)),
        placed(4, "p1", Place::Main, Identity::Owner { device: DeviceId::local() }),
    ]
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
    let (id, place, opener) = match target {
        Resolved::Terminal { id, place, opener, .. } => (Some(*id), Some(*place), Some(opener)),
        Resolved::None | Resolved::Project(_) => (None, None, None),
    };
    // Which targets each capability takes at all.
    let takes = match cap {
        Capability::Connected => vec![On::Nothing, On::Project, On::Terminal],
        Capability::ProjectRead | Capability::ProjectEdit | Capability::AccessInvite => vec![On::Project],
        Capability::ProjectManage => vec![On::Nothing, On::Project],
        Capability::TerminalManage => vec![On::Project, On::Terminal],
        Capability::TerminalRead | Capability::TerminalWrite | Capability::FrameEdit => vec![On::Terminal],
        Capability::LayoutEdit | Capability::OverlayOpen => vec![On::Project],
        Capability::SettingsRead
        | Capability::SettingsEdit
        | Capability::AccessRead
        | Capability::AccessNarrow
        | Capability::AccessWiden
        | Capability::DaemonStop => vec![On::Nothing],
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
                target_project == Some(project) && id.is_some_and(|id| scope.contains(id)) && place == Some(Place::Main)
            }
            _ => false,
        },
        Grant::Agent { terminal, project } => match cap {
            Capability::Connected => true,
            Capability::OverlayOpen => target_project == Some(project),
            Capability::FrameEdit => {
                target_project == Some(project)
                    && (id == Some(*terminal) || opener == Some(&Identity::Agent { terminal: *terminal }))
            }
            _ => false,
        },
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
    let place = prop_oneof![Just(Place::Main), Just(Place::Panel), Just(Place::Overlay), Just(Place::Nowhere)];
    let opener = prop_oneof![
        Just(Identity::LocalShell),
        Just(Identity::Owner { device: DeviceId::local() }),
        (1u32..6).prop_map(by_agent),
    ];
    prop_oneof![
        Just(Resolved::None),
        prop_oneof![Just("p1"), Just("p2"), Just("p3")].prop_map(project),
        (1u32..6, prop_oneof![Just("p1"), Just("p2")], place, opener)
            .prop_map(|(t, proj, place, opener)| placed(t, proj, place, opener)),
    ]
}

proptest! {
    /// `allows` agrees with the table above for every grant, capability and target.
    #[test]
    fn grant_matrix_property(who in any_grant(), cap in proptest::sample::select(Capability::ALL.to_vec()), target in any_target()) {
        prop_assert_eq!(allows(&who, cap, &target), oracle(&who, cap, &target), "{:?} {:?} on {:?}", who, cap, target);
    }
}

/// Every listed grant × every capability × every listed target (places and openers included) against the oracle.
#[test]
fn the_grant_matrix() {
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

/// The layout, overlays, frames and the stop are every owner device's. A guest is refused all four on every target,
/// its own project and terminals included; an agent never edits the layout or stops the daemon.
#[test]
fn the_new_capabilities_are_the_owners_and_never_a_guest_s() {
    let new = [Capability::LayoutEdit, Capability::OverlayOpen, Capability::FrameEdit, Capability::DaemonStop];
    let on = |cap: Capability| match cap {
        Capability::LayoutEdit | Capability::OverlayOpen => project("p1"),
        Capability::FrameEdit => terminal(1, "p1"),
        _ => Resolved::None,
    };
    for cap in new {
        for who in [Grant::Owner { trusted: true }, Grant::Owner { trusted: false }, Grant::LocalShell] {
            assert!(allows(&who, cap, &on(cap)), "{who:?} {cap:?}");
        }
        for target in every_target() {
            assert!(!allows(&guest("p1", Scope::All), cap, &target), "a guest {cap:?} on {target:?}");
        }
    }
    for target in every_target() {
        for cap in [Capability::LayoutEdit, Capability::DaemonStop] {
            assert!(!allows(&agent(1, "p1"), cap, &target), "an agent {cap:?} on {target:?}");
        }
    }
}

/// An agent opens overlays only in its own project, and edits only its own frame or one of a terminal it opened
/// there; nothing else, whoever else opened it, and never the same id in another project.
#[test]
fn an_agent_reaches_only_its_own() {
    let who = agent(1, "p1");
    let yes = [
        (Capability::Connected, Resolved::None),
        (Capability::OverlayOpen, project("p1")),
        (Capability::FrameEdit, terminal(1, "p1")),
        (Capability::FrameEdit, placed(1, "p1", Place::Panel, Identity::LocalShell)),
        (Capability::FrameEdit, placed(2, "p1", Place::Overlay, by_agent(1))),
    ];
    for (cap, target) in &yes {
        assert!(allows(&who, *cap, target), "{cap:?} on {target:?}");
    }
    let no = [
        (Capability::OverlayOpen, project("p2")),
        (Capability::OverlayOpen, Resolved::None),
        (Capability::FrameEdit, terminal(2, "p1")),
        (Capability::FrameEdit, placed(2, "p1", Place::Overlay, by_agent(2))),
        (Capability::FrameEdit, placed(3, "p2", Place::Overlay, by_agent(1))),
        (Capability::FrameEdit, terminal(1, "p2")),
        (Capability::TerminalRead, terminal(1, "p1")),
        (Capability::TerminalWrite, terminal(1, "p1")),
        (Capability::LayoutEdit, project("p1")),
        (Capability::ProjectRead, project("p1")),
    ];
    for (cap, target) in &no {
        assert!(!allows(&who, *cap, target), "{cap:?} on {target:?}");
    }
}

/// A guest watches a terminal of its scope only while it is in the main area: a panel, the stack or nowhere is
/// refused, scope `all` included.
#[test]
fn a_guest_watches_only_the_main_area() {
    for scope in [Scope::All, only(&[1])] {
        let who = guest("p1", scope);
        assert!(allows(&who, Capability::TerminalRead, &terminal(1, "p1")));
        for place in [Place::Panel, Place::Overlay, Place::Nowhere] {
            let target = placed(1, "p1", place, Identity::LocalShell);
            assert!(!allows(&who, Capability::TerminalRead, &target), "{place:?}");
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
        frame: Some(agentloft_protocol::Frame {
            title: Some(format!("{FOLDER} build")),
            buttons: Vec::new(),
            by: agentloft_protocol::FrameBy::Shell,
        }),
        agent: None,
        guest_title: format!("tab {id}"),
    }
}

fn layout(project: &str, ids: &[u32]) -> ProjectLayout {
    let ids: Vec<TerminalId> = ids.iter().copied().map(TerminalId).collect();
    ProjectLayout { project: p(project), rev: 5, layout: crate::layout::flat(&ids), repaired: Vec::new() }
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
        agent: None,
        frame: None,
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
        layouts: vec![layout("p1", &[1, 2]), layout("p2", &[3])],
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
                place: agentloft_protocol::EntryPlace::Tab,
                size: None,
                shortcut: None,
            }],
            new_tab_default: "e".into(),
            switch_to_opened: true,
            close_on_exit: agentloft_protocol::CloseOnExit::Success,
            overlay_size: 90,
            key_preset: agentloft_protocol::KeyPreset {
                mac: agentloft_protocol::Preset::Cmd,
                other: agentloft_protocol::Preset::Ctrl,
            },
            when_app_quits: agentloft_protocol::WhenAppQuits::Keep,
        }),
        access: Some(AccessInfo::default()),
        recent: Some(vec![FOLDER.into()]),
    }
}

fn changed(ids: &[u32]) -> LayoutChangedData {
    let l = layout("p1", ids);
    LayoutChangedData {
        project: l.project,
        rev: l.rev,
        layout: l.layout,
        tabs: ids.iter().map(|&i| tab(i, "p1")).collect(),
    }
}

#[test]
fn layout_changed_is_projected_to_scope() {
    let data = changed(&[1, 2]);
    let seen = LayoutChanged::view(&guest("p1", only(&[2])), &data).unwrap();
    assert_eq!(seen.tabs.iter().map(|t| t.terminal).collect::<Vec<_>>(), vec![TerminalId(2)]);
    assert_eq!(seen.layout, crate::layout::flat(&[TerminalId(2)]), "only the terminals it may see");
    assert_eq!(seen.rev, 0, "a guest is never told the revision");
    assert!(seen.tabs.iter().all(|t| t.argv.is_none() && t.frame.is_none()), "no command line, no frame");
    let all = LayoutChanged::view(&guest("p1", Scope::All), &data).unwrap();
    assert_eq!(all.tabs.len(), 2);
    assert_eq!(LayoutChanged::view(&guest("p2", Scope::All), &data), None, "another project's list");
    assert_eq!(LayoutChanged::view(&Grant::Owner { trusted: false }, &data), Some(data.clone()));
    assert_eq!(LayoutChanged::view(&Grant::Agent { terminal: TerminalId(1), project: p("p1") }, &data), None);
    assert_eq!(TerminalChanged::view(&guest("p1", only(&[2])), &tab(1, "p1")), None, "outside the scope");
    // A docked terminal and an overlay are not in a guest's tabs, whatever its scope.
    let mut placed = changed(&[1]);
    placed.layout.bottom = vec![agentloft_protocol::Docked { terminal: TerminalId(2), entry: None }];
    placed.layout.overlays = vec![agentloft_protocol::Overlay {
        terminal: TerminalId(3),
        entry: None,
        size: None,
        opener: agentloft_protocol::Opener::Shell,
    }];
    placed.tabs = vec![tab(1, "p1"), tab(2, "p1"), tab(3, "p1")];
    let seen = LayoutChanged::view(&guest("p1", Scope::All), &placed).unwrap();
    assert_eq!(seen.tabs.iter().map(|t| t.terminal).collect::<Vec<_>>(), vec![TerminalId(1)], "only the main area's");
    assert_eq!(TerminalChanged::view(&guest("p1", only(&[1])), &tab(1, "p1")).unwrap().argv, None);
}

/// Snapshots whose layouts hold docked and overlay terminals as well as tabs and splits, with a tab for every
/// terminal in them, and some tabs no layout places.
fn any_snapshot() -> impl Strategy<Value = StateSnapshot> {
    let projects = proptest::sample::subsequence(vec!["p1", "p2", "p3"], 0..=3);
    let layouts = proptest::collection::vec(any_full_layout(), 3);
    let stray = proptest::collection::vec((20u32..40, prop_oneof![Just("p1"), Just("p2"), Just("p3")]), 0..4);
    (projects, layouts, stray, any::<u32>(), any::<bool>()).prop_map(|(projects, layouts, stray, seq, open)| {
        let mut full = full_snapshot();
        full.seq = seq;
        full.projects = projects.into_iter().map(|id| ProjectInfo { open, ..info(id) }).collect();
        full.layouts = full
            .projects
            .iter()
            .zip(layouts)
            .map(|(pr, layout)| ProjectLayout { project: pr.id.clone(), rev: 5, layout, repaired: Vec::new() })
            .collect();
        full.tabs = full
            .layouts
            .iter()
            .flat_map(|l| crate::layout::terminals(&l.layout).into_iter().map(|t| tab(t.0, &l.project.0)))
            .chain(stray.into_iter().map(|(id, project)| tab(id, project)))
            .collect();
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
        // Its tabs are those of its project's main area: no layout for its project, no tabs.
        let shown: std::collections::BTreeSet<TerminalId> = full
            .layouts
            .iter()
            .filter(|l| &l.project == project)
            .flat_map(|l| crate::layout::terminals(&Layout { main: l.layout.main.clone(), ..Layout::default() }))
            .collect();
        let expected: Vec<TerminalId> = full
            .tabs
            .iter()
            .filter(|t| &t.project == project && scope.contains(t.terminal) && shown.contains(&t.terminal))
            .map(|t| t.terminal)
            .collect();
        prop_assert_eq!(seen.tabs.iter().map(|t| t.terminal).collect::<Vec<_>>(), expected);
        prop_assert!(seen.tabs.iter().all(|t| t.argv.is_none() && t.frame.is_none()));
        prop_assert!(seen.layouts.iter().all(|l| &l.project == project && l.rev == 0 && l.repaired.is_empty()));
        prop_assert_eq!(seen.layouts.len(), seen.projects.len());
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
        shown.extend(LayoutChanged::view(&who, &changed(&[1, 2])).map(|d| serde_json::to_string(&d).unwrap()));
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

/// No frame reaches a guest: not in a tab of the snapshot, a `layout.changed` or a `terminal.changed`.
#[test]
fn a_guest_tab_has_no_frame() {
    for who in [guest("p1", Scope::All), guest("p1", only(&[1, 2]))] {
        let snapshot = view_snapshot(&who, &full_snapshot());
        assert!(!snapshot.tabs.is_empty() && snapshot.tabs.iter().all(|t| t.frame.is_none()), "{who:?}");
        let changed = LayoutChanged::view(&who, &changed(&[1, 2])).unwrap();
        assert!(changed.tabs.iter().all(|t| t.frame.is_none()));
        assert_eq!(TerminalChanged::view(&who, &tab(1, "p1")).unwrap().frame, None);
    }
    assert!(TerminalChanged::view(&Grant::LocalShell, &tab(1, "p1")).unwrap().frame.is_some(), "the owner's");
    // A frame's press or end is not a guest's to see either, whatever the grant rule answered before it.
    let pressed = agentloft_protocol::FrameEventData {
        terminal: TerminalId(1),
        what: agentloft_protocol::FrameWhat::Pressed { button: "b".into() },
    };
    assert_eq!(FrameEvent::view(&guest("p1", Scope::All), &pressed), None);
}

/// A layout with every kind of thing in it: tabs, splits (some named, nested), groups holding panes and splits, docked
/// terminals with entries, overlays with entries, sizes and openers. Every terminal once; ids from 1.
fn any_full_layout() -> impl Strategy<Value = Layout> {
    use agentloft_protocol::{Axis, Docked, EntryId, Group, Item, NodeId, Opener, Overlay, Split, Top};
    let shape = (0u8..4, 1usize..4, any::<bool>());
    let panels = (0usize..3, 0usize..3, 0usize..3);
    (proptest::collection::vec(shape, 0..6), panels, 0usize..3).prop_map(|(tops, (left, right, bottom), over)| {
        let mut next = 0u32;
        let mut take = || {
            next += 1;
            TerminalId(next)
        };
        let mut nodes = 0u32;
        let mut node = || {
            nodes += 1;
            NodeId(format!("n{nodes}"))
        };
        let pane = |t: TerminalId| Item::Pane { terminal: t };
        let mut main = Vec::new();
        for (kind, n, named) in tops {
            let name = |id: &NodeId| named.then(|| format!("NAME-{}", id.0));
            match kind {
                0 => main.push(Top::Pane { terminal: take() }),
                1 => {
                    let id = node();
                    let inner_id = node();
                    let inner = Split {
                        name: name(&inner_id),
                        id: inner_id,
                        axis: Axis::Column,
                        children: vec![pane(take()), pane(take())],
                    };
                    let mut children: Vec<Item> = (0..n).map(|_| pane(take())).collect();
                    children.push(Item::Split(inner));
                    main.push(Top::Split(Split { name: name(&id), id, axis: Axis::Row, children }));
                }
                _ => {
                    let id = node();
                    let split_id = node();
                    let split = Split {
                        name: name(&split_id),
                        id: split_id,
                        axis: Axis::Row,
                        children: vec![pane(take()), pane(take())],
                    };
                    let mut members: Vec<Item> = (0..n).map(|_| pane(take())).collect();
                    members.push(Item::Split(split));
                    main.push(Top::Group(Group { name: name(&id), id, members }));
                }
            }
        }
        let entry = Some(EntryId("ENTRY-x".into()));
        let mut docked = |count: usize| -> Vec<Docked> {
            (0..count).map(|_| Docked { terminal: take(), entry: entry.clone() }).collect()
        };
        let (left, right, bottom) = (docked(left), docked(right), docked(bottom));
        let overlays = (0..over)
            .map(|_| Overlay {
                terminal: take(),
                entry: entry.clone(),
                size: Some(77),
                opener: Opener::Agent { terminal: TerminalId(1) },
            })
            .collect();
        Layout { main, left, right, bottom, overlays }
    })
}

fn any_scope() -> impl Strategy<Value = Scope> {
    prop_oneof![
        Just(Scope::All),
        proptest::collection::btree_set(1u32..30, 0..12)
            .prop_map(|s| Scope::Only(s.into_iter().map(TerminalId).collect())),
    ]
}

/// The names of the nodes under `top`, with whether every terminal under each is in `scope`.
fn names(full: &Layout, scope: &Scope) -> Vec<(String, bool)> {
    use agentloft_protocol::{Item, Top};
    fn item(i: &Item, scope: &Scope, out: &mut Vec<(String, bool)>) -> bool {
        match i {
            Item::Pane { terminal } => scope.contains(*terminal),
            Item::Split(s) => node(s.name.as_ref(), &s.children, scope, out),
        }
    }
    fn node(name: Option<&String>, members: &[Item], scope: &Scope, out: &mut Vec<(String, bool)>) -> bool {
        let whole = members.iter().fold(true, |all, m| item(m, scope, out) & all);
        out.extend(name.map(|n| (n.clone(), whole)));
        whole
    }
    let mut out = Vec::new();
    for t in &full.main {
        match t {
            Top::Pane { .. } => {}
            Top::Split(s) => {
                node(s.name.as_ref(), &s.children, scope, &mut out);
            }
            Top::Group(g) => {
                node(g.name.as_ref(), &g.members, scope, &mut out);
            }
        }
    }
    out
}

proptest! {
    /// Over any layout and scope: the guest's layout holds only main-area terminals of its scope (all of them), no
    /// panel, overlay, entry, size or opener, no node name unless it was invited to all tabs, rev 0 and nothing
    /// repaired.
    /// Searched as the JSON text the guest would read.
    #[test]
    fn a_guest_layout_gives_nothing_away(full in any_full_layout(), scope in any_scope(), rev in any::<u32>()) {
        let project = ProjectLayout { project: p("p1"), rev, layout: full.clone(), repaired: vec![TerminalId(1)] };
        let seen = guest_layout(&project, &scope);
        prop_assert_eq!(seen.rev, 0);
        prop_assert!(seen.repaired.is_empty());
        prop_assert!(seen.layout.left.is_empty() && seen.layout.right.is_empty() && seen.layout.bottom.is_empty());
        prop_assert!(seen.layout.overlays.is_empty());
        let main_of_full: Vec<TerminalId> = crate::layout::terminals(&Layout { main: full.main.clone(), ..Layout::default() });
        let expected: Vec<TerminalId> = main_of_full.into_iter().filter(|t| scope.contains(*t)).collect();
        prop_assert_eq!(crate::layout::terminals(&seen.layout), expected);
        prop_assert_eq!(&seen.layout, &crate::layout::normalize(seen.layout.clone()));
        let text = serde_json::to_string(&seen).unwrap();
        for word in ["ENTRY-x", "\"entry\"", "\"size\"", "\"opener\"", "\"repaired\":[1"] {
            prop_assert!(!text.contains(word), "{} in {}", word, text);
        }
        // A guest invited to some tabs sees no name at all: a name that comes and goes would tell when a hidden tab
        // joined its group.
        if matches!(scope, Scope::Only(_)) {
            prop_assert!(!text.contains("NAME-"), "a name for a guest of some tabs in {}", text);
        }
        for (name, whole) in names(&full, &scope) {
            if !whole {
                prop_assert!(!text.contains(&format!("\"{name}\"")), "{} of a partly hidden node in {}", name, text);
            }
        }
    }
}
