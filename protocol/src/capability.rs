use serde::Serialize;

use crate::methods::{LayoutItem, ProjectId, TerminalId};
use crate::plugin::{FileId, PageId, PlacementId, PluginId, RoomId};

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
    /// Open a page in a project's Browser, and list pages. An owner, or an unbound agent in its own project.
    BrowserOpen,
    /// Reload or close a page: an owner, or the agent that opened it.
    BrowserEdit,
    /// Show a page in a window: load it, type an address, report how it went. The owner's.
    BrowserUse,
    /// The folders outside a project it may show files from, or change them in. The owner's.
    FoldersAllow,
    /// Open a file of a project in its windows. An owner, or an unbound agent in its own project.
    FileOpen,
    /// An open file's pane in a window: read the file, keep, move or close the pane. The owner's.
    FileUse,
    /// See a project's rooms, their messages and documents. The owner's.
    RoomRead,
    /// Pause, resume, end and delete a room, remove a member, turn its automatic delivery off, show it. The person's,
    /// from a window: not even the local shell, which an agent's own program can reach.
    RoomManage,
    /// An agent's own room: join, leave, send, read, its documents. An unbound agent; nobody else.
    RoomUse,
    /// Stop the daemon and every program it runs.
    DaemonStop,
    /// Move the secret store's key between the key file and the keychain. The local shell's alone.
    SecretsMove,
    /// List the folders on the daemon's machine, to complete a project's folder as the person types it. The owner's.
    FoldersRead,
    /// See installed plugins, their settings, status, log and the index. The owner's.
    PluginRead,
    /// Turn a plugin on or off, its settings (not grants), guests, picks, restart, uninstall. The owner's.
    PluginManage,
    /// Stage and approve an install or update, and save a setting that grants. Any owner device.
    PluginInstall,
    /// Stage a plugin from a folder on this machine. Only the trusted device and the local shell.
    PluginLink,
    /// Attach to a view's placement and use its channel. A guest: a main-area tab of a plugin it may see.
    ViewUse,
    /// Press a plugin's action. The owner's.
    ActionUse,
    /// Run a plugin's command (`aloft <name>`): an owner, the local shell, an agent, a plugin's child.
    CommandRun,
    /// A plugin's backend acting on its own things, in a project where it is on.
    PluginSelf,
    /// A plugin's backend starting a program from its run list; never for a guest's cause.
    ProcessSpawn,
    /// A plugin's backend reading under a granted folder.
    FilesRead,
    /// A plugin's backend changing files under a folder granted for writing; never for a guest's cause.
    FilesWrite,
    /// A plugin's backend reading a file outside its folders, under core's outside-file rule.
    FilesOutside,
    /// A plugin's backend having a file of a project opened, or shown in the file manager, by the owner's click; never for
    /// a guest's cause.
    HostFilesOpen,
    /// A plugin's backend fetching any public address through the daemon.
    NetPublic,
    /// A plugin's backend asking the server whose address the person saved in its settings; never for a guest's cause.
    NetServer,
    /// A plugin's backend signing the person in at a provider; never for a guest's cause.
    OAuthSignIn,
    /// A plugin's backend showing a notice.
    Notify,
    /// A plugin's backend offering a download; never for a guest's cause.
    TransfersOffer,
    /// A plugin's backend opening an address in the person's browser; never for a guest's cause.
    LinksOpen,
    /// A plugin's backend opening a terminal in a project, or closing one it opened; never for a guest's cause.
    HostTerminalsOpen,
    /// A plugin's backend listing a project's terminals by name and state (never their content).
    HostTerminalsRead,
    /// A plugin's backend bringing a terminal to the front for an owner's gesture.
    HostTerminalsReveal,
    /// The person's own sends to an agent through the send gate, and its queue. Owners only: never an agent (it sends
    /// through a plugin's command), never a guest.
    AgentsSend,
    /// Run an agent's own installer, or put the question off. The person's, from a window: not even the local shell, which
    /// an agent's own program can reach.
    AgentsInstall,
    /// `aloft hook`: a terminal's agent reporting on its own terminal. Nobody else, an owner included.
    AgentHook,
    /// A plugin's backend seeing agents and their status, and an agent's latest reply.
    HostAgentsRead,
    /// A plugin's backend starting an agent; never for a guest's cause.
    HostAgentsOpen,
    /// A plugin's backend sending text to an agent through the send gate; never for a guest's cause.
    HostAgentsSend,
    /// A plugin's backend making rooms and working in its own; never for a guest's cause.
    HostRooms,
}

impl Capability {
    /// Every capability, for exhaustive tests.
    pub const ALL: [Capability; 57] = [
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
        Capability::BrowserOpen,
        Capability::BrowserEdit,
        Capability::BrowserUse,
        Capability::FoldersAllow,
        Capability::FileOpen,
        Capability::FileUse,
        Capability::RoomRead,
        Capability::RoomManage,
        Capability::RoomUse,
        Capability::DaemonStop,
        Capability::SecretsMove,
        Capability::FoldersRead,
        Capability::PluginRead,
        Capability::PluginManage,
        Capability::PluginInstall,
        Capability::PluginLink,
        Capability::ViewUse,
        Capability::ActionUse,
        Capability::CommandRun,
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
        Capability::AgentsSend,
        Capability::AgentsInstall,
        Capability::AgentHook,
        Capability::HostAgentsRead,
        Capability::HostAgentsOpen,
        Capability::HostAgentsSend,
        Capability::HostRooms,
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
            Capability::BrowserOpen => "browser.open",
            Capability::BrowserEdit => "browser.edit",
            Capability::BrowserUse => "browser.use",
            Capability::FoldersAllow => "folders.allow",
            Capability::FileOpen => "file.open",
            Capability::FileUse => "file.use",
            Capability::RoomRead => "room.read",
            Capability::RoomManage => "room.manage",
            Capability::RoomUse => "room.use",
            Capability::DaemonStop => "daemon.stop",
            Capability::SecretsMove => "secrets.move",
            Capability::FoldersRead => "folders.read",
            Capability::PluginRead => "plugin.read",
            Capability::PluginManage => "plugin.manage",
            Capability::PluginInstall => "plugin.install",
            Capability::PluginLink => "plugin.link",
            Capability::ViewUse => "view.use",
            Capability::ActionUse => "action.use",
            Capability::CommandRun => "command.run",
            Capability::PluginSelf => "plugin.self",
            Capability::ProcessSpawn => "process.spawn",
            Capability::FilesRead => "files.read",
            Capability::FilesWrite => "files.write",
            Capability::FilesOutside => "files.outside",
            Capability::HostFilesOpen => "host.files.open",
            Capability::NetPublic => "net.public",
            Capability::NetServer => "net.server",
            Capability::OAuthSignIn => "oauth.signIn",
            Capability::Notify => "notify",
            Capability::TransfersOffer => "transfers.offer",
            Capability::LinksOpen => "links.open",
            Capability::HostTerminalsOpen => "host.terminals.open",
            Capability::HostTerminalsRead => "host.terminals.read",
            Capability::HostTerminalsReveal => "host.terminals.reveal",
            Capability::AgentsSend => "agents.send",
            Capability::AgentsInstall => "agents.install",
            Capability::AgentHook => "agent.hook",
            Capability::HostAgentsRead => "host.agents.read",
            Capability::HostAgentsOpen => "host.agents.open",
            Capability::HostAgentsSend => "host.agents.send",
            Capability::HostRooms => "host.rooms",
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
    /// The method acts on one installed plugin.
    Plugin(PluginId),
    /// The method acts on one view placement; the daemon looks up its plugin, project and place.
    View(PlacementId),
    /// The method acts on one Browser page; the daemon looks up its project and who opened it.
    Page(PageId),
    /// The method acts on one room; the daemon looks up its project.
    Room(RoomId),
    /// The method acts on one open file's pane; the daemon looks up its project.
    File(FileId),
}
