//! `files.*` (ADRs 0055, 0058): opening a project's files, reading them in a window, and their panes. Which file a path
//! names is decided here, once, through the fence.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use agentloft_protocol::*;
use tokio::time::Instant;

use super::browser::{layout_refused, too_wide};
use super::overlay::{Rate, opener, within_rate};
use crate::access::Identity;
use crate::domain::files::MAX_FILES;
use crate::files::allowed::{self, Allowed, Found, Lost, Rule, Spot};
use crate::files::beside::Near;
use crate::files::openers::Offer;
use crate::files::own::{self, Own};
use crate::files::rules::{By, May, Rules, With};
use crate::files::{self, BYTES_MAX, EDIT_MAX, Look, command, openers, rules};
use crate::plugins::fence::Refusal;
use crate::plugins::files::Stop;
use crate::plugins::ports::Granted;
use crate::plugins::record::PluginRecord;
use crate::ports::{
    At, DomainError, LayoutChange, LayoutError, NewFile, OpenWith, ProjectRecord, TerminalRecord, runs_for,
};
use crate::router::{Call, HandlerError, Limit, Router};
use crate::state::{Open, State};
use crate::transfers::download;
use crate::transfers::own::{Kept, OwnWriting};
use crate::transfers::read::Reading;
use crate::transfers::upload::Adding;
use crate::transfers::write::Writing;

/// `files.open` from an agent: 10, then one a second.
const RATE: Rate = Rate { burst: 10, every_ms: 1000 };

pub(super) fn project(s: &State, id: &ProjectId) -> Result<ProjectRecord, HandlerError> {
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
pub(super) fn refused(why: Refusal) -> WireError {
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
pub(super) async fn on_disk<R: Send + 'static>(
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

/// Where else than in the project a file may be.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Outside {
    Never,
    /// In a folder the person allowed, or may be asked about.
    Asks,
}

/// Which file `typed` names, through the fence.
async fn find(s: &Arc<State>, project: &ProjectRecord, typed: String, outside: Outside) -> Result<Found, HandlerError> {
    let (s, id, folder) = (s.clone(), project.id.clone(), project.folder.clone());
    on_disk(move || {
        let allowed = s.folders.folders_of(&id);
        let never = |folder: &Path| too_wide(&s, folder, "file");
        let rule = Rule { allowed: &allowed, never: &never };
        let rule = (outside == Outside::Asks).then_some(&rule);
        allowed::named(&*s.transfers.fence, &folder, rule, &typed).map_err(|lost| match lost {
            Lost::Fence(why) => refused(why),
            Lost::Never(why) => WireError::new(ErrorCode::Refused, why).because(Refusal::Outside.reason()),
            Lost::Wire(e) => e,
        })
    })
    .await
}

/// Where the pane's file is; refused while the person has not allowed its folder, and for one that a plugin keeps itself:
/// it is nowhere on the disk, whatever has its name there.
fn spot(s: &State, file: &FileInfo) -> Result<Spot, HandlerError> {
    if Own::of(&file.path).is_some() {
        return Err(refused(Refusal::NotFound).into());
    }
    let folder = project(s, &file.project)?.folder;
    let spot = allowed::spot(&folder, &s.folders.folders_of(&file.project), &file.path);
    Ok(spot.filter(|_| file.asks.is_none()).ok_or_else(allowed::not_allowed)?)
}

/// The pane's file as it is now, by the one way its reads and saves go ([`Spot::found`]).
async fn found(s: &State, file: &FileInfo, spot: Spot) -> Result<Found, HandlerError> {
    let (fence, kept) = (s.transfers.fence.clone(), file.path.clone());
    on_disk(move || spot.found(&*fence, &kept)).await
}

/// The folder an open file is in was allowed or taken back: its pane asks, or shows the file with what opens such files.
/// A pane that moved on meanwhile is left alone.
pub(super) async fn repick(s: &Arc<State>, file: FileInfo) {
    if Own::of(&file.path).is_some() {
        return;
    }
    let allowed = s.folders.folders_of(&file.project);
    let asks = allowed::asks(&allowed, &file.path);
    let opener = match (&asks, &file.asks) {
        (Some(_), _) => FileOpener::Card,
        // It showed the file, and still may: only what was given out for it ends.
        (None, None) => file.opener.clone(),
        (None, Some(_)) => {
            let Some(record) = s.model.project(&file.project) else { return };
            let Some(spot) = allowed::spot(&record.folder, &allowed, &file.path) else { return };
            let text = found(s, &file, spot).await.is_ok_and(|f| f.text);
            let offers = openers::offers(&s.plugins, &file.project);
            let rules = s.file_panes.rules().unwrap_or_default();
            rules::pick(&rules, May::plugins(&offers), &file.path, text).0
        }
    };
    let _ = s.file_panes.ask_folder(file.id, file.generation, asks, opener);
}

/// What may open a file for this caller: the person's commands for the person and for an agent, which only names the file;
/// the system's app only in a window of the desktop app here, which signs in by a ticket.
fn may<'a>(call: &Call, offers: &'a [Offer]) -> May<'a> {
    May { offers, command: true, system: call.is_by_ticket() }
}

/// [`may`], for this file: one that a plugin keeps itself opens in views alone.
fn may_for<'a>(call: &Call, offers: &'a [Offer], file: &Found) -> May<'a> {
    if Own::of(&file.path).is_some() { May::plugins(offers) } else { may(call, offers) }
}

/// What a click in a plugin's page may do with a file, so that the plugin gains nothing by it (design 020, section 4).
struct ByPlugin {
    /// Its own views, when its file right covers what they would get.
    own: Option<Granted>,
    /// It may open terminals: else it could write a file and have the person's command, or the system's app, run it.
    starts: bool,
}

impl ByPlugin {
    fn of(s: &State, project: &ProjectId, plugin: &PluginId) -> Result<ByPlugin, HandlerError> {
        let refused = || HandlerError(WireError::new(ErrorCode::Refused, "this plugin opens no files here"));
        let registry = &s.plugins.registry;
        let record = registry.record(plugin).filter(|r| r.on.contains(project)).ok_or_else(refused)?;
        let rights = &record.rights.protocol;
        if !rights.contains(&ProtocolRight::FilesOpen) {
            return Err(refused());
        }
        let own = registry.project_root(plugin, project);
        Ok(ByPlugin { own, starts: rights.contains(&ProtocolRight::TerminalsOpen) })
    }

    /// Whether this offer may be taken: another plugin's, or its own over a file it may read itself, and change if the view
    /// does.
    fn takes(&self, plugin: &PluginId, offer: &Offer) -> bool {
        offer.plugin != *plugin || self.own.as_ref().is_some_and(|own| own.write || !offer.opener.write)
    }
}

/// The terminal it is opened from, and whether the person typed it there.
type From = Option<(TerminalId, bool)>;

/// Whether a program may be started for a file: `None` never, else if it says so right before the start, after all that
/// was waited for.
type Start<'a> = Option<&'a dyn Fn() -> bool>;

/// The person's command to run for a file.
struct Run<'a> {
    project: &'a ProjectId,
    file: &'a Found,
    argv: &'a [String],
    place: FilePlace,
    from: From,
    start: Start<'a>,
}

/// What a program gets of the file: nothing while it is not there, or not the person's yes to its folder.
fn whole(file: &Found) -> Result<&String, HandlerError> {
    file.whole.as_ref().ok_or_else(|| HandlerError(refused(Refusal::NotFound)))
}

/// Runs the command in a terminal, or brings up the one that runs it for this file already.
fn run(s: &State, call: &Call, run: Run<'_>) -> Result<TerminalId, HandlerError> {
    command::check(run.argv).map_err(HandlerError::bad_params)?;
    let whole = whole(run.file)?;
    let project = run.project;
    let new = Open {
        project: project.clone(),
        launch: Launch::Command { argv: command::fill(run.argv, whole) },
        title: None,
        frame_title: None,
        at: match run.place {
            FilePlace::Tab => At::Main(MoveTo::Tab { before: None }),
            FilePlace::Overlay => At::Overlay { size: None, opener: opener(&call.identity, call.connection) },
        },
        entry: None,
        // The first window that shows it sizes it.
        size: None,
        colours: s.appearance(call.connection).unwrap_or_default(),
        cwd: None,
        name: None,
        mode: None,
        file: Some(TabFile {
            path: run.file.path.clone(),
            agent_opens: u32::from(run.from.is_some()),
            typed_in: run.from.filter(|(_, typed)| *typed).map(|(t, _)| t),
        }),
    };
    let tabs = s.model.terminal_records();
    if let Some(id) = runs_for(&tabs, project, &new.launch, new.file.as_ref().expect("set above"))
        && bring_up(s, call, project, id, run.from, run.start)?
    {
        return Ok(id);
    }
    // Only for a tab more: one that is there came up above.
    let there = tabs.iter().filter(|t| &t.project == project && t.file.is_some() && !s.is_leaving(t.id)).count();
    if there >= MAX_FILES {
        return Err(LayoutError::Refused(LayoutRefusal::Full { cap: MAX_FILES as u32 }).into());
    }
    // Waits for one that is on its way out, and starts anew.
    let (id, there) = s.open_while(call.identity.clone(), new, &|| run.start.is_some_and(|may| may()))?;
    if let Some((from, typed)) = run.from.filter(|_| there) {
        s.records.file_opened_again(id, from, typed);
    }
    Ok(id)
}

fn runs(s: &State, id: TerminalId) -> bool {
    !s.is_leaving(id) && s.terminal(id).is_some_and(|live| live.exited().is_none())
}

/// Whether its command ended with its tab still there. One that is only starting has not.
fn has_ended(s: &State, id: TerminalId) -> bool {
    let ended = s.is_dormant(id) || s.terminal(id).is_some_and(|live| live.exited().is_some());
    #[cfg(test)]
    tests::looked();
    ended
}

/// Shows the terminal that has the file, started again if its command had ended; false when its tab is on its way out.
/// Opened from a terminal it stays where it is, as a pane does. Without a `start` one that has ended is left alone: false.
fn bring_up(
    s: &State,
    call: &Call,
    project: &ProjectId,
    id: TerminalId,
    from: From,
    start: Start<'_>,
) -> Result<bool, HandlerError> {
    // Looked at once, so that one that ends after it is only shown.
    if !s.is_leaving(id) && has_ended(s, id) {
        let Some(may) = start else { return Ok(false) };
        if let Err(e) = s.restart_while(id, s.appearance(call.connection), may)
            // Else another window started it, or it closed, in this very moment.
            && !s.is_leaving(id)
            && has_ended(s, id)
        {
            return Err(e.into());
        }
    }
    if s.is_leaving(id) {
        return Ok(false);
    }
    match from {
        Some((from, typed)) => s.records.file_opened_again(id, from, typed),
        // One in the stack of overlays comes to its top; elsewhere the window shows it.
        None => drop(s.layouts.change(project, LayoutChange::Raise { terminal: id })),
    }
    Ok(true)
}

async fn open(s: Arc<State>, call: Call, p: FilesOpenParams) -> Result<FilesOpened, HandlerError> {
    within_rate(&s.agent_rates, &call.identity, "files.open", RATE, s.clock.now())?;
    let agent = match call.identity {
        Identity::Agent { terminal } => Some(terminal),
        _ => None,
    };
    if agent.is_some() && (p.place.is_some() || p.keep || p.pane || p.by.is_some()) {
        return Err(HandlerError::bad_params("an agent names a path and a line; where it opens is the person's"));
    }
    if let Some(own) = Own::of(&p.path) {
        return open_own(&s, &call, own, p).await;
    }
    let by = p.by.as_ref().map(|plugin| Ok::<_, HandlerError>((plugin, ByPlugin::of(&s, &p.project, plugin)?)));
    let by = by.transpose()?;
    let starts = by.as_ref().is_none_or(|(_, by)| by.starts);
    // Asked while `aloft` waits for the answer: it is in front until then.
    let from: From = agent.map(|t| (t, typed(&s, t)));
    // A plugin learns nothing of what is outside the project, also not that it is there.
    let outside = if by.is_some() { Outside::Never } else { Outside::Asks };
    let file = find(&s, &project(&s, &p.project)?, p.path, outside).await?;
    let mut offers = openers::offers(&s.plugins, &p.project);
    if let Some((plugin, by)) = &by {
        offers.retain(|offer| by.takes(plugin, offer));
    }
    let show =
        Show { project: p.project, file, line: p.line, place: p.place, keep: p.keep, pane: p.pane, from, beside: None };
    show_file(&s, &call, show, &offers, &s.file_panes.rules()?, starts.then_some(&|| true))
}

/// A file to show, found already.
struct Show {
    project: ProjectId,
    file: Found,
    line: Option<u32>,
    /// `None`: where its opener says.
    place: Option<FilePlace>,
    keep: bool,
    /// In a pane, whatever program has it or would.
    pane: bool,
    from: From,
    /// The open file beside which a new pane goes.
    beside: Option<FileId>,
}

/// Shows a file with what the person has for its kind by their `rules`, of these `offers`, or brings it up where it is
/// open. Only as `start` says does that run a program.
fn show_file(
    s: &State,
    call: &Call,
    show: Show,
    offers: &[Offer],
    rules: &Rules,
    start: Start<'_>,
) -> Result<FilesOpened, HandlerError> {
    let Show { project, file, line, place, keep, pane, from, beside } = show;
    // One from a terminal never covers what the person has in front, whatever its opener says: they may have gone on to
    // something else, and the window where they have not brings it up.
    let place = |own: FilePlace| if from.is_some() { FilePlace::Tab } else { place.unwrap_or(own) };
    // One that is open comes up as it is, whatever would open it now.
    // One that asks about its folder opens in a pane, which asks.
    if !pane && file.asks.is_none() && !s.file_panes.files_of(&project).iter().any(|f| f.path == file.path) {
        let for_it = |t: &TerminalRecord| t.project == project && t.file.as_ref().is_some_and(|f| f.path == file.path);
        let running = s.model.terminal_records().into_iter().find(|t| for_it(t) && runs(s, t.id));
        if let Some(t) = running
            && bring_up(s, call, &project, t.id, from, start)?
        {
            return Ok(FilesOpened::Terminal { terminal: t.id, path: file.path });
        }
        let may = if start.is_some() { may(call, offers) } else { May::plugins(offers) };
        match rules::pick(rules, may, &file.path, file.text) {
            (FileOpener::Command { argv }, own) => {
                let it = Run { project: &project, file: &file, argv: &argv, place: place(own), from, start };
                return Ok(FilesOpened::Terminal { terminal: run(s, call, it)?, path: file.path });
            }
            (FileOpener::System, _) => return Ok(FilesOpened::System { path: file.path }),
            (FileOpener::Card | FileOpener::Plugin { .. }, _) => {}
        }
    }
    let (with, own) = match file.asks {
        Some(_) => (FileOpener::Card, FilePlace::Tab),
        None => rules::pick(rules, May::plugins(offers), &file.path, file.text),
    };
    let new = NewFile {
        project,
        path: file.path,
        opener: with,
        line,
        place: place(own),
        preview: !keep,
        opened_by: from.map(|(terminal, _)| terminal),
        typed: from.is_some_and(|(_, typed)| typed),
        by: opener(&call.identity, call.connection),
        asks: file.asks,
        beside,
    };
    let file = s.file_panes.open_file(new).map_err(layout_refused)?;
    // The preview shows another file: the view of the one before goes.
    panes_changed(s);
    Ok(FilesOpened::File { file })
}

/// A file a plugin keeps itself, and what lies near an open file, are for a window of the person's alone, signed in as
/// one. Not the local shell: a program an agent started outside its terminal is one, and it must never read what the
/// plugin would not give it.
fn windows_only(call: &Call) -> Result<(), WireError> {
    match call.identity {
        Identity::Owner { .. } => Ok(()),
        _ => Err(WireError::new(ErrorCode::Refused, "only a window of agentloft may ask for that")),
    }
}

/// `files.open` of a file a plugin keeps itself (ADR 0070): always in a pane, for a program would need it on the disk. Only
/// after a click in that plugin, or for the person's own window.
async fn open_own(s: &Arc<State>, call: &Call, own: Own, p: FilesOpenParams) -> Result<FilesOpened, HandlerError> {
    windows_only(call)?;
    if p.by.as_ref().is_some_and(|by| *by != own.plugin) {
        return Err(HandlerError(WireError::new(ErrorCode::Refused, "that file is another plugin's own")));
    }
    let is = own::stat(s, &p.project, &own).await?;
    let text = own::is_text(s, &p.project, &own, &is).await;
    // Its name may have changed since it was opened: it is the same file by its key.
    let open = s.file_panes.files_of(&p.project).into_iter().find(|f| Own::of(&f.path).as_ref() == Some(&own));
    let path = open.map_or_else(|| own.path(&is), |f| f.path);
    let offers = openers::offers(&s.plugins, &p.project);
    let (with, place) = rules::pick(&s.file_panes.rules()?, May::plugins(&offers), &path, text);
    let new = NewFile {
        project: p.project,
        path,
        opener: with,
        line: p.line,
        place: p.place.unwrap_or(place),
        preview: !p.keep,
        opened_by: None,
        typed: false,
        by: opener(&call.identity, call.connection),
        asks: None,
        beside: None,
    };
    let file = s.file_panes.open_file(new).map_err(layout_refused)?;
    panes_changed(s);
    Ok(FilesOpened::File { file })
}

/// `files.read` of one.
async fn read_own(
    s: &State,
    call: &Call,
    file: FileInfo,
    own: &Own,
    form: Option<FileForm>,
) -> Result<FilesReadResult, HandlerError> {
    windows_only(call)?;
    let got = own::read(s, &file.project, own).await?;
    if form == Some(FileForm::Text) && got.text.is_none() {
        return Err(WireError::new(ErrorCode::Failed, "that file is not text").because("notText").into());
    }
    let (read_only, length) = (got.read_only(), got.is.size);
    let bytes = form.map(|_| {
        let token = s.transfers.offer_own(call.connection, &call.outbox, &file, Kept(got.bytes.into()))?;
        Ok::<_, WireError>(FileBytes { token, length, cut: false })
    });
    Ok(FilesReadResult {
        size: length.into(),
        revision: got.is.revision,
        text: got.text,
        read_only,
        show_only: None,
        bytes: bytes.transpose()?,
    })
}

/// The file "Open with..." is about, and its pane if it has one.
async fn asked(s: &Arc<State>, call: &Call, at: FileAt) -> Result<(ProjectId, Found, Option<FileInfo>), HandlerError> {
    match at {
        FileAt::Pane { file, generation } => {
            let file = pane(s, file, generation)?;
            if let Some(own) = Own::of(&file.path) {
                // What opens it gets it, so that is chosen in a window too.
                windows_only(call)?;
                let is = own::stat(s, &file.project, &own).await?;
                let text = own::is_text(s, &file.project, &own, &is).await;
                // No program gets it: it is not on the disk.
                let found = Found { path: file.path.clone(), whole: None, text, asks: None };
                return Ok((file.project.clone(), found, Some(file)));
            }
            let spot = spot(s, &file)?;
            // One that is gone, or a link out of its folder by now, can still be shown by another opener, which says so.
            // No program gets it.
            let gone = Found { path: file.path.clone(), whole: None, text: false, asks: None };
            let found = found(s, &file, spot).await.unwrap_or(gone);
            Ok((file.project.clone(), found, Some(file)))
        }
        FileAt::Path { project: id, path } => {
            let found = find(s, &project(s, &id)?, path, Outside::Never).await?;
            let pane = s.file_panes.files_of(&id).into_iter().find(|f| f.path == found.path);
            Ok((id, found, pane))
        }
    }
}

async fn offered(s: Arc<State>, call: Call, p: FilesOpenersParams) -> Result<FilesOpenersResult, HandlerError> {
    let (project, file, _) = asked(&s, &call, p.at).await?;
    let (list, offers) = (s.file_panes.rules()?, openers::offers(&s.plugins, &project));
    let may = may_for(&call, &offers, &file);
    let name = |plugin: &PluginId| s.plugins.registry.record(plugin).map(|r| r.manifest.name.clone());
    let kind = |with: With<'_>| rules::choice_kind(&list, may, with, &file.path, file.text);
    let of_plugins = rules::candidates(&offers, &file.path, file.text).into_iter().map(With::Offer);
    let own = rules::commands(&list).into_iter().chain([&FileOpener::System]).filter_map(|o| may.with(o));
    let openers = of_plugins.chain(own).map(|with| OfferedOpener {
        opener: with.as_opener(),
        title: with.title(),
        plugin: match with {
            With::Offer(o) if openers::foreign(&o.as_opener()) => {
                Some(name(&o.plugin).unwrap_or_else(|| o.plugin.0.clone()))
            }
            _ => None,
        },
        kind: kind(with),
    });
    Ok(FilesOpenersResult {
        openers: openers.collect(),
        now: rules::pick(&list, may, &file.path, file.text).0,
        // Every command is for the same kind.
        kind: kind(With::Command(&[])),
    })
}

async fn open_with(s: Arc<State>, call: Call, p: FilesOpenWithParams) -> Result<FilesOpened, HandlerError> {
    let (project, file, pane) = asked(&s, &call, p.at).await?;
    let offers = openers::offers(&s.plugins, &project);
    let may = may_for(&call, &offers, &file);
    if let FileOpener::Command { argv } = &p.opener {
        command::check(argv).map_err(HandlerError::bad_params)?;
    }
    let shown = |with: &With<'_>| match with {
        With::Offer(o) => {
            rules::candidates(&offers, &file.path, file.text).iter().any(|c| c.as_opener() == o.as_opener())
        }
        With::Command(_) | With::System => true,
    };
    let picked = may.with(&p.opener).filter(shown);
    let picked = picked.ok_or_else(|| HandlerError::bad_params("that does not open this file here now"))?;
    let always = if p.always {
        let kind = rules::choice_kind(&s.file_panes.rules()?, may, picked, &file.path, file.text);
        Some(kind.ok_or_else(|| HandlerError::bad_params("this file is of no kind to choose for"))?)
    } else {
        None
    };
    let choose = || match &always {
        Some(kind) => s.file_panes.choose(kind, Some(FileChoice { opener: p.opener.clone(), place: p.place })),
        None => Ok(()),
    };
    match picked {
        With::Offer(_) => {
            let by = opener(&call.identity, call.connection);
            let file = match pane {
                Some(pane) => {
                    let with = OpenWith { opener: p.opener, place: p.place, always, by };
                    s.file_panes.open_with(pane.id, pane.generation, with).map_err(layout_refused)?
                }
                None => {
                    let new = NewFile {
                        project,
                        path: file.path,
                        opener: p.opener.clone(),
                        line: None,
                        place: p.place,
                        preview: false,
                        opened_by: None,
                        typed: false,
                        by,
                        asks: None,
                        beside: None,
                    };
                    let file = s.file_panes.open_file(new).map_err(layout_refused)?;
                    choose()?;
                    file
                }
            };
            panes_changed(&s);
            Ok(FilesOpened::File { file })
        }
        With::Command(argv) => {
            // Started first: a program that is not there leaves the pane as it is, and is nobody's choice.
            let start: Start<'_> = Some(&|| true);
            let it = Run { project: &project, file: &file, argv, place: p.place, from: None, start };
            let terminal = run(&s, &call, it)?;
            choose()?;
            if let Some(pane) = pane {
                // Gone or another file's by now: nothing of this one is left to close.
                let _ = s.file_panes.close_file(pane.id, pane.generation, None);
                panes_changed(&s);
            }
            Ok(FilesOpened::Terminal { terminal, path: file.path })
        }
        With::System => {
            whole(&file)?;
            choose()?;
            Ok(FilesOpened::System { path: file.path })
        }
    }
}

/// For the desktop app's main process: it opens what this says, never a path from a page.
async fn locate(s: Arc<State>, call: Call, p: FilesLocateParams) -> Result<FilesLocateResult, HandlerError> {
    if call.identity != Identity::LocalShell {
        return Err(HandlerError::refused::<FilesLocate>());
    }
    let (fence, mut folder) = (s.transfers.fence.clone(), project(&s, &p.project)?.folder);
    let allowed = s.folders.folders_of(&p.project);
    on_disk(move || {
        let mut root = files::root(&*fence, &folder)?;
        if files::named(&root, &folder, &p.path).is_err_and(|why| why == Refusal::Outside) {
            // An open file outside the project, by its pane's path.
            let spot = allowed::spot(&folder, &allowed, &p.path).filter(|_| Path::new(&p.path).is_absolute());
            let spot = spot.ok_or_else(|| refused(Refusal::Outside))?;
            (root, folder) = (spot.root(&*fence)?, spot.folder);
        }
        let (path, own_app) = if p.folder {
            // Only shown where it is: nothing opens it.
            (files::named(&root, &folder, &p.path).map_err(refused)?.0, false)
        } else {
            let path = files::find(&root, &folder, &p.path).map_err(refused)?;
            let own_app = files::has_own_app(&files::open(&root, &path).map_err(refused)?);
            (path, own_app)
        };
        Ok(FilesLocateResult { path: files::whole(&root, &path).map_err(refused)?, own_app })
    })
    .await
}

/// `files.download`: looks at what is asked for, a folder by all its files, and only then gives a token for it.
async fn download(s: Arc<State>, call: Call, p: FilesDownloadParams) -> Result<FilesDownloadResult, HandlerError> {
    if let Some(own) = Own::of(&p.path) {
        windows_only(&call)?;
        let got = own::read(&s, &p.project, &own).await?;
        let name = download::said(got.is.name.as_ref());
        // As its pane has it: the window looks there for what is typed and not saved yet.
        let open = s.file_panes.files_of(&p.project).into_iter().find(|f| Own::of(&f.path).as_ref() == Some(&own));
        let path = open.map_or_else(|| own.path(&got.is), |f| f.path);
        let wanted = download::Wanted {
            spot: Spot::inside(&project(&s, &p.project)?.folder, &p.path),
            project: p.project,
            path: p.path.clone(),
            name: name.clone(),
            folder: false,
            size: got.bytes.len() as u64,
            own: Some(Kept(got.bytes.into())),
        };
        let (download, token) = s.transfers.downloads.begin(call.connection, &call.outbox, wanted, Instant::now())?;
        return Ok(FilesDownloadResult { download, token, name, path });
    }
    let (fence, folder) = (s.transfers.fence.clone(), project(&s, &p.project)?.folder);
    let allowed = s.folders.folders_of(&p.project);
    let stop = Stop::at(call.deadline.into_std());
    // Whoever does not wait for the answer any more ends the counting.
    let _waits = stop.with_me();
    let wanted = on_disk(move || {
        let mut spot = Spot::inside(&folder, &p.path);
        let mut root = spot.root(&*fence)?;
        let mut named = files::named(&root, &folder, &p.path);
        let outside = Path::new(&p.path).is_absolute() && named.as_ref().is_err_and(|why| *why == Refusal::Outside);
        if outside {
            spot = allowed::spot(&folder, &allowed, &p.path).ok_or_else(allowed::not_allowed)?;
            root = spot.root(&*fence)?;
            named = files::named(&root, &spot.folder, &spot.path);
        }
        let (path, opened) = named.map_err(refused)?;
        let kind = opened.metadata().map_err(|e| refused(Refusal::from_io(&e)))?;
        let folder = kind.is_dir();
        if !folder && !kind.is_file() {
            return Err(refused(Refusal::NotFile));
        }
        let size = if folder { download::measure(&root, &path, &stop)? } else { kind.len() };
        let leaf = download::said(Path::new(&path).file_name().unwrap_or_default());
        let name = if folder { format!("{leaf}.zip") } else { leaf };
        spot.path = path;
        let kept = spot.kept().ok_or_else(|| refused(Refusal::BadPath))?;
        Ok(download::Wanted { project: p.project, path: kept, spot, name, folder, size, own: None })
    })
    .await?;
    let (project, name, path) = (wanted.project.clone(), wanted.name.clone(), wanted.path.clone());
    let (download, token) = s.transfers.downloads.begin(call.connection, &call.outbox, wanted, Instant::now())?;
    // Its folder may have been taken back while it was looked at.
    end_downloads(&s, &project);
    Ok(FilesDownloadResult { download, token, name, path })
}

/// Ends the project's downloads that its folders do not allow any more, all of them once the project is gone. What was
/// given out of open files and the pictures near them asks for itself ([`crate::transfers::Transfers::gives`]).
pub fn end_downloads(s: &State, project: &ProjectId) {
    let folder = s.model.project(project).map(|p| p.folder);
    let allowed = s.folders.folders_of(project);
    s.transfers.downloads.taken_back(project, |wanted| {
        folder.as_ref().is_some_and(|folder| allowed::spot(folder, &allowed, &wanted.path).is_some())
    });
}

/// The openers usable in some project.
fn everywhere(s: &State) -> Vec<Offer> {
    let known = s.model.snapshot(s.live_status().as_ref(), &mut || 0).projects;
    openers::anywhere(&s.plugins, &known.into_iter().map(|p| p.id).collect::<Vec<_>>())
}

/// `files.types`: what opens which kind, over every project.
fn types(s: &State, system: bool) -> Result<FileTypes, HandlerError> {
    let list = s.file_panes.rules()?;
    let offers = everywhere(s);
    let may = May::all(&offers);
    let named = |opener: FileOpener| NamedOpener { title: openers::title(&s.plugins, &opener), opener };
    let said = |now: rules::Now<'_>| FileType {
        now: now.with.map(|with| named(with.as_opener())),
        place: now.place,
        by: now.by.map(|by| match by {
            By::Person => FileTypeBy::Person,
            By::Plugin => FileTypeBy::Install,
            By::Update => FileTypeBy::Update,
        }),
        choice: now.choice.map(|rule| named(rule.opener.clone())),
        below: now.below.map(named),
        openers: rules::candidates(&offers, &now.kind, true).into_iter().map(|o| named(o.as_opener())).collect(),
        kind: now.kind,
    };
    let types = rules::types(&list, may).into_iter().map(said).collect();
    Ok(FileTypes { others: said(rules::now(&list, may, rules::ANY)), types, system })
}

fn set_type(s: &State, system: bool, p: FilesSetTypeParams) -> Result<FileTypes, HandlerError> {
    rules::check_kind(&p.kind).map_err(HandlerError::bad_params)?;
    if let Some(FileChoice { opener, .. }) = &p.choice {
        let can = match opener {
            FileOpener::Command { argv } => {
                command::check(argv).map_err(HandlerError::bad_params)?;
                true
            }
            FileOpener::System => system,
            FileOpener::Plugin { .. } => {
                rules::candidates(&everywhere(s), &p.kind, true).iter().any(|o| o.as_opener() == *opener)
            }
            FileOpener::Card => false,
        };
        if !can {
            return Err(HandlerError::bad_params("that does not open such files here"));
        }
    }
    s.file_panes.choose(&p.kind, p.choice)?;
    types(s, system)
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
    if let Some(own) = Own::of(&file.path) {
        return read_own(&s, &call, file, &own, p.form).await;
    }
    let spot = spot(&s, &file)?;
    let (fence, at) = (s.transfers.fence.clone(), spot.clone());
    let foreign = openers::foreign(&file.opener);
    let look = on_disk(move || {
        let root = at.root(&*fence)?;
        Ok::<_, WireError>(files::look(&root, &at.path, p.form, foreign))
    })
    .await?;
    let mark = look.as_ref().map(|l| &l.mark);
    if matches!(mark, Ok(_) | Err(Refusal::NotFound)) {
        // One that is gone may come back.
        s.transfers.watching.read(&file, &spot, mark.ok());
    }
    let look = look.map_err(refused)?;
    let show_only = spot.show_only().map(|folder| folder.display().to_string());
    let bytes = match p.form {
        None => None,
        Some(form) => {
            let length = wanted(&look, form)?;
            let reading = Reading {
                file: file.id,
                generation: file.generation,
                path: file.path,
                spot,
                mark: look.mark.clone(),
                length,
                digest: look.digest,
                page: None,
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
        show_only,
        bytes,
    })
}

/// A pane whose page asks about what lies near its file.
struct Asks {
    file: FileInfo,
    /// The page's plugin.
    page: Arc<PluginRecord>,
    /// Its project's.
    folder: PathBuf,
    allowed: Vec<Allowed>,
}

/// The pane, for a window of the person's. The page is a plugin's: it gets this because the person opened the file with
/// it, whatever its manifest says (ADR 0079), and while that plugin is on in the project. It holds for this moment alone:
/// after anything that was waited for, and right before something takes effect, it is asked again.
fn near(s: &State, call: &Call, file: FileId, generation: u32) -> Result<Asks, HandlerError> {
    windows_only(call)?;
    let file = pane(s, file, generation)?;
    if !s.transfers.shows(&call.outbox, &file) {
        // Its device was removed, or its window went away.
        return Err(HandlerError(WireError::new(ErrorCode::Refused, "this window may not use that file any more")));
    }
    // Near a file whose folder is not allowed is nothing, nor near one that a plugin keeps itself: it is in no folder.
    spot(s, &file)?;
    let page = openers::page(&s.plugins, &file.project, &file.opener).ok_or_else(|| {
        HandlerError(WireError::new(ErrorCode::Refused, "only the page of a plugin that is on here may ask for that"))
    })?;
    let (folder, allowed) = (project(s, &file.project)?.folder, s.folders.folders_of(&file.project));
    Ok(Asks { file, page, folder, allowed })
}

/// Looks near the pane's file, off the async workers and in one of the pane's places. That may be long to wait for, so
/// what the page may see is asked after it.
async fn look_near<R: Send + 'static>(
    s: &State,
    call: &Call,
    pane: (FileId, u32),
    look: impl FnOnce(Near<'_>) -> R + Send + 'static,
) -> Result<R, HandlerError> {
    let place = s.near.place(pane.0).await;
    let Asks { file, folder, allowed, .. } = near(s, call, pane.0, pane.1)?;
    let fence = s.transfers.fence.clone();
    on_disk(move || {
        let _place = place;
        Ok(look(Near::of(&*fence, &folder, &allowed, &file.path)))
    })
    .await
}

async fn beside(s: Arc<State>, call: Call, p: FilesBesideParams) -> Result<FilesBesideResult, HandlerError> {
    near(&s, &call, p.file, p.generation)?;
    if p.paths.len() > BESIDE_MAX {
        return Err(HandlerError::bad_params(format!("at most {BESIDE_MAX} paths at once")));
    }
    s.near.ask(p.file)?;
    let look = move |near: Near<'_>| -> Vec<Option<Spot>> {
        p.paths.iter().map(|path| near.find(path).map(|(spot, _)| spot)).collect()
    };
    let found = look_near(&s, &call, (p.file, p.generation), look).await?;
    let allowed = near(&s, &call, p.file, p.generation)?.allowed;
    Ok(FilesBesideResult { there: found.iter().map(|f| f.as_ref().is_some_and(|f| f.still(&allowed))).collect() })
}

async fn picture(s: Arc<State>, call: Call, p: FilesPictureParams) -> Result<FilesPictureResult, HandlerError> {
    let file = near(&s, &call, p.file, p.generation)?.file;
    // Before the look: who has no room for a token does not get the disk read for one.
    s.transfers.room_near(call.connection)?;
    let got = look_near(&s, &call, (p.file, p.generation), move |near| near.picture(&p.path)).await?;
    let allowed = near(&s, &call, p.file, p.generation)?.allowed;
    // One word for all of it: why there is none would say what is there.
    let got = got.filter(|got| got.spot.still(&allowed)).ok_or_else(|| refused(Refusal::NotFound))?;
    let (kind, length) = (got.kind, got.mark.size);
    let reading = Reading {
        file: file.id,
        generation: file.generation,
        path: file.path,
        spot: got.spot,
        mark: got.mark,
        length,
        digest: got.digest,
        page: Some(Arc::downgrade(&s)),
    };
    let token = s.transfers.offer_near(call.connection, &call.outbox, reading)?;
    Ok(FilesPictureResult { token, length: u32::try_from(length).expect("within 20 MiB"), kind })
}

/// `files.follow`: the person clicked a link in a plugin's page. Whatever the plugin may do with the project's files,
/// it gets by this no more than its manifest names (design 020, section 4).
async fn follow(s: Arc<State>, call: Call, p: FilesFollowParams) -> Result<FilesFollowed, HandlerError> {
    let from = near(&s, &call, p.file, p.generation)?.file;
    let (makes, foreign) = (openers::writes(&s.plugins, &from.opener), openers::foreign(&from.opener));
    let look =
        move |near: Near<'_>| near.linked(&p.path).ok_or_else(|| makes.then(|| near.makes(&p.path, foreign)).flatten());
    let linked = look_near(&s, &call, (p.file, p.generation), look).await?;
    // Read before the last look at what may be done: nothing is waited for between that and what comes of it.
    let (mut offers, rules) = (openers::offers(&s.plugins, &from.project), s.file_panes.rules()?);
    // While the disk was asked the page may have moved on, its plugin may have lost a right, and the person may have taken
    // a folder back: a command would get the file's path.
    let Asks { file: from, page, allowed, .. } = near(&s, &call, p.file, p.generation)?;
    let starts = |page: &PluginRecord| page.rights.protocol.contains(&ProtocolRight::TerminalsOpen);
    let linked = match linked {
        Ok(linked) if linked.spot.still(&allowed) => linked,
        Ok(_) => return Ok(FilesFollowed::Missing { makes: None }),
        Err(makes) => return Ok(FilesFollowed::Missing { makes }),
    };
    let is_own = |o: &Offer| matches!(&from.opener, FileOpener::Plugin { plugin, .. } if o.plugin == *plugin);
    // Its own only for a kind it names, by the name of the file itself and no link's, and never for what can make
    // something run. `*` names nothing: a page's click would open `.env` for it.
    offers.retain(|o| !is_own(o) || (!linked.runs && rules::names_kind(o, &linked.found.path)));
    // A command may have to wait for the one before it to end: all of it is asked once more right before it starts.
    let still = || {
        let now = near(&s, &call, p.file, p.generation);
        now.is_ok_and(|now| starts(&now.page) && linked.spot.still(&now.allowed))
    };
    let show = Show {
        project: from.project,
        file: linked.found,
        line: p.line,
        place: p.split.then_some(FilePlace::Tab),
        keep: p.split,
        pane: false,
        from: None,
        beside: p.split.then_some(from.id),
    };
    let opened = show_file(&s, &call, show, &offers, &rules, if starts(&page) { Some(&still) } else { None });
    if opened.is_err() {
        // The page's own end is told as that.
        near(&s, &call, p.file, p.generation)?;
    }
    Ok(FilesFollowed::Opened { opened: opened? })
}

/// Refuses for a page that only shows its file. The windows see to it that such a page saves nothing; this is the same
/// rule, whatever they do.
fn only_with_write(s: &State, file: &FileInfo) -> Result<(), WireError> {
    if openers::writes(&s.plugins, &file.opener) {
        return Ok(());
    }
    Err(WireError::new(ErrorCode::Refused, "what opens this file here only shows it").because("viewOnly"))
}

/// `files.make`: the file a link leads to, after the person said yes to its path.
async fn make(s: Arc<State>, call: Call, p: FilesMakeParams) -> Result<FilesMakeResult, HandlerError> {
    let file = near(&s, &call, p.file, p.generation)?.file;
    only_with_write(&s, &file)?;
    let foreign = openers::foreign(&file.opener);
    // Asked again right before it is made. A file of the project is all it may be, so no allowed folder counts here. The
    // disk may answer long after the caller was told `timeout`, or gave up: nothing is made then.
    let waits = Arc::new(());
    let (state, outbox, waited) = (s.clone(), call.outbox.clone(), Arc::downgrade(&waits));
    let may = move || {
        let writes = || openers::page_writes(&state.plugins, &file.project, &file.opener);
        waited.strong_count() > 0 && state.transfers.shows(&outbox, &file) && writes()
    };
    let make = move |near: Near<'_>| near.make(&p.path, &p.makes, foreign, &may);
    let made = look_near(&s, &call, (p.file, p.generation), make).await?;
    drop(waits);
    if made == Err(Refusal::Stale) {
        // The page's own end is told as that.
        only_with_write(&s, &near(&s, &call, p.file, p.generation)?.file)?;
    }
    let path = made.map_err(|why| {
        let mut e = refused(why);
        match why {
            Refusal::NotFound | Refusal::NotDir => e.message = "the folder for that file is not there".into(),
            Refusal::Exists => e.message = "something has that name already".into(),
            Refusal::Denied => e.message = "agentloft makes no file there for a link".into(),
            Refusal::Stale => e.message = "the folder for that file is another one by now".into(),
            Refusal::Failed => e.message = "the file could not be made".into(),
            _ => {}
        }
        e
    })?;
    Ok(FilesMakeResult { path })
}

/// `files.addPicture`: told now when it is plain already that it cannot be, before the bytes are sent. Saving them
/// looks again.
async fn add_picture(
    s: Arc<State>,
    call: Call,
    p: FilesAddPictureParams,
) -> Result<FilesAddPictureResult, HandlerError> {
    let Asks { file, folder: root, .. } = near(&s, &call, p.file, p.generation)?;
    only_with_write(&s, &file)?;
    let foreign = openers::foreign(&file.opener);
    let state = Arc::downgrade(&s);
    let adding = Adding { file, root, name: p.name, size: p.size, foreign, state };
    let (fence, check) = (s.transfers.fence.clone(), adding.clone());
    on_disk(move || check.may_begin(&*fence)).await?;
    // The disk was waited for. Saving asks all of it once more.
    only_with_write(&s, &near(&s, &call, p.file, p.generation)?.file)?;
    Ok(FilesAddPictureResult { token: s.transfers.expect_picture(call.connection, &call.outbox, adding)? })
}

/// A pane shows another file, or is gone: what belonged to the file before goes with it.
pub(crate) fn panes_changed(s: &State) {
    s.plugins.views.files_changed();
    s.transfers.watching.sweep();
    s.near.keep(|id| s.file_panes.file(id).is_some());
}

/// `files.save` of a file a plugin keeps itself.
async fn save_own(
    s: &Arc<State>,
    call: &Call,
    file: FileInfo,
    own: Own,
    base: Option<String>,
) -> Result<FilesSaveResult, HandlerError> {
    windows_only(call)?;
    // Told now when it is plain already; the write itself looks again.
    let is = own::stat(s, &file.project, &own).await?;
    if base.as_ref() != Some(&is.revision) {
        return Err(HandlerError(crate::transfers::write::refused(files::save::Refused::Changed)));
    }
    let save = s.transfers.next_save();
    let file = if file.preview { s.file_panes.keep_file(file.id, file.generation)? } else { file };
    let writing = OwnWriting { file, own, base, save, state: Arc::downgrade(s) };
    let token = s.transfers.expect_own(call.connection, &call.outbox, writing)?;
    Ok(FilesSaveResult { token, max: EDIT_MAX as u32, save })
}

async fn save(s: Arc<State>, call: Call, p: FilesSaveParams) -> Result<FilesSaveResult, HandlerError> {
    let file = pane(&s, p.file, p.generation)?;
    let own = Own::of(&file.path);
    let spot = if own.is_some() { None } else { Some(spot(&s, &file)?) };
    only_with_write(&s, &file)?;
    let Some(spot) = spot else {
        let own = own.expect("one without a spot is a plugin's own");
        return save_own(&s, &call, file, own, p.revision).await;
    };
    if spot.show_only().is_some() {
        let e = WireError::new(ErrorCode::Refused, "the person allowed files there to be shown, not changed");
        return Err(e.because("showOnly").into());
    }
    let writing = Writing {
        foreign: openers::foreign(&file.opener),
        spot,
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
    r.add_later::<FilesBeside>(Limit::DEFAULT, |s, call, p| Box::pin(beside(s.clone(), call, p)));
    r.add_later::<FilesPicture>(Limit::DEFAULT, |s, call, p| Box::pin(picture(s.clone(), call, p)));
    r.add_later::<FilesFollow>(Limit::DEFAULT, |s, call, p| Box::pin(follow(s.clone(), call, p)));
    r.add_later::<FilesMake>(Limit::DEFAULT, |s, call, p| Box::pin(make(s.clone(), call, p)));
    r.add_later::<FilesAddPicture>(Limit::DEFAULT, |s, call, p| Box::pin(add_picture(s.clone(), call, p)));
    r.add_later::<FilesOpeners>(Limit::DEFAULT, |s, call, p| Box::pin(offered(s.clone(), call, p)));
    r.add_later::<FilesOpenWith>(Limit::DEFAULT, |s, call, p| Box::pin(open_with(s.clone(), call, p)));
    // A big folder on a slow disk takes its time to count.
    r.add_later::<FilesDownload>(Limit::taking(30), |s, call, p| Box::pin(download(s.clone(), call, p)));
    r.add::<FilesCancelDownload>(|s, caller, p| {
        s.transfers.downloads.cancel(caller.connection, p.download);
        Ok(Empty {})
    });
    r.add_later::<FilesLocate>(Limit::DEFAULT, |s, call, p| Box::pin(locate(s.clone(), call, p)));
    r.add::<FilesTypes>(|s: &State, caller, _| types(s, caller.is_by_ticket()));
    r.add::<FilesSetType>(|s: &State, caller, p| set_type(s, caller.is_by_ticket(), p));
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
        s.file_panes.close_file(p.file, p.generation, p.opens).map_err(|e| match e {
            DomainError::Invalid(why) => WireError::new(ErrorCode::Failed, why).because(reason::CHANGED).into(),
            e => HandlerError::from(e),
        })?;
        panes_changed(s);
        Ok(Empty {})
    });
}

#[cfg(test)]
#[path = "files_tests.rs"]
pub(crate) mod tests;
