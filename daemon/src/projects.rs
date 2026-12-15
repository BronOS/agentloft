//! Projects, as far as the skeleton needs them: an id and a name, in memory. The SQLite store and its change
//! events replace this in Step 3.1.

use std::collections::HashMap;
use std::sync::Mutex;

use agentloft_protocol::{PROTOCOL_VERSION, Ping, PingResult, ProjectId, ProjectRename, ProjectRenameResult};

use crate::router::Router;

/// The longest project name accepted, in characters.
const MAX_NAME: usize = 200;

#[derive(Default)]
pub struct State {
    pub projects: Mutex<HashMap<ProjectId, String>>,
}

/// The daemon's router with every protocol method's handler; `main` refuses to start if one is missing.
pub fn router() -> Router<State> {
    let mut r = Router::default();
    r.add::<Ping>(|_, _, _| Ok(PingResult { protocol: PROTOCOL_VERSION }));
    r.add::<ProjectRename>(|state: &State, _, p| {
        let name = p.name.trim();
        if name.is_empty() || name.chars().count() > MAX_NAME {
            return Err(format!("a project name is 1 to {MAX_NAME} characters"));
        }
        let mut projects = state.projects.lock().expect("projects lock");
        let slot = projects.get_mut(&p.project).ok_or("no such project")?;
        *slot = name.to_string();
        Ok(ProjectRenameResult { project: p.project, name: name.to_string() })
    });
    r
}
