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
    placed(id, project, Place::Main, Identity::LocalShell)
}

/// A terminal somewhere else than the main area, or opened by someone else than the local shell.
fn placed(id: u32, project: &str, place: Place, opener: Identity) -> Resolved {
    Resolved::Terminal { id: TerminalId(id), project: p(project), opener, place, private: false }
}

/// The person's program for a file, in a terminal in the main area.
fn file_terminal(id: u32, project: &str) -> Resolved {
    let opener = Identity::LocalShell;
    Resolved::Terminal { id: TerminalId(id), project: p(project), opener, place: Place::Main, private: true }
}

/// An agent the owner started: it may reach out of its terminal.
fn agent(terminal: u32, project: &str) -> Grant {
    Grant::Agent { terminal: TerminalId(terminal), project: p(project), isolated: false, origin: AgentOrigin::Owner }
}

/// An agent with this origin, isolated or not.
fn agent_from(terminal: u32, project: &str, isolated: bool, origin: AgentOrigin) -> Grant {
    Grant::Agent { terminal: TerminalId(terminal), project: p(project), isolated, origin }
}

fn a_guest_origin() -> AgentOrigin {
    AgentOrigin::Guest { guest: GuestId("g1".into()), access: GuestAccess::Read }
}

fn by_agent(terminal: u32) -> Identity {
    Identity::Agent { terminal: TerminalId(terminal) }
}

fn guest(project: &str, scope: Scope) -> Grant {
    Grant::Guest { project: p(project), scope, plugins: BTreeSet::new(), views: BTreeSet::new() }
}

fn pid(id: &str) -> PluginId {
    PluginId(id.into())
}

/// A guest who may see plugin `a`'s views.
fn guest_seeing_a(project: &str, scope: Scope) -> Grant {
    Grant::Guest { project: p(project), scope, plugins: BTreeSet::from([pid("a")]), views: BTreeSet::new() }
}

/// Every right a manifest can ask for today.
fn all_rights() -> Rights {
    Rights {
        protocol: BTreeSet::from([
            ProtocolRight::Notify,
            ProtocolRight::TerminalsOpen,
            ProtocolRight::TerminalsRead,
            ProtocolRight::FilesOutside,
            ProtocolRight::FilesOpen,
            ProtocolRight::LinksOpen,
            ProtocolRight::TransfersOffer,
            ProtocolRight::AgentsRead,
            ProtocolRight::AgentsOpen,
            ProtocolRight::AgentsSend,
            ProtocolRight::Rooms,
        ]),
        run: true,
        files_read: true,
        files_write: true,
        net_public: true,
        net_server: true,
        oauth: true,
    }
}

fn plugin(id: &str, home: Option<&str>, on: &[&str], rights: Rights, via: Via, cause: Cause) -> Grant {
    Grant::Plugin(PluginGrant {
        id: pid(id),
        home: home.map(p),
        on: on.iter().map(|o| p(o)).collect(),
        rights,
        via,
        cause,
    })
}

/// Plugin `a`'s backend, app-scoped, on in p1, with every right, doing its own work.
fn app_a() -> Grant {
    plugin("a", None, &["p1"], all_rights(), Via::Link, Cause::Own)
}

fn view(placement: u32, plugin: &str, project: Option<&str>, place: Place) -> Resolved {
    Resolved::View { placement: PlacementId(placement), plugin: pid(plugin), project: project.map(p), place }
}

fn page(id: u32, project: &str, opener: Identity) -> Resolved {
    Resolved::Page { page: agentloft_protocol::PageId(id), project: p(project), opener }
}

fn file(id: u32, project: &str) -> Resolved {
    Resolved::File { file: agentloft_protocol::FileId(id), project: p(project) }
}

fn by_plugin(id: &str) -> Identity {
    Identity::Plugin { id: pid(id), project: None }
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
        agent_from(1, "p1", false, AgentOrigin::Plugin(pid("a"))),
        agent_from(1, "p1", false, AgentOrigin::Agent(TerminalId(2))),
        agent_from(1, "p1", true, AgentOrigin::Owner),
        agent_from(1, "p1", true, a_guest_origin()),
        agent_from(1, "p1", false, a_guest_origin()),
        agent_from(1, "p1", true, AgentOrigin::Unknown),
        agent_from(2, "p1", false, AgentOrigin::Unknown),
        guest_seeing_a("p1", Scope::All),
        guest_seeing_a("p1", only(&[1])),
        app_a(),
        plugin("a", None, &["p1", "p2"], Rights::default(), Via::Link, Cause::Own),
        plugin("a", Some("p1"), &["p1"], all_rights(), Via::Link, Cause::Owner),
        plugin("a", Some("p1"), &["p2"], all_rights(), Via::Link, Cause::Own),
        plugin("a", None, &["p1"], all_rights(), Via::Link, Cause::Guest),
        plugin("a", Some("p1"), &["p1"], all_rights(), Via::Child, Cause::Own),
        plugin("b", None, &["p2"], all_rights(), Via::Link, Cause::Agent),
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
        placed(5, "p1", Place::Main, by_plugin("a")),
        placed(6, "p2", Place::Main, by_plugin("a")),
        placed(7, "p1", Place::Main, by_plugin("b")),
        file_terminal(1, "p1"),
        file_terminal(3, "p2"),
        Resolved::Plugin(pid("a")),
        Resolved::Plugin(pid("b")),
        view(1, "a", Some("p1"), Place::Main),
        view(2, "a", Some("p1"), Place::Panel),
        view(3, "a", Some("p2"), Place::Main),
        view(4, "b", Some("p1"), Place::Main),
        view(5, "a", None, Place::Nowhere),
        page(1, "p1", Identity::LocalShell),
        room(1, "p1", "a"),
        room(2, "p2", "a"),
        room(3, "p1", "b"),
        page(2, "p1", by_agent(1)),
        page(3, "p2", by_agent(1)),
        file(1, "p1"),
        file(2, "p2"),
    ]
}

/// The capabilities only a plugin's backend holds.
const PLUGIN_ONLY: [Capability; 19] = [
    Capability::PluginSelf,
    Capability::ProcessSpawn,
    Capability::FilesRead,
    Capability::FilesWrite,
    Capability::FilesOutside,
    Capability::HostFilesOpen,
    Capability::NetPublic,
    Capability::NetServer,
    Capability::OAuthSignIn,
    Capability::Notify,
    Capability::TransfersOffer,
    Capability::LinksOpen,
    Capability::HostTerminalsOpen,
    Capability::HostTerminalsRead,
    Capability::HostTerminalsReveal,
    Capability::HostAgentsRead,
    Capability::HostAgentsOpen,
    Capability::HostAgentsSend,
    Capability::HostRooms,
];

/// The capabilities only an agent holds.
const AGENT_ONLY: [Capability; 2] = [Capability::AgentHook, Capability::RoomUse];

/// The capabilities a plugin acting for a guest loses.
const NOT_FOR_A_GUEST: [Capability; 12] = [
    Capability::NetServer,
    Capability::ProcessSpawn,
    Capability::FilesWrite,
    Capability::HostFilesOpen,
    Capability::OAuthSignIn,
    Capability::TransfersOffer,
    Capability::LinksOpen,
    Capability::HostTerminalsOpen,
    Capability::HostTerminalsReveal,
    Capability::HostAgentsOpen,
    Capability::HostAgentsSend,
    Capability::HostRooms,
];

/// The grant rule written a second way, as a table of who holds what, for the property test to compare with.
fn oracle(who: &Grant, cap: Capability, target: &Resolved) -> bool {
    #[derive(PartialEq)]
    enum On {
        Nothing,
        Project,
        Terminal,
        Plugin,
        View,
        Page,
        Room,
        File,
    }
    let on = match target {
        Resolved::None => On::Nothing,
        Resolved::Project(_) => On::Project,
        Resolved::Terminal { .. } => On::Terminal,
        Resolved::Plugin(_) => On::Plugin,
        Resolved::View { .. } => On::View,
        Resolved::Page { .. } => On::Page,
        Resolved::Room { .. } => On::Room,
        Resolved::File { .. } => On::File,
    };
    let target_project = match target {
        Resolved::None | Resolved::Plugin(_) => None,
        Resolved::Project(p)
        | Resolved::Terminal { project: p, .. }
        | Resolved::Page { project: p, .. }
        | Resolved::Room { project: p, .. }
        | Resolved::File { project: p, .. } => Some(p),
        Resolved::View { project, .. } => project.as_ref(),
    };
    let (id, place, opener) = match target {
        Resolved::Terminal { id, place, opener, .. } => (Some(*id), Some(*place), Some(opener)),
        Resolved::View { place, .. } => (None, Some(*place), None),
        Resolved::Page { opener, .. } => (None, None, Some(opener)),
        Resolved::None | Resolved::Project(_) | Resolved::Plugin(_) | Resolved::Room { .. } | Resolved::File { .. } => {
            (None, None, None)
        }
    };
    // Which targets each capability takes at all.
    let takes = match cap {
        Capability::Connected => {
            vec![On::Nothing, On::Project, On::Terminal, On::Plugin, On::View, On::Page, On::Room, On::File]
        }
        Capability::BrowserOpen | Capability::FoldersAllow | Capability::FileOpen => vec![On::Project],
        Capability::FileUse => vec![On::Nothing, On::Project, On::File],
        Capability::BrowserEdit | Capability::BrowserUse => vec![On::Page],
        Capability::RoomRead => vec![On::Project, On::Room],
        Capability::RoomManage => vec![On::Room],
        Capability::HostRooms => vec![On::Nothing, On::Project, On::Room],
        Capability::RoomUse => vec![On::Nothing],
        Capability::ProjectRead | Capability::ProjectEdit | Capability::AccessInvite => vec![On::Project],
        Capability::ProjectManage => vec![On::Nothing, On::Project],
        Capability::TerminalManage => vec![On::Project, On::Terminal],
        Capability::TerminalRead | Capability::TerminalWrite | Capability::FrameEdit => vec![On::Terminal],
        Capability::OverlayOpen | Capability::ActionUse => vec![On::Project],
        Capability::LayoutEdit => vec![On::Project, On::View],
        Capability::SettingsRead
        | Capability::SettingsEdit
        | Capability::AccessRead
        | Capability::AccessNarrow
        | Capability::AccessWiden
        | Capability::DaemonStop
        | Capability::SecretsMove
        | Capability::FoldersRead
        | Capability::PluginLink
        | Capability::CommandRun
        | Capability::AgentsSend
        | Capability::AgentHook => vec![On::Nothing],
        Capability::AgentsInstall => vec![On::Nothing, On::Project],
        Capability::PluginRead | Capability::PluginInstall => vec![On::Nothing, On::Plugin],
        Capability::PluginManage => vec![On::Plugin, On::Project],
        Capability::ViewUse => vec![On::View, On::Project],
        Capability::PluginSelf => vec![On::Nothing, On::Project, On::Plugin, On::View],
        Capability::HostTerminalsOpen => vec![On::Nothing, On::Project, On::Terminal],
        Capability::HostTerminalsReveal => vec![On::Terminal],
        Capability::HostAgentsRead => vec![On::Nothing, On::Project, On::Terminal],
        Capability::ProcessSpawn
        | Capability::FilesRead
        | Capability::FilesWrite
        | Capability::FilesOutside
        | Capability::HostFilesOpen
        | Capability::NetPublic
        | Capability::NetServer
        | Capability::OAuthSignIn
        | Capability::Notify
        | Capability::TransfersOffer
        | Capability::LinksOpen
        | Capability::HostTerminalsRead
        | Capability::HostAgentsOpen
        | Capability::HostAgentsSend => vec![On::Nothing, On::Project],
    };
    if !takes.contains(&on) {
        return false;
    }
    let plugin_only = PLUGIN_ONLY.contains(&cap) || AGENT_ONLY.contains(&cap);
    match who {
        // A room is run from a window, and an installer started from one: an agent's program can be the local shell,
        // never a device.
        Grant::LocalShell => !plugin_only && cap != Capability::RoomManage && cap != Capability::AgentsInstall,
        Grant::Owner { trusted: true } => !plugin_only && cap != Capability::SecretsMove,
        Grant::Owner { trusted: false } => {
            !plugin_only
                && cap != Capability::AccessWiden
                && cap != Capability::PluginLink
                && cap != Capability::SecretsMove
        }
        Grant::Guest { project, scope, plugins, .. } => match cap {
            Capability::Connected => true,
            Capability::ProjectRead => target_project == Some(project),
            Capability::TerminalRead => {
                let a_file_s = matches!(target, Resolved::Terminal { private: true, .. });
                target_project == Some(project)
                    && id.is_some_and(|id| scope.contains(id))
                    && place == Some(Place::Main)
                    && !a_file_s
            }
            Capability::ViewUse => match target {
                Resolved::View { plugin, .. } => {
                    target_project == Some(project)
                        && place == Some(Place::Main)
                        && plugins.contains(plugin)
                        && *scope == Scope::All
                }
                _ => target_project == Some(project),
            },
            _ => false,
        },
        Grant::Agent { terminal, project, isolated, origin } => {
            // Only an agent the owner, a plugin or another agent started, and not isolated, reaches out of its
            // terminal; a guest's or an unknown origin fails closed.
            let unbound =
                !isolated && matches!(origin, AgentOrigin::Owner | AgentOrigin::Plugin(_) | AgentOrigin::Agent(_));
            match cap {
                Capability::Connected | Capability::AgentHook => true,
                // A guest's work runs commands as that guest; the command handler narrows it to the guest's closure.
                Capability::CommandRun => unbound || matches!(origin, AgentOrigin::Guest { .. }),
                Capability::RoomUse => unbound,
                Capability::OverlayOpen | Capability::BrowserOpen | Capability::FileOpen => {
                    unbound && target_project == Some(project)
                }
                Capability::BrowserEdit => {
                    unbound
                        && target_project == Some(project)
                        && opener == Some(&Identity::Agent { terminal: *terminal })
                }
                Capability::FrameEdit => {
                    unbound
                        && target_project == Some(project)
                        && (id == Some(*terminal) || opener == Some(&Identity::Agent { terminal: *terminal }))
                }
                _ => false,
            }
        }
        Grant::Plugin(g) => {
            let link = g.via == Via::Link;
            // Where it may reach: its home (no project means the home), else any project it is on.
            let reach = link
                && match (&g.home, target_project) {
                    (Some(home), None) => g.on.contains(home),
                    (Some(home), Some(at)) => home == at && g.on.contains(at),
                    (None, None) => true,
                    (None, Some(at)) => g.on.contains(at),
                };
            let guest = g.cause == Cause::Guest;
            let right = |r: ProtocolRight| g.rights.protocol.contains(&r);
            if guest && NOT_FOR_A_GUEST.contains(&cap) {
                return false;
            }
            match cap {
                Capability::Connected | Capability::CommandRun => true,
                Capability::PluginSelf => match target {
                    Resolved::Plugin(id) => link && id == &g.id,
                    Resolved::View { plugin, .. } => plugin == &g.id && reach,
                    _ => reach,
                },
                Capability::HostTerminalsOpen => match opener {
                    Some(opener) => {
                        matches!(opener, Identity::Plugin { id, .. } | Identity::PluginChild { id, .. } if id == &g.id)
                            && reach
                    }
                    None => right(ProtocolRight::TerminalsOpen) && reach,
                },
                Capability::HostTerminalsReveal => right(ProtocolRight::TerminalsRead) && reach,
                Capability::HostTerminalsRead => right(ProtocolRight::TerminalsRead) && reach,
                Capability::Notify => right(ProtocolRight::Notify) && reach,
                Capability::FilesOutside => right(ProtocolRight::FilesOutside) && reach,
                Capability::HostFilesOpen => right(ProtocolRight::FilesOpen) && reach,
                Capability::LinksOpen => right(ProtocolRight::LinksOpen) && reach,
                Capability::TransfersOffer => right(ProtocolRight::TransfersOffer) && reach,
                Capability::ProcessSpawn => g.rights.run && reach,
                Capability::FilesRead => g.rights.files_read && reach,
                Capability::FilesWrite => g.rights.files_write && reach,
                Capability::NetPublic => g.rights.net_public && reach,
                Capability::NetServer => g.rights.net_server && reach,
                Capability::OAuthSignIn => g.rights.oauth && reach,
                Capability::HostAgentsRead => right(ProtocolRight::AgentsRead) && reach,
                Capability::HostAgentsOpen => right(ProtocolRight::AgentsOpen) && reach,
                Capability::HostAgentsSend => right(ProtocolRight::AgentsSend) && reach,
                Capability::HostRooms => {
                    let own = !matches!(target, Resolved::Room { plugin, .. } if plugin != &g.id);
                    right(ProtocolRight::Rooms) && reach && own
                }
                _ => false,
            }
        }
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
        (1u32..6, prop_oneof![Just("p1"), Just("p2")], any::<bool>(), any_origin())
            .prop_map(|(t, proj, isolated, origin)| agent_from(t, proj, isolated, origin)),
        (prop_oneof![Just("p1"), Just("p2")], scope, any::<bool>()).prop_map(|(proj, scope, sees_a)| {
            if sees_a { guest_seeing_a(proj, scope) } else { guest(proj, scope) }
        }),
        any_plugin(),
    ]
}

fn any_origin() -> impl Strategy<Value = AgentOrigin> {
    prop_oneof![
        Just(AgentOrigin::Owner),
        Just(AgentOrigin::Plugin(pid("a"))),
        (1u32..6).prop_map(|t| AgentOrigin::Agent(TerminalId(t))),
        Just(a_guest_origin()),
        Just(AgentOrigin::Guest { guest: GuestId("g2".into()), access: GuestAccess::Write }),
        Just(AgentOrigin::Unknown),
    ]
}

fn any_rights() -> impl Strategy<Value = Rights> {
    let rights = proptest::sample::subsequence(
        vec![
            ProtocolRight::Notify,
            ProtocolRight::TerminalsOpen,
            ProtocolRight::TerminalsRead,
            ProtocolRight::FilesOutside,
            ProtocolRight::FilesOpen,
            ProtocolRight::LinksOpen,
            ProtocolRight::TransfersOffer,
            ProtocolRight::AgentsRead,
            ProtocolRight::AgentsOpen,
            ProtocolRight::AgentsSend,
            ProtocolRight::Rooms,
        ],
        0..=11,
    );
    (rights, any::<[bool; 6]>()).prop_map(
        |(protocol, [run, files_read, files_write, net_public, oauth, net_server])| Rights {
            protocol: protocol.into_iter().collect(),
            run,
            files_read,
            files_write,
            net_public,
            net_server,
            oauth,
        },
    )
}

fn any_plugin() -> impl Strategy<Value = Grant> {
    let id = prop_oneof![Just("a"), Just("b")];
    let home = prop_oneof![Just(None), Just(Some("p1")), Just(Some("p2"))];
    let on = proptest::sample::subsequence(vec!["p1", "p2", "p3"], 1..=3);
    let via = prop_oneof![Just(Via::Link), Just(Via::Child)];
    let cause = prop_oneof![
        Just(Cause::Own),
        Just(Cause::Owner),
        Just(Cause::Guest),
        Just(Cause::Agent),
        Just(Cause::Shell),
        Just(Cause::Plugin)
    ];
    (id, home, on, any_rights(), via, cause)
        .prop_map(|(id, home, on, rights, via, cause)| plugin(id, home, &on, rights, via, cause))
}

fn any_target() -> impl Strategy<Value = Resolved> {
    let place = prop_oneof![Just(Place::Main), Just(Place::Panel), Just(Place::Overlay), Just(Place::Nowhere)];
    let opener = prop_oneof![
        Just(Identity::LocalShell),
        Just(Identity::Owner { device: DeviceId::local() }),
        (1u32..6).prop_map(by_agent),
        prop_oneof![Just("a"), Just("b")].prop_map(by_plugin),
    ];
    let view_place = prop_oneof![Just(Place::Main), Just(Place::Panel), Just(Place::Overlay), Just(Place::Nowhere)];
    prop_oneof![
        Just(Resolved::None),
        prop_oneof![Just("p1"), Just("p2"), Just("p3")].prop_map(project),
        (1u32..6, prop_oneof![Just("p1"), Just("p2")], place, opener, any::<bool>()).prop_map(
            |(t, proj, place, opener, private)| Resolved::Terminal {
                id: TerminalId(t),
                project: p(proj),
                opener,
                place,
                private
            }
        ),
        prop_oneof![Just("a"), Just("b"), Just("c")].prop_map(|id| Resolved::Plugin(pid(id))),
        (
            1u32..6,
            prop_oneof![Just("a"), Just("b")],
            prop_oneof![Just(None), Just(Some("p1")), Just(Some("p2"))],
            view_place
        )
            .prop_map(|(n, plugin, proj, place)| view(n, plugin, proj, place)),
        (1u32..6, prop_oneof![Just("p1"), Just("p2")], prop_oneof![Just("a"), Just("b")])
            .prop_map(|(n, proj, plugin)| room(n, proj, plugin)),
        (1u32..6, prop_oneof![Just("p1"), Just("p2")]).prop_map(|(n, proj)| file(n, proj)),
    ]
}

fn room(id: u32, of: &str, by: &str) -> Resolved {
    Resolved::Room { room: agentloft_protocol::RoomId(id), project: p(of), plugin: pid(by) }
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

/// Listing the machine's folders is every owner's, as adding a project is; a guest, an agent and a plugin are refused
/// it on every target, whatever they were granted.
#[test]
fn only_an_owner_lists_folders() {
    for who in [Grant::Owner { trusted: true }, Grant::Owner { trusted: false }, Grant::LocalShell] {
        assert!(allows(&who, Capability::FoldersRead, &Resolved::None), "{who:?}");
    }
    // An agent, isolated or not, whoever started it: `aloft` from an agent's tab lists nothing.
    for who in
        [agent(1, "p1"), agent_from(1, "p1", true, AgentOrigin::Owner), agent_from(1, "p1", true, AgentOrigin::Unknown)]
    {
        assert!(!allows(&who, Capability::FoldersRead, &Resolved::None), "{who:?}");
    }
    for who in every_grant() {
        for target in every_target() {
            let owner = matches!(who, Grant::Owner { .. } | Grant::LocalShell) && matches!(target, Resolved::None);
            assert_eq!(allows(&who, Capability::FoldersRead, &target), owner, "{who:?} on {target:?}");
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

/// A file opened in a terminal program is watched by no guest, whatever its scope: not as a stream, and not in
/// `terminal.changed`. An ordinary terminal with the same number is.
#[test]
fn a_file_opened_in_a_terminal_program_is_never_a_guest_s() {
    for scope in [Scope::All, only(&[1])] {
        let who = guest("p1", scope);
        assert!(allows(&who, Capability::TerminalRead, &terminal(1, "p1")));
        assert!(!allows(&who, Capability::TerminalRead, &file_terminal(1, "p1")));
        assert!(TerminalChanged::view(&who, &tab(1, "p1")).is_some());
        assert_eq!(TerminalChanged::view(&who, &file_tab(1, "p1")), None);
    }
    assert!(allows(&Grant::Owner { trusted: false }, Capability::TerminalRead, &file_terminal(1, "p1")));
    assert!(shown_to_guests(&terminal(1, "p1")), "what a plugin is told of for a guest: the same");
    assert!(!shown_to_guests(&file_terminal(1, "p1")));
    assert!(!shown_to_guests(&placed(1, "p1", Place::Panel, Identity::LocalShell)));
}

/// An installer's tab, and an agent's whose run shows a sign-in, are the owner's alone, whatever a guest's scope: not the
/// screen, nor that there is one (ADR 0082).
#[test]
fn an_installer_and_a_sign_in_are_never_a_guest_s() {
    let agent = || agentloft_protocol::AgentId("claude".into());
    let private = [
        TabInfo { install: Some(agent()), ..tab(1, "p1") },
        TabInfo { sign_in: true, agent: Some(crate::agents::unclaimed(&agent())), ..tab(1, "p1") },
    ];
    for scope in [Scope::All, only(&[1])] {
        let who = guest("p1", scope);
        for tab in &private {
            assert!(tab.private());
            assert_eq!(TerminalChanged::view(&who, tab), None);
            let ProjectLayout { project, rev, layout, .. } = layout("p1", &[1]);
            let shown = LayoutChanged::view(&who, &LayoutChangedData { project, rev, layout, tabs: vec![tab.clone()] });
            let shown = shown.unwrap();
            assert!(shown.tabs.is_empty() && shown.layout.main.is_empty(), "{shown:?}");
        }
    }
}

/// An installer is started, and the question put off, by an owner's device alone: not by the local shell, which an agent's
/// own program can reach, nor by an agent, a guest or a plugin.
#[test]
fn only_an_owner_s_device_installs() {
    for target in [Resolved::None, project("p1")] {
        for trusted in [true, false] {
            assert!(allows(&Grant::Owner { trusted }, Capability::AgentsInstall, &target));
        }
        let agent = Grant::agent(TerminalId(1), p("p1"), false, &Identity::LocalShell);
        for who in [Grant::LocalShell, guest("p1", Scope::All), agent] {
            assert!(!allows(&who, Capability::AgentsInstall, &target), "{who:?}");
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
        file: None,
        install: None,
        sign_in: false,
        guest_title: format!("tab {id}"),
    }
}

/// A terminal with the person's program for a file.
fn file_tab(id: u32, project: &str) -> TabInfo {
    let file = agentloft_protocol::TabFile { path: format!("{FOLDER}/FILE-notes.md"), agent_opens: 1, typed_in: None };
    TabInfo { file: Some(file), guest_title: "FILE-notes.md".into(), ..tab(id, project) }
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
        cwd: None,
        file: None,
        install: None,
        sign_in: false,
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
        ask_before_close: Some(agentloft_protocol::AskBeforeClose::Never),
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
            ask_before_close: agentloft_protocol::AskBeforeClose::WhenRunning,
            close_button: agentloft_protocol::CloseButton::Left,
            overlay_size: 90,
            browser_place: agentloft_protocol::PagePlace::Panel,
            browser_home: String::new(),
            room_member_place: agentloft_protocol::RoomMemberPlace::Group,
            room_pause_after: Some(100),
            key_preset: agentloft_protocol::KeyPreset {
                mac: agentloft_protocol::Preset::Cmd,
                other: agentloft_protocol::Preset::Ctrl,
            },
            when_app_quits: agentloft_protocol::WhenAppQuits::Keep,
            plugin_index: "https://example.dev/index".into(),
            plugin_keys: Vec::new(),
            new_tab_dismissed: Vec::new(),
        }),
        access: Some(AccessInfo::default()),
        recent: Some(vec![FOLDER.into()]),
        plugins: Some(Vec::new()),
        views: vec![
            view_info(1, "a", Some("p1"), ViewHost::Tab),
            view_info(2, "a", Some("p1"), ViewHost::Zone),
            view_info(3, "b", Some("p1"), ViewHost::Tab),
            view_info(4, "a", Some("p2"), ViewHost::Tab),
            view_info(5, "a", None, ViewHost::Settings),
            view_info(6, "a", Some("p1"), ViewHost::File),
        ],
        pages: vec![page_info(1, "p1")],
        rooms: vec![room_info(1, "p1")],
        files: vec![file_info(1, "p1")],
        actions: Some(Vec::new()),
    }
}

/// A room of the guest's own project, titled with the owner's folder.
fn room_info(id: u32, project: &str) -> agentloft_protocol::RoomInfo {
    agentloft_protocol::RoomInfo {
        id: agentloft_protocol::RoomId(id),
        project: p(project),
        title: FOLDER.into(),
        plugin: pid("a"),
        paused: None,
        ended: false,
        members: Vec::new(),
        last: 1,
        docs: 0,
    }
}

/// A page of a file, whose address and state name the owner's folder.
fn page_info(id: u32, project: &str) -> agentloft_protocol::PageInfo {
    agentloft_protocol::PageInfo {
        id: agentloft_protocol::PageId(id),
        project: p(project),
        address: format!("{FOLDER}/a.html"),
        title: FOLDER.into(),
        state: agentloft_protocol::PageState::AsksFolder { folder: FOLDER.into() },
        opened_by: Some(TerminalId(1)),
        loads: 3,
    }
}

/// A file outside the project, whose path names the owner's folder, with everything in it a guest must not learn.
fn file_info(id: u32, project: &str) -> agentloft_protocol::FileInfo {
    agentloft_protocol::FileInfo {
        id: agentloft_protocol::FileId(id),
        project: p(project),
        path: format!("{FOLDER}/a.sh"),
        opener: agentloft_protocol::FileOpener::Plugin { plugin: pid("FILE-PLUGIN"), opener: "FILE-OPENER".into() },
        line: Some(42),
        preview: true,
        opened_by: Some(TerminalId(1)),
        generation: 7,
        opens: 5,
        agent_opens: 4,
        typed_in: Some(TerminalId(1)),
        asks: Some(FOLDER.into()),
    }
}

fn view_info(placement: u32, plugin: &str, project: Option<&str>, place: ViewHost) -> ViewInfo {
    ViewInfo {
        placement: PlacementId(placement),
        project: project.map(p),
        plugin: pid(plugin),
        plugin_name: plugin.into(),
        plugin_icon: None,
        view: "v".into(),
        place,
        title: "t".into(),
        badge: None,
        meta: None,
        backend: agentloft_protocol::Backend::Up,
        dirty: false,
        hosts: vec![place],
        // A typed overlay's data can name a path on the owner's machine.
        overlay_type: Some(agentloft_protocol::OverlayData {
            kind: "file".into(),
            data: serde_json::json!({ "path": FOLDER }),
        }),
        opener: Some(pid("b")),
        keys: Vec::new(),
        // Where the owner's notes go: never a guest's.
        send_to: Some(agentloft_protocol::SendTo::terminal(TerminalId(1))),
        file: Some(agentloft_protocol::ViewFile { file: agentloft_protocol::FileId(1), generation: 7, write: true }),
        // What its notes are kept by: the owner's.
        notes: Some(agentloft_protocol::ViewNotes { key: "thread-7".into(), kind: "Mail".into() }),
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
    assert_eq!(LayoutChanged::view(&agent(1, "p1"), &data), None);
    assert_eq!(TerminalChanged::view(&guest("p1", only(&[2])), &tab(1, "p1")), None, "outside the scope");
    // A docked terminal and an overlay are not in a guest's tabs, whatever its scope.
    let mut placed = changed(&[1]);
    placed.layout.bottom = vec![agentloft_protocol::Docked::terminal(TerminalId(2))];
    placed.layout.overlays = vec![agentloft_protocol::Overlay {
        shows: agentloft_protocol::Docked::terminal(TerminalId(3)),
        size: None,
        opener: agentloft_protocol::Opener::Shell,
    }];
    placed.tabs = vec![tab(1, "p1"), tab(2, "p1"), tab(3, "p1")];
    let seen = LayoutChanged::view(&guest("p1", Scope::All), &placed).unwrap();
    assert_eq!(seen.tabs.iter().map(|t| t.terminal).collect::<Vec<_>>(), vec![TerminalId(1)], "only the main area's");
    assert_eq!(TerminalChanged::view(&guest("p1", only(&[1])), &tab(1, "p1")).unwrap().argv, None);
}

/// Snapshots whose layouts hold docked and overlay terminals as well as tabs and splits, with a tab for every
/// terminal in them (any of them a program for a file), and some tabs no layout places. As the daemon counts all projects'
/// terminals together, no two have one id.
fn any_snapshot() -> impl Strategy<Value = StateSnapshot> {
    let projects = proptest::sample::subsequence(vec!["p1", "p2", "p3"], 0..=3);
    let layouts = proptest::collection::vec(any_full_layout(), 3);
    // Which of the ids no layout holds, and whose tab it is.
    let stray = proptest::collection::vec((0usize..20, prop_oneof![Just("p1"), Just("p2"), Just("p3")]), 0..4);
    let rest = (any::<u32>(), any::<bool>(), any::<u64>());
    (projects, layouts, stray, rest).prop_map(|(projects, layouts, stray, (seq, open, for_files))| {
        let tab = |id: u32, of: &str| if for_files >> (id % 64) & 1 == 1 { file_tab(id, of) } else { tab(id, of) };
        let mut full = full_snapshot();
        full.seq = seq;
        full.projects = projects.into_iter().map(|id| ProjectInfo { open, ..info(id) }).collect();
        full.layouts = full
            .projects
            .iter()
            .zip(layouts)
            .map(|(pr, layout)| ProjectLayout { project: pr.id.clone(), rev: 5, layout, repaired: Vec::new() })
            .collect();
        // Each layout counts its terminals from 1 (33 at most). The projects a guest may have take turns, p1 the odd ids and
        // p2 the even ones, so that a scope has some of both (`any_guest`); p3's come after.
        for l in &mut full.layouts {
            l.layout = match l.project.0.as_str() {
                "p1" => renumbered(&l.layout, &|id| 2 * id - 1),
                "p2" => renumbered(&l.layout, &|id| 2 * id),
                _ => renumbered(&l.layout, &|id| 66 + id),
            };
        }
        // In each project a page as a tab (10, 20, …) and one in a panel (11, 21, …).
        full.pages = Vec::new();
        full.files = Vec::new();
        for (n, l) in (1u32..).zip(&mut full.layouts) {
            let (tab, docked) = (page_info(n * 10, &l.project.0), page_info(n * 10 + 1, &l.project.0));
            l.layout.main.push(agentloft_protocol::Top::Page { page: tab.id });
            l.layout.right.push(agentloft_protocol::Docked::Page { page: docked.id });
            full.pages.extend([tab, docked]);
            // And a file in each kind of place: a tab (10, 20, ...), a split, a panel and the stack.
            let files = [0, 1, 2, 3].map(|k| file_info(n * 10 + k, &l.project.0));
            let [tab, split, docked, over] = [0, 1, 2, 3].map(|k| files[k].id);
            l.layout.main.push(agentloft_protocol::Top::File { file: tab });
            l.layout.main.push(agentloft_protocol::Top::Split(agentloft_protocol::Split {
                id: agentloft_protocol::NodeId(format!("files{n}")),
                name: None,
                axis: agentloft_protocol::Axis::Row,
                children: vec![
                    agentloft_protocol::Item::File { file: split },
                    agentloft_protocol::Item::Pane { terminal: TerminalId(100 + n) },
                ],
            }));
            l.layout.right.push(agentloft_protocol::Docked::File { file: docked });
            l.layout.overlays.push(agentloft_protocol::Overlay {
                shows: agentloft_protocol::Docked::File { file: over },
                size: None,
                opener: agentloft_protocol::Opener::Shell,
            });
            full.files.extend(files);
        }
        full.tabs = full
            .layouts
            .iter()
            .flat_map(|l| crate::layout::terminals(&l.layout).into_iter().map(|t| tab(t.0, &l.project.0)))
            .collect();
        let mut free: Vec<u32> = (1..).filter(|id| full.tabs.iter().all(|t| t.terminal.0 != *id)).take(24).collect();
        full.tabs.extend(stray.into_iter().map(|(nth, project)| tab(free.remove(nth), project)));
        full
    })
}

/// The same layout with other terminal ids.
fn renumbered(layout: &Layout, to: &dyn Fn(u32) -> u32) -> Layout {
    fn walk(v: &mut serde_json::Value, to: &dyn Fn(u32) -> u32) {
        match v {
            serde_json::Value::Array(all) => all.iter_mut().for_each(|x| walk(x, to)),
            serde_json::Value::Object(all) => {
                for (key, x) in all {
                    match x.as_u64() {
                        Some(id) if key == "terminal" => *x = to(id as u32).into(),
                        _ => walk(x, to),
                    }
                }
            }
            _ => {}
        }
    }
    let mut v = serde_json::to_value(layout).unwrap();
    walk(&mut v, to);
    serde_json::from_value(v).unwrap()
}

/// A guest of `any_grant`, whose scope of a project's first terminals holds those of p1 and of p2, as `any_snapshot` counts.
fn any_guest() -> impl Strategy<Value = Grant> {
    any_grant().prop_filter_map("a guest", |g| match g {
        Grant::Guest { project, scope, plugins, views } => {
            let scope = match scope {
                Scope::Only(ids) => {
                    Scope::Only(ids.into_iter().flat_map(|t| [TerminalId(2 * t.0 - 1), TerminalId(2 * t.0)]).collect())
                }
                Scope::All => Scope::All,
            };
            Some(Grant::Guest { project, scope, plugins, views })
        }
        _ => None,
    })
}

proptest! {
    /// Over random snapshots and guests: one project at most (its own), no folder, only the tabs of its project in
    /// its scope, no argv, and no settings, access or recent folders.
    #[test]
    fn a_guest_snapshot_has_one_project_no_folder_no_argv_no_settings_no_access(
        full in any_snapshot(),
        who in any_guest(),
    ) {
        let Grant::Guest { project, scope, plugins, .. } = &who else { unreachable!() };
        let seen = view_snapshot(&who, &full);
        prop_assert!(seen.projects.len() <= 1);
        prop_assert!(seen.projects.iter().all(|p| &p.id == project && p.folder.is_none()));
        prop_assert!(seen.projects.iter().all(|p| p.ask_before_close.is_none()), "a project's setting is not a guest's");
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
            .filter(|t| t.file.is_none())
            .map(|t| t.terminal)
            .collect();
        prop_assert_eq!(seen.tabs.iter().map(|t| t.terminal).collect::<Vec<_>>(), expected.clone());
        let placed: Vec<TerminalId> = seen.layouts.iter().flat_map(|l| crate::layout::terminals(&l.layout)).collect();
        prop_assert_eq!(placed, expected, "and its layout holds the same");
        prop_assert!(seen.tabs.iter().all(|t| t.argv.is_none() && t.frame.is_none()));
        prop_assert!(seen.layouts.iter().all(|l| &l.project == project && l.rev == 0 && l.repaired.is_empty()));
        prop_assert_eq!(seen.layouts.len(), seen.projects.len());
        prop_assert!(seen.settings.is_none() && seen.access.is_none() && seen.recent.is_none());
        // Views: only its project's main-area tabs, of a plugin it may see, when it sees every tab; no opener.
        prop_assert!(seen.plugins.is_none() && seen.actions.is_none());
        let views: Vec<PlacementId> = full
            .views
            .iter()
            .filter(|v| {
                v.project.as_ref() == Some(project)
                    && v.place == ViewHost::Tab
                    && plugins.contains(&v.plugin)
                    && *scope == Scope::All
            })
            .map(|v| v.placement)
            .collect();
        prop_assert_eq!(seen.views.iter().map(|v| v.placement).collect::<Vec<_>>(), views);
        prop_assert!(seen.views.iter().all(|v| v.opener.is_none() && v.overlay_type.is_none() && v.send_to.is_none()));
        prop_assert!(seen.views.iter().all(|v| v.file.is_none() && v.notes.is_none()));
        // Pages: that its project's main-area ones are open, to a guest of every tab; nothing of what they show.
        let pages: Vec<_> = full
            .pages
            .iter()
            .filter(|p| &p.project == project && p.id.0.is_multiple_of(10) && *scope == Scope::All)
            .map(|p| p.id)
            .collect();
        prop_assert_eq!(seen.pages.iter().map(|p| p.id).collect::<Vec<_>>(), pages);
        prop_assert!(seen.pages.iter().all(|p| p.opened_by.is_none() && p.title.is_empty() && p.loads == 0));
        // Files: the same, and each with nothing but its id and its project.
        let files: Vec<_> = full
            .files
            .iter()
            .filter(|f| &f.project == project && f.id.0 % 10 <= 1 && *scope == Scope::All)
            .map(|f| agentloft_protocol::FileInfo {
                id: f.id,
                project: project.clone(),
                path: String::new(),
                opener: agentloft_protocol::FileOpener::Card,
                line: None,
                preview: false,
                opened_by: None,
                generation: 0,
                opens: 0,
                agent_opens: 0,
                typed_in: None,
                asks: None,
            })
            .collect();
        prop_assert_eq!(&seen.files, &files);
        let text = serde_json::to_string(&seen).unwrap();
        prop_assert!(!text.contains("FILE-"), "a file's opener in {}", text);
        prop_assert_eq!(seen.seq, full.seq, "the seq is the connection's, whoever asks");
        prop_assert!(!serde_json::to_string(&seen).unwrap().contains(FOLDER));
    }
}

#[test]
fn an_agent_snapshot_is_empty_and_an_owner_s_is_whole() {
    let agent = view_snapshot(&agent(1, "p1"), &full_snapshot());
    assert!(agent.projects.is_empty() && agent.tabs.is_empty() && agent.settings.is_none() && agent.recent.is_none());
    assert_eq!(view_snapshot(&Grant::Owner { trusted: false }, &full_snapshot()), full_snapshot());
}

/// Which file a pane shows, that it changed on the disk, and that it closed, is told to an owner alone.
#[test]
fn a_file_s_events_are_the_owner_s() {
    let shown = agentloft_protocol::FilePaneData { file: file_info(1, "p1") };
    let closed = agentloft_protocol::FileClosedData { project: p("p1"), file: agentloft_protocol::FileId(1) };
    let file = agentloft_protocol::FileId(1);
    let written = agentloft_protocol::FileChangedData { project: p("p1"), file, generation: 1, save: Some(3) };
    let sent = agentloft_protocol::DownloadData {
        download: 1,
        state: agentloft_protocol::DownloadState::Running,
        sent: 1.0,
        total: 2.0,
        left_out: 0,
        error: None,
    };
    let copied =
        agentloft_protocol::CopyData { upload: 1, sent: 1.0, total: 2.0, done: false, failed: Vec::new(), error: None };
    for who in [Grant::Owner { trusted: false }, Grant::LocalShell] {
        assert_eq!(agentloft_protocol::CopyProgress::view(&who, &copied), Some(copied.clone()));
        assert_eq!(agentloft_protocol::DownloadProgress::view(&who, &sent), Some(sent.clone()));
        assert_eq!(FilePaneChanged::view(&who, &shown), Some(shown.clone()));
        assert_eq!(FileClosed::view(&who, &closed), Some(closed.clone()));
        assert_eq!(FileChanged::view(&who, &written), Some(written.clone()));
    }
    for who in [guest("p1", Scope::All), guest("p1", only(&[1])), agent(1, "p1")] {
        assert_eq!(agentloft_protocol::DownloadProgress::view(&who, &sent), None, "{who:?}");
        assert_eq!(agentloft_protocol::CopyProgress::view(&who, &copied), None, "{who:?}");
        assert_eq!(FilePaneChanged::view(&who, &shown), None, "{who:?}");
        assert_eq!(FileClosed::view(&who, &closed), None, "{who:?}");
        assert_eq!(FileChanged::view(&who, &written), None, "{who:?}");
    }
}

/// Whatever a guest or an agent is shown, serialised, never contains a host folder or a command line.
#[test]
fn no_projection_leaks_a_folder_string() {
    let grants =
        [guest("p1", Scope::All), guest("p1", only(&[1])), guest("p2", Scope::All)].into_iter().chain([agent(1, "p1")]);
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

/// A project's own settings are the owner's: a guest's view of a project, in the snapshot or an event, has none.
#[test]
fn a_guest_sees_no_project_setting() {
    let who = guest("p1", Scope::All);
    let mut full = full_snapshot();
    full.projects = vec![info("p1")];
    assert_eq!(view_snapshot(&who, &full).projects[0].ask_before_close, None);
    assert_eq!(ProjectChanged::view(&who, &info("p1")).unwrap().ask_before_close, None);
    let owner = ProjectChanged::view(&Grant::Owner { trusted: true }, &info("p1")).unwrap();
    assert_eq!(owner.ask_before_close, Some(agentloft_protocol::AskBeforeClose::Never));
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
    use agentloft_protocol::{
        Axis, Docked, EntryId, FileId, Group, Item, NodeId, Opener, Overlay, PlacementId, PluginId, Split, Top,
    };
    let shape = (0u8..4, 1usize..4, any::<bool>());
    let panels = (0usize..3, 0usize..3, 0usize..3);
    (proptest::collection::vec(shape, 0..6), panels, 0usize..3).prop_map(|(tops, (left, right, bottom), over)| {
        // A view beside every kind of place: a guest sees none of them yet.
        let mut views = 0u32;
        let mut view = || {
            views += 1;
            PlacementId(views)
        };
        let mut files = 0u32;
        let mut file = || {
            files += 1;
            FileId(files)
        };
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
                0 if named && n == 1 => main.push(Top::File { file: file() }),
                0 if named => main.push(Top::View { placement: view() }),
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
                    members.push(Item::View { placement: view() });
                    members.push(Item::File { file: file() });
                    main.push(Top::Group(Group { name: name(&id), id, members }));
                }
            }
        }
        let entry = Some(EntryId("ENTRY-x".into()));
        let mut docked = |count: usize| -> Vec<Docked> {
            (0..count).map(|_| Docked::Terminal { terminal: take(), entry: entry.clone() }).collect()
        };
        let (mut left, right, bottom) = (docked(left), docked(right), docked(bottom));
        let mut overlays: Vec<Overlay> = (0..over)
            .map(|_| Overlay {
                shows: Docked::Terminal { terminal: take(), entry: entry.clone() },
                size: Some(77),
                opener: Opener::Agent { terminal: TerminalId(1) },
            })
            .collect();
        left.push(Docked::View { placement: view() });
        left.push(Docked::File { file: file() });
        overlays.push(Overlay { shows: Docked::File { file: file() }, size: None, opener: Opener::Shell });
        overlays.push(Overlay {
            shows: Docked::View { placement: view() },
            size: None,
            opener: Opener::Plugin { plugin: PluginId("PLUGIN-x".into()) },
        });
        let slots = vec![view()];
        Layout { main, left, right, bottom, overlays, slots }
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
            // A view hidden from a guest of all tabs does not hide its node's name: a name that went when a view
            // joined would be a channel from the plugin to the guest. Guests of some tabs see no name at all.
            Item::View { .. } | Item::Page { .. } | Item::Room { .. } | Item::File { .. } => true,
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
            Top::Pane { .. } | Top::View { .. } | Top::Page { .. } | Top::Room { .. } | Top::File { .. } => {}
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

/// A tab for every terminal of a layout of p1: those in `for_files` a program for a file, the others not.
fn tabs_of(l: &Layout, for_files: &BTreeSet<u32>) -> Vec<TabInfo> {
    let tab = |t: TerminalId| if for_files.contains(&t.0) { file_tab(t.0, "p1") } else { tab(t.0, "p1") };
    crate::layout::terminals(l).into_iter().map(tab).collect()
}

proptest! {
    /// Over any layout and scope: the guest's layout holds only main-area terminals of its scope (all of them but
    /// a file's program), no panel, overlay, entry, size or opener, no node name unless it was invited to all tabs, rev 0 and nothing
    /// repaired.
    /// Searched as the JSON text the guest would read.
    #[test]
    fn a_guest_layout_gives_nothing_away(
        full in any_full_layout(),
        scope in any_scope(),
        rev in any::<u32>(),
        views in proptest::collection::btree_set((1u32..20).prop_map(agentloft_protocol::PlacementId), 0..10),
        for_files in proptest::collection::btree_set(1u32..30, 0..12),
    ) {
        let project = ProjectLayout { project: p("p1"), rev, layout: full.clone(), repaired: vec![TerminalId(1)] };
        let seen = guest_layout(&project, &tabs_of(&full, &for_files), &scope, &views);
        prop_assert_eq!(seen.rev, 0);
        prop_assert!(seen.repaired.is_empty());
        prop_assert!(seen.layout.left.is_empty() && seen.layout.right.is_empty() && seen.layout.bottom.is_empty());
        prop_assert!(seen.layout.overlays.is_empty() && seen.layout.slots.is_empty());
        // Its grant's views in the main area, in their order, and only to a guest of every tab.
        let main_only = Layout { main: full.main.clone(), ..Layout::default() };
        let shown: Vec<agentloft_protocol::PlacementId> = crate::layout::placements(&main_only)
            .into_iter()
            .filter(|v| scope == Scope::All && views.contains(v))
            .collect();
        prop_assert_eq!(crate::layout::placements(&seen.layout), shown.clone());
        let main_of_full: Vec<TerminalId> = crate::layout::terminals(&main_only);
        let expected: Vec<TerminalId> = main_of_full
            .into_iter()
            .filter(|t| scope.contains(*t) && !for_files.contains(&t.0))
            .collect();
        prop_assert_eq!(crate::layout::terminals(&seen.layout), expected);
        // That a file is open in the main area, to a guest of every tab: its id alone.
        let files = |l: &Layout| -> Vec<_> {
            crate::layout::leaves(l).into_iter().filter(|f| matches!(f, agentloft_protocol::Leaf::File { .. })).collect()
        };
        let open = if scope == Scope::All { files(&main_only) } else { Vec::new() };
        prop_assert_eq!(files(&seen.layout), open);
        prop_assert_eq!(&seen.layout, &crate::layout::normalize(seen.layout.clone()));
        let text = serde_json::to_string(&seen).unwrap();
        for word in ["ENTRY-x", "PLUGIN-x", "\"entry\"", "\"size\"", "\"opener\"", "\"repaired\":[1"] {
            prop_assert!(!text.contains(word), "{} in {}", word, text);
        }
        if shown.is_empty() {
            prop_assert!(!text.contains("\"placement\""), "a view in {}", text);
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

    /// A view a guest cannot see, or a file opened in a terminal program, changes nothing it is shown: the same
    /// projection with every such one taken out first. No one-way channel from a plugin to a guest through where its
    /// views sit, and no sign of when such a file is opened.
    #[test]
    fn a_hidden_view_changes_nothing_a_guest_sees(
        full in any_full_layout(),
        scope in any_scope(),
        views in proptest::collection::btree_set((1u32..20).prop_map(agentloft_protocol::PlacementId), 0..10),
        for_files in proptest::collection::btree_set(1u32..30, 0..12),
    ) {
        let tabs = tabs_of(&full, &for_files);
        let without = crate::layout::placements(&full)
            .into_iter()
            .filter(|v| !views.contains(v) || scope != Scope::All)
            .fold(full.clone(), |l, view| crate::layout::remove(&l, agentloft_protocol::Leaf::View { view }));
        let without = for_files.iter().fold(without, |l, t| crate::layout::remove(&l, TerminalId(*t)));
        let at = |layout: Layout| {
            let full = ProjectLayout { project: p("p1"), rev: 0, layout, repaired: vec![] };
            guest_layout(&full, &tabs, &scope, &views)
        };
        prop_assert_eq!(at(full), at(without));
    }
}

// ---- plugins -----------------------------------------------------------------------------------------------------

/// A plugin reaches only its own things, where it is on: its home project when it has one, never another.
#[test]
fn a_plugin_reaches_only_where_it_is_on() {
    let home = plugin("a", Some("p1"), &["p1"], all_rights(), Via::Link, Cause::Own);
    assert!(allows(&home, Capability::PluginSelf, &Resolved::None), "no project: its home");
    assert!(allows(&home, Capability::PluginSelf, &project("p1")));
    assert!(!allows(&home, Capability::PluginSelf, &project("p2")), "a project-scoped backend names another");
    let off = plugin("a", None, &["p2"], all_rights(), Via::Link, Cause::Own);
    assert!(!allows(&off, Capability::FilesRead, &project("p1")), "an app backend where it is off");
    assert!(allows(&off, Capability::FilesRead, &project("p2")));
    assert!(allows(&app_a(), Capability::PluginSelf, &Resolved::Plugin(pid("a"))), "a call to itself");
    assert!(!allows(&app_a(), Capability::PluginSelf, &Resolved::Plugin(pid("b"))), "another plugin's");
    assert!(allows(&app_a(), Capability::PluginSelf, &view(1, "a", Some("p1"), Place::Panel)), "its own placement");
    assert!(!allows(&app_a(), Capability::PluginSelf, &view(4, "b", Some("p1"), Place::Main)));
    assert!(allows(&app_a(), Capability::HostTerminalsOpen, &placed(5, "p1", Place::Main, by_plugin("a"))));
    assert!(!allows(&app_a(), Capability::HostTerminalsOpen, &placed(7, "p1", Place::Main, by_plugin("b"))));
    assert!(!allows(&app_a(), Capability::HostTerminalsOpen, &terminal(1, "p1")), "one it did not open");
}

/// A plugin never holds a core capability, on any target: what a client, a guest or an agent does is not its.
#[test]
fn a_plugin_holds_no_core_capability() {
    let core = Capability::ALL
        .into_iter()
        .filter(|c| !PLUGIN_ONLY.contains(c) && !matches!(c, Capability::Connected | Capability::CommandRun));
    for cap in core {
        for target in every_target() {
            assert!(!allows(&app_a(), cap, &target), "{cap:?} on {target:?}");
        }
    }
}

/// A program a plugin started reaches its commands and liveness, nothing of the backend's.
#[test]
fn a_plugin_child_holds_only_commands() {
    let child = plugin("a", Some("p1"), &["p1"], all_rights(), Via::Child, Cause::Own);
    for cap in Capability::ALL {
        for target in every_target() {
            let expected =
                matches!(cap, Capability::Connected) || (cap == Capability::CommandRun && target == Resolved::None);
            assert_eq!(allows(&child, cap, &target), expected, "{cap:?} on {target:?}");
        }
    }
}

proptest! {
    /// A guest cause never allows what the plugin's own work is refused, and refuses the writing, starting, signing
    /// in and leaving ones.
    #[test]
    fn a_guest_cause_narrows_the_grant(who in any_plugin(), cap in proptest::sample::select(Capability::ALL.to_vec()), target in any_target()) {
        let Grant::Plugin(g) = &who else { unreachable!() };
        let own = Grant::Plugin(PluginGrant { cause: Cause::Own, ..g.clone() });
        let guest = Grant::Plugin(PluginGrant { cause: Cause::Guest, ..g.clone() });
        prop_assert!(!allows(&guest, cap, &target) || allows(&own, cap, &target));
        if NOT_FOR_A_GUEST.contains(&cap) {
            prop_assert!(!allows(&guest, cap, &target));
        }
    }
}

/// A guest uses a view only of its project's main area, of a plugin it may see, when it sees every tab.
#[test]
fn a_guest_uses_only_the_views_it_may_see() {
    let who = guest_seeing_a("p1", Scope::All);
    assert!(allows(&who, Capability::ViewUse, &view(1, "a", Some("p1"), Place::Main)));
    assert!(!allows(&who, Capability::ViewUse, &view(2, "a", Some("p1"), Place::Panel)), "a panel");
    assert!(!allows(&who, Capability::ViewUse, &view(4, "b", Some("p1"), Place::Main)), "a plugin it may not see");
    assert!(!allows(&who, Capability::ViewUse, &view(3, "a", Some("p2"), Place::Main)), "another project");
    assert!(!allows(&who, Capability::ViewUse, &view(5, "a", None, Place::Nowhere)), "a settings page");
    let some_tabs = guest_seeing_a("p1", only(&[1]));
    assert!(!allows(&some_tabs, Capability::ViewUse, &view(1, "a", Some("p1"), Place::Main)), "a scope of tabs");
}

/// `plugin.call` goes to that plugin's link alone; the plugins' own events to owners; a plugin's snapshot is empty.
#[test]
fn plugin_events_go_where_they_belong() {
    let call = agentloft_protocol::PluginCallData {
        plugin: pid("a"),
        call: CallId(1),
        from: None,
        deadline: None,
        what: agentloft_protocol::CallPayload::Check {},
    };
    assert!(PluginCall::view(&app_a(), &call).is_some());
    let b = plugin("b", None, &["p1"], all_rights(), Via::Link, Cause::Own);
    let child = plugin("a", None, &["p1"], all_rights(), Via::Child, Cause::Own);
    for who in [b, child, Grant::LocalShell, guest("p1", Scope::All)] {
        assert!(PluginCall::view(&who, &call).is_none(), "{who:?}");
    }
    let changed = agentloft_protocol::PluginRemovedData { plugin: pid("a") };
    assert!(PluginRemoved::view(&Grant::Owner { trusted: false }, &changed).is_some());
    assert!(PluginRemoved::view(&app_a(), &changed).is_none());
    assert!(PluginRemoved::view(&guest("p1", Scope::All), &changed).is_none());
    let seen = view_snapshot(&app_a(), &full_snapshot());
    assert!(seen.projects.is_empty() && seen.tabs.is_empty() && seen.views.is_empty() && seen.plugins.is_none());
    assert!(ProjectChanged::view(&app_a(), &info("p1")).is_none(), "no core event");
}

#[test]
fn a_plugin_kind_says_which_plugin() {
    let me = Identity::Plugin { id: pid("a"), project: Some(p("p1")) };
    assert_eq!(principal_kind(&me, &app_a()), PrincipalKind::Plugin { plugin: pid("a"), project: Some(p("p1")) });
}

/// A view's removal: the owner hears every one; a guest only as `GuestViewRemoved`, sent when it could see the view
/// (D9), and only a guest who sees every tab of that project.
#[test]
fn a_views_removal_reaches_a_guest_only_when_it_saw_the_view() {
    let data = agentloft_protocol::ViewRemovedData { project: p("p1"), placement: agentloft_protocol::PlacementId(4) };
    assert!(ViewRemoved::view(&Grant::LocalShell, &data).is_some());
    assert!(ViewRemoved::view(&guest_seeing_a("p1", Scope::All), &data).is_none(), "not the plain event");
    assert!(GuestViewRemoved::view(&guest_seeing_a("p1", Scope::All), &data).is_some());
    assert!(GuestViewRemoved::view(&guest_seeing_a("p2", Scope::All), &data).is_none(), "another project");
    let some = guest_seeing_a("p1", Scope::Only(BTreeSet::new()));
    assert!(GuestViewRemoved::view(&some, &data).is_none(), "it sees no views");
    assert!(GuestViewRemoved::view(&Grant::LocalShell, &data).is_none(), "an owner keeps the view");
}

/// `aloft hook` is an agent's alone, isolated or not, and only with no target: its terminal comes from its grant.
#[test]
fn only_an_agent_calls_agent_hook() {
    for who in every_grant() {
        let is_agent = matches!(who, Grant::Agent { .. });
        assert_eq!(allows(&who, Capability::AgentHook, &Resolved::None), is_agent, "{who:?}");
        for target in every_target().into_iter().filter(|t| *t != Resolved::None) {
            assert!(!allows(&who, Capability::AgentHook, &target), "{who:?} {target:?}");
        }
    }
}

/// A tab an adapter claims has its origin in the agent record, which is not read yet: its agent is isolated and of no
/// known origin, so it gets no overlay, frame or plugin command. An unclaimed tab's agent takes its opener's origin.
#[test]
fn a_claimed_tab_without_origin_is_refused() {
    let claimed = Grant::agent(TerminalId(1), p("p1"), true, &Identity::LocalShell);
    assert_eq!(claimed, agent_from(1, "p1", true, AgentOrigin::Unknown));
    let own = placed(1, "p1", Place::Main, Identity::LocalShell);
    for (cap, target) in [
        (Capability::OverlayOpen, project("p1")),
        (Capability::FrameEdit, own.clone()),
        (Capability::CommandRun, R::None),
    ] {
        assert!(!allows(&claimed, cap, &target), "{cap:?}");
        assert!(allows(&agent(1, "p1"), cap, &target), "the owner's agent: {cap:?}");
    }
    assert!(allows(&claimed, Capability::AgentHook, &R::None), "it still reports its status");
    // An unclaimed tab: by its opener.
    let by = |opener: Identity| Grant::agent(TerminalId(1), p("p1"), false, &opener);
    assert_eq!(by(Identity::LocalShell), agent(1, "p1"));
    assert_eq!(by(Identity::Owner { device: DeviceId::local() }), agent(1, "p1"));
    assert_eq!(by(by_plugin("a")), agent_from(1, "p1", false, AgentOrigin::Plugin(pid("a"))));
    assert_eq!(by(by_agent(2)), agent_from(1, "p1", false, AgentOrigin::Agent(TerminalId(2))));
    let from_guest = by(Identity::Guest { id: GuestId("g1".into()) });
    assert_eq!(from_guest, agent_from(1, "p1", true, a_guest_origin()));
    assert!(!allows(&from_guest, Capability::OverlayOpen, &project("p1")));
}

/// An isolated agent, or one a guest's work started, opens no overlay and edits no frame, even in its own project and
/// on its own tab: nothing it does reaches past its terminal. A guest's agent runs commands only as that guest (the
/// handler narrows it); one of no known origin runs none.
#[test]
fn an_isolated_agent_opens_no_overlay() {
    let own = placed(1, "p1", Place::Main, Identity::LocalShell);
    let opened = placed(5, "p1", Place::Overlay, by_agent(1));
    for who in [
        agent_from(1, "p1", true, AgentOrigin::Owner),
        agent_from(1, "p1", true, AgentOrigin::Plugin(pid("a"))),
        agent_from(1, "p1", true, AgentOrigin::Agent(TerminalId(2))),
        agent_from(1, "p1", true, a_guest_origin()),
        agent_from(1, "p1", false, a_guest_origin()),
        agent_from(1, "p1", true, AgentOrigin::Unknown),
        agent_from(1, "p1", false, AgentOrigin::Unknown),
    ] {
        assert!(!allows(&who, Capability::OverlayOpen, &project("p1")), "{who:?}");
        assert!(!allows(&who, Capability::FrameEdit, &own), "{who:?}");
        assert!(!allows(&who, Capability::FrameEdit, &opened), "{who:?}");
        assert!(allows(&who, Capability::AgentHook, &R::None), "{who:?} still reports its status");
        let Grant::Agent { origin, .. } = &who else { unreachable!() };
        let as_guest = matches!(origin, AgentOrigin::Guest { .. });
        assert_eq!(allows(&who, Capability::CommandRun, &R::None), as_guest, "{who:?}");
    }
    assert!(allows(&agent(1, "p1"), Capability::OverlayOpen, &project("p1")), "the owner's agent");
    assert!(allows(&agent(1, "p1"), Capability::FrameEdit, &opened), "the owner's agent, on a tab it opened");
}

fn any_agent() -> impl Strategy<Value = agentloft_protocol::TabAgent> {
    use agentloft_protocol::{AgentId, AgentNote, AgentStatus, TabAgent};
    let status = prop_oneof![
        Just(AgentStatus::Starting),
        Just(AgentStatus::Busy),
        Just(AgentStatus::Waiting),
        Just(AgentStatus::NeedsYou),
        Just(AgentStatus::Exited),
        Just(AgentStatus::Unknown),
    ];
    let why = prop::option::of(prop_oneof![
        Just(AgentNote::NoAdapter),
        Just(AgentNote::AdapterFailed),
        Just(AgentNote::ResumeFailed),
        Just(AgentNote::NoSession),
        Just(AgentNote::GuestStarted),
        Just(AgentNote::WaitingForDraft),
    ]);
    (
        ("[a-z]{1,8}", "[A-Za-z ]{1,12}", "[A-Z]{1,2}", prop::option::of("[a-z0-9.-]{1,12}"), status),
        (
            any::<bool>(),
            prop::option::of("[a-z.]{1,10}"),
            prop::option::of("[a-z]{1,6}"),
            why,
            any::<u16>(),
            any::<bool>(),
        ),
        (prop::option::of("[A-Za-z -]{1,16}"), prop::option::of(1u32..50)),
    )
        .prop_map(
            |(
                (agent, label, mark, model, status),
                (isolated, adapter, effort, why, queued, fresh_offer),
                (name, opened_by),
            )| TabAgent {
                agent: AgentId(agent),
                label,
                mark,
                model,
                status,
                isolated,
                adapter: adapter.map(PluginId),
                effort,
                why,
                queued,
                fresh_offer,
                name,
                opened_by: opened_by.map(agentloft_protocol::TerminalId),
            },
        )
}

proptest! {
    /// A guest sees which agent a tab runs, its mark, its model and its status, and nothing else of it: never its
    /// adapter, effort, notes, queue, fresh-start offer, whether it is isolated, its opener's name for it or the agent
    /// that opened it.
    #[test]
    fn a_guest_sees_only_the_agent_s_public_fields(agent in any_agent()) {
        use agentloft_protocol::TabAgent;
        let mut owner_s = tab(1, "p1");
        owner_s.agent = Some(agent.clone());
        let seen = guest_tab(&owner_s).agent.expect("a guest sees that the tab runs an agent");
        let public = TabAgent {
            agent: agent.agent.clone(),
            label: agent.label.clone(),
            mark: agent.mark.clone(),
            model: agent.model.clone(),
            status: agent.status,
            isolated: false,
            adapter: None,
            effort: None,
            why: None,
            queued: 0,
            fresh_offer: false,
            name: None,
            opened_by: None,
        };
        prop_assert_eq!(seen, public);
        let mut plain = tab(1, "p1");
        plain.agent = None;
        prop_assert!(guest_tab(&plain).agent.is_none());
    }
}

/// A file is opened by an owner, or an agent of the project that is nobody else's; its pane is an owner's alone.
#[test]
fn a_file_is_opened_by_an_owner_or_an_unbound_agent_of_the_project() {
    let (open, here) = (Capability::FileOpen, project("p1"));
    assert!(allows(&agent(1, "p1"), open, &here));
    assert!(!allows(&agent(1, "p2"), open, &here), "another project's");
    let guests = a_guest_origin();
    for (isolated, origin) in [(true, AgentOrigin::Owner), (false, guests)] {
        assert!(!allows(&agent_from(1, "p1", isolated, origin.clone()), open, &here), "{isolated} {origin:?}");
    }
    assert!(!allows(&guest("p1", Scope::All), open, &here));
    for who in [agent(1, "p1"), guest("p1", Scope::All)] {
        assert!(!allows(&who, Capability::FileUse, &file(1, "p1")), "{who:?}");
        assert!(!allows(&who, Capability::FileUse, &here), "{who:?}");
    }
}
