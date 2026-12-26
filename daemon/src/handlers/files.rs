//! `files.*` (ADRs 0055, 0058): opening a project's files, reading them in a window, and their panes. Which file a path
//! names is decided here, once, through the fence.

use std::sync::Arc;

use agentloft_protocol::*;

use super::browser::layout_refused;
use super::overlay::{Rate, opener, within_rate};
use crate::access::Identity;
use crate::files::{self, BYTES_MAX, EDIT_MAX, Look, openers, rules};
use crate::plugins::fence::Refusal;
use crate::ports::{NewFile, OpenWith, ProjectRecord};
use crate::router::{Call, HandlerError, Limit, Router};
use crate::state::State;
use crate::transfers::read::Reading;
use crate::transfers::write::Writing;

/// `files.open` from an agent: 10, then one a second.
const RATE: Rate = Rate { burst: 10, every_ms: 1000 };

fn project(s: &State, id: &ProjectId) -> Result<ProjectRecord, HandlerError> {
    s.model.project(id).ok_or_else(|| HandlerError::bad_params("no such project"))
}

/// The pane, still at `generation`: one that shows another file by now is not what the caller means.
fn pane(s: &State, id: FileId, generation: u32) -> Result<FileInfo, HandlerError> {
    let file = s.file_panes.file(id).ok_or_else(|| HandlerError::bad_params("no such file"))?;
    if file.generation != generation {
        let e = WireError::new(ErrorCode::Failed, "this pane shows another file now").because(reason::CHANGED);
        return Err(e.into());
    }
    Ok(file)
}

/// The fence's word, as a person reads it.
fn refused(why: Refusal) -> WireError {
    let mut e = why.wire();
    e.message = match why {
        Refusal::BadPath => "that is not a file's path in the project".into(),
        Refusal::Outside => "that file is outside the project".into(),
        Refusal::NotFound | Refusal::NotDir => "there is no such file".into(),
        Refusal::NotFile => "that is not a file".into(),
        Refusal::Stale => "the file keeps changing".into(),
        Refusal::Failed => "the file cannot be read".into(),
        _ => e.message,
    };
    e
}

/// Runs work on the disk off the async workers.
async fn on_disk<R: Send + 'static>(
    work: impl FnOnce() -> Result<R, WireError> + Send + 'static,
) -> Result<R, HandlerError> {
    let done = tokio::task::spawn_blocking(work).await;
    Ok(done.map_err(|_| HandlerError::failed("the file could not be read"))??)
}

/// Whether the person typed this call at the prompt of their own shell: a tab with a shell in it, and `aloft` itself is
/// what runs in front there. A program they run in the shell, an agent started by hand above all, stays in front of what
/// it starts, and is no person.
fn typed(s: &State, terminal: TerminalId) -> bool {
    let front = || s.terminal(terminal).and_then(|live| live.terminal.foreground()).and_then(|f| f.program);
    s.tab(terminal).is_some_and(|t| t.kind == TabKind::Shell && t.agent.is_none())
        && front().as_deref() == Some("aloft")
}

async fn open(s: Arc<State>, call: Call, p: FilesOpenParams) -> Result<FileResult, HandlerError> {
    within_rate(&s.agent_rates, &call.identity, "files.open", RATE, s.clock.now())?;
    let agent = match call.identity {
        Identity::Agent { terminal } => Some(terminal),
        _ => None,
    };
    if agent.is_some() && (p.place.is_some() || p.keep) {
        return Err(HandlerError::bad_params("an agent names a path and a line; where it opens is the person's"));
    }
    // Asked while `aloft` waits for the answer: it is in front until then.
    let typed = agent.is_some_and(|t| typed(&s, t));
    let folder = project(&s, &p.project)?.folder;
    let fence = s.transfers.fence.clone();
    let (path, text) = on_disk(move || {
        let root = files::root(&*fence, &folder)?;
        let path = files::find(&root, &folder, &p.path).map_err(refused)?;
        let text = files::is_text(&root, &path);
        Ok((path, text))
    })
    .await?;
    let (with, place) = rules::pick(&s.file_panes.rules()?, &openers::offers(&s.plugins, &p.project), &path, text);
    // One from a terminal never covers what the person has in front, whatever its opener says: they may have gone on to
    // something else, and the window where they have not brings it up.
    let place = if agent.is_some() { FilePlace::Tab } else { p.place.unwrap_or(place) };
    let new = NewFile {
        project: p.project,
        path,
        opener: with,
        line: p.line,
        place,
        preview: !p.keep,
        opened_by: agent,
        typed,
        by: opener(&call.identity, call.connection),
    };
    let file = s.file_panes.open_file(new).map_err(layout_refused)?;
    // The preview shows another file: the view of the one before goes.
    panes_changed(&s);
    Ok(FileResult { file })
}

/// Whether the pane's file is text, as far as its start tells; one that is gone is not.
async fn is_text(s: &State, file: &FileInfo) -> Result<bool, HandlerError> {
    let (fence, folder, path) = (s.transfers.fence.clone(), project(s, &file.project)?.folder, file.path.clone());
    on_disk(move || Ok(files::root(&*fence, &folder).is_ok_and(|root| files::is_text(&root, &path)))).await
}

async fn offered(s: Arc<State>, p: FilesOpenersParams) -> Result<FilesOpenersResult, HandlerError> {
    let file = pane(&s, p.file, p.generation)?;
    let text = is_text(&s, &file).await?;
    let (list, offers) = (s.file_panes.rules()?, openers::offers(&s.plugins, &file.project));
    let name = |o: &openers::Offer| s.plugins.registry.record(&o.plugin).map(|r| r.manifest.name.clone());
    let openers = rules::candidates(&offers, &file.path, text).into_iter().map(|o| OfferedOpener {
        opener: o.as_opener(),
        title: o.opener.title.clone(),
        plugin: openers::foreign(&o.as_opener()).then(|| name(o).unwrap_or_else(|| o.plugin.0.clone())),
        kind: rules::choice_kind(&list, &offers, o, &file.path, text),
    });
    Ok(FilesOpenersResult { openers: openers.collect(), now: rules::pick(&list, &offers, &file.path, text).0 })
}

async fn open_with(s: Arc<State>, call: Call, p: FilesOpenWithParams) -> Result<FileResult, HandlerError> {
    let file = pane(&s, p.file, p.generation)?;
    let text = is_text(&s, &file).await?;
    let offers = openers::offers(&s.plugins, &file.project);
    let candidates = rules::candidates(&offers, &file.path, text);
    let picked = candidates.into_iter().find(|o| o.as_opener() == p.opener);
    let picked = picked.ok_or_else(|| HandlerError::bad_params("that does not open this file here now"))?;
    let always = if p.always {
        let kind = rules::choice_kind(&s.file_panes.rules()?, &offers, picked, &file.path, text);
        Some(kind.ok_or_else(|| HandlerError::bad_params("this file is of no kind to choose for"))?)
    } else {
        None
    };
    let with = OpenWith { opener: p.opener, place: p.place, always, by: opener(&call.identity, call.connection) };
    let file = s.file_panes.open_with(p.file, p.generation, with).map_err(layout_refused)?;
    panes_changed(&s);
    Ok(FileResult { file })
}

/// How many bytes a view gets in the form it wants, or why none.
fn wanted(look: &Look, form: FileForm) -> Result<u64, WireError> {
    match form {
        FileForm::Text if look.text.is_none() => {
            Err(WireError::new(ErrorCode::Failed, "that file is not text").because("notText"))
        }
        FileForm::Text => Ok(look.shown),
        FileForm::Bytes if look.mark.size > BYTES_MAX => {
            Err(WireError::new(ErrorCode::Failed, "the file is above 64 MB").because(reason::TOO_BIG))
        }
        FileForm::Bytes => Ok(look.mark.size),
    }
}

async fn read(s: Arc<State>, call: Call, p: FilesReadParams) -> Result<FilesReadResult, HandlerError> {
    let file = pane(&s, p.file, p.generation)?;
    let folder = project(&s, &file.project)?.folder;
    let (fence, from, path) = (s.transfers.fence.clone(), folder.clone(), file.path.clone());
    let foreign = openers::foreign(&file.opener);
    let look = on_disk(move || {
        let root = files::root(&*fence, &from)?;
        Ok::<_, WireError>(files::look(&root, &path, p.form, foreign))
    })
    .await?;
    let mark = look.as_ref().map(|l| &l.mark);
    if matches!(mark, Ok(_) | Err(Refusal::NotFound)) {
        // One that is gone may come back.
        s.transfers.watching.read(&file, &folder, mark.ok());
    }
    let look = look.map_err(refused)?;
    let bytes = match p.form {
        None => None,
        Some(form) => {
            let length = wanted(&look, form)?;
            let reading = Reading {
                file: file.id,
                generation: file.generation,
                folder,
                path: file.path,
                mark: look.mark.clone(),
                length,
                digest: look.digest,
            };
            let token = s.transfers.offer(call.connection, &call.outbox, reading)?;
            let cut = length < look.mark.size;
            Some(FileBytes { token, length: u32::try_from(length).expect("within 64 MB"), cut })
        }
    };
    Ok(FilesReadResult {
        size: look.mark.size as f64,
        revision: look.revision(),
        text: look.text,
        read_only: look.read_only,
        bytes,
    })
}

/// A pane shows another file, or is gone: what belonged to the file before goes with it.
pub(crate) fn panes_changed(s: &State) {
    s.plugins.views.files_changed();
    s.transfers.watching.sweep();
}

async fn save(s: Arc<State>, call: Call, p: FilesSaveParams) -> Result<FilesSaveResult, HandlerError> {
    let file = pane(&s, p.file, p.generation)?;
    let folder = project(&s, &file.project)?.folder;
    // The windows see to it that a page without `write` saves nothing; this is the same rule, whatever they do.
    if !openers::writes(&s.plugins, &file.opener) {
        let e = WireError::new(ErrorCode::Refused, "what opens this file here only shows it").because("viewOnly");
        return Err(e.into());
    }
    let writing = Writing {
        foreign: openers::foreign(&file.opener),
        folder,
        base: p.revision,
        save: s.transfers.next_save(),
        file,
    };
    let (fence, check) = (s.transfers.fence.clone(), writing.clone());
    // Told now when it is plain already, before the text is sent. The save itself looks again.
    on_disk(move || check.may_begin(&*fence)).await?;
    let save = writing.save;
    if writing.file.preview {
        s.file_panes.keep_file(p.file, p.generation)?;
    }
    let token = s.transfers.expect(call.connection, &call.outbox, writing)?;
    Ok(FilesSaveResult { token, max: EDIT_MAX as u32, save })
}

pub fn register(r: &mut Router<State>) {
    r.add_later::<FilesOpen>(Limit::DEFAULT, |s, call, p| Box::pin(open(s.clone(), call, p)));
    r.add_later::<FilesRead>(Limit::DEFAULT, |s, call, p| Box::pin(read(s.clone(), call, p)));
    r.add_later::<FilesSave>(Limit::DEFAULT, |s, call, p| Box::pin(save(s.clone(), call, p)));
    r.add_later::<FilesOpeners>(Limit::DEFAULT, |s, _, p| Box::pin(offered(s.clone(), p)));
    r.add_later::<FilesOpenWith>(Limit::DEFAULT, |s, call, p| Box::pin(open_with(s.clone(), call, p)));
    r.add::<FilesView>(|s: &State, _, p| {
        let file = pane(s, p.file, p.generation)?;
        Ok(FilesViewResult { placement: s.plugins.views.file_view(&file)? })
    });
    r.add::<FilesKeep>(|s: &State, _, p| {
        pane(s, p.file, p.generation)?;
        Ok(FileResult { file: s.file_panes.keep_file(p.file, p.generation)? })
    });
    r.add::<FilesPlace>(|s: &State, caller, p| {
        pane(s, p.file, p.generation)?;
        let by = opener(&caller.identity, caller.connection);
        s.file_panes.place_file(p.file, p.generation, p.place, by).map_err(layout_refused)?;
        Ok(Empty {})
    });
    r.add::<FilesClose>(|s: &State, _, p| {
        pane(s, p.file, p.generation)?;
        s.file_panes.close_file(p.file, p.generation)?;
        panes_changed(s);
        Ok(Empty {})
    });
}

#[cfg(test)]
#[path = "files_tests.rs"]
mod tests;
