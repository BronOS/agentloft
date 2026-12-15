//! Project methods, as far as the skeleton needs them: liveness and renaming. The SQLite store and its change
//! events replace the in-memory state in Step 3.1.

use agentloft_protocol::{PROTOCOL_VERSION, Ping, PingResult, ProjectRename, ProjectRenameResult};

use crate::router::Router;
use crate::state::State;

/// The longest project name accepted, in characters.
const MAX_NAME: usize = 200;

pub fn register(r: &mut Router<State>) {
    r.add::<Ping>(|_, _, _| Ok(PingResult { protocol: PROTOCOL_VERSION }));
    r.add::<ProjectRename>(|state: &State, _, p| {
        let name = p.name.trim();
        if name.is_empty() || name.chars().count() > MAX_NAME {
            return Err(format!("a project name is 1 to {MAX_NAME} characters").into());
        }
        let mut projects = state.projects.lock().expect("projects lock");
        // The router resolved the project, so it exists unless it vanished in between.
        let slot = projects.get_mut(&p.project).ok_or("no such project")?;
        slot.name = name.to_string();
        Ok(ProjectRenameResult { project: p.project, name: name.to_string() })
    });
}
