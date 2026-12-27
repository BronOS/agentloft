//! The folders outside a project the person allowed (ADR 0060), as the domain keeps them: one row each.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use agentloft_protocol::ProjectId;
use rusqlite::{Connection, params};

use super::SqlDomains;
use crate::files::allowed::Allowed;
use crate::ports::{DomainError, Folders};

/// Whether files there may be changed, by project and folder.
pub(super) type Known = BTreeMap<(ProjectId, PathBuf), bool>;

pub(super) fn load(c: &Connection) -> rusqlite::Result<Known> {
    let mut stmt = c.prepare("SELECT project, folder, change FROM allowed_folders")?;
    let row = |r: &rusqlite::Row<'_>| Ok(((ProjectId(r.get(0)?), r.get::<_, String>(1)?.into()), r.get(2)?));
    stmt.query_map([], row)?.collect()
}

/// The folders `project` has in `known`.
pub(super) fn allowed_in(known: &Known, project: &ProjectId) -> Vec<Allowed> {
    let own = known.iter().filter(|((p, _), _)| p == project);
    own.map(|((_, folder), change)| Allowed { folder: folder.clone(), change: *change }).collect()
}

impl Folders for SqlDomains {
    fn allow_folder(&self, project: &ProjectId, folder: &Path, change: bool) -> Result<(), DomainError> {
        let _emit = self.emitting();
        self.read().project(project).ok_or(DomainError::NotFound)?;
        let text = folder.to_str().ok_or_else(|| DomainError::Invalid("the folder's name is not text".into()))?;
        self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO allowed_folders (project, folder, change) VALUES (?1, ?2, ?3)
                 ON CONFLICT (project, folder) DO UPDATE SET change = max(change, excluded.change)",
                params![project.0, text, change],
            )?;
            Ok::<_, DomainError>(())
        })?;
        *self.write().allowed_folders.entry((project.clone(), folder.to_path_buf())).or_default() |= change;
        Ok(())
    }

    fn forget_folder(&self, project: &ProjectId, folder: &Path) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let key = (project.clone(), folder.to_path_buf());
        if !self.read().allowed_folders.contains_key(&key) {
            return Err(DomainError::NotFound);
        }
        self.store.transact(|tx| {
            tx.execute(
                "DELETE FROM allowed_folders WHERE project = ?1 AND folder = ?2",
                params![project.0, folder.to_str()],
            )?;
            Ok::<_, DomainError>(())
        })?;
        self.write().allowed_folders.remove(&key);
        Ok(())
    }

    fn folders_of(&self, project: &ProjectId) -> Vec<Allowed> {
        allowed_in(&self.read().allowed_folders, project)
    }

    fn showing(&self, folder: &Path) -> Vec<ProjectId> {
        let m = self.read();
        let own = m.projects.iter().filter(|p| p.folder == folder).map(|p| p.id.clone());
        m.allowed_folders.keys().filter(|(_, f)| f == folder).map(|(p, _)| p.clone()).chain(own).collect()
    }
}
