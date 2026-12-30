//! `files.upload`, `files.copy`, `terminal.drop` and what follows them (ADR 0058; `crate::transfers::upload`): who may send files
//! where is decided here, and asked again while they come.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use agentloft_protocol::*;

use super::files::{on_disk, project, refused};
use super::terminal::live;
use crate::access::Resolved;
use crate::files::{self, openers};
use crate::plugins::fence::{Refusal, RelPath};
use crate::plugins::files::Stop;
use crate::router::{Call, HandlerError, Limit, Router};
use crate::state::State;
use crate::transfers::drops;
use crate::transfers::upload::{DroppedOn, For, Into, may_go};

/// The plugin whose view asks for an upload, if it may write in the project now.
fn writer(s: &State, view: PlacementId, project: &ProjectId) -> Option<PluginId> {
    let Resolved::View { plugin, project: shown, .. } = s.model.resolve(&Target::View(view))? else { return None };
    let registry = &s.plugins.registry;
    let on = registry.record(&plugin)?.on.contains(project) && shown.is_none_or(|p| p == *project);
    let writes = on && registry.project_root(&plugin, project).is_some_and(|granted| granted.write);
    writes.then_some(plugin)
}

/// How long a look at dropped folders may take.
const LOOK: Duration = Duration::from_secs(50);

/// Whether the caller, or the plugin of the view it asks for, may write in the project; then whether that is another plugin
/// than agentloft's own, and the same question for later.
#[allow(clippy::type_complexity)]
fn writes(
    s: &Arc<State>,
    call: &Call,
    id: &ProjectId,
    view: Option<PlacementId>,
) -> Result<(bool, Arc<dyn Fn() -> bool + Send + Sync>), HandlerError> {
    let asks = |s: &State| view.map(|view| writer(s, view, id));
    let foreign = match asks(s) {
        Some(None) => {
            let e = WireError::new(ErrorCode::Refused, "the plugin may not write in this project");
            return Err(e.because("notAllowed").into());
        }
        Some(Some(plugin)) => openers::is_foreign(&plugin),
        None => false,
    };
    let (state, id, outbox) = (Arc::downgrade(s), id.clone(), call.outbox.clone());
    let may = Arc::new(move || {
        let Some(s) = state.upgrade() else { return false };
        outbox.may(Capability::FileUse, &Target::Project(id.clone()))
            && view.is_none_or(|view| writer(&s, view, &id).is_some())
    });
    Ok((foreign, may))
}

/// The folder `wanted` of the project in `folder`, itself; `foreign` as [`Into::foreign`]. Blocking.
fn target(s: &State, folder: &Path, wanted: &str, foreign: bool) -> Result<RelPath, WireError> {
    let root = files::root(&*s.transfers.fence, folder)?;
    let into = match RelPath::parse(wanted).map_err(refused)? {
        at if at.is_root() => at,
        _ => {
            let gone = |why| match why {
                Refusal::NotFound | Refusal::NotDir => WireError::new(ErrorCode::Failed, "there is no such folder"),
                why => refused(why),
            };
            let (path, opened) = files::named(&root, folder, wanted).map_err(gone)?;
            if !opened.metadata().is_ok_and(|m| m.is_dir()) {
                return Err(gone(Refusal::NotDir));
            }
            RelPath::parse(&path).map_err(refused)?
        }
    };
    if !may_go(&into, foreign) {
        return Err(WireError::new(ErrorCode::Refused, "nothing goes into that folder from outside").because("denied"));
    }
    Ok(into)
}

async fn upload(s: Arc<State>, call: Call, p: FilesUploadParams) -> Result<UploadBegun, HandlerError> {
    let root = project(&s, &p.project)?.folder;
    let (foreign, may) = writes(&s, &call, &p.project, p.view)?;
    on_disk(move || {
        let folder = target(&s, &root, &p.folder, foreign)?;
        let into = Into { root, folder, what: For::Project(p.project), foreign, exact: false, may };
        s.transfers.uploads.begin(call.connection, into, &p.files)
    })
    .await
}

/// The daemon reads what the paths name, from anywhere on this computer: so only a window of the desktop app here asks,
/// which has each from the system for the very file that was dropped.
async fn copy(s: Arc<State>, call: Call, p: FilesCopyParams) -> Result<CopyBegun, HandlerError> {
    if !call.is_by_ticket() || call.outbox.is_elsewhere() {
        let e = WireError::new(ErrorCode::Refused, "only agentloft's app on this computer copies files into a project");
        return Err(e.because("notAllowed").into());
    }
    let root = project(&s, &p.project)?.folder;
    let (foreign, may) = writes(&s, &call, &p.project, p.view)?;
    let stop = Stop::at(Instant::now() + LOOK);
    let _waiting = stop.with_me();
    let look = stop.clone();
    on_disk(move || {
        let folder = target(&s, &root, &p.folder, foreign)?;
        let into = Into { root, folder, what: For::Project(p.project), foreign, exact: false, may };
        s.transfers.uploads.copy(call.connection, into, &p.paths, &look)
    })
    .await
}

async fn drop_on(s: Arc<State>, call: Call, p: TerminalDropParams) -> Result<UploadBegun, HandlerError> {
    let on = live(&s, p.terminal)?;
    // As it is now: what is typed from here on is after the drop.
    let on = DroppedOn { terminal: p.terminal, run: on.run, keyed: on.keyed() };
    let (outbox, connection) = (call.outbox.clone(), call.connection);
    let may = Arc::new(move || outbox.may(Capability::TerminalManage, &Target::Terminal(on.terminal)));
    on_disk(move || {
        let made = s.transfers.drops.make();
        let root =
            made.map_err(|_| WireError::new(ErrorCode::Failed, "there is no private folder for dropped files"))?;
        let folder = RelPath::root();
        let into = Into { root: root.clone(), folder, what: For::Drop(on), foreign: false, exact: false, may };
        s.transfers.uploads.begin(connection, into, &p.files).inspect_err(|_| {
            let _ = std::fs::remove_dir(&root);
        })
    })
    .await
}

/// Types the paths of a drop, or answers that the person is to be asked: somebody typed since, the program is another one
/// by now, or its agent does not wait at an empty prompt. Looked at and typed in one step, and only once: who asks again
/// did not hear the answer.
fn type_drop(s: &State, call: &crate::router::Caller, p: TerminalTypeDropParams) -> Result<bool, HandlerError> {
    let over = || HandlerError::failed("the upload ended");
    let dropped = s.transfers.uploads.dropped(call.connection, p.upload).ok_or_else(over)?;
    let mut typed = dropped.typed.lock().expect("drop lock");
    if !*typed {
        let terminal = p.terminal;
        *typed = type_paths(s, call, p, dropped.on, &dropped.paths)?;
        if *typed {
            s.keep_typed(terminal);
        }
    }
    Ok(*typed)
}

fn type_paths(
    s: &State,
    call: &crate::router::Caller,
    p: TerminalTypeDropParams,
    on: DroppedOn,
    paths: &[PathBuf],
) -> Result<bool, HandlerError> {
    if on.terminal != p.terminal {
        return Err(HandlerError::bad_params("those files were dropped on another terminal"));
    }
    if paths.is_empty() {
        return Ok(false);
    }
    let live = live(s, p.terminal)?;
    let text = drops::typed(paths);
    let keys = |bracketed: bool| match bracketed {
        true => format!("\x1b[200~{text}\x1b[201~").into_bytes().into(),
        false => text.clone().into_bytes().into(),
    };
    let colours = s.appearance(call.connection);
    if p.clicked {
        live.about_to_type(call.connection, colours)?;
        return live.type_in(|now, _| Some(keys(now.bracketed_paste)));
    }
    if live.run != on.run {
        return Ok(false);
    }
    let untouched = |keyed: u64| keyed == on.keyed;
    if s.tab(p.terminal).is_none_or(|t| t.agent.is_none()) {
        if !untouched(live.keyed()) {
            return Ok(false);
        }
        live.about_to_type(call.connection, colours)?;
        return live.type_in(|now, keyed| untouched(keyed).then(|| keys(now.bracketed_paste)));
    }
    super::agents::send::wire(s);
    let looks = s.gate.at_prompt(p.terminal, on.run, |empty| {
        use crate::agents::Line as _;
        untouched(live.keyed()) && empty(&live.view())
    });
    if looks != Some(true) {
        return Ok(false);
    }
    // Before the gate's lock: under it only the terminal's own is taken.
    live.about_to_type(call.connection, colours)?;
    let typed = s.gate.at_prompt(p.terminal, on.run, |empty| {
        live.type_in(|now, keyed| (untouched(keyed) && empty(now)).then(|| keys(now.bracketed_paste)))
    });
    typed.unwrap_or(Ok(false))
}

pub fn register(r: &mut Router<State>) {
    r.add_later::<FilesUpload>(Limit::DEFAULT, |s, call, p| Box::pin(upload(s.clone(), call, p)));
    // A Mac may ask the person first whether agentloft may read that folder, and the look waits for their answer.
    r.add_later::<FilesCopy>(Limit::taking(60), |s, call, p| Box::pin(copy(s.clone(), call, p)));
    r.add_later::<FilesStartCopy>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        Box::pin(async move {
            s.transfers.uploads.start_copy(call.connection, &call.outbox, p.upload, &p.skip, &p.replace)?;
            Ok(Empty {})
        })
    });
    r.add::<FilesUploadFile>(|s: &State, caller, p| {
        let token = s.transfers.uploads.file(caller.connection, &caller.outbox, p.upload, p.file, p.replace)?;
        Ok(FilesUploadFileResult { token })
    });
    r.add_later::<FilesEndUpload>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        Box::pin(async move {
            on_disk(move || {
                Ok(FilesEndUploadResult { files: s.transfers.uploads.end(call.connection, p.upload, p.discard) })
            })
            .await
        })
    });
    r.add_later::<TerminalDrop>(Limit::DEFAULT, |s, call, p| Box::pin(drop_on(s.clone(), call, p)));
    r.add::<TerminalTypeDrop>(|s: &State, caller, p| Ok(TerminalTypeDropResult { typed: type_drop(s, caller, p)? }));
}

#[cfg(test)]
#[path = "uploads_tests.rs"]
mod tests;
