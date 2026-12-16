//! Terminal records: a tab's id, project, what it runs and a person's title. The id comes from the store's counter
//! (`meta.next_terminal_id`), so it is never reused, across restarts too. A program's own title is memory only.

use agentloft_protocol::{ProjectId, TerminalId};
use rusqlite::params;

use super::{SqlDomains, identity_json, name_ok};
use crate::access::{Identity, Scope};
use crate::ports::{DomainError, Launch, Records, TerminalChange, TerminalRecord};

impl Records for SqlDomains {
    fn create_terminal(
        &self,
        project: &ProjectId,
        launch: Launch,
        title: Option<String>,
        by: &Identity,
    ) -> Result<TerminalRecord, DomainError> {
        let argv_json = match &launch {
            Launch::Shell => None,
            Launch::Command { argv } => {
                if argv.first().is_none_or(|p| p.is_empty()) {
                    return Err(DomainError::Invalid("a command needs a program".into()));
                }
                Some(serde_json::to_string(argv).map_err(|e| DomainError::Invalid(e.to_string()))?)
            }
        };
        let title = match title {
            Some(t) if !t.trim().is_empty() => Some(name_ok(&t)?),
            _ => None,
        };
        let now = self.now();
        let _emit = self.emitting();
        let mut m = self.write();
        if m.project(project).is_none() {
            return Err(DomainError::NotFound);
        }
        let id = u32::try_from(m.next_terminal)
            .ok()
            .filter(|id| *id > 0)
            .ok_or_else(|| DomainError::Store("no terminal ids left".into()))?;
        let kind = if argv_json.is_some() { "command" } else { "shell" };
        self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO terminals (id, project_id, kind, argv_json, title, opened_by, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, project.0, kind, argv_json, title, identity_json(by), now.0],
            )?;
            tx.execute(
                "INSERT INTO tabs (project_id, terminal_id, position)
                 SELECT ?1, ?2, coalesce(max(position) + 1, 0) FROM tabs WHERE project_id = ?1",
                params![project.0, id],
            )?;
            tx.execute("UPDATE meta SET value = ?1 WHERE key = 'next_terminal_id'", [(u64::from(id) + 1).to_string()])?;
            Ok::<_, DomainError>(())
        })?;
        m.next_terminal = u64::from(id) + 1;
        let record =
            TerminalRecord { id: TerminalId(id), project: project.clone(), launch, title, opened_by: by.clone() };
        // After the project's last tab and before the next project's first, as the store reads them back.
        let rank = |p: &ProjectId| m.projects.iter().position(|q| &q.id == p);
        let mine = rank(project);
        let at = m.terminals.iter().position(|t| rank(&t.project) > mine).unwrap_or(m.terminals.len());
        m.terminals.insert(at, record.clone());
        Ok(record)
    }

    fn opened(&self, id: TerminalId) {
        let _emit = self.emitting();
        let project = self.read().terminal(id).map(|t| t.project.clone());
        match project {
            Some(project) => {
                self.send_tabs(&project);
                self.send_tab(id);
            }
            None => eprintln!("domain: opened: no terminal {}", id.0),
        }
    }

    fn update_terminal(&self, id: TerminalId, change: TerminalChange) -> Result<TerminalRecord, DomainError> {
        let title = match change.title {
            Some(t) if t.trim().is_empty() => Some(None),
            Some(t) => Some(Some(name_ok(&t)?)),
            None => None,
        };
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            let mut record = m.terminal(id).cloned().ok_or(DomainError::NotFound)?;
            if let Some(title) = title {
                self.store.transact(|tx| {
                    tx.execute("UPDATE terminals SET title = ?1 WHERE id = ?2", params![title, id.0])?;
                    Ok::<_, DomainError>(())
                })?;
                record.title = title;
                if let Some(slot) = m.terminals.iter_mut().find(|t| t.id == id) {
                    *slot = record.clone();
                }
            }
            record
        };
        self.send_tab(id);
        Ok(record)
    }

    fn delete_terminal(&self, id: TerminalId) -> Result<(), DomainError> {
        let m = self.write();
        if !m.terminals.iter().any(|t| t.id == id) {
            eprintln!("domain: delete: no terminal {}", id.0);
            return Err(DomainError::NotFound);
        }
        // Open invites that list it lose it (their list is a column); the tab and the guests' rows for it go with it
        // (ON DELETE CASCADE).
        let invites: Vec<(String, String)> = m
            .invites
            .values()
            .filter_map(|i| match &i.scope {
                Scope::Only(ids) if ids.contains(&id) => {
                    let rest: Vec<_> = ids.iter().filter(|t| **t != id).collect();
                    Some((i.id.0.clone(), serde_json::to_string(&rest).ok()?))
                }
                _ => None,
            })
            .collect();
        self.store.transact(|tx| {
            tx.execute("DELETE FROM terminals WHERE id = ?1", [id.0])?;
            for (invite, tabs) in &invites {
                tx.execute("UPDATE invites SET tabs_json = ?1 WHERE id = ?2", params![tabs, invite])?;
            }
            Ok::<_, DomainError>(())
        })
    }

    fn forget_terminal(&self, id: TerminalId) {
        let _emit = self.emitting();
        let (project, scopes_changed) = {
            let mut m = self.write();
            let Some(at) = m.terminals.iter().position(|t| t.id == id) else {
                return;
            };
            m.program_titles.remove(&id);
            let mut scopes_changed = false;
            for g in m.guests.values_mut() {
                if let Scope::Only(ids) = &mut g.scope {
                    scopes_changed |= ids.remove(&id);
                }
            }
            for i in m.invites.values_mut() {
                if let Scope::Only(ids) = &mut i.scope {
                    scopes_changed |= ids.remove(&id);
                }
            }
            (m.terminals.remove(at).project, scopes_changed)
        };
        self.send_tabs(&project);
        if scopes_changed {
            self.send_access();
        }
    }

    fn remove_terminal(&self, id: TerminalId) -> Result<(), DomainError> {
        self.delete_terminal(id)?;
        self.forget_terminal(id);
        Ok(())
    }

    fn changed(&self, id: TerminalId) {
        let _emit = self.emitting();
        if !self.send_tab(id) {
            eprintln!("domain: changed: no terminal {}", id.0);
        }
    }

    fn set_program_title(&self, id: TerminalId, title: String) {
        let _emit = self.emitting();
        {
            let mut m = self.write();
            if m.terminal(id).is_none() {
                return;
            }
            // Never committed: a program may retitle itself many times a second, and a restart starts it fresh.
            m.program_titles.insert(id, title);
        }
        self.send_tab(id);
    }

    fn clear_program_title(&self, id: TerminalId) {
        self.write().program_titles.remove(&id);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::ports::fake::FixedClock;
    use crate::ports::{Model, Projects, Time};

    fn clock() -> Arc<FixedClock> {
        Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))))
    }

    #[test]
    fn ids_are_never_reused_across_reopen() {
        let data = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let p;
        {
            let d = SqlDomains::open(data.path(), clock()).unwrap();
            p = d.add(work.path().to_path_buf()).unwrap().id;
            let ids: Vec<_> =
                (0..3).map(|_| d.create_terminal(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id).collect();
            assert_eq!(ids, vec![TerminalId(1), TerminalId(2), TerminalId(3)]);
            d.remove_terminal(TerminalId(3)).unwrap();
        }
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        let next = d.create_terminal(&p, Launch::Shell, None, &Identity::LocalShell).unwrap();
        assert_eq!(next.id, TerminalId(4), "the removed id 3 is not handed out again");
        let order: Vec<_> = d.terminal_records().iter().map(|t| t.id).collect();
        assert_eq!(order, vec![TerminalId(1), TerminalId(2), TerminalId(4)]);
    }

    #[test]
    fn the_last_u32_is_the_last_id() {
        let work = tempfile::tempdir().unwrap();
        let d = SqlDomains::memory(clock()).unwrap();
        let p = d.add(work.path().to_path_buf()).unwrap().id;
        d.store()
            .write(|tx| tx.execute("UPDATE meta SET value = ?1 WHERE key = 'next_terminal_id'", [u32::MAX.to_string()]))
            .unwrap();
        d.write().next_terminal = u64::from(u32::MAX);
        let last = d.create_terminal(&p, Launch::Shell, None, &Identity::LocalShell).unwrap();
        assert_eq!(last.id, TerminalId(u32::MAX));
        let err = d.create_terminal(&p, Launch::Shell, None, &Identity::LocalShell).unwrap_err();
        assert_eq!(err, DomainError::Store("no terminal ids left".into()));
    }

    #[test]
    fn a_program_title_is_memory_only() {
        let data = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let id;
        {
            let d = SqlDomains::open(data.path(), clock()).unwrap();
            let p = d.add(work.path().to_path_buf()).unwrap().id;
            id = d.create_terminal(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
            let before = d.store().accesses();
            for i in 0..100 {
                d.set_program_title(id, format!("spinner {i}"));
            }
            assert_eq!(d.store().accesses(), before, "a program's title never reaches the store");
            let tabs = d.snapshot(&crate::domain::AllRunning, &mut || 0).tabs;
            assert_eq!(tabs[0].title, "spinner 99");
            d.update_terminal(id, TerminalChange { title: Some("Build".into()) }).unwrap();
            assert_eq!(
                d.snapshot(&crate::domain::AllRunning, &mut || 0).tabs[0].title,
                "Build",
                "a person's title wins"
            );
        }
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        assert_eq!(d.terminal_records()[0].title.as_deref(), Some("Build"), "a person's title is kept");
        d.update_terminal(id, TerminalChange { title: Some(" ".into()) }).unwrap();
        let d2 = {
            drop(d);
            SqlDomains::open(data.path(), clock()).unwrap()
        };
        assert_eq!(
            d2.snapshot(&crate::domain::AllRunning, &mut || 0).tabs[0].title,
            "Shell",
            "the default after a restart"
        );
    }
}
