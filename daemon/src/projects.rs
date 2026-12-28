//! Project methods: liveness, and adding, changing and removing projects through the project store.

use std::path::{Path, PathBuf};

use agentloft_protocol::{
    Empty, PROTOCOL_VERSION, Ping, PingResult, ProjectAdd, ProjectId, ProjectInfo, ProjectRemove, ProjectUpdate,
};

use crate::ports::{Ending, ProjectChange};
use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<Ping>(|_, _, _| Ok(PingResult { protocol: PROTOCOL_VERSION }));
    r.add::<ProjectAdd>(|state: &State, _, p| add(state, &p.folder, home().as_deref()));
    r.add::<ProjectUpdate>(|state: &State, _, p| {
        let change = ProjectChange { name: p.name, color: p.color, open: p.open, ask_before_close: p.ask_before_close };
        let record = state.project_store.update(&p.project, change)?;
        Ok::<ProjectInfo, HandlerError>(record.info())
    });
    // Answered later: the plugins' backends that served it are stopped and waited for (up to their stop grace) before
    // the project goes. With none to wait for it is done at once.
    r.add_later::<ProjectRemove>(crate::router::Limit::taking(90), |state, _, p| {
        let state = state.clone();
        futures_util::FutureExt::boxed(async move {
            remove(&state, &p.project).await?;
            Ok(Empty {})
        })
    });
}

/// The daemon's home folder, for `~`.
pub(crate) fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from).filter(|p| p.is_absolute())
}

/// `project.add`: the folder as typed, with `~` and `~/` expanded (no shell is involved), checked, and handed to
/// the store, which makes it canonical and answers the project already on it, if any.
fn add(state: &State, folder: &str, home: Option<&Path>) -> Result<ProjectInfo, HandlerError> {
    let folder = expand(folder, home)?;
    check(&folder)?;
    let before = crate::handlers::plugin::manage::projects_before(state);
    let record = state.project_store.add(folder)?;
    crate::handlers::plugin::manage::project_added(state, &record.id, &before);
    Ok(record.info())
}

fn expand(folder: &str, home: Option<&Path>) -> Result<PathBuf, HandlerError> {
    let folder = folder.trim();
    let path = if folder == "~" || folder.starts_with("~/") {
        let home = home.ok_or_else(|| HandlerError::bad_params("there is no home folder to expand ~ in"))?;
        home.join(folder.trim_start_matches('~').trim_start_matches('/'))
    } else if folder.starts_with('~') {
        return Err(HandlerError::bad_params("only ~ and ~/ are expanded, not another person's ~"));
    } else {
        PathBuf::from(folder)
    };
    if folder.is_empty() || !path.is_absolute() {
        return Err(HandlerError::bad_params("a folder is a full path, or starts with ~/"));
    }
    Ok(path)
}

/// Says why a folder cannot be a project: it does not exist, it is not a folder, or it cannot be read.
fn check(folder: &Path) -> Result<(), HandlerError> {
    let shown = folder.display();
    let why = |e: std::io::Error| match e.kind() {
        std::io::ErrorKind::NotFound => HandlerError::bad_params(format!("there is no folder {shown}")),
        std::io::ErrorKind::PermissionDenied => HandlerError::bad_params(format!("no access to {shown}")),
        _ => HandlerError::failed(format!("cannot open {shown}: {e}")),
    };
    let meta = std::fs::metadata(folder).map_err(why)?;
    if !meta.is_dir() {
        return Err(HandlerError::bad_params(format!("{shown} is a file, not a folder")));
    }
    std::fs::read_dir(folder).map_err(why)?;
    Ok(())
}

/// `project.remove`, in its order: its plugins' backends there stop, and are waited for, while the project is all
/// still there (a stop hook has its files and storage; a turn-off held keeps them from starting again); then the
/// project is retired (from now on nothing new lands in it), its guests end and its invites go through the one revoke
/// path, its plugins are taken off it, its rows are deleted, and its terminals are killed. With a backend to wait for,
/// all of it from the stop on runs in its own task: a caller that goes away meanwhile leaves nothing half done.
async fn remove(state: &std::sync::Arc<State>, project: &ProjectId) -> Result<(), HandlerError> {
    if state.model.project(project).is_none() {
        return Err(crate::ports::DomainError::NotFound.into());
    }
    let stopping = crate::handlers::plugin::manage::project_removing(state, project);
    if stopping.none() {
        return finish_removal(state, project, stopping);
    }
    let (state, project) = (state.clone(), project.clone());
    let task = tokio::spawn(async move {
        let stopped = stopping.wait().await;
        finish_removal(&state, &project, stopped)
    });
    task.await.unwrap_or_else(|_| Err(HandlerError::failed("the removal stopped")))
}

fn finish_removal(
    state: &State,
    project: &ProjectId,
    stopped: crate::handlers::plugin::manage::RemovalStops,
) -> Result<(), HandlerError> {
    let folder = state.model.project(project).map(|p| p.folder);
    let shown = state.folders.folders_of(project).into_iter().map(|a| a.folder).collect();
    state.project_store.retire(project)?;
    // Before the delete, which takes the guests out of memory: after it nothing would close their connections. So a
    // delete that fails leaves them ended, which fails closed.
    if let Err(e) = state.revoke.end(Ending::ProjectGuests(project.clone())) {
        // The rows go below either way, and with them every grant of the project's guests.
        eprintln!("project.remove: ending the guests of {}: {e:?}", project.0);
    }
    // Before the delete too: a delete that fails leaves the plugins off there, which fails closed.
    crate::handlers::plugin::manage::project_removed(state, project, stopped);
    state.project_store.remove(project)?;
    // Its pages went with it, and so do their file servers.
    crate::handlers::browser::project_gone(state, folder, shown);
    state.transfers.watching.sweep();
    crate::handlers::files::end_downloads(state, project);
    state.transfers.uploads.taken_back(project);
    // Only once the delete is committed: a failed one leaves every tab as it was.
    crate::ports::Terminals::close_project(state, project);
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::ports::CreateTab as _;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;

    use agentloft_protocol::ErrorCode;

    use super::*;
    use crate::domain::SqlDomains;

    fn state() -> State {
        let d = Arc::new(SqlDomains::memory(Arc::new(crate::ports::SystemClock)).unwrap());
        crate::domain::test_state(&d)
    }

    fn refusal(state: &State, folder: &str, home: Option<&Path>) -> (ErrorCode, String) {
        let e = add(state, folder, home).unwrap_err().0;
        (e.code, e.message)
    }

    #[test]
    fn add_refuses_a_file_and_a_missing_folder() {
        let s = state();
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("notes.txt");
        std::fs::write(&file, "x").unwrap();
        let missing = root.path().join("nowhere");
        let locked = root.path().join("locked");
        std::fs::create_dir(&locked).unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();

        let (code, why) = refusal(&s, file.to_str().unwrap(), None);
        assert_eq!((code, why.ends_with("is a file, not a folder")), (ErrorCode::BadParams, true), "{why}");
        let (code, why) = refusal(&s, missing.to_str().unwrap(), None);
        assert_eq!((code, why.starts_with("there is no folder")), (ErrorCode::BadParams, true), "{why}");
        // Root reads any folder; the check only holds for a person.
        if std::fs::read_dir(&locked).is_err() {
            let (code, why) = refusal(&s, locked.to_str().unwrap(), None);
            assert_eq!((code, why.starts_with("no access to")), (ErrorCode::BadParams, true), "{why}");
        }
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o700)).unwrap();
        for (typed, start) in
            [("relative/path", "a folder is a full path"), ("", "a folder is a full path"), ("~bob/x", "only ~")]
        {
            let (code, why) = refusal(&s, typed, Some(root.path()));
            assert_eq!((code, why.starts_with(start)), (ErrorCode::BadParams, true), "{typed}: {why}");
        }
        assert!(refusal(&s, "~/x", None).1.starts_with("there is no home folder"));
        assert!(s.model.snapshot(&crate::domain::AllRunning, &mut || 0).projects.is_empty());
    }

    #[test]
    fn add_of_a_known_folder_reopens_it() {
        let s = state();
        let home = tempfile::tempdir().unwrap();
        let code = home.path().join("Code");
        std::fs::create_dir(&code).unwrap();
        let first = add(&s, code.to_str().unwrap(), Some(home.path())).unwrap();
        assert_eq!(first.name, "Code");
        let closed =
            s.project_store.update(&first.id, ProjectChange { open: Some(false), ..Default::default() }).unwrap();
        assert!(!closed.open);

        let mut typed = vec!["~/Code".to_string(), "~/Code/".to_string(), format!("{}/./Code", home.path().display())];
        // On a case-insensitive file system (macOS by default) the same folder has another spelling too.
        let other_case = home.path().join("code");
        if other_case.exists() {
            typed.push(other_case.to_str().unwrap().to_string());
        }
        for t in typed {
            let again = add(&s, &t, Some(home.path())).unwrap();
            assert_eq!(again.id, first.id, "{t}");
            assert!(again.open, "{t}: adding it again opens it");
        }
        assert_eq!(s.model.snapshot(&crate::domain::AllRunning, &mut || 0).projects.len(), 1);
    }

    #[tokio::test]
    async fn remove_takes_the_project_and_its_tabs() {
        let s = Arc::new(state());
        let root = tempfile::tempdir().unwrap();
        let p = add(&s, root.path().to_str().unwrap(), None).unwrap().id;
        s.records.create_tab(&p, crate::ports::Launch::Shell, None, &crate::access::Identity::LocalShell).unwrap();
        remove(&s, &p).await.unwrap();
        assert_eq!(s.model.project(&p), None);
        assert!(s.model.terminal_records().is_empty());
        assert!(remove(&s, &p).await.is_err(), "a second remove finds nothing");
    }

    #[tokio::test]
    async fn remove_closes_the_projects_terminals() {
        use crate::ports::fake::{NotBuilt, RecordingFanout};
        use crate::state::{Ports, Spawner};
        use crate::terminal::fake::{FakeBackend, FakeScript, ReplayGrid};
        let d = Arc::new(SqlDomains::memory(Arc::new(crate::ports::SystemClock)).unwrap());
        let backend = FakeBackend::new(FakeScript::default());
        let log = backend.log.clone();
        let not_built = Arc::new(NotBuilt);
        let ports = Ports {
            model: d.clone(),
            records: d.clone(),
            access: d.clone(),
            revoke: not_built.clone(),
            terminals_port: not_built.clone(),
            project_store: d.clone(),
            settings_store: d.clone(),
            fanout: Arc::new(RecordingFanout::default()),
            agent_tokens: not_built,
            clock: Arc::new(crate::ports::SystemClock),
            layouts: d.clone(),
            pages: d.clone(),
            folders: d.clone(),
            rooms: d.clone(),
            file_panes: d.clone(),
            save_temps: d.clone(),
            plugins: crate::plugins::Hub::fake(),
        };
        let grid: crate::state::GridFactory = Arc::new(|c, r| Box::new(ReplayGrid::new(c, r)));
        let s =
            Arc::new(State::new(Spawner { backend: Some(Arc::new(backend)), grid, env: Arc::new(Vec::new) }, ports));
        let root = tempfile::tempdir().unwrap();
        let p = add(&s, root.path().to_str().unwrap(), None).unwrap().id;
        let shell = crate::ports::Launch::Shell;
        let id = s.open(&p, shell, None, &crate::access::Identity::LocalShell, 80, 24).unwrap();
        assert!(s.terminal(id).is_some());
        remove(&s, &p).await.unwrap();
        assert!(s.terminal(id).is_none(), "out of the registry at once");
        assert_eq!(log.kills(), 1, "its program hung up");
        assert!(s.model.terminal_records().is_empty());
    }
}
