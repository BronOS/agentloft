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
    AccessChanged, Capability, DeviceId, Event, FrameEvent, GuestId, LayoutChanged, LayoutChangedData, PrincipalKind,
    ProjectChanged, ProjectId, ProjectLayout, ProjectRemoved, SettingsChanged, StateSnapshot, TabInfo, Target,
    TerminalChanged, TerminalId, TerminalSize,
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
    /// A guest who watches one project, within its scope. Guests never type (read-only in 3.1).
    Guest { project: ProjectId, scope: Scope },
    /// An agent in one terminal: in 3.1, liveness only. Never `access.*`.
    Agent { terminal: TerminalId, project: ProjectId },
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
    /// A terminal, who opened it, and where it is in its project's layout now.
    Terminal {
        id: TerminalId,
        project: ProjectId,
        opener: Identity,
        place: Place,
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
}

/// The trusted owner's rights: the token file's device and the local shell.
fn trusted(who: &Grant) -> bool {
    match who {
        Grant::Owner { trusted } => *trusted,
        Grant::LocalShell => true,
        Grant::Guest { .. } | Grant::Agent { .. } => false,
    }
}

/// Any owner: every owner device and the local shell.
fn owner(who: &Grant) -> bool {
    match who {
        Grant::Owner { .. } | Grant::LocalShell => true,
        Grant::Guest { .. } | Grant::Agent { .. } => false,
    }
}

/// The grant rule: may `who` use `capability` on `target`? Exhaustive over capabilities and resolved targets, and
/// every arm names the principals it lets through, so a new variant of any of them needs a decision here.
pub fn allows(who: &Grant, capability: Capability, target: &Resolved) -> bool {
    use Resolved as R;
    match capability {
        Capability::Connected => match who {
            Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. } | Grant::Agent { .. } => true,
        },
        // Seeing a project: any owner; a guest only its own.
        Capability::ProjectRead => match (who, target) {
            (Grant::Owner { .. } | Grant::LocalShell, R::Project(_)) => true,
            (Grant::Guest { project: mine, .. }, R::Project(p)) => mine == p,
            (Grant::Agent { .. }, _) => false,
            (_, R::None | R::Terminal { .. }) => false,
        },
        // Adding (no target) and removing (a project) projects: the owner's.
        Capability::ProjectManage => match target {
            R::None | R::Project(_) => owner(who),
            R::Terminal { .. } => false,
        },
        // The project record is the owner's: a guest never renames it.
        Capability::ProjectEdit => match target {
            R::Project(_) => owner(who),
            R::None | R::Terminal { .. } => false,
        },
        // Opening (on a project), closing, renaming and restarting (on a terminal) are the owner's; a guest never
        // starts or ends a process on the owner's machine.
        Capability::TerminalManage => match target {
            R::Project(_) | R::Terminal { .. } => owner(who),
            R::None => false,
        },
        // Watching: any owner, or a guest for a terminal of its own project within its scope, while it is in the main
        // area (a panel's or the stack's terminal is the owner's alone, whatever the scope).
        Capability::TerminalRead => match (who, target) {
            (Grant::Owner { .. } | Grant::LocalShell, R::Terminal { .. }) => true,
            (Grant::Guest { project: mine, scope }, R::Terminal { id, project, place, .. }) => {
                mine == project && scope.contains(*id) && *place == Place::Main
            }
            (Grant::Agent { .. }, _) => false,
            (_, R::None | R::Project(_)) => false,
        },
        // Typing and fit: the owner only. Guests are read-only in 3.1; typing guests come with the desktop app.
        Capability::TerminalWrite => match (who, target) {
            (Grant::Owner { .. } | Grant::LocalShell, R::Terminal { .. }) => true,
            (Grant::Guest { .. } | Grant::Agent { .. }, _) => false,
            (_, R::None | R::Project(_)) => false,
        },
        Capability::SettingsRead | Capability::SettingsEdit | Capability::AccessRead | Capability::AccessNarrow => {
            match target {
                R::None => owner(who),
                R::Project(_) | R::Terminal { .. } => false,
            }
        }
        // Inviting a watching guest into a project: any owner device (ADR 0010).
        Capability::AccessInvite => match target {
            R::Project(_) => owner(who),
            R::None | R::Terminal { .. } => false,
        },
        // Widening access (pairing a device): the trusted device and the local shell only.
        Capability::AccessWiden => match target {
            R::None => trusted(who),
            R::Project(_) | R::Terminal { .. } => false,
        },
        // A project's layout: the owner's. An agent and a guest are refused.
        Capability::LayoutEdit => match target {
            R::Project(_) => owner(who),
            R::None | R::Terminal { .. } => false,
        },
        // Opening an overlay: any owner, or an agent in its own project. A guest never.
        Capability::OverlayOpen => match (who, target) {
            (Grant::Agent { project: home, .. }, R::Project(p)) => home == p,
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. }, R::Project(_)) => owner(who),
            (_, R::None | R::Terminal { .. }) => false,
        },
        // A frame's title and buttons, and closing an overlay: any owner, or an agent in its own project for its own
        // terminal or one it opened. A guest never.
        Capability::FrameEdit => match (who, target) {
            (Grant::Agent { terminal: mine, project: home }, R::Terminal { id, project, opener, .. }) => {
                home == project && (id == mine || *opener == Identity::Agent { terminal: *mine })
            }
            (Grant::Owner { .. } | Grant::LocalShell | Grant::Guest { .. }, R::Terminal { .. }) => owner(who),
            (_, R::None | R::Project(_)) => false,
        },
        // Stopping the daemon and every program: the owner's.
        Capability::DaemonStop => match target {
            R::None => owner(who),
            R::Project(_) | R::Terminal { .. } => false,
        },
    }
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
/// host path").
fn guest_tab(tab: &TabInfo) -> TabInfo {
    TabInfo { argv: None, title: tab.guest_title.clone(), frame: None, ..tab.clone() }
}

impl Visible for ProjectChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell => Some(data.clone()),
            Grant::Guest { project, .. } => (project == &data.id).then(|| {
                let mut p = data.clone();
                p.folder = None;
                p
            }),
            Grant::Agent { .. } => None,
        }
    }
}

impl Visible for ProjectRemoved {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

/// A guest's tabs of its project: those its layout shows (in its scope, in the main area), as a guest sees them.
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
            Grant::Guest { project, scope } => (project == &data.project).then(|| {
                let full = ProjectLayout {
                    project: project.clone(),
                    rev: data.rev,
                    layout: data.layout.clone(),
                    repaired: Vec::new(),
                };
                let shown = guest_layout(&full, scope);
                let tabs = guest_tabs(&data.tabs, project, &shown);
                LayoutChangedData { project: project.clone(), rev: 0, layout: shown.layout, tabs }
            }),
            Grant::Agent { .. } => None,
        }
    }
}

/// A frame's press or end: to an owner, or to the agent the grant rule let through (its own terminal or one it
/// opened). Never to a guest.
impl Visible for FrameEvent {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        match who {
            Grant::Owner { .. } | Grant::LocalShell | Grant::Agent { .. } => Some(data.clone()),
            Grant::Guest { .. } => None,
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
            Grant::Guest { project, scope } => {
                (project == &data.project && scope.contains(data.terminal)).then(|| guest_tab(data))
            }
            Grant::Agent { .. } => None,
        }
    }
}

impl Visible for TerminalSize {
    fn view(_: &Grant, data: &Self::Data) -> Option<Self::Data> {
        Some(data.clone())
    }
}

impl Visible for SettingsChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

impl Visible for AccessChanged {
    fn view(who: &Grant, data: &Self::Data) -> Option<Self::Data> {
        owner(who).then(|| data.clone())
    }
}

/// The snapshot a grant may see, from the owner's full one: the same rule as the events. A guest gets its one
/// project (no folder), the tabs in its scope (no argv), and no settings, access or recent folders; an agent gets
/// nothing but itself.
pub fn view_snapshot(who: &Grant, full: &StateSnapshot) -> StateSnapshot {
    match who {
        Grant::Owner { .. } | Grant::LocalShell => full.clone(),
        Grant::Guest { project, scope } => {
            // No layout for its project: no tabs (fail closed).
            let layouts: Vec<ProjectLayout> =
                full.layouts.iter().filter(|l| &l.project == project).map(|l| guest_layout(l, scope)).collect();
            let tabs = layouts.first().map(|shown| guest_tabs(&full.tabs, project, shown)).unwrap_or_default();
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
                        p
                    })
                    .collect(),
                tabs,
                layouts,
                settings: None,
                access: None,
                recent: None,
            }
        }
        Grant::Agent { .. } => StateSnapshot {
            seq: full.seq,
            me: full.me.clone(),
            projects: Vec::new(),
            tabs: Vec::new(),
            layouts: Vec::new(),
            settings: None,
            access: None,
            recent: None,
        },
    }
}

#[cfg(test)]
mod tests;
