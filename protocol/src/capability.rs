use serde::Serialize;

use crate::methods::ProjectId;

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
}

impl Capability {
    /// The name used in the generated capability table and in `access.log`.
    pub fn name(self) -> &'static str {
        match self {
            Capability::Connected => "connected",
            Capability::ProjectEdit => "project.edit",
        }
    }
}

/// What a request acts on, read out of its params by the method's own [`crate::Method::target`]. The grant
/// check sees it, so a guest's right can be bound to its one project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    /// The method acts on nothing in particular.
    None,
    /// The method acts on one project.
    Project(ProjectId),
}
