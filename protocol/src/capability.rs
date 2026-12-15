use serde::Serialize;

use crate::methods::{ProjectId, TerminalId};

/// A named right a method requires (foundations §2). Which principal holds which capability is the daemon's
/// grant rule (`daemon/src/access.rs`), not the protocol's: the protocol only says what each method needs.
///
/// Add a variant only together with its grant rule; the daemon's `allows` matches exhaustively, so a new
/// variant without a decision for every principal kind does not compile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Capability {
    /// Any authenticated caller: liveness and version checks that reveal nothing.
    Connected,
    /// Change a project's own record (its name). The owner's alone: a guest never edits the project record.
    ProjectEdit,
    /// Open a terminal in a project, or close one.
    TerminalManage,
    /// Watch a terminal: attach, detach, report a viewport, and receive its frames and events.
    TerminalRead,
    /// A person's gestures on a terminal: its input, and "fit to this screen".
    TerminalWrite,
}

impl Capability {
    /// The name used in the generated capability table and in `access.log`.
    pub fn name(self) -> &'static str {
        match self {
            Capability::Connected => "connected",
            Capability::ProjectEdit => "project.edit",
            Capability::TerminalManage => "terminal.manage",
            Capability::TerminalRead => "terminal.read",
            Capability::TerminalWrite => "terminal.write",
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
}
