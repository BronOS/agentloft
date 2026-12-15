//! Who a caller is and what they may do (foundations §2). The principal comes from the connection the daemon
//! authenticated (`server.rs`), never from a payload; `allows` is the one grant rule, consulted on every call.

use agentloft_protocol::{Capability, PrincipalKind, ProjectId, Target};

/// A caller as the daemon decided it at `hello`. Only the kinds the skeleton authenticates exist so far
/// (plugins, agents and the local shell arrive with their transports in Step 3); `allows` matches
/// exhaustively, so each new kind needs a decision for every capability.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Principal {
    /// An owner device.
    Owner,
    /// A guest invited into one project.
    Guest { project: ProjectId, write: bool },
}

impl Principal {
    /// What the `welcome` shows the client. It grants nothing: every call is checked again here.
    pub fn kind(&self) -> PrincipalKind {
        match self {
            Principal::Owner => PrincipalKind::Owner,
            Principal::Guest { write, .. } => PrincipalKind::Guest { write: *write },
        }
    }
}

/// The grant rule: may `who` use `capability` on `target`? Exhaustive over capabilities and principals, so a
/// new variant of either does not compile until it has a decision here.
pub fn allows(who: &Principal, capability: Capability, target: &Target) -> bool {
    match capability {
        Capability::Connected => match who {
            Principal::Owner | Principal::Guest { .. } => true,
        },
        // The project record is the owner's: a guest, write or not, never renames it. The target is checked
        // all the same, so the rule stays right when a project-bound right is added beside it.
        Capability::ProjectEdit => match (who, target) {
            (Principal::Owner, Target::Project(_)) => true,
            (Principal::Owner, Target::None) => false,
            (Principal::Guest { .. }, _) => false,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(id: &str) -> Target {
        Target::Project(ProjectId(id.into()))
    }

    fn guest(write: bool) -> Principal {
        Principal::Guest { project: ProjectId("p1".into()), write }
    }

    #[test]
    fn everyone_connected_may_ping() {
        for who in [Principal::Owner, guest(false), guest(true)] {
            assert!(allows(&who, Capability::Connected, &Target::None), "{who:?}");
        }
    }

    #[test]
    fn only_the_owner_edits_a_project() {
        assert!(allows(&Principal::Owner, Capability::ProjectEdit, &p("p1")));
        for who in [guest(false), guest(true)] {
            assert!(!allows(&who, Capability::ProjectEdit, &p("p1")), "{who:?} on its own project");
            assert!(!allows(&who, Capability::ProjectEdit, &p("p2")), "{who:?} on another project");
        }
    }

    #[test]
    fn a_project_right_without_a_project_is_refused() {
        assert!(!allows(&Principal::Owner, Capability::ProjectEdit, &Target::None));
    }
}
