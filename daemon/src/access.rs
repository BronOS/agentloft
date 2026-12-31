//! Who a caller is and what they may do (foundations §2). A connection holds an [`Identity`], decided by the daemon
//! from the credential it authenticated (never from a payload). An identity holds no rights: on every call, event and
//! attach the daemon looks up its live [`Grant`] ([`Lookup::grant`]); a missing or ended record is nobody, never the
//! owner. [`allows`] is the one grant rule, and the [`Visible`] projections beside it decide what part of an event or
//! snapshot a grant may see.
//!
//! Fail closed: a missing grant, an unresolved target, or a capability with no arm for a principal means refuse; a
//! projection that cannot place an item hides it.

use std::collections::BTreeSet;

use agentloft_protocol::{
    AccessChanged, ActionChanged, AgentsChanged, AgentsOutcome, CallFrom, CallId, Capability, ChildId, ClientEffect,
    DeviceId, Event, FileChanged, FileClosed, FileInfo, FileOpener, FilePaneChanged, FrameEvent, FromPrincipal,
    GuestAccess, GuestId, HostChanged, LayoutChanged, LayoutChangedData, Leaf, NoticeShow, PageChanged, PageClosed,
    PageInfo, PageState, PlacementId, PluginCall, PluginChanged, PluginId, PluginRemoved, PrincipalKind,
    ProjectChanged, ProjectId, ProjectLayout, ProjectRemoved, ProtocolRight, RoomChanged, RoomChangedData, RoomDeleted,
    RoomDeletedData, SecretsChanged, SettingsChanged, StateSnapshot, TabAgent, TabInfo, Target, TerminalChanged,
    TerminalId, TerminalSize, ViewAskClose, ViewChanged, ViewHost, ViewInfo, ViewMessage, ViewRemoved,
};

pub use crate::layout::Place;

mod layout;
pub use layout::guest_layout;

/// Who a connection is. It holds no secret (so `{:?}` is safe in logs) and no rights: `trusted`, a guest's project
/// and scope are read from the live record by [`Lookup::grant`].
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Identity {
    /// An owner device; `local` is the token file's ("This computer").
    Owner { device: DeviceId },
    /// `aloft` on the daemon's socket with no token: the person at a shell prompt.
    LocalShell,
    /// A guest, from a redeemed invite.
    Guest { id: GuestId },
    /// `aloft` from inside a terminal the daemon started, by that terminal's token.
    Agent { terminal: TerminalId },
    /// A plugin's backend on its own link; a project-scoped backend's project is part of who it is.
    Plugin { id: PluginId, project: Option<ProjectId> },
    /// `aloft` inside a program a plugin's backend started, by that program's token: the plugin, for its commands.
    PluginChild { id: PluginId, project: Option<ProjectId>, child: ChildId },
}

impl Identity {
    /// The plugin this identity acts for, if any.
    pub fn plugin(&self) -> Option<&PluginId> {
        match self {
            Identity::Plugin { id, .. } | Identity::PluginChild { id, .. } => Some(id),
            Identity::Owner { .. } | Identity::LocalShell | Identity::Guest { .. } | Identity::Agent { .. } => None,
        }
    }
}

/// Which of its project's terminals a guest sees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    /// Every terminal of the project, those opened later included.
    All,
    /// Only these.
    Only(BTreeSet<TerminalId>),
}

impl Scope {
    pub fn contains(&self, id: TerminalId) -> bool {
        match self {
            Scope::All => true,
            Scope::Only(ids) => ids.contains(&id),
        }
    }
}

/// What an identity may do right now, from its live record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Grant {
    /// An owner device. Only the trusted one (the token file's) widens access.
    Owner { trusted: bool },
    /// The person at a shell prompt on this machine: the trusted owner's rights.
    LocalShell,
    /// A guest who watches one project, within its scope, and the plugins it may see there (its project's closure).
    /// Guests never type (read-only in 3.1).
    /// `views`: its project's placements of a plugin in `plugins` (the closure); the layout shows those in the main
    /// area to a guest of every tab.
    Guest { project: ProjectId, scope: Scope, plugins: BTreeSet<PluginId>, views: BTreeSet<PlacementId> },
    /// An agent in one terminal. Never `access.*`. An isolated agent, or one whose origin is a guest's work or not
    /// known, gets no overlay or frame. A guest's work runs plugin commands only as that guest (its closure, its
    /// cause, refused once it is revoked: the command handler checks); any other isolated agent, and one of unknown
    /// origin, runs none: it has no guest to act for (fail closed).
    Agent { terminal: TerminalId, project: ProjectId, isolated: bool, origin: AgentOrigin },
    /// A plugin, from its stored record and approved grants.
    Plugin(PluginGrant),
}

/// Whose work started an agent's terminal, for its whole life.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentOrigin {
    /// An owner device or the local shell.
    Owner,
    Plugin(PluginId),
    /// Another agent, through a plugin's command or its own `aloft`.
    Agent(TerminalId),
    /// A guest's work: the agent is isolated, and acts for that guest.
    Guest {
        guest: GuestId,
        access: GuestAccess,
    },
    /// Not known: treated as a guest's (fail closed).
    Unknown,
}

impl Grant {
    /// An agent's grant from its terminal's record: a tab an adapter claims has its origin in the agent record (until
    /// that is read, `Unknown` and isolated); any other tab's origin is the identity that opened it.
    pub fn agent(terminal: TerminalId, project: ProjectId, claimed: bool, opener: &Identity) -> Grant {
        let origin = if claimed {
            AgentOrigin::Unknown
        } else {
            match opener {
                Identity::Owner { .. } | Identity::LocalShell => AgentOrigin::Owner,
                Identity::Plugin { id, .. } | Identity::PluginChild { id, .. } => AgentOrigin::Plugin(id.clone()),
                Identity::Agent { terminal } => AgentOrigin::Agent(*terminal),
                // Guests only watch: one that opened a terminal is not known how, so it stays narrow.
                Identity::Guest { id } => AgentOrigin::Guest { guest: id.clone(), access: GuestAccess::Read },
            }
        };
        let isolated = !matches!(origin, AgentOrigin::Owner | AgentOrigin::Plugin(_) | AgentOrigin::Agent(_));
        Grant::Agent { terminal, project, isolated, origin }
    }
}

/// An agent that may reach outside its own terminal (an overlay, a frame, a plugin's command): not isolated, and
/// started by an owner, a plugin or another agent.
fn agent_unbound(isolated: bool, origin: &AgentOrigin) -> bool {
    !isolated && matches!(origin, AgentOrigin::Owner | AgentOrigin::Plugin(_) | AgentOrigin::Agent(_))
}

/// A plugin's rights now: where it is on, what its approved grants allow, how it is connected, and for whom it acts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginGrant {
    pub id: PluginId,
    /// A project-scoped backend's project; `None` for an app-scoped one. A target with no project means this one.
    pub home: Option<ProjectId>,
    /// The projects it is turned on in (never empty: a plugin on in no project has no grant).
    pub on: BTreeSet<ProjectId>,
    pub rights: Rights,
    pub via: Via,
    /// Who caused the call being checked (the envelope's `for`); only a guest narrows.
    pub cause: Cause,
}

/// What a plugin's approved manifest and grants allow it beyond its own things.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Rights {
    /// The `capabilities.protocol` rights.
    pub protocol: BTreeSet<ProtocolRight>,
    /// A non-empty run list.
    pub run: bool,
    /// Any granted folder.
    pub files_read: bool,
    /// A folder granted for writing.
    pub files_write: bool,
    /// `net` holds `public`.
    pub net_public: bool,
    /// `net` names a `server` setting.
    pub net_server: bool,
    /// `capabilities.oauth` names a host.
    pub oauth: bool,
}

/// How a plugin's identity reached the daemon: its backend's link, or `aloft` in a program it started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    Link,
    Child,
}

/// For whom a plugin acts on a call: its own work, or the principal of the pending call it names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cause {
    Own,
    Owner,
    Guest,
    Agent,
    Shell,
    Plugin,
}

impl Cause {
    pub fn of(from: &CallFrom) -> Cause {
        // A guest's act further up a service chain narrows as that guest, whoever the principal is (the consumer).
        if from.is_guest() {
            return Cause::Guest;
        }
        match from.principal {
            FromPrincipal::Owner => Cause::Owner,
            FromPrincipal::Guest { .. } => Cause::Guest,
            FromPrincipal::Agent { .. } => Cause::Agent,
            FromPrincipal::LocalShell => Cause::Shell,
            FromPrincipal::Plugin { .. } => Cause::Plugin,
        }
    }
}

impl Grant {
    /// The grant for a call made for `cause` (a pending call's `From`): a plugin's narrows to that cause; any other
    /// grant has no cause and is unchanged.
    pub fn caused_by(self, cause: Option<&CallFrom>) -> Grant {
        match (self, cause) {
            (Grant::Plugin(mut p), Some(from)) => {
                p.cause = Cause::of(from);
                Grant::Plugin(p)
            }
            (grant, _) => grant,
        }
    }
}

/// What the `welcome` and the snapshot show a client about itself. Built from the grant, so `trusted` is the
/// record's.
pub fn principal_kind(who: &Identity, grant: &Grant) -> PrincipalKind {
    match (who, grant) {
        (Identity::Owner { device }, Grant::Owner { trusted }) => {
            PrincipalKind::Owner { device: device.clone(), trusted: *trusted }
        }
        (Identity::Guest { id }, Grant::Guest { project, .. }) => {
            PrincipalKind::Guest { guest: id.clone(), project: project.clone() }
        }
        (Identity::Agent { terminal }, Grant::Agent { project, .. }) => {
            PrincipalKind::Agent { terminal: *terminal, project: project.clone() }
        }
        (Identity::Plugin { id, project }, _) => PrincipalKind::Plugin { plugin: id.clone(), project: project.clone() },
        (Identity::PluginChild { id, project, .. }, _) => {
            PrincipalKind::PluginChild { plugin: id.clone(), project: project.clone() }
        }
        (Identity::LocalShell, _) => PrincipalKind::LocalShell,
        // A grant of another kind than the identity cannot come from a correct lookup; show the least.
        (Identity::Owner { device }, _) => PrincipalKind::Owner { device: device.clone(), trusted: false },
        (Identity::Guest { id }, _) => PrincipalKind::Guest { guest: id.clone(), project: ProjectId(String::new()) },
        (Identity::Agent { terminal }, _) => {
            PrincipalKind::Agent { terminal: *terminal, project: ProjectId(String::new()) }
        }
    }
}

/// A [`Target`] the daemon has looked up: what exists, and which project a terminal belongs to. A target that does
/// not resolve (an unknown project or terminal) has no `Resolved` at all, and the caller is refused before the
/// grant rule runs. A `Target::Layout` whose every item is in the project's layout resolves to its `Project`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolved {
    None,
    Project(ProjectId),
    /// A terminal, who opened it, where it is in its project's layout now, and whether it is the person's program for a
    /// file (ADR 0055), which its record says from the start and for its life.
    Terminal {
        id: TerminalId,
        project: ProjectId,
        opener: Identity,
        place: Place,
        private: bool,
    },
    /// An installed plugin.
    Plugin(PluginId),
    /// A view's placement: its plugin, its project (`None` for a settings page), and where it is now.
    View {
        placement: PlacementId,
        plugin: PluginId,
        project: Option<ProjectId>,
        place: Place,
    },
    /// A Browser page: its project, and who opened it.
    Page {
        page: agentloft_protocol::PageId,
        project: ProjectId,
        opener: Identity,
    },
    /// A room: its project, and the plugin that made it.
    Room {
        room: agentloft_protocol::RoomId,
        project: ProjectId,
        plugin: PluginId,
    },
    /// An open file's pane, and its project.
    File {
        file: agentloft_protocol::FileId,
        project: ProjectId,
    },
}

/// Looks a target up in the daemon's state. `None` means it does not exist, which refuses (fail closed).
pub trait Resolve {
    fn resolve(&self, target: &Target) -> Option<Resolved>;
}

/// Resolve plus the live grant of an identity: what the router and every outbox hold. Memory only, never the disk.
pub trait Lookup: Resolve + Send + Sync {
    /// The identity's grant now; `None` for a missing, ended or unknown record (nobody).
    fn grant(&self, who: &Identity) -> Option<Grant>;

    /// The cause of a call still pending to a plugin's backend: what a request's `for` names. `None` (no such call,
    /// or answered) refuses the request. Nothing is pending where no backends run.
    fn cause(&self, _who: &Identity, _call: CallId) -> Option<CallFrom> {
        None
    }
}

/// The trusted owner's rights: the token file's device and the local shell.
fn trusted(who: &Grant) -> bool {
    match who {
        Grant::Owner { trusted } => *trusted,
        Grant::LocalShell => true,
        Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_) => false,
    }
}

/// Any owner: every owner device and the local shell.
fn owner(who: &Grant) -> bool {
    match who {
        Grant::Owner { .. } | Grant::LocalShell => true,
        Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_) => false,
    }
}

/// A plugin's backend (never its child's `aloft`) where a target with `project` is: in its home project when it has
/// one (no project means that one, another is refused), else in a project it is on (no project: its own work).
fn plugin_reach(p: &PluginGrant, project: Option<&ProjectId>) -> bool {
    p.via == Via::Link
        && match (&p.home, project) {
            (Some(home), None) => p.on.contains(home),
            (Some(home), Some(project)) => home == project && p.on.contains(project),
            (None, None) => true,
            (None, Some(project)) => p.on.contains(project),
        }
}

/// Where a resolved target is, for a plugin: `None` for a target it may never reach by place (a plugin record).
fn target_project(target: &Resolved) -> Option<Option<&ProjectId>> {
    match target {
        Resolved::None => Some(None),
        Resolved::Project(p) => Some(Some(p)),
        Resolved::Terminal { project, .. }
        | Resolved::Page { project, .. }
        | Resolved::Room { project, .. }
        | Resolved::File { project, .. } => Some(Some(project)),
        Resolved::View { project, .. } => Some(project.as_ref()),
        Resolved::Plugin(_) => None,
    }
}

/// A plugin's right to a capability that needs `right`, at a target with no project or a project it may reach.
fn plugin_may(who: &Grant, target: &Resolved, right: impl Fn(&PluginGrant) -> bool) -> bool {
    match (who, target) {
        (Grant::Plugin(p), R::None | R::Project(_)) => {
            right(p) && target_project(target).is_some_and(|at| plugin_reach(p, at))
        }
        (
            Grant::Plugin(_),
            R::Terminal { .. } | R::View { .. } | R::Page { .. } | R::Room { .. } | R::File { .. } | R::Plugin(_),
        ) => false,
        (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. }, _) => false,
    }
}

/// A plugin acting for a guest is refused anything that writes, starts, signs in or leaves the machine.
fn not_for_a_guest(p: &PluginGrant) -> bool {
    p.cause != Cause::Guest
}

/// Whether a guest of `scope` may see a terminal of its project at all, wherever it is: never a `private` one, whatever
/// the scope ([`TabInfo::private`]). A program for a file: one open in the editor shows a guest no name or content, and
/// one open in nvim must not either (a shell in which the person starts nvim is a shell). An agent's installer, and an
/// agent that started signed out: a sign-in's link or code is the person's alone (ADR 0082). The grant rule and every
/// projection ask here.
fn guest_sees_terminal(scope: &Scope, id: TerminalId, private: bool) -> bool {
    scope.contains(id) && !private
}

use Resolved as R;

/// The grant rule: may `who` use `capability` on `target`? Exhaustive over capabilities and resolved targets, and
/// every arm names the principals it lets through, so a new variant of any of them needs a decision here.
pub fn allows(who: &Grant, capability: Capability, target: &Resolved) -> bool {
    let has = |right: ProtocolRight| move |p: &PluginGrant| p.rights.protocol.contains(&right);
    match capability {
        Capability::Connected => match who {
            Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_) => {
                true
            }
        },
        // Seeing a project: any owner; a guest only its own.
        Capability::ProjectRead => match (who, target) {
            (Grant::Owner { .. } | Grant::LocalShell, R::Project(_)) => true,
            (Grant::Guest { project: mine, .. }, R::Project(p)) => mine == p,
            (Grant::Agent { .. } | Grant::Plugin(_), _) => false,
            (
                _,
                R::None
                | R::Terminal { .. }
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
        },
        // Adding (no target) and removing (a project) projects: the owner's.
        Capability::ProjectManage => match target {
            R::None | R::Project(_) => owner(who),
            R::Terminal { .. } | R::Plugin(_) | R::View { .. } | R::Page { .. } | R::Room { .. } | R::File { .. } => {
                false
            }
        },
        // The project record is the owner's: a guest never renames it.
        Capability::ProjectEdit => match target {
            R::Project(_) => owner(who),
            R::None
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // Opening (on a project), closing, renaming and restarting (on a terminal) are the owner's; a guest never
        // starts or ends a process on the owner's machine. A plugin opens terminals by its own capability.
        Capability::TerminalManage => match target {
            R::Project(_) | R::Terminal { .. } => owner(who),
            R::None | R::Plugin(_) | R::View { .. } | R::Page { .. } | R::Room { .. } | R::File { .. } => false,
        },
        // Watching: any owner, or a guest for a terminal of its own project within its scope, while it is in the main
        // area (a panel's or the stack's terminal, and a file's program, are the owner's alone, whatever the scope).
        // Never a plugin: its `terminals.read` is names and state, never content.
        Capability::TerminalRead => match (who, target) {
            (Grant::Owner { .. } | Grant::LocalShell, R::Terminal { .. }) => true,
            (Grant::Guest { project: mine, scope, .. }, R::Terminal { id, project, place, private, .. }) => {
                mine == project && guest_sees_terminal(scope, *id, *private) && *place == Place::Main
            }
            (Grant::Agent { .. } | Grant::Plugin(_), _) => false,
            (
                _,
                R::None
                | R::Project(_)
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
        },
        // Typing and fit: the owner only. Guests are read-only in 3.1; typing guests come with the desktop app.
        Capability::TerminalWrite => match (who, target) {
            (Grant::Owner { .. } | Grant::LocalShell, R::Terminal { .. }) => true,
            (Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_), _) => false,
            (
                _,
                R::None
                | R::Project(_)
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
        },
        Capability::SettingsRead | Capability::SettingsEdit | Capability::AccessRead | Capability::AccessNarrow => {
            match target {
                R::None => owner(who),
                R::Project(_)
                | R::Terminal { .. }
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. } => false,
            }
        }
        // Inviting a watching guest into a project: any owner device (ADR 0010).
        Capability::AccessInvite => match target {
            R::Project(_) => owner(who),
            R::None
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // Widening access (pairing a device): the trusted device and the local shell only.
        Capability::AccessWiden => match target {
            R::None => trusted(who),
            R::Project(_)
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // Not even the trusted device: a page in the desktop app never moves the secrets' key.
        Capability::SecretsMove => match target {
            R::None => matches!(who, Grant::LocalShell),
            R::Project(_)
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // A project's layout, and closing a view's placement in it: the owner's. An agent, a guest and a plugin are
        // refused.
        Capability::LayoutEdit => match target {
            R::Project(_) | R::View { .. } => owner(who),
            R::None | R::Terminal { .. } | R::Plugin(_) | R::Page { .. } | R::Room { .. } | R::File { .. } => false,
        },
        // Opening an overlay: any owner, or an unbound agent in its own project. A guest never.
        Capability::OverlayOpen => match (who, target) {
            (Grant::Agent { project: home, isolated, origin, .. }, R::Project(p)) => {
                home == p && agent_unbound(*isolated, origin)
            }
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Plugin(_), R::Project(_)) => {
                owner(who)
            }
            (
                _,
                R::None
                | R::Terminal { .. }
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
        },
        // A frame's title and buttons, and closing an overlay: any owner, or an unbound agent in its own project for
        // its own terminal or one it opened. A guest never.
        Capability::FrameEdit => match (who, target) {
            (
                Grant::Agent { terminal: mine, project: home, isolated, origin },
                R::Terminal { id, project, opener, .. },
            ) => {
                home == project
                    && (id == mine || *opener == Identity::Agent { terminal: *mine })
                    && agent_unbound(*isolated, origin)
            }
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Plugin(_), R::Terminal { .. }) => {
                owner(who)
            }
            (
                _,
                R::None
                | R::Project(_)
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
        },
        // Opening a page, and listing pages (the handler gives an agent its own): any owner, or an unbound agent in its
        // own project. A guest never.
        Capability::BrowserOpen => match (who, target) {
            (Grant::Agent { project: home, isolated, origin, .. }, R::Project(p)) => {
                home == p && agent_unbound(*isolated, origin)
            }
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Plugin(_), R::Project(_)) => {
                owner(who)
            }
            (
                _,
                R::None
                | R::Terminal { .. }
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
        },
        // Reloading and closing a page: any owner, or the unbound agent that opened it.
        Capability::BrowserEdit => match (who, target) {
            (Grant::Agent { terminal: mine, project: home, isolated, origin }, R::Page { project, opener, .. }) => {
                home == project && *opener == Identity::Agent { terminal: *mine } && agent_unbound(*isolated, origin)
            }
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Plugin(_), R::Page { .. }) => {
                owner(who)
            }
            (
                _,
                R::None
                | R::Project(_)
                | R::Terminal { .. }
                | R::Plugin(_)
                | R::View { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
        },
        // A page in a window (a file's address holds the device's key): an owner's.
        Capability::BrowserUse => match target {
            R::Page { .. } => owner(who),
            R::None
            | R::Project(_)
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // Folders outside a project: the owner's. Widening also needs a window's approval (the handler).
        Capability::FoldersAllow => match target {
            R::Project(_) => owner(who),
            R::None
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // Opening a file: any owner, or an unbound agent in its own project (never where: the handler). A guest never, and
        // no plugin: it has the person's window do it (`HostFilesOpen`).
        Capability::FileOpen => match (who, target) {
            (Grant::Agent { project: home, isolated, origin, .. }, R::Project(p)) => {
                home == p && agent_unbound(*isolated, origin)
            }
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Plugin(_), R::Project(_)) => {
                owner(who)
            }
            (
                _,
                R::None
                | R::Terminal { .. }
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
        },
        // An open file's bytes and its pane, what a project's file opens with, and what goes to the Trash: an owner's. Never
        // an agent's, its own file's included: it has the disk, and never starts what the person's click would.
        Capability::FileUse => match target {
            R::File { .. } | R::Project(_) | R::None => owner(who),
            R::Terminal { .. } | R::Plugin(_) | R::View { .. } | R::Page { .. } | R::Room { .. } => false,
        },
        // Rooms, their messages and documents: any owner. An agent reads its own room by its own methods; a guest
        // learns nothing about any.
        Capability::RoomRead => match target {
            R::Project(_) | R::Room { .. } => owner(who),
            R::None | R::Terminal { .. } | R::Plugin(_) | R::View { .. } | R::Page { .. } | R::File { .. } => false,
        },
        // The person's say over a room, from a window of theirs. Not the local shell: an agent's program that shed its
        // terminal is one, and it must never resume a room.
        Capability::RoomManage => match (who, target) {
            (Grant::Owner { .. }, R::Room { .. }) => true,
            (
                Grant::Owner { .. },
                R::None
                | R::Project(_)
                | R::Terminal { .. }
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::File { .. },
            ) => false,
            (Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_), _) => false,
        },
        // An unbound agent's own room; the handler takes it from the caller's terminal.
        Capability::RoomUse => match (who, target) {
            (Grant::Agent { isolated, origin, .. }, R::None) => agent_unbound(*isolated, origin),
            (Grant::Agent { .. }, _) => false,
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Plugin(_), _) => false,
        },
        // Stopping the daemon and every program: the owner's.
        Capability::DaemonStop => match target {
            R::None => owner(who),
            R::Project(_)
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // Listing the machine's folders, to complete a project's folder: any owner, as adding a project is. A guest, an
        // agent and a plugin never: it reads the owner's disk outside every project.
        Capability::FoldersRead => match target {
            R::None => owner(who),
            R::Project(_)
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // The plugins page: the owner's, on the list or one plugin.
        Capability::PluginRead | Capability::PluginInstall => match target {
            R::None | R::Plugin(_) => owner(who),
            R::Project(_) | R::Terminal { .. } | R::View { .. } | R::Page { .. } | R::Room { .. } | R::File { .. } => {
                false
            }
        },
        // Turning a plugin on, its settings, guests, picks (a project's), restart and uninstall: the owner's.
        Capability::PluginManage => match target {
            R::Plugin(_) | R::Project(_) => owner(who),
            R::None | R::Terminal { .. } | R::View { .. } | R::Page { .. } | R::Room { .. } | R::File { .. } => false,
        },
        // Staging from a folder on this machine: the trusted device and the local shell.
        Capability::PluginLink => match target {
            R::None => trusted(who),
            R::Project(_)
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // A view's channel: any owner; a guest for a placement of its project's main area, of a plugin it may see,
        // when it sees every tab (a view is not a tab its scope can list). Never an agent or a plugin.
        Capability::ViewUse => match (who, target) {
            (Grant::Owner { .. } | Grant::LocalShell, R::View { .. } | R::Project(_)) => true,
            (Grant::Guest { project: mine, scope, plugins, .. }, R::View { plugin, project, place, .. }) => {
                project.as_ref() == Some(mine)
                    && *place == Place::Main
                    && plugins.contains(plugin)
                    && *scope == Scope::All
            }
            (Grant::Guest { project: mine, .. }, R::Project(p)) => mine == p,
            (Grant::Agent { .. } | Grant::Plugin(_), _) => false,
            (_, R::None | R::Terminal { .. } | R::Plugin(_) | R::Page { .. } | R::Room { .. } | R::File { .. }) => {
                false
            }
        },
        // Pressing a plugin's action: the owner's.
        Capability::ActionUse => match target {
            R::Project(_) => owner(who),
            R::None
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // A plugin's command: an owner, an unbound agent, the plugin's backend or a program it started. A guest never.
        Capability::CommandRun => match (who, target) {
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Plugin(_), R::None) => true,
            // A guest's work as that guest: the handler narrows it to the guest's closure and cause, live.
            (Grant::Agent { isolated, origin, .. }, R::None) => {
                agent_unbound(*isolated, origin) || matches!(origin, AgentOrigin::Guest { .. })
            }
            (Grant::Guest { .. }, _) => false,
            (
                _,
                R::Project(_)
                | R::Terminal { .. }
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
        },
        // A plugin's own things: its backend, where it may reach; its own placements; calls to itself.
        Capability::PluginSelf => match (who, target) {
            (Grant::Plugin(p), R::Plugin(id)) => p.via == Via::Link && &p.id == id,
            (Grant::Plugin(p), R::View { plugin, project, .. }) => &p.id == plugin && plugin_reach(p, project.as_ref()),
            (Grant::Plugin(p), R::None | R::Project(_)) => target_project(target).is_some_and(|at| plugin_reach(p, at)),
            (Grant::Plugin(_), R::Terminal { .. } | R::Page { .. } | R::Room { .. } | R::File { .. }) => false,
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. }, _) => false,
        },
        Capability::ProcessSpawn => plugin_may(who, target, |p| p.rights.run && not_for_a_guest(p)),
        Capability::FilesRead => plugin_may(who, target, |p| p.rights.files_read),
        Capability::FilesWrite => plugin_may(who, target, |p| p.rights.files_write && not_for_a_guest(p)),
        Capability::FilesOutside => plugin_may(who, target, has(ProtocolRight::FilesOutside)),
        Capability::HostFilesOpen => {
            plugin_may(who, target, |p| p.rights.protocol.contains(&ProtocolRight::FilesOpen) && not_for_a_guest(p))
        }
        Capability::NetPublic => plugin_may(who, target, |p| p.rights.net_public),
        Capability::NetServer => plugin_may(who, target, |p| p.rights.net_server && not_for_a_guest(p)),
        Capability::OAuthSignIn => plugin_may(who, target, |p| p.rights.oauth && not_for_a_guest(p)),
        Capability::Notify => plugin_may(who, target, has(ProtocolRight::Notify)),
        Capability::TransfersOffer => plugin_may(who, target, |p| {
            p.rights.protocol.contains(&ProtocolRight::TransfersOffer) && not_for_a_guest(p)
        }),
        Capability::LinksOpen => {
            plugin_may(who, target, |p| p.rights.protocol.contains(&ProtocolRight::LinksOpen) && not_for_a_guest(p))
        }
        // Opening a terminal in a project it may reach; closing one it opened. Neither for a guest.
        Capability::HostTerminalsOpen => match (who, target) {
            (Grant::Plugin(p), R::Terminal { project, opener, .. }) => {
                opener.plugin() == Some(&p.id) && not_for_a_guest(p) && plugin_reach(p, Some(project))
            }
            (Grant::Plugin(_), R::None | R::Project(_)) => plugin_may(who, target, |p| {
                p.rights.protocol.contains(&ProtocolRight::TerminalsOpen) && not_for_a_guest(p)
            }),
            (Grant::Plugin(_), R::Plugin(_) | R::View { .. } | R::Page { .. } | R::Room { .. } | R::File { .. }) => {
                false
            }
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. }, _) => false,
        },
        // A project's terminals by name and state.
        Capability::HostTerminalsRead => plugin_may(who, target, has(ProtocolRight::TerminalsRead)),
        // Bringing a terminal to the front for an owner's gesture.
        Capability::HostTerminalsReveal => match (who, target) {
            (Grant::Plugin(p), R::Terminal { project, .. }) => {
                p.rights.protocol.contains(&ProtocolRight::TerminalsRead)
                    && not_for_a_guest(p)
                    && plugin_reach(p, Some(project))
            }
            (
                Grant::Plugin(_),
                R::None
                | R::Project(_)
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. }, _) => false,
        },
        // Running a maker's installer, and putting the question off: the person's own act, from a window of theirs. Not the
        // local shell: an agent's program can be one. Never a guest, an agent or a plugin.
        Capability::AgentsInstall => match (who, target) {
            (Grant::Owner { .. }, R::None | R::Project(_)) => true,
            (Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_), _) => false,
            (
                Grant::Owner { .. },
                R::Terminal { .. } | R::Plugin(_) | R::View { .. } | R::Page { .. } | R::Room { .. } | R::File { .. },
            ) => false,
        },
        // The person's own sends to an agent and its queue: an owner's. The handler resolves the terminal.
        Capability::AgentsSend => match target {
            R::None => owner(who),
            R::Project(_)
            | R::Terminal { .. }
            | R::Plugin(_)
            | R::View { .. }
            | R::Page { .. }
            | R::Room { .. }
            | R::File { .. } => false,
        },
        // `aloft hook`: an agent, for its own terminal (the handler takes it from the grant). Isolated too: its status
        // is the person's to see. Nobody else, an owner included.
        Capability::AgentHook => match (who, target) {
            (Grant::Agent { .. }, R::None) => true,
            (
                Grant::Agent { .. },
                R::Project(_)
                | R::Terminal { .. }
                | R::Plugin(_)
                | R::View { .. }
                | R::Page { .. }
                | R::Room { .. }
                | R::File { .. },
            ) => false,
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Plugin(_), _) => false,
        },
        // Agents by name and status, in a project it reaches; an agent's latest reply, by its terminal there.
        Capability::HostAgentsRead => match (who, target) {
            (Grant::Plugin(p), R::Terminal { project, .. }) => {
                p.rights.protocol.contains(&ProtocolRight::AgentsRead) && plugin_reach(p, Some(project))
            }
            (Grant::Plugin(_), R::None | R::Project(_)) => plugin_may(who, target, has(ProtocolRight::AgentsRead)),
            (Grant::Plugin(_), R::Plugin(_) | R::View { .. } | R::Page { .. } | R::Room { .. } | R::File { .. }) => {
                false
            }
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. }, _) => false,
        },
        Capability::HostAgentsOpen => {
            plugin_may(who, target, |p| p.rights.protocol.contains(&ProtocolRight::AgentsOpen) && not_for_a_guest(p))
        }
        Capability::HostAgentsSend => {
            plugin_may(who, target, |p| p.rights.protocol.contains(&ProtocolRight::AgentsSend) && not_for_a_guest(p))
        }
        // Making a room, and working in one it made.
        Capability::HostRooms => match (who, target) {
            (Grant::Plugin(p), R::Room { project, plugin, .. }) => {
                plugin == &p.id
                    && p.rights.protocol.contains(&ProtocolRight::Rooms)
                    && not_for_a_guest(p)
                    && plugin_reach(p, Some(project))
            }
            (Grant::Plugin(_), R::None | R::Project(_)) => {
                plugin_may(who, target, |p| p.rights.protocol.contains(&ProtocolRight::Rooms) && not_for_a_guest(p))
            }
            (
                Grant::Plugin(_),
                R::Terminal { .. } | R::Plugin(_) | R::View { .. } | R::Page { .. } | R::File { .. },
            ) => false,
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. }, _) => false,
        },
    }
}

/// Whether a guest of every tab may watch this terminal: all that a plugin is told of while it acts for a guest. A guest
/// of some tabs causes no call (it uses no view), so no scope narrows this.
pub fn shown_to_guests(terminal: &Resolved) -> bool {
    let Resolved::Terminal { project, .. } = terminal else { return false };
    let (plugins, views) = (BTreeSet::new(), BTreeSet::new());
    let guest = Grant::Guest { project: project.clone(), scope: Scope::All, plugins, views };
    allows(&guest, Capability::TerminalRead, terminal)
}

/// An event's projection for a grant: what part of it that grant may see. A connection is sent an event only when
/// [`allows`] passes on its target, and then only what `view` returns (`None`: nothing). `Outbox::send_event` takes
/// only `Visible` events, so an event without a projection does not compile.
pub trait Visible: Event {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data>;

    /// For an event that restates a whole list or a whole item: what names it (`layout.changed`: its project;
    /// `terminal.changed`: its terminal). A guest is not sent the event when its projection equals the last one sent
    /// for that key, which would only tell it that something it cannot see changed.
    fn restates(_: &Self::Data) -> Option<String> {
        None
    }

    /// For an event that changes one item of a list another event restates (`terminal.changed`: a tab of its
    /// project's `layout.changed`): that event's topic and key. A guest's remembered list takes the item as sent, so a
    /// later restatement does not differ by a change it was already told of, and tell it only the moment of a change
    /// it cannot see. The item is matched by `terminal` in the list's `tabs`.
    fn amends(_: &Self::Data) -> Option<(&'static str, String)> {
        None
    }

    /// For an event whose `tabs` restate the items of another event (`layout.changed`: each tab's
    /// `terminal.changed`): that event's topic. A guest's memory of those items becomes the list's, and the items it
    /// no longer holds are forgotten, so a name the guest got in a list counts as told, and the memory holds only the
    /// tabs of the last list.
    fn lists() -> Option<&'static str> {
        None
    }
}

/// A tab as a guest sees it: no program or arguments, and no title a program set ("guest-visible text never carries a
/// host path"). Every field is named, so a new one reaches a guest only by a decision made here.
fn guest_tab(tab: &TabInfo) -> TabInfo {
    let TabInfo {
        terminal,
        project,
        title: _,
        kind,
        argv: _,
        run,
        state,
        frame: _,
        agent,
        file: _,
        install: _,
        sign_in: _,
        guest_title,
    } = tab;
    TabInfo {
        terminal: *terminal,
        project: project.clone(),
        title: guest_title.clone(),
        kind: *kind,
        argv: None,
        run: *run,
        state: state.clone(),
        frame: None,
        agent: agent.as_ref().map(guest_agent),
        file: None,
        install: None,
        sign_in: false,
        guest_title: guest_title.clone(),
    }
}

/// An agent as a guest sees it: which agent, its mark, its model's label and its status. Never its adapter, effort,
/// notes, queue, whether it is isolated, the name its opener gave it or which agent opened it: those are the owner's
/// words. Every field is named, so a new one reaches a guest only by a decision made here.
fn guest_agent(a: &TabAgent) -> TabAgent {
    let TabAgent {
        agent,
        label,
        mark,
        model,
        status,
        isolated: _,
        adapter: _,
        effort: _,
        why: _,
        queued: _,
        fresh_offer: _,
        name: _,
        opened_by: _,
    } = a;
    TabAgent {
        agent: agent.clone(),
        label: label.clone(),
        mark: mark.clone(),
        model: model.clone(),
        status: *status,
        isolated: false,
        adapter: None,
        effort: None,
        why: None,
        queued: 0,
        fresh_offer: false,
        name: None,
        opened_by: None,
    }
}

impl Visible for ProjectChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell => Some(data.clone()),
            Grant::Guest { project, .. } => (project == &data.id).then(|| {
                let mut p = data.clone();
                p.folder = None;
                p.ask_before_close = None;
                p
            }),
            Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

impl Visible for ProjectRemoved {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

/// A guest's tabs of its project: those its layout shows (in its scope, in the main area, no file's program), as a guest
/// sees them.
fn guest_tabs(tabs: &[TabInfo], project: &ProjectId, shown: &ProjectLayout) -> Vec<TabInfo> {
    let visible: BTreeSet<TerminalId> = crate::layout::terminals(&shown.layout).into_iter().collect();
    tabs.iter().filter(|t| &t.project == project && visible.contains(&t.terminal)).map(guest_tab).collect()
}

impl Visible for LayoutChanged {
    fn restates(data: &Self::Data) -> Option<String> {
        Some(data.project.0.clone())
    }

    fn lists() -> Option<&'static str> {
        Some(<TerminalChanged as agentloft_protocol::Event>::TOPIC)
    }

    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell => Some(data.clone()),
            Grant::Guest { project, scope, views, .. } => (project == &data.project).then(|| {
                let full = ProjectLayout {
                    project: project.clone(),
                    rev: data.rev,
                    layout: data.layout.clone(),
                    repaired: Vec::new(),
                };
                let shown = guest_layout(&full, &data.tabs, scope, views);
                let tabs = guest_tabs(&data.tabs, project, &shown);
                LayoutChangedData { project: project.clone(), rev: 0, layout: shown.layout, tabs }
            }),
            Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

/// A frame's press or end: to an owner, or to the agent the grant rule let through (its own terminal or one it
/// opened). Never to a guest.
impl Visible for FrameEvent {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell | Grant::Agent { .. } => Some(data.clone()),
            Grant::Guest { .. } | Grant::Plugin(_) => None,
        }
    }
}

impl Visible for TerminalChanged {
    fn restates(data: &Self::Data) -> Option<String> {
        Some(data.terminal.0.to_string())
    }

    fn amends(data: &Self::Data) -> Option<(&'static str, String)> {
        Some((<LayoutChanged as agentloft_protocol::Event>::TOPIC, data.project.0.clone()))
    }

    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell => Some(data.clone()),
            Grant::Guest { project, scope, .. } => (project == &data.project
                && guest_sees_terminal(scope, data.terminal, data.private()))
            .then(|| guest_tab(data)),
            Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

impl Visible for TerminalSize {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        (!matches!(who, Grant::Plugin(_))).then(|| data.clone())
    }
}

impl Visible for SettingsChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

impl Visible for agentloft_protocol::NetworkChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

impl Visible for AccessChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

/// The plugins' own events (`plugin.changed`, `plugin.removed`, `plugin.host`, `action.changed`): the owner's.
macro_rules! owner_only {
    ($($event:ty),*) => {$(
        impl Visible for $event {
            fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
                owner(who).then(|| data.clone())
            }
        }
    )*};
}

owner_only!(
    PluginChanged,
    PluginRemoved,
    SecretsChanged,
    HostChanged,
    ActionChanged,
    AgentsChanged,
    AgentsOutcome,
    agentloft_protocol::DownloadProgress,
    agentloft_protocol::CopyProgress
);

/// A view as a guest sees it: no opener, and no typed overlay's data (it can name a path on the owner's machine), and no
/// file's pane.
/// Every field is named, so a new one reaches a guest only by a decision made here.
fn guest_view(view: &ViewInfo) -> ViewInfo {
    let ViewInfo {
        placement,
        project,
        plugin,
        plugin_name,
        plugin_icon,
        view: name,
        place,
        title,
        badge,
        meta,
        backend,
        dirty,
        hosts,
        overlay_type: _,
        opener: _,
        keys,
        send_to: _,
        file: _,
        notes: _,
    } = view;
    ViewInfo {
        placement: *placement,
        project: project.clone(),
        plugin: plugin.clone(),
        plugin_name: plugin_name.clone(),
        plugin_icon: *plugin_icon,
        view: name.clone(),
        place: *place,
        title: title.clone(),
        badge: badge.clone(),
        meta: meta.clone(),
        backend: *backend,
        dirty: *dirty,
        hosts: hosts.clone(),
        overlay_type: None,
        opener: None,
        keys: keys.clone(),
        send_to: None,
        file: None,
        notes: None,
    }
}

/// A page as a guest sees it: that one is open. What it shows waits for the proxy (ADR 0041).
fn guest_page(page: &PageInfo) -> PageInfo {
    let PageInfo { id, project, address: _, title: _, state: _, opened_by: _, loads: _ } = page;
    PageInfo {
        id: *id,
        project: project.clone(),
        address: String::new(),
        title: String::new(),
        state: PageState::Waiting,
        opened_by: None,
        loads: 0,
    }
}

impl Visible for PageChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell => Some(data.clone()),
            // A guest learns of pages from its snapshot and its layout: the id there is all it may know.
            Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

/// An open file as a guest sees it: that one is open. Every field is named, so a new one reaches a guest only by a
/// decision made here.
fn guest_file(file: &FileInfo) -> FileInfo {
    let FileInfo {
        id,
        project,
        path: _,
        opener: _,
        line: _,
        preview: _,
        opened_by: _,
        generation: _,
        opens: _,
        agent_opens: _,
        typed_in: _,
        asks: _,
    } = file;
    FileInfo {
        id: *id,
        project: project.clone(),
        path: String::new(),
        opener: FileOpener::Card,
        line: None,
        preview: false,
        opened_by: None,
        generation: 0,
        opens: 0,
        agent_opens: 0,
        typed_in: None,
        asks: None,
    }
}

/// Which file a pane shows is the owner's: a guest learns that one is open from its snapshot and its layout.
impl Visible for FilePaneChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

impl Visible for FileChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

impl Visible for FileClosed {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

/// Rooms are the owner's: a guest, an agent and a plugin hear nothing.
impl Visible for RoomChanged {
    fn view(who: &Grant, data: &RoomChangedData) -> Option<RoomChangedData> {
        owner(who).then(|| data.clone())
    }
}

impl Visible for RoomDeleted {
    fn view(who: &Grant, data: &RoomDeletedData) -> Option<RoomDeletedData> {
        owner(who).then(|| data.clone())
    }
}

impl Visible for PageClosed {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell => Some(data.clone()),
            Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

/// Whether a guest may see a view's placement in a list (the snapshot): one of its project's main-area tabs, of a
/// plugin it may see, when it sees every tab. `allows` decides the same from the placement's live place.
fn guest_sees_view(view: &ViewInfo, project: &ProjectId, scope: &Scope, plugins: &BTreeSet<PluginId>) -> bool {
    view.project.as_ref() == Some(project)
        && view.place == ViewHost::Tab
        && plugins.contains(&view.plugin)
        && *scope == Scope::All
}

impl Visible for ViewChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell => Some(data.clone()),
            Grant::Guest { project, scope, plugins, .. } => guest_sees_view(&data.view, project, scope, plugins)
                .then(|| agentloft_protocol::ViewChangedData { view: guest_view(&data.view) }),
            Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

/// A view's removal reaches guests only as [`GuestViewRemoved`], sent when they could see the view before it closed
/// (D9): by the time this is sent the placement is gone, and nothing here could tell a hidden plugin's from a seen one.
impl Visible for ViewRemoved {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell => Some(data.clone()),
            Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

/// `view.removed` for a guest only: a view its guests can no longer see (their closure shrank) still exists for an
/// owner, whose window keeps it.
pub struct GuestViewRemoved;

impl agentloft_protocol::Event for GuestViewRemoved {
    const TOPIC: &'static str = <ViewRemoved as agentloft_protocol::Event>::TOPIC;
    const DOC: &'static str = <ViewRemoved as agentloft_protocol::Event>::DOC;
    const CAPABILITY: agentloft_protocol::Capability = <ViewRemoved as agentloft_protocol::Event>::CAPABILITY;
    type Data = <ViewRemoved as agentloft_protocol::Event>::Data;
    fn target(data: &Self::Data) -> Target {
        <ViewRemoved as agentloft_protocol::Event>::target(data)
    }
}

impl Visible for GuestViewRemoved {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            // A guest who sees only some tabs sees no views (`guest_sees_view`).
            Grant::Guest { project, scope, .. } => {
                (project == &data.project && *scope == Scope::All).then(|| data.clone())
            }
            Grant::Owner { .. } | Grant::LocalShell | Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

/// `view.changed` for a guest only: a view its guests may now see (their closure grew), which an owner had all along.
pub struct GuestViewChanged;

impl agentloft_protocol::Event for GuestViewChanged {
    const TOPIC: &'static str = <ViewChanged as agentloft_protocol::Event>::TOPIC;
    const DOC: &'static str = <ViewChanged as agentloft_protocol::Event>::DOC;
    const CAPABILITY: agentloft_protocol::Capability = <ViewChanged as agentloft_protocol::Event>::CAPABILITY;
    type Data = <ViewChanged as agentloft_protocol::Event>::Data;
    fn target(data: &Self::Data) -> Target {
        <ViewChanged as agentloft_protocol::Event>::target(data)
    }
}

impl Visible for GuestViewChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Guest { .. } => ViewChanged::view(who, data),
            Grant::Owner { .. } | Grant::LocalShell | Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

/// A view's messages and close question go to the one connection that attached it, owner or guest.
impl Visible for ViewMessage {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } => Some(data.clone()),
            Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

/// A close question's end goes to the owners' windows asked; a guest is never asked.
impl Visible for agentloft_protocol::ViewAskEnded {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell => Some(data.clone()),
            Grant::Guest { .. } | Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

impl Visible for ViewAskClose {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } => Some(data.clone()),
            Grant::Agent { .. } | Grant::Plugin(_) => None,
        }
    }
}

/// Opening a link, copying, focusing and revealing are done for an owner's client; a notice is the owner's.
impl Visible for ClientEffect {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

/// A question about the Trash goes to the one window that is asked, an owner's.
impl Visible for agentloft_protocol::TrashAsk {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

impl Visible for agentloft_protocol::TrashAskEnded {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

impl Visible for NoticeShow {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

/// A call to a plugin's backend: to that plugin's link alone.
impl Visible for PluginCall {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Plugin(p) => (p.via == Via::Link && p.id == data.plugin).then(|| data.clone()),
            Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. } => None,
        }
    }
}

/// The snapshot a grant may see, from the owner's full one: the same rule as the events. A guest gets its one
/// project (no folder), the tabs in its scope (no argv), the views it may see (no opener), and no settings, access,
/// recent folders, plugins or actions; an agent and a plugin get nothing but themselves.
pub fn view_snapshot(who: &Grant, full: &StateSnapshot) -> StateSnapshot {
    match who {
        Grant::Owner { .. } | Grant::LocalShell => full.clone(),
        Grant::Guest { project, scope, plugins, views } => {
            // No layout for its project: no tabs (fail closed).
            let layouts: Vec<ProjectLayout> = full
                .layouts
                .iter()
                .filter(|l| &l.project == project)
                .map(|l| guest_layout(l, &full.tabs, scope, views))
                .collect();
            let tabs = layouts.first().map(|shown| guest_tabs(&full.tabs, project, shown)).unwrap_or_default();
            // Those its layout shows: a page or a file in a panel or the stack is the owner's alone.
            let shown: BTreeSet<Leaf> = layouts.iter().flat_map(|l| crate::layout::leaves(&l.layout)).collect();
            StateSnapshot {
                seq: full.seq,
                me: full.me.clone(),
                projects: full
                    .projects
                    .iter()
                    .filter(|p| &p.id == project)
                    .map(|p| {
                        let mut p = p.clone();
                        p.folder = None;
                        p.ask_before_close = None;
                        p
                    })
                    .collect(),
                tabs,
                layouts,
                settings: None,
                access: None,
                recent: None,
                plugins: None,
                views: full
                    .views
                    .iter()
                    .filter(|v| guest_sees_view(v, project, scope, plugins))
                    .map(guest_view)
                    .collect(),
                pages: full.pages.iter().filter(|p| shown.contains(&p.id.into())).map(guest_page).collect(),
                // A guest learns nothing about rooms.
                rooms: Vec::new(),
                files: full.files.iter().filter(|f| shown.contains(&f.id.into())).map(guest_file).collect(),
                actions: None,
            }
        }
        // An agent gets nothing but itself; so does a plugin (it has its own methods, never the core's events).
        Grant::Agent { .. } | Grant::Plugin(_) => StateSnapshot {
            seq: full.seq,
            me: full.me.clone(),
            projects: Vec::new(),
            tabs: Vec::new(),
            layouts: Vec::new(),
            settings: None,
            access: None,
            recent: None,
            plugins: None,
            views: Vec::new(),
            pages: Vec::new(),
            rooms: Vec::new(),
            files: Vec::new(),
            actions: None,
        },
    }
}

#[cfg(test)]
mod tests;
