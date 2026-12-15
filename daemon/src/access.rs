//! Who a caller is and what they may do (foundations §2). The principal comes from the connection the daemon
//! authenticated (`server.rs`), never from a payload; `allows` is the one grant rule, consulted on every call and
//! on every event a connection is sent.

use agentloft_protocol::{Capability, PrincipalKind, ProjectId, Target, TerminalId};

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

/// A [`Target`] the daemon has looked up: what exists, and which project a terminal belongs to. A target that does
/// not resolve (an unknown project or terminal) has no `Resolved` at all, and the caller is refused before the
/// grant rule runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolved {
    None,
    Project(ProjectId),
    Terminal { id: TerminalId, project: ProjectId },
}

/// Looks a target up in the daemon's state. `None` means it does not exist, which refuses (fail closed).
pub trait Resolve {
    fn resolve(&self, target: &Target) -> Option<Resolved>;
}

/// The grant rule: may `who` use `capability` on `target`? Exhaustive over capabilities, principals and resolved
/// targets, so a new variant of any of them does not compile until it has a decision here.
pub fn allows(who: &Principal, capability: Capability, target: &Resolved) -> bool {
    match capability {
        Capability::Connected => match who {
            Principal::Owner | Principal::Guest { .. } => true,
        },
        // The project record is the owner's: a guest, write or not, never renames it. The target is checked
        // all the same, so the rule stays right when a project-bound right is added beside it.
        Capability::ProjectEdit => match (who, target) {
            (Principal::Owner, Resolved::Project(_)) => true,
            (Principal::Owner, Resolved::None | Resolved::Terminal { .. }) => false,
            (Principal::Guest { .. }, _) => false,
        },
        // Opening (on a project) and closing (on a terminal) are the owner's; a guest never starts or ends a
        // process on the owner's machine.
        Capability::TerminalManage => match (who, target) {
            (Principal::Owner, Resolved::Project(_) | Resolved::Terminal { .. }) => true,
            (Principal::Owner, Resolved::None) => false,
            (Principal::Guest { .. }, _) => false,
        },
        // Watching: the owner, or a guest for a terminal of its own project.
        Capability::TerminalRead => match (who, target) {
            (Principal::Owner, Resolved::Terminal { .. }) => true,
            (Principal::Guest { project: mine, .. }, Resolved::Terminal { project, .. }) => mine == project,
            (_, Resolved::None | Resolved::Project(_)) => false,
        },
        // Typing and fit: the owner, or a write guest for a terminal of its own project. A read guest never.
        Capability::TerminalWrite => match (who, target) {
            (Principal::Owner, Resolved::Terminal { .. }) => true,
            (Principal::Guest { project: mine, write: true }, Resolved::Terminal { project, .. }) => mine == project,
            (Principal::Guest { write: false, .. }, Resolved::Terminal { .. }) => false,
            (_, Resolved::None | Resolved::Project(_)) => false,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(id: &str) -> Resolved {
        Resolved::Project(ProjectId(id.into()))
    }

    fn terminal(project: &str) -> Resolved {
        Resolved::Terminal { id: TerminalId(1), project: ProjectId(project.into()) }
    }

    fn guest(project: &str, write: bool) -> Principal {
        Principal::Guest { project: ProjectId(project.into()), write }
    }

    /// Every principal the rule distinguishes, against a terminal and project of `p1`.
    fn read_guest() -> Principal {
        guest("p1", false)
    }
    fn write_guest() -> Principal {
        guest("p1", true)
    }
    /// Guests of another project, read and write.
    fn strangers() -> [Principal; 2] {
        [guest("p2", false), guest("p2", true)]
    }

    #[test]
    fn everyone_connected_may_ping() {
        for who in [Principal::Owner, read_guest(), write_guest()] {
            assert!(allows(&who, Capability::Connected, &Resolved::None), "{who:?}");
        }
    }

    #[test]
    fn only_the_owner_edits_a_project() {
        assert!(allows(&Principal::Owner, Capability::ProjectEdit, &project("p1")));
        for who in [read_guest(), write_guest()] {
            assert!(!allows(&who, Capability::ProjectEdit, &project("p1")), "{who:?} on its own project");
            assert!(!allows(&who, Capability::ProjectEdit, &project("p2")), "{who:?} on another project");
        }
    }

    #[test]
    fn a_project_right_without_a_project_is_refused() {
        assert!(!allows(&Principal::Owner, Capability::ProjectEdit, &Resolved::None));
        assert!(!allows(&Principal::Owner, Capability::ProjectEdit, &terminal("p1")));
    }

    #[test]
    fn only_the_owner_opens_and_closes_terminals() {
        assert!(allows(&Principal::Owner, Capability::TerminalManage, &project("p1")), "open");
        assert!(allows(&Principal::Owner, Capability::TerminalManage, &terminal("p1")), "close");
        assert!(!allows(&Principal::Owner, Capability::TerminalManage, &Resolved::None));
        for who in [read_guest(), write_guest()].into_iter().chain(strangers()) {
            for target in [project("p1"), terminal("p1"), project("p2"), terminal("p2")] {
                assert!(!allows(&who, Capability::TerminalManage, &target), "{who:?} on {target:?}");
            }
        }
    }

    #[test]
    fn reading_a_terminal_is_the_owners_and_its_projects_guests() {
        assert!(allows(&Principal::Owner, Capability::TerminalRead, &terminal("p1")));
        assert!(allows(&Principal::Owner, Capability::TerminalRead, &terminal("p2")));
        for who in [read_guest(), write_guest()] {
            assert!(allows(&who, Capability::TerminalRead, &terminal("p1")), "{who:?} on its own terminal");
            assert!(!allows(&who, Capability::TerminalRead, &terminal("p2")), "{who:?} on another project's");
        }
        for who in strangers() {
            assert!(!allows(&who, Capability::TerminalRead, &terminal("p1")), "{who:?}");
        }
    }

    #[test]
    fn writing_a_terminal_is_the_owners_and_its_projects_write_guests() {
        assert!(allows(&Principal::Owner, Capability::TerminalWrite, &terminal("p1")));
        assert!(allows(&write_guest(), Capability::TerminalWrite, &terminal("p1")));
        assert!(!allows(&write_guest(), Capability::TerminalWrite, &terminal("p2")), "another project's");
        assert!(!allows(&read_guest(), Capability::TerminalWrite, &terminal("p1")), "a read guest never writes");
        for who in strangers() {
            assert!(!allows(&who, Capability::TerminalWrite, &terminal("p1")), "{who:?}");
        }
    }

    /// Terminal rights need a terminal: a project or no target never grants them, to anyone.
    #[test]
    fn terminal_rights_without_a_terminal_are_refused() {
        for capability in [Capability::TerminalRead, Capability::TerminalWrite] {
            for who in [Principal::Owner, read_guest(), write_guest()] {
                for target in [Resolved::None, project("p1")] {
                    assert!(!allows(&who, capability, &target), "{who:?} {capability:?} on {target:?}");
                }
            }
        }
    }
}
