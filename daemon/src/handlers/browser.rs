//! `browser.*` (ADRs 0041 to 0043): opening, loading and closing a project's pages, and the folders outside it they may
//! show. What a page's address means is decided here once, for an open and for every window's load.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use agentloft_protocol::*;

use super::overlay::{Rate, opener, within_rate};
use crate::access::Identity;
use crate::auth::Links;
use crate::browser::address::{self, Address};
use crate::browser::files::NoFile;
use crate::browser::framing;
use crate::browser::served::NotServed;
use crate::plugins::http_client::{Limits, Method as Http, Request};
use crate::ports::{LayoutError, NewPage, PageChange, ProjectRecord};
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// `browser.open` and `browser.reload` from an agent: 10, then one a second.
pub const RATE: Rate = Rate { burst: 10, every_ms: 1000 };
/// The longest title and reason kept of a window's report, in characters.
const MAX_TEXT: usize = 300;

fn project(s: &State, id: &ProjectId) -> Result<ProjectRecord, HandlerError> {
    s.model.project(id).ok_or_else(|| HandlerError::bad_params("no such project"))
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from).filter(|p| p.is_absolute())
}

fn real(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

/// What `text`, typed from `cwd`, becomes in `project`: a folder means its `index.html`, and a file's links are
/// resolved, so what is asked about is where the file really is. Reads the disk.
fn typed(text: &str, cwd: &Path, project: &ProjectRecord) -> Result<String, String> {
    let home = home();
    let from = address::From { cwd, home: home.as_deref(), exists: &|p| p.exists() };
    let mut read = address::read(text, &from)?;
    if let Address::File(path) = &mut read {
        if path.is_dir() {
            path.push("index.html");
        }
        *path = real(path);
    }
    address::keep(&read, &real(&project.folder))
}

/// The files' half of a load: a file's address for `who`, the question about its folder, or why it is not shown.
/// Reads the disk.
fn file(s: &State, project: &ProjectRecord, kept: &str, who: &Identity) -> PageLoad {
    let refused = |reason: String| PageLoad::Refused { reason };
    let folder = real(&project.folder);
    let path = folder.join(kept);
    let root = match path.starts_with(&folder) {
        true => Some(folder),
        false => s.pages.folders_of(&project.id).into_iter().find(|f| path.starts_with(f)),
    };
    if !path.is_file() {
        return refused(format!("There is no file {}.", path.display()));
    }
    let Some(root) = root else {
        let parent = path.parent().unwrap_or(&path).to_path_buf();
        return match too_wide(s, &parent) {
            Some(why) => refused(why),
            None => PageLoad::AskFolder { folder: parent.display().to_string() },
        };
    };
    let rel = path.strip_prefix(&root).unwrap_or(&path).to_string_lossy();
    match s.files.open(&root, &rel, who, |f| s.pages.page_port(f), |f, port| s.pages.keep_page_port(f, port)) {
        Ok(url) => PageLoad::Url { url, refuses_framing: false },
        Err(NoFile::Server(e)) => refused(format!("agentloft could not serve this folder: {e}.")),
        Err(NoFile::Rule(NotServed::Git)) => {
            refused("The Browser never shows files from a .git folder: they can hold passwords.".into())
        }
        Err(NoFile::Rule(NotServed::HiddenFile)) => refused(
            "Files whose name starts with a dot often hold passwords, so no page can load them. Hidden folders are \
             fine: open a page inside one."
                .into(),
        ),
        Err(NoFile::Rule(NotServed::HiddenFolder) | NoFile::Missing) => {
            refused(format!("{} cannot be read.", path.display()))
        }
    }
}

/// Why a folder outside the project is never asked about.
fn too_wide(s: &State, folder: &Path) -> Option<String> {
    let home = home().map(|h| real(&h));
    let temp = [real(Path::new("/tmp")), real(Path::new("/var/tmp")), real(&std::env::temp_dir())];
    address::too_wide(&real(folder), home.as_deref(), &temp, s.files.data().map(real).as_deref())
}

/// What a window loads for `page`. `ask` also asks a site about frames, and this machine whether anything answers.
async fn load(s: &Arc<State>, page: &PageInfo, who: &Identity, elsewhere: bool) -> Result<PageLoad, HandlerError> {
    let record = project(s, &page.project)?;
    let url = match address::kept(&page.address, &record.folder) {
        Address::File(_) if elsewhere => return Ok(PageLoad::NotFromElsewhere),
        Address::Blank => return Ok(PageLoad::Blank),
        Address::File(_) => {
            let (s, kept, who) = (s.clone(), page.address.clone(), who.clone());
            return tokio::task::spawn_blocking(move || file(&s, &record, &kept, &who))
                .await
                .map_err(|_| HandlerError::failed("the file could not be read"));
        }
        Address::Url(url) => url,
    };
    let Ok(parsed) = reqwest::Url::parse(&url) else {
        return Ok(PageLoad::Refused { reason: "That is not a web address.".into() });
    };
    let client = s.files.client();
    if elsewhere && parsed.host_str().is_some_and(address::loopback) {
        return Ok(PageLoad::NotFromElsewhere);
    }
    let refuses_framing = if parsed.host_str().is_some_and(address::loopback) {
        let port = parsed.port_or_known_default().unwrap_or_default();
        if client.ends_with(&format!(":{port}")) {
            return Ok(PageLoad::Refused { reason: "That is agentloft itself.".into() });
        }
        match framing::of_this_machine(&url, &client).await {
            Some(refuses) => refuses,
            None => {
                let reason = format!(
                    "Nothing answers at localhost:{port}. The server may still be starting, or it uses another port."
                );
                return Ok(PageLoad::Refused { reason });
            }
        }
    } else {
        let limits = Limits { max_bytes: 0, deadline: framing::DEADLINE, redirects: 5 };
        let peek = Request { method: Http::Peek, url: url.clone(), limits, https_only: false };
        // A site the daemon cannot ask is left to the window to try.
        super::plugin::net::client(s).send(peek).await.is_ok_and(|r| framing::refuses(&r.headers, &client))
    };
    Ok(PageLoad::Url { url, refuses_framing })
}

pub(super) fn layout_refused(e: LayoutError) -> HandlerError {
    match e {
        LayoutError::Domain(e) => e.into(),
        LayoutError::Refused(LayoutRefusal::Full { cap }) => {
            let mut e = WireError::new(ErrorCode::Failed, format!("too many are open here (at most {cap}); close one"));
            e.refusal = Some(LayoutRefusal::Full { cap });
            e.into()
        }
        LayoutError::Refused(why) => {
            let mut e = WireError::new(ErrorCode::Failed, "the page cannot go there");
            e.refusal = Some(why);
            e.into()
        }
    }
}

/// A new address checked before a page takes it: one that is refused changes nothing, and says why.
async fn checked(
    s: &Arc<State>,
    record: &ProjectRecord,
    text: String,
    cwd: PathBuf,
    who: &Identity,
) -> Result<(String, PageState), HandlerError> {
    let (state, r, who) = (s.clone(), record.clone(), who.clone());
    let done = tokio::task::spawn_blocking(move || {
        let kept = typed(&text, &cwd, &r)?;
        let load = match address::kept(&kept, &r.folder) {
            Address::File(_) => file(&state, &r, &kept, &who),
            _ => PageLoad::Blank,
        };
        match load {
            PageLoad::Refused { reason } => Err(reason),
            PageLoad::AskFolder { folder } => Ok((kept, PageState::AsksFolder { folder })),
            PageLoad::Blank | PageLoad::Url { .. } | PageLoad::NotFromElsewhere => Ok((kept, PageState::Waiting)),
        }
    });
    done.await.map_err(|_| HandlerError::failed("the address could not be read"))?.map_err(HandlerError::failed)
}

/// A page's state as just decided, unless a newer load was asked for.
fn note(s: &State, page: &PageInfo, state: PageState) -> Result<PageInfo, HandlerError> {
    Ok(s.pages.change_page(page.id, PageChange::Went { loads: page.loads, address: None, title: None, state })?)
}

fn page(s: &State, id: PageId) -> Result<PageInfo, HandlerError> {
    s.pages.page(id).ok_or_else(|| HandlerError::bad_params("no such page"))
}

fn text(t: String) -> String {
    crate::label::clean(&t).chars().take(MAX_TEXT).collect()
}

/// A project is gone, with its pages and its yeses to `folders`: these and its own folder are served no more, and
/// the pages of other projects that show one of them load again. After the removal.
pub fn project_gone(s: &State, own: Option<PathBuf>, folders: Vec<PathBuf>) {
    for folder in own.map(|f| real(&f)).into_iter().chain(folders) {
        s.files.forget_folder(&folder);
        for project in s.pages.showing(&folder) {
            again(s, &project, &folder);
        }
    }
}

/// Every page of the project that shows, or asks about, something in `folder` loads again.
fn again(s: &State, project: &ProjectId, folder: &Path) {
    let Some(own) = s.model.project(project).map(|p| real(&p.folder)) else { return };
    for p in s.pages.pages_of(project) {
        if matches!(address::kept(&p.address, &own), Address::File(f) if f.starts_with(folder)) {
            let _ = s.pages.change_page(p.id, PageChange::Reload);
        }
    }
}

pub fn register(r: &mut Router<State>, links: Arc<Links>) {
    r.add_later::<BrowserOpen>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        Box::pin(async move {
            within_rate(&s.agent_rates, &call.identity, "browser.open", RATE, s.clock.now())?;
            let record = project(&s, &p.project)?;
            let cwd = p.cwd.map(PathBuf::from).unwrap_or_else(|| record.folder.clone());
            if !cwd.is_absolute() {
                return Err(HandlerError::bad_params("cwd is an absolute folder"));
            }
            let (usual, home_page) = s.pages.new_page_settings();
            let text = if p.address.trim().is_empty() { home_page } else { p.address };
            let (address, state) = checked(&s, &record, text, cwd, &call.identity).await?;
            let agent = match call.identity {
                Identity::Agent { terminal } => Some(terminal),
                _ => None,
            };
            let by = opener(&call.identity, call.connection);
            // An agent's twenty tries at a mock-up are one page.
            let last = agent
                .filter(|_| !p.new)
                .and_then(|t| s.pages.pages_of(&p.project).into_iter().rfind(|page| page.opened_by == Some(t)));
            let opened = match last {
                Some(last) => {
                    if let Some(place) = p.place {
                        s.pages.place_page(last.id, place, by).map_err(layout_refused)?;
                    }
                    s.pages.change_page(last.id, PageChange::Go(address))?
                }
                None => {
                    let place = p.place.unwrap_or(usual);
                    let new = NewPage { project: p.project, address, place, opened_by: agent, opener: by };
                    s.pages.open_page(new).map_err(layout_refused)?
                }
            };
            Ok(PageResult { page: note(&s, &opened, state)? })
        })
    });
    r.add_later::<BrowserGo>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        Box::pin(async move {
            let now = page(&s, p.page)?;
            let record = project(&s, &now.project)?;
            let cwd = record.folder.clone();
            let (address, state) = checked(&s, &record, p.address, cwd, &call.identity).await?;
            let went = s.pages.change_page(p.page, PageChange::Go(address))?;
            Ok(PageResult { page: note(&s, &went, state)? })
        })
    });
    r.add_later::<BrowserLoad>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        Box::pin(async move {
            let now = page(&s, p.page)?;
            let load = load(&s, &now, &call.identity, call.outbox.is_elsewhere()).await?;
            match &load {
                PageLoad::AskFolder { folder } => {
                    note(&s, &now, PageState::AsksFolder { folder: folder.clone() })?;
                }
                PageLoad::Refused { reason } => {
                    note(&s, &now, PageState::Failed { reason: reason.clone() })?;
                }
                PageLoad::Blank | PageLoad::Url { .. } | PageLoad::NotFromElsewhere => {}
            }
            Ok(BrowserLoadResult { load, loads: now.loads })
        })
    });
    r.add::<BrowserReport>(|s: &State, _, p| {
        let now = page(s, p.page)?;
        let folder = real(&project(s, &now.project)?.folder);
        // A file's own address holds a key: only the file it names is kept. Any other address, or a title, with a key
        // in it (a page can write its own anywhere) is not.
        let keyless = |t: &String| !s.files.holds_a_key(t);
        let address = p.url.filter(|u| u.len() <= address::MAX).and_then(|url| match s.files.file_at(&url) {
            Some(file) => file.and_then(|f| address::keep(&Address::File(f), &folder).ok()),
            None => (url.starts_with("http://") || url.starts_with("https://")).then_some(url).filter(keyless),
        });
        let state = p.failed.map_or(PageState::Loaded, |reason| PageState::Failed { reason: text(reason) });
        let went = PageChange::Went { loads: p.loads, address, title: p.title.map(text).filter(keyless), state };
        s.pages.change_page(p.page, went)?;
        Ok(Empty {})
    });
    r.add::<BrowserReload>(|s: &State, caller, p| {
        within_rate(&s.agent_rates, &caller.identity, "browser.reload", RATE, s.clock.now())?;
        Ok(PageResult { page: s.pages.change_page(p.page, PageChange::Reload)? })
    });
    r.add::<BrowserPlace>(|s: &State, caller, p| {
        let by = opener(&caller.identity, caller.connection);
        s.pages.place_page(p.page, p.place, by).map_err(layout_refused)?;
        Ok(Empty {})
    });
    r.add::<BrowserClose>(|s: &State, _, p| {
        s.pages.close_page(p.page)?;
        Ok(Empty {})
    });
    r.add::<BrowserList>(|s: &State, caller, p| {
        let mut pages = s.pages.pages_of(&p.project);
        if let Identity::Agent { terminal } = caller.identity {
            pages.retain(|page| page.opened_by == Some(terminal));
        }
        Ok(BrowserListResult { pages })
    });
    r.add::<BrowserAllowFolder>(move |s: &State, caller, p| {
        let folder = PathBuf::from(&p.folder);
        // Only a folder as `browser.load` names it: canonical, there, and not one that holds too much.
        if !folder.is_dir() || real(&folder) != folder {
            return Err(HandlerError::bad_params("no such folder"));
        }
        if let Some(why) = too_wide(s, &folder) {
            return Err(HandlerError::failed(why));
        }
        let what = Approve::BrowserFolder { project: p.project.clone(), folder: p.folder.clone() };
        super::access::approved::<BrowserAllowFolder>(&links, s, caller, what, p.approval.as_deref())?;
        s.pages.allow_folder(&p.project, &folder)?;
        again(s, &p.project, &folder);
        Ok(Empty {})
    });
    r.add::<BrowserForgetFolder>(|s: &State, _, p| {
        let folder = PathBuf::from(&p.folder);
        let showing = s.pages.showing(&folder);
        s.pages.forget_folder(&p.project, &folder)?;
        // Its keys and its port go, for the other projects that show it too: their pages load again.
        s.files.forget_folder(&folder);
        for project in showing {
            again(s, &project, &folder);
        }
        Ok(Empty {})
    });
    r.add::<BrowserFolders>(|s: &State, _, p| {
        let folders = s.pages.folders_of(&p.project).iter().map(|f| f.display().to_string()).collect();
        Ok(BrowserFoldersResult { folders })
    });
}

#[cfg(test)]
#[path = "browser_tests.rs"]
mod tests;
