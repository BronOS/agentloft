use serde::Serialize;

use crate::methods::{LayoutItem, ProjectId, TerminalId};

/// A named right a method requires (foundations §2). Which principal holds which capability is the daemon's
/// grant rule (`daemon/src/access.rs`), not the protocol's: the protocol only says what each method needs.
///
/// Add a variant only together with its grant rule; the daemon's `allows` matches exhaustively, so a new
/// variant without a decision for every principal kind does not compile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Capability {
    /// Any authenticated caller: liveness, the caller's own snapshot (filtered), its own appearance report.
    Connected,
    /// See a project: its name and colour, its tab list. A guest, its own project only, never the folder.
    ProjectRead,
    /// Add or remove projects. The owner's.
    ProjectManage,
    /// Change a project's own record (name, colour, open). The owner's alone: a guest never edits the project record.
    ProjectEdit,
    /// Open a terminal in a project, close, rename or restart one.
    TerminalManage,
    /// Watch a terminal: attach, detach, report a viewport, and receive its frames and events.
    TerminalRead,
    /// A person's gestures on a terminal: its input, and "fit to this screen".
    TerminalWrite,
    /// Read the owner's settings.
    SettingsRead,
    /// Change the owner's settings.
    SettingsEdit,
    /// See devices, guests and invites.
    AccessRead,
    /// Invite a guest who can watch.
    AccessInvite,
    /// Narrow access: remove a guest or a device, revoke an invite.
    AccessNarrow,
    /// Widen access: pair a device. Only the trusted device and the local shell.
    AccessWiden,
    /// Change a project's layout: move, rename and dissolve its tabs, splits and groups.
    LayoutEdit,
    /// Open a program over a project's windows, in its stack of overlays.
    OverlayOpen,
    /// Set a frame's title and buttons, close an overlay, and hear its presses and its end.
    FrameEdit,
    /// Stop the daemon and every program it runs.
    DaemonStop,
}

impl Capability {
    /// Every capability, for exhaustive tests.
    pub const ALL: [Capability; 17] = [
        Capability::Connected,
        Capability::ProjectRead,
        Capability::ProjectManage,
        Capability::ProjectEdit,
        Capability::TerminalManage,
        Capability::TerminalRead,
        Capability::TerminalWrite,
        Capability::SettingsRead,
        Capability::SettingsEdit,
        Capability::AccessRead,
        Capability::AccessInvite,
        Capability::AccessNarrow,
        Capability::AccessWiden,
        Capability::LayoutEdit,
        Capability::OverlayOpen,
        Capability::FrameEdit,
        Capability::DaemonStop,
    ];

    /// The name used in the generated capability table and in `access.log`.
    pub fn name(self) -> &'static str {
        match self {
            Capability::Connected => "connected",
            Capability::ProjectRead => "project.read",
            Capability::ProjectManage => "project.manage",
            Capability::ProjectEdit => "project.edit",
            Capability::TerminalManage => "terminal.manage",
            Capability::TerminalRead => "terminal.read",
            Capability::TerminalWrite => "terminal.write",
            Capability::SettingsRead => "settings.read",
            Capability::SettingsEdit => "settings.edit",
            Capability::AccessRead => "access.read",
            Capability::AccessInvite => "access.invite",
            Capability::AccessNarrow => "access.narrow",
            Capability::AccessWiden => "access.widen",
            Capability::LayoutEdit => "layout.edit",
            Capability::OverlayOpen => "overlay.open",
            Capability::FrameEdit => "frame.edit",
            Capability::DaemonStop => "daemon.stop",
        }
    }
}

/// What a request or an event acts on, read out of its params or data by the method's own
/// [`crate::Method::target`] (or [`crate::Event::target`]). The grant check sees it after the daemon resolved it, so
/// a guest's right can be bound to its one project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    /// The method acts on nothing in particular.
    None,
    /// The method acts on one project.
    Project(ProjectId),
    /// The method acts on one terminal; the daemon looks up which project it belongs to.
    Terminal(TerminalId),
    /// The method acts on a project's layout and names these terminals and nodes in it. Every one must be in that
    /// project's layout, or the target does not resolve: the call is refused as for an unknown target.
    Layout { project: ProjectId, items: Vec<LayoutItem> },
}
