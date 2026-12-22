//! The Browser's pages as the domain keeps them: one `pages` row per page and its leaf in the project's layout, written
//! in one transaction. How a page's load went and how often it was asked for are memory only.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use agentloft_protocol::{
    Docked, Layout, MoveTo, Opener, Overlay, PageChanged, PageChangedData, PageClosed, PageClosedData, PageId,
    PageInfo, PagePlace, PageState, ProjectId, TerminalId, Zone,
};
use rusqlite::{Connection, params};

use super::{Mem, SqlDomains, layouts};
use crate::layout;
use crate::ports::{DomainError, LayoutError, NewPage, PageChange, Pages};

#[cfg(test)]
#[path = "pages_tests.rs"]
mod tests;

/// The most pages a project has open.
pub const MAX_PAGES: usize = 16;

pub(super) fn load(c: &Connection) -> rusqlite::Result<BTreeMap<PageId, PageInfo>> {
    let mut stmt = c.prepare("SELECT page, project, address, title, opened_by FROM pages")?;
    stmt.query_map([], |r| {
        let id = PageId(r.get(0)?);
        let page = PageInfo {
            id,
            project: ProjectId(r.get(1)?),
            address: r.get(2)?,
            title: r.get(3)?,
            state: PageState::Waiting,
            opened_by: r.get::<_, Option<u32>>(4)?.map(TerminalId),
            loads: 1,
        };
        Ok((id, page))
    })?
    .collect()
}

pub(super) fn load_folders(c: &Connection) -> rusqlite::Result<BTreeSet<(ProjectId, PathBuf)>> {
    let mut stmt = c.prepare("SELECT project, folder FROM page_folders")?;
    stmt.query_map([], |r| Ok((ProjectId(r.get(0)?), PathBuf::from(r.get::<_, String>(1)?))))?.collect()
}

/// The pages of `project` that have a row: what its layout may name.
pub(super) fn of_project(pages: &BTreeMap<PageId, PageInfo>, project: &ProjectId) -> BTreeSet<PageId> {
    pages.values().filter(|p| &p.project == project).map(|p| p.id).collect()
}

/// The rows whose leaf the layouts lack: the loader deletes them.
pub(super) fn orphans(m: &Mem) -> Vec<PageId> {
    let placed = |p: &PageInfo| m.layouts.get(&p.project).is_some_and(|k| layout::place_of(&k.layout, p.id).is_some());
    m.pages.values().filter(|p| !placed(p)).map(|p| p.id).collect()
}

pub(super) fn delete(c: &Connection, ids: &[PageId]) -> rusqlite::Result<()> {
    ids.iter().try_for_each(|id| c.execute("DELETE FROM pages WHERE page = ?1", [id.0]).map(drop))
}

/// `l` with the page put at `place`: a new leaf, or one moved from where it is.
fn put(l: &Layout, page: PageId, place: PagePlace, opener: Opener) -> Result<Layout, LayoutError> {
    let shows = Docked::Page { page };
    let mint = &mut layouts::new_node;
    match place {
        PagePlace::Panel => layout::insert(l, shows, &MoveTo::Dock { zone: Zone::Right, before: None }, mint),
        PagePlace::Tab => layout::insert(l, shows, &MoveTo::Tab { before: None }, mint),
        PagePlace::Overlay => layout::push_overlay(l, Overlay { shows, size: None, opener }),
    }
    .map_err(LayoutError::Refused)
}

/// Whether the page is where `place` puts one.
fn is_at(l: &Layout, page: PageId, place: PagePlace) -> bool {
    match place {
        PagePlace::Panel => l.right.iter().any(|d| d.leaf() == page.into()),
        PagePlace::Tab => layout::place_of(l, page) == Some(layout::Place::Main),
        PagePlace::Overlay => layout::place_of(l, page) == Some(layout::Place::Overlay),
    }
}

impl SqlDomains {
    fn send_page(&self, page: &PageInfo) {
        self.send::<PageChanged>(&PageChangedData { page: page.clone() });
    }
}

impl Pages for SqlDomains {
    fn open_page(&self, new: NewPage) -> Result<PageInfo, LayoutError> {
        let NewPage { project, address, place, opened_by, opener } = new;
        let _emit = self.emitting();
        let (id, after) = {
            let m = self.read();
            m.project(&project).ok_or(DomainError::NotFound)?;
            if of_project(&m.pages, &project).len() >= MAX_PAGES {
                return Err(LayoutError::Refused(agentloft_protocol::LayoutRefusal::Full { cap: MAX_PAGES as u32 }));
            }
            let id = u32::try_from(m.next_page)
                .ok()
                .filter(|id| *id > 0)
                .map(PageId)
                .ok_or_else(|| DomainError::Store("no page ids left".into()))?;
            let before = m.layouts.get(&project).map(|k| k.layout.clone()).unwrap_or_default();
            (id, put(&before, id, place, opener)?)
        };
        self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO pages (page, project, address, title, opened_by) VALUES (?1, ?2, ?3, '', ?4)",
                params![id.0, project.0, address, opened_by.map(|t| t.0)],
            )?;
            layouts::save(tx, &project, &after)?;
            tx.execute("UPDATE meta SET value = ?1 WHERE key = 'next_page_id'", [(u64::from(id.0) + 1).to_string()])?;
            Ok::<_, DomainError>(())
        })?;
        let page = PageInfo {
            id,
            project: project.clone(),
            address,
            title: String::new(),
            state: PageState::Waiting,
            opened_by,
            loads: 1,
        };
        {
            let mut m = self.write();
            m.next_page = u64::from(id.0) + 1;
            m.pages.insert(id, page.clone());
            m.layouts.entry(project.clone()).or_default().layout = after;
            m.bump(&project);
        }
        // The page before the layout that names it.
        self.send_page(&page);
        self.send_layout(&project);
        Ok(page)
    }

    fn place_page(&self, id: PageId, place: PagePlace, opener: Opener) -> Result<(), LayoutError> {
        let _emit = self.emitting();
        let (project, before) = {
            let m = self.read();
            let project = m.pages.get(&id).ok_or(DomainError::NotFound)?.project.clone();
            let before = m.layouts.get(&project).map(|k| k.layout.clone()).unwrap_or_default();
            (project, before)
        };
        let after = match is_at(&before, id, place) {
            true if place == PagePlace::Overlay => layout::raise(&before, id).map_err(LayoutError::Refused)?,
            true => before.clone(),
            false => put(&before, id, place, opener)?,
        };
        if after == before {
            return Ok(());
        }
        self.store.transact(|tx| layouts::save(tx, &project, &after).map_err(DomainError::from))?;
        {
            let mut m = self.write();
            m.layouts.entry(project.clone()).or_default().layout = after;
            m.bump(&project);
        }
        self.send_layout(&project);
        Ok(())
    }

    fn change_page(&self, id: PageId, change: PageChange) -> Result<PageInfo, DomainError> {
        let _emit = self.emitting();
        let before = self.read().pages.get(&id).cloned().ok_or(DomainError::NotFound)?;
        let mut page = before.clone();
        match change {
            PageChange::Go(address) => {
                page.address = address;
                page.title = String::new();
                page.state = PageState::Waiting;
                page.loads = page.loads.wrapping_add(1);
            }
            PageChange::Reload => {
                page.state = PageState::Waiting;
                page.loads = page.loads.wrapping_add(1);
            }
            // A window still showing an earlier load says nothing about this one.
            PageChange::Went { loads, .. } if loads != page.loads => return Ok(page),
            PageChange::Went { address, title, state, .. } => {
                page.address = address.unwrap_or(page.address);
                page.title = title.unwrap_or(page.title);
                page.state = state;
            }
        }
        if page == before {
            return Ok(page);
        }
        if page.address != before.address || page.title != before.title {
            self.store.transact(|tx| {
                tx.execute(
                    "UPDATE pages SET address = ?1, title = ?2 WHERE page = ?3",
                    params![page.address, page.title, id.0],
                )?;
                Ok::<_, DomainError>(())
            })?;
        }
        self.write().pages.insert(id, page.clone());
        self.send_page(&page);
        Ok(page)
    }

    fn close_page(&self, id: PageId) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let (project, before) = {
            let m = self.read();
            let project = m.pages.get(&id).ok_or(DomainError::NotFound)?.project.clone();
            let before = m.layouts.get(&project).map(|k| k.layout.clone()).unwrap_or_default();
            (project, before)
        };
        let after = layout::remove(&before, id);
        self.store.transact(|tx| {
            delete(tx, &[id])?;
            layouts::save(tx, &project, &after)?;
            Ok::<_, DomainError>(())
        })?;
        {
            let mut m = self.write();
            m.pages.remove(&id);
            m.layouts.entry(project.clone()).or_default().layout = after;
            m.bump(&project);
        }
        self.send_layout(&project);
        self.send::<PageClosed>(&PageClosedData { project, page: id });
        Ok(())
    }

    fn page(&self, id: PageId) -> Option<PageInfo> {
        self.read().pages.get(&id).cloned()
    }

    fn pages_of(&self, project: &ProjectId) -> Vec<PageInfo> {
        self.read().pages.values().filter(|p| &p.project == project).cloned().collect()
    }

    fn allow_folder(&self, project: &ProjectId, folder: &Path) -> Result<(), DomainError> {
        let _emit = self.emitting();
        self.read().project(project).ok_or(DomainError::NotFound)?;
        let text = folder.to_str().ok_or_else(|| DomainError::Invalid("the folder's name is not text".into()))?;
        self.store.transact(|tx| {
            tx.execute("INSERT OR IGNORE INTO page_folders (project, folder) VALUES (?1, ?2)", [&project.0, text])?;
            Ok::<_, DomainError>(())
        })?;
        self.write().page_folders.insert((project.clone(), folder.to_path_buf()));
        Ok(())
    }

    fn forget_folder(&self, project: &ProjectId, folder: &Path) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let key = (project.clone(), folder.to_path_buf());
        if !self.read().page_folders.contains(&key) {
            return Err(DomainError::NotFound);
        }
        self.store.transact(|tx| {
            tx.execute(
                "DELETE FROM page_folders WHERE project = ?1 AND folder = ?2",
                params![project.0, folder.to_str()],
            )?;
            Ok::<_, DomainError>(())
        })?;
        self.write().page_folders.remove(&key);
        Ok(())
    }

    fn folders_of(&self, project: &ProjectId) -> Vec<PathBuf> {
        self.read().page_folders.iter().filter(|(p, _)| p == project).map(|(_, f)| f.clone()).collect()
    }

    fn showing(&self, folder: &Path) -> Vec<ProjectId> {
        let m = self.read();
        let own = m.projects.iter().filter(|p| p.folder == folder).map(|p| p.id.clone());
        m.page_folders.iter().filter(|(_, f)| f == folder).map(|(p, _)| p.clone()).chain(own).collect()
    }

    fn new_page_settings(&self) -> (PagePlace, String) {
        let m = self.read();
        (m.settings.browser_place, m.settings.browser_home.clone())
    }

    fn page_port(&self, folder: &Path) -> Option<u16> {
        let folder = folder.to_str()?;
        self.store.read(|c| c.query_row("SELECT port FROM page_ports WHERE folder = ?1", [folder], |r| r.get(0))).ok()
    }

    fn keep_page_port(&self, folder: &Path, port: u16) {
        let Some(folder) = folder.to_str() else { return };
        let kept = self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO page_ports (folder, port) VALUES (?1, ?2)
                 ON CONFLICT (folder) DO UPDATE SET port = excluded.port",
                params![folder, port],
            )?;
            Ok::<_, DomainError>(())
        });
        if let Err(e) = kept {
            eprintln!("store: a page folder's port was not kept: {e:?}");
        }
    }
}
