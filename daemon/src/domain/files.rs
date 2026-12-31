//! The open files as the domain keeps them: one `files` row per pane and its leaf in the project's layout, written in
//! one transaction. What a pane shows changes in place, under the same id and a new generation, so the preview is one
//! leaf of the layout whose file changes.

use std::collections::{BTreeMap, BTreeSet};

use agentloft_protocol::{
    Docked, FileChoice, FileClosed, FileClosedData, FileId, FileInfo, FileOpener, FilePaneChanged, FilePaneData,
    FilePlace, Layout, LayoutRefusal, Leaf, MoveTo, Opener, Overlay, ProjectId, Side, TerminalId,
};
use rusqlite::{Connection, params};

use super::{Mem, SqlDomains, folders, layouts};
use crate::files::allowed;
use crate::files::rules::{By, Rule, Rules};
use crate::layout::{self, Place};
use crate::ports::{DomainError, FilePanes, LayoutError, NewFile, OpenWith, SaveTemp, SaveTemps};

#[cfg(test)]
#[path = "files_tests.rs"]
mod tests;

/// The most files a project has open.
pub const MAX_FILES: usize = 32;

pub(super) fn load(c: &Connection, known: &folders::Known) -> rusqlite::Result<BTreeMap<FileId, FileInfo>> {
    let mut stmt = c.prepare("SELECT file, project, path, opener, line, preview, opened_by, generation FROM files")?;
    stmt.query_map([], |r| {
        let id = FileId(r.get(0)?);
        let (project, path) = (ProjectId(r.get(1)?), r.get::<_, String>(2)?);
        let asks = allowed::asks(&folders::allowed_in(known, &project), &path);
        let file = FileInfo {
            id,
            project,
            path,
            // One this daemon cannot read starts nothing: core's card.
            opener: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or(FileOpener::Card),
            line: r.get(4)?,
            preview: r.get(5)?,
            opened_by: r.get::<_, Option<u32>>(6)?.map(TerminalId),
            generation: r.get(7)?,
            // Not stored: it only tells the windows that are open.
            opens: 0,
            agent_opens: 0,
            typed_in: None,
            asks,
        };
        Ok((id, file))
    })?
    .collect()
}

/// The files of `project` that have a row: what its layout may name.
pub(super) fn of_project(files: &BTreeMap<FileId, FileInfo>, project: &ProjectId) -> BTreeSet<FileId> {
    files.values().filter(|f| &f.project == project).map(|f| f.id).collect()
}

/// The rows whose leaf the layouts lack: the loader deletes them.
pub(super) fn orphans(m: &Mem) -> Vec<FileId> {
    let placed = |f: &FileInfo| m.layouts.get(&f.project).is_some_and(|k| layout::place_of(&k.layout, f.id).is_some());
    m.files.values().filter(|f| !placed(f)).map(|f| f.id).collect()
}

pub(super) fn delete(c: &Connection, ids: &[FileId]) -> rusqlite::Result<()> {
    ids.iter().try_for_each(|id| c.execute("DELETE FROM files WHERE file = ?1", [id.0]).map(drop))
}

/// Writes a file's row, new or changed.
pub(super) fn save(c: &Connection, f: &FileInfo) -> rusqlite::Result<()> {
    let opener = serde_json::to_string(&f.opener).expect("an opener is plain data");
    c.execute(
        "INSERT INTO files (file, project, path, opener, line, preview, opened_by, generation)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT (file) DO UPDATE SET path = excluded.path, opener = excluded.opener, line = excluded.line,
             preview = excluded.preview, opened_by = excluded.opened_by, generation = excluded.generation",
        params![f.id.0, f.project.0, f.path, opener, f.line, f.preview, f.opened_by.map(|t| t.0), f.generation],
    )?;
    Ok(())
}

/// Who opens which kind of file, as stored. A row this daemon cannot read is no rule, and goes with
/// the next change.
pub fn load_rules(c: &Connection) -> rusqlite::Result<Rules> {
    let mut stmt = c.prepare("SELECT kind, opener, place, set_by FROM file_rules ORDER BY seq")?;
    let rows = stmt.query_map([], |r| {
        let (opener, place, by): (String, Option<String>, String) = (r.get(1)?, r.get(2)?, r.get(3)?);
        let Ok(opener) = serde_json::from_str(&opener) else { return Ok(None) };
        let place = place.map(|p| if p == "overlay" { FilePlace::Overlay } else { FilePlace::Tab });
        let by = match by.as_str() {
            "person" => By::Person,
            "update" => By::Update,
            _ => By::Plugin,
        };
        Ok(Some(Rule { kind: r.get(0)?, opener, place, by }))
    })?;
    Ok(Rules(rows.collect::<rusqlite::Result<Vec<_>>>()?.into_iter().flatten().collect()))
}

/// Changes the rules in the transaction of what changes them, a plugin's row above all, so the two never part.
pub fn change_rules(c: &Connection, change: impl FnOnce(&mut Rules)) -> rusqlite::Result<()> {
    let was = load_rules(c)?;
    let mut rules = was.clone();
    change(&mut rules);
    if rules == was {
        return Ok(());
    }
    c.execute("DELETE FROM file_rules", [])?;
    let mut add = c.prepare("INSERT INTO file_rules (seq, kind, opener, place, set_by) VALUES (?1, ?2, ?3, ?4, ?5)")?;
    for (seq, r) in (1i64..).zip(&rules.0) {
        let opener = serde_json::to_string(&r.opener).expect("an opener is plain data");
        let place = r.place.map(|p| if p == FilePlace::Overlay { "overlay" } else { "tab" });
        let by = match r.by {
            By::Person => "person",
            By::Update => "update",
            By::Plugin => "plugin",
        };
        add.execute(params![seq, r.kind, opener, place, by])?;
    }
    Ok(())
}

/// `l` with the file put at `place`: a new leaf, or one moved from where it is.
fn put(l: &Layout, file: FileId, place: FilePlace, opener: Opener) -> Result<Layout, LayoutError> {
    let shows = Docked::File { file };
    match place {
        FilePlace::Tab => layout::insert(l, shows, &MoveTo::Tab { before: None }, &mut layouts::new_node),
        FilePlace::Overlay => layout::push_overlay(l, Overlay { shows, size: None, opener }),
    }
    .map_err(LayoutError::Refused)
}

/// [`put`] of a new file into a tab beside the pane of `other`, by the rules of `layout.move`: that pane may be an
/// overlay or in a panel, gone, or in a split that is full. Then it is a tab of its own.
fn put_beside(l: &Layout, file: FileId, other: FileId, opener: Opener) -> Result<Layout, LayoutError> {
    let to = MoveTo::Beside { pane: Leaf::File { file: other }, side: Side::Right };
    match layout::insert(l, Docked::File { file }, &to, &mut layouts::new_node) {
        Ok(after) => Ok(after),
        Err(_) => put(l, file, FilePlace::Tab, opener),
    }
}

/// Refuses what was meant for the pane at another `generation`: it shows another file now.
fn still(file: &FileInfo, generation: u32) -> Result<(), DomainError> {
    match file.generation == generation {
        true => Ok(()),
        false => Err(DomainError::Invalid("this pane shows another file now".into())),
    }
}

/// `l` with the file on top, when it is an overlay. In a tab or a panel each window shows it itself.
fn raised(l: &Layout, file: FileId) -> Result<Layout, LayoutError> {
    match layout::place_of(l, file) {
        Some(Place::Overlay) => layout::raise(l, file).map_err(LayoutError::Refused),
        _ => Ok(l.clone()),
    }
}

impl Mem {
    fn layout_now(&self, project: &ProjectId) -> Layout {
        self.layouts.get(project).map(|k| k.layout.clone()).unwrap_or_default()
    }
}

/// What else a change of a pane writes, in its transaction.
type Also<'a> = dyn Fn(&Connection) -> rusqlite::Result<()> + 'a;

impl SqlDomains {
    pub(super) fn send_file(&self, file: &FileInfo) {
        self.send::<FilePaneChanged>(&FilePaneData { file: file.clone() });
    }

    /// Writes a file and its project's layout, updates memory, then emits what changed. The caller holds the emit mutex.
    fn commit_file(&self, file: &FileInfo, after: Layout) -> Result<(), DomainError> {
        self.commit_file_and(file, after, None)
    }

    /// [`Self::commit_file`], with what else goes into the same transaction.
    fn commit_file_and(&self, file: &FileInfo, after: Layout, also: Option<&Also<'_>>) -> Result<(), DomainError> {
        let (known, new_layout) = {
            let m = self.read();
            (m.files.get(&file.id).cloned(), m.layout_now(&file.project) != after)
        };
        let new_file = known.as_ref() != Some(file);
        if !new_file && !new_layout && also.is_none() {
            return Ok(());
        }
        let next = u64::from(file.id.0) + 1;
        self.store.transact(|tx| {
            also.map_or(Ok(()), |also| also(tx))?;
            if new_file {
                save(tx, file)?;
            }
            if new_layout {
                layouts::save(tx, &file.project, &after)?;
            }
            if known.is_none() {
                tx.execute("UPDATE meta SET value = ?1 WHERE key = 'next_file_id'", [next.to_string()])?;
            }
            Ok::<_, DomainError>(())
        })?;
        {
            let mut m = self.write();
            m.files.insert(file.id, file.clone());
            if known.is_none() {
                m.next_file = next;
            }
            if new_layout {
                m.layouts.entry(file.project.clone()).or_default().layout = after;
                m.bump(&file.project);
            }
        }
        // The file before the layout that names it.
        if new_file {
            self.send_file(file);
        }
        if new_layout {
            self.send_layout(&file.project);
        }
        Ok(())
    }
}

impl FilePanes for SqlDomains {
    fn open_file(&self, new: NewFile) -> Result<FileInfo, LayoutError> {
        let NewFile { project, path, opener, line, place, preview, opened_by, typed, by, asks, beside } = new;
        // What an agent shows stays, and so does what covers the window or goes beside another.
        let preview = preview && opened_by.is_none() && place == FilePlace::Tab && beside.is_none();
        let line = line.filter(|n| *n > 0);
        let agent = u32::from(opened_by.is_some());
        let typed_in = opened_by.filter(|_| typed);
        let _emit = self.emitting();
        let (file, after) = {
            let m = self.read();
            m.project(&project).ok_or(DomainError::NotFound)?;
            let before = m.layout_now(&project);
            let here = || m.files.values().filter(|f| f.project == project);
            if let Some(open) = here().find(|f| f.path == path) {
                // One from a terminal never covers what the person has in front: whether it comes up is each window's.
                let after = if opened_by.is_none() { raised(&before, open.id)? } else { before };
                let agent_opens = open.agent_opens.saturating_add(agent);
                let line = line.or(open.line);
                let opens = open.opens.wrapping_add(1);
                (
                    FileInfo { line, preview: open.preview && preview, opens, agent_opens, typed_in, ..open.clone() },
                    after,
                )
            } else if let Some(old) = here().find(|f| f.preview && preview) {
                let generation = old.generation.wrapping_add(1);
                (
                    FileInfo {
                        id: old.id,
                        project,
                        path,
                        opener,
                        line,
                        preview,
                        opened_by,
                        generation,
                        opens: 0,
                        agent_opens: agent,
                        typed_in,
                        asks,
                    },
                    before,
                )
            } else {
                if here().count() >= MAX_FILES {
                    return Err(LayoutError::Refused(LayoutRefusal::Full { cap: MAX_FILES as u32 }));
                }
                let id = u32::try_from(m.next_file)
                    .ok()
                    .filter(|id| *id > 0)
                    .map(FileId)
                    .ok_or_else(|| DomainError::Store("no file ids left".into()))?;
                let after = match beside.filter(|_| place == FilePlace::Tab) {
                    Some(other) => put_beside(&before, id, other, by)?,
                    None => put(&before, id, place, by)?,
                };
                (
                    FileInfo {
                        id,
                        project,
                        path,
                        opener,
                        line,
                        preview,
                        opened_by,
                        generation: 1,
                        opens: 0,
                        agent_opens: agent,
                        typed_in,
                        asks,
                    },
                    after,
                )
            }
        };
        self.commit_file(&file, after)?;
        Ok(file)
    }

    fn place_file(&self, id: FileId, generation: u32, place: FilePlace, by: Opener) -> Result<(), LayoutError> {
        let _emit = self.emitting();
        let (file, before) = {
            let m = self.read();
            let file = m.files.get(&id).ok_or(DomainError::NotFound)?.clone();
            still(&file, generation)?;
            let before = m.layout_now(&file.project);
            (file, before)
        };
        let after = match (place, layout::place_of(&before, id)) {
            (FilePlace::Tab, Some(Place::Main)) => before,
            (FilePlace::Overlay, Some(Place::Overlay)) => raised(&before, id)?,
            _ => put(&before, id, place, by)?,
        };
        Ok(self.commit_file(&FileInfo { preview: false, ..file }, after)?)
    }

    fn keep_file(&self, id: FileId, generation: u32) -> Result<FileInfo, DomainError> {
        let _emit = self.emitting();
        let (mut file, layout) = {
            let m = self.read();
            let file = m.files.get(&id).ok_or(DomainError::NotFound)?.clone();
            still(&file, generation)?;
            let layout = m.layout_now(&file.project);
            (file, layout)
        };
        file.preview = false;
        self.commit_file(&file, layout)?;
        Ok(file)
    }

    fn open_with(&self, id: FileId, generation: u32, with: OpenWith) -> Result<FileInfo, LayoutError> {
        let _emit = self.emitting();
        let (mut file, before) = {
            let m = self.read();
            let file = m.files.get(&id).ok_or(DomainError::NotFound)?.clone();
            still(&file, generation)?;
            let before = m.layout_now(&file.project);
            (file, before)
        };
        let over = layout::place_of(&before, id) == Some(Place::Overlay);
        let after = match with.place {
            FilePlace::Tab if !over => before,
            FilePlace::Overlay if over => raised(&before, id)?,
            place => put(&before, id, place, with.by)?,
        };
        file.preview = false;
        if file.opener != with.opener {
            file.opener = with.opener.clone();
            file.generation = file.generation.wrapping_add(1);
        }
        let choose = with.always.as_ref().map(|kind| {
            |tx: &Connection| change_rules(tx, |rules| rules.choose(kind, with.opener.clone(), with.place))
        });
        self.commit_file_and(&file, after, choose.as_ref().map(|f| f as _))?;
        Ok(file)
    }

    fn ask_folder(
        &self,
        id: FileId,
        generation: u32,
        asks: Option<String>,
        opener: FileOpener,
    ) -> Result<FileInfo, DomainError> {
        let _emit = self.emitting();
        let (mut file, layout) = {
            let m = self.read();
            let file = m.files.get(&id).ok_or(DomainError::NotFound)?.clone();
            still(&file, generation)?;
            let layout = m.layout_now(&file.project);
            (file, layout)
        };
        (file.asks, file.opener) = (asks, opener);
        file.generation = file.generation.wrapping_add(1);
        self.commit_file(&file, layout)?;
        Ok(file)
    }

    fn rules(&self) -> Result<Rules, DomainError> {
        Ok(self.store.read(load_rules)?)
    }

    fn choose(&self, kind: &str, choice: Option<FileChoice>) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let change = |rules: &mut Rules| match choice {
            Some(FileChoice { opener, place }) => rules.choose(kind, opener, place),
            None => rules.take_back(kind),
        };
        Ok(self.store.write(|tx| change_rules(tx, change))?)
    }

    fn close_file(&self, id: FileId, generation: u32, opens: Option<u32>) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let (project, before) = {
            let m = self.read();
            let file = m.files.get(&id).ok_or(DomainError::NotFound)?;
            still(file, generation)?;
            if opens.is_some_and(|n| n != file.opens) {
                return Err(DomainError::Invalid("the file was opened again".into()));
            }
            let project = file.project.clone();
            let before = m.layout_now(&project);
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
            m.files.remove(&id);
            m.layouts.entry(project.clone()).or_default().layout = after;
            m.bump(&project);
        }
        self.send_layout(&project);
        self.send::<FileClosed>(&FileClosedData { project, file: id });
        Ok(())
    }

    fn move_files(&self, moves: &[(FileId, u32, String)]) -> Result<Vec<FileInfo>, DomainError> {
        let _emit = self.emitting();
        let moved: Vec<FileInfo> = {
            let m = self.read();
            let to = |id: &FileId| moves.iter().find(|(moving, ..)| moving == id).map(|(.., path)| path);
            let stays = |f: &&FileInfo| to(&f.id).is_none();
            let taken =
                |f: &FileInfo| m.files.values().filter(stays).any(|o| o.project == f.project && o.path == f.path);
            let still = moves.iter().filter_map(|(id, generation, path)| {
                let file = m.files.get(id).filter(|f| f.generation == *generation && f.path != *path)?;
                Some(FileInfo { path: path.clone(), ..file.clone() })
            });
            still.filter(|f| !taken(f)).collect()
        };
        self.store.transact(|tx| Ok::<_, DomainError>(moved.iter().try_for_each(|f| save(tx, f))?))?;
        self.write().files.extend(moved.iter().map(|f| (f.id, f.clone())));
        for file in &moved {
            self.send_file(file);
        }
        Ok(moved)
    }

    fn every_file(&self) -> Vec<FileInfo> {
        self.read().files.values().cloned().collect()
    }

    fn file(&self, id: FileId) -> Option<FileInfo> {
        self.read().files.get(&id).cloned()
    }

    fn files_of(&self, project: &ProjectId) -> Vec<FileInfo> {
        self.read().files.values().filter(|f| &f.project == project).cloned().collect()
    }
}

impl SaveTemps for SqlDomains {
    fn add_temp(&self, t: &SaveTemp) -> Result<i64, DomainError> {
        let root = t.root.to_str().ok_or_else(|| DomainError::Invalid("the folder's path is not UTF-8".into()))?;
        Ok(self.store.write_through(|tx| {
            tx.execute(
                "INSERT INTO save_temps (root, folder, name) VALUES (?1, ?2, ?3)",
                params![root, t.folder, t.name],
            )?;
            Ok(tx.last_insert_rowid())
        })?)
    }

    fn temp_ready(&self, id: i64, known: &[String]) -> Result<(), DomainError> {
        let known = serde_json::to_string(known).expect("a list of words");
        let sql = "UPDATE save_temps SET known = ?2 WHERE id = ?1";
        match self.store.write_through(|tx| tx.execute(sql, params![id, known]))? {
            1 => Ok(()),
            _ => Err(DomainError::NotFound),
        }
    }

    fn temp_done(&self, id: i64) {
        // One that stays costs a look at the next start.
        let _ = self.store.write(|tx| tx.execute("DELETE FROM save_temps WHERE id = ?1", [id]));
    }

    fn temps_left(&self) -> Vec<(i64, SaveTemp)> {
        let rows = self.store.read(|c| {
            let mut stmt = c.prepare("SELECT id, root, folder, name, known FROM save_temps ORDER BY id")?;
            stmt.query_map([], |r| {
                // A list that cannot be read names nothing: the file stays.
                let known = r.get::<_, Option<String>>(4)?.map(|k| serde_json::from_str(&k).unwrap_or_default());
                let root = r.get::<_, String>(1)?.into();
                Ok((r.get(0)?, SaveTemp { root, folder: r.get(2)?, name: r.get(3)?, known }))
            })?
            .collect()
        });
        rows.unwrap_or_default()
    }
}
