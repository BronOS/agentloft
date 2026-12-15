//! The daemon's state, as far as the skeleton needs it: projects (an id, a name and a folder) and the terminals'
//! registry, in memory. The SQLite store and its change events replace the projects half in Step 3.1.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use agentloft_protocol::{ProjectId, Target, TerminalId};

use crate::access::{Resolve, Resolved};

/// A project: its display name and the folder its terminals start in (none: a terminal cannot be opened there).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Project {
    pub name: String,
    pub dir: Option<PathBuf>,
}

/// What the daemon knows about one open terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalEntry {
    /// The project the terminal was opened in; the grant rule binds a guest's rights to it.
    pub project: ProjectId,
}

#[derive(Default)]
pub struct State {
    pub projects: Mutex<HashMap<ProjectId, Project>>,
    pub terminals: Mutex<HashMap<TerminalId, TerminalEntry>>,
}

impl Resolve for State {
    fn resolve(&self, target: &Target) -> Option<Resolved> {
        match target {
            Target::None => Some(Resolved::None),
            Target::Project(id) => {
                self.projects.lock().expect("projects lock").contains_key(id).then(|| Resolved::Project(id.clone()))
            }
            Target::Terminal(id) => self
                .terminals
                .lock()
                .expect("terminals lock")
                .get(id)
                .map(|t| Resolved::Terminal { id: *id, project: t.project.clone() }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> State {
        let s = State::default();
        s.projects.lock().unwrap().insert(ProjectId("p1".into()), Project { name: "One".into(), dir: None });
        s.terminals.lock().unwrap().insert(TerminalId(3), TerminalEntry { project: ProjectId("p1".into()) });
        s
    }

    #[test]
    fn known_targets_resolve() {
        let s = state();
        assert_eq!(s.resolve(&Target::None), Some(Resolved::None));
        assert_eq!(
            s.resolve(&Target::Project(ProjectId("p1".into()))),
            Some(Resolved::Project(ProjectId("p1".into())))
        );
        assert_eq!(
            s.resolve(&Target::Terminal(TerminalId(3))),
            Some(Resolved::Terminal { id: TerminalId(3), project: ProjectId("p1".into()) })
        );
    }

    #[test]
    fn unknown_targets_do_not_resolve() {
        let s = state();
        assert_eq!(s.resolve(&Target::Project(ProjectId("nope".into()))), None);
        assert_eq!(s.resolve(&Target::Terminal(TerminalId(4))), None);
    }
}
