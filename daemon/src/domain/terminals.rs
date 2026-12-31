//! Terminal records: a tab's id, project, what it runs and a person's title. The id comes from the store's counter
//! (`meta.next_terminal_id`), so it is never reused, across restarts too. A program's own title is memory only.

use agentloft_protocol::{ProjectId, TerminalId};
use rusqlite::params;

use super::{SqlDomains, identity_json, layouts, name_ok};
use crate::access::Scope;
use crate::ports::{
    AgentRow, Created, DomainError, FrameChange, Launch, LayoutError, NewTerminal, Records, TerminalChange,
    TerminalRecord,
};

impl SqlDomains {
    /// A terminal's record and place, with its agent row when it is an agent's tab, in one commit.
    fn create(&self, new: NewTerminal, row: Option<AgentRow>) -> Result<Created, LayoutError> {
        let frame = new.frame();
        let NewTerminal { project, launch, title, by, at, entry, agent, cwd, file, install, .. } = new;
        let project = &project;
        let argv_json = match &launch {
            Launch::Shell => None,
            Launch::Command { argv } => {
                if argv.first().is_none_or(|p| p.is_empty()) {
                    return Err(DomainError::Invalid("a command needs a program".into()).into());
                }
                Some(serde_json::to_string(argv).map_err(|e| DomainError::Invalid(e.to_string()))?)
            }
            Launch::Line { .. } => {
                return Err(DomainError::Invalid("a line is a command once it is opened".into()).into());
            }
            // Its record says what to start; the adapter's command line is never kept.
            Launch::Agent { agent, .. } if row.as_ref().is_some_and(|r| &r.agent == agent) => None,
            Launch::Agent { .. } => {
                return Err(DomainError::Invalid("an agent's tab is created with its agent record".into()).into());
            }
        };
        let title = match title {
            Some(t) if !t.trim().is_empty() => Some(name_ok(&t)?),
            _ => None,
        };
        let frame_by = match &frame {
            Some(f) => Some(serde_json::to_string(&f.by).map_err(|e| DomainError::Invalid(e.to_string()))?),
            None => None,
        };
        let now = self.now();
        // Under the emit mutex, which every writer holds: what is read here is still true at the commit, so the
        // entry check and the insert are one step.
        let _emit = self.emitting();
        let (id, layout) = {
            let m = self.read();
            if m.project(project).is_none() {
                return Err(DomainError::NotFound.into());
            }
            let before = m.layouts.get(project).map(|k| k.layout.clone()).unwrap_or_default();
            if let Some(running) = entry.as_ref().and_then(|e| crate::layout::running_entry(&before, e)) {
                return Ok(Created::Running(running));
            }
            if let Some(running) = file.as_ref().and_then(|f| crate::ports::runs_for(&m.terminals, project, &launch, f))
            {
                return Ok(Created::Running(running));
            }
            let id = u32::try_from(m.next_terminal)
                .ok()
                .filter(|id| *id > 0)
                .ok_or_else(|| DomainError::Store("no terminal ids left".into()))?;
            let layout = layouts::place(&before, &at, TerminalId(id), entry).map_err(LayoutError::Refused)?;
            (id, layout)
        };
        let kind = match (&launch, &argv_json) {
            (Launch::Agent { .. }, _) => "agent",
            (_, Some(_)) => "command",
            (_, None) => "shell",
        };
        let frame_title = frame.as_ref().and_then(|f| f.title.clone());
        let agent_id = agent.as_ref().map(|a| a.0.clone());
        // A folder the store cannot hold as text is refused before anything is written.
        let cwd_text = match &cwd {
            Some(dir) => {
                Some(dir.to_str().ok_or(DomainError::Store("a folder name that is not UTF-8".into()))?.to_string())
            }
            None => None,
        };
        self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO terminals
                     (id, project_id, kind, argv_json, title, opened_by, created_at, frame_title, frame_by, agent, cwd,
                      file, install, sign_in)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                params![
                    id,
                    project.0,
                    kind,
                    argv_json,
                    title,
                    identity_json(&by),
                    now.0,
                    frame_title,
                    frame_by,
                    agent_id,
                    cwd_text,
                    file.as_ref().map(|f| &f.path),
                    install.as_ref().map(|a| &a.0),
                    row.is_some()
                ],
            )?;
            if let Some(row) = &row {
                super::agents::save(tx, TerminalId(id), row)?;
            }
            layouts::save(tx, project, &layout)?;
            tx.execute("UPDATE meta SET value = ?1 WHERE key = 'next_terminal_id'", [(u64::from(id) + 1).to_string()])?;
            Ok::<_, DomainError>(())
        })?;
        let record = TerminalRecord {
            id: TerminalId(id),
            project: project.clone(),
            launch,
            title,
            opened_by: by,
            agent,
            frame,
            cwd,
            file,
            install,
            // An agent's, until its run is known to be signed in.
            sign_in: row.is_some(),
        };
        let mut m = self.write();
        m.next_terminal = u64::from(id) + 1;
        // After the project's last tab and before the next project's first, as the store reads them back.
        let rank = |p: &ProjectId| m.projects.iter().position(|q| &q.id == p);
        let mine = rank(project);
        let at = m.terminals.iter().position(|t| rank(&t.project) > mine).unwrap_or(m.terminals.len());
        m.terminals.insert(at, record.clone());
        if let Some(row) = row {
            m.agents.insert(record.id, row);
        }
        m.layouts.entry(project.clone()).or_default().layout = layout;
        m.bump(project);
        Ok(Created::New(record))
    }
}

impl Records for SqlDomains {
    fn create_terminal(&self, new: NewTerminal) -> Result<Created, LayoutError> {
        self.create(new, None)
    }

    fn create_agent_terminal(&self, new: NewTerminal, row: AgentRow) -> Result<Created, LayoutError> {
        self.create(new, Some(row.fail_closed()))
    }

    fn claim(&self, id: TerminalId) -> Option<crate::agents::AgentClaim> {
        self.agent_row_of(id)?.claim()
    }

    fn set_session(&self, id: TerminalId, run: u32, session: agentloft_protocol::SessionId) {
        self.set_agent_session(id, run, session);
    }

    fn run_exited(&self, id: TerminalId, run: u32) {
        self.forget_agent_leader(id, run);
    }

    fn agent_row(&self, id: TerminalId) -> Option<AgentRow> {
        self.agent_row_of(id)
    }

    fn become_agent(&self, id: TerminalId, launch: Launch, title: &str, row: AgentRow) -> Result<(), DomainError> {
        let row = row.fail_closed();
        let _emit = self.emitting();
        let named = {
            let m = self.read();
            let record = m.terminal(id).ok_or(DomainError::NotFound)?;
            if record.install.as_ref() != Some(&row.agent) || !matches!(launch, Launch::Agent { .. }) {
                return Err(DomainError::Invalid("not this agent's installer".into()));
            }
            record.title.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| title.to_string())
        };
        self.store.transact(|tx| {
            tx.execute(
                "UPDATE terminals SET kind = 'agent', argv_json = NULL, install = NULL, sign_in = 1, agent = ?1,
                     title = ?2
                 WHERE id = ?3",
                params![row.agent.0, named, id.0],
            )?;
            super::agents::save(tx, id, &row)?;
            Ok::<_, DomainError>(())
        })?;
        let mut m = self.write();
        if let Some(record) = m.terminals.iter_mut().find(|t| t.id == id) {
            record.launch = launch;
            record.title = Some(named);
            record.agent = Some(row.agent.clone());
            record.install = None;
            // Until its run says otherwise: what the tab showed as an installer's stays the person's.
            record.sign_in = true;
        }
        m.agents.insert(id, row);
        Ok(())
    }

    fn begin_run(&self, id: TerminalId, row: AgentRow, tell: bool) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let shown = self.read().terminals.iter().find(|t| t.id == id && !t.sign_in).map(|t| t.project.clone());
        self.put_row(id, row, true)?;
        let Some(project) = shown else { return Ok(()) };
        if tell {
            self.tell_guests_view(&project, id);
        }
        if let Some(w) = self.wired.get() {
            w.live.cut_guests(id);
        }
        Ok(())
    }

    fn show_run(&self, id: TerminalId, run: u32, tell: bool) {
        let _emit = self.emitting();
        if self.read().agents.get(&id).is_none_or(|a| a.run != run) {
            return;
        }
        // Not kept: no guest sees it after a restart of the daemon, until its next run.
        let kept = self.store.transact(|tx| {
            tx.execute("UPDATE terminals SET sign_in = 0 WHERE id = ?1", [id.0])?;
            Ok::<_, DomainError>(())
        });
        if let Err(e) = kept {
            eprintln!("store: terminal {}: that its agent is signed in was not kept: {e:?}", id.0);
        }
        let project = {
            let mut m = self.write();
            let Some(record) = m.terminals.iter_mut().find(|t| t.id == id && t.sign_in) else { return };
            record.sign_in = false;
            record.project.clone()
        };
        if tell {
            self.tell_guests_view(&project, id);
        }
    }

    fn not_now(&self) -> bool {
        self.agents_not_now()
    }

    fn set_not_now(&self, on: bool) -> Result<(), DomainError> {
        self.put_agents_not_now(on)
    }

    fn broken(&self, agent: &str) -> Option<String> {
        self.agent_broken(agent)
    }

    fn set_broken(&self, agent: &str, stamp: Option<&str>) -> Result<(), DomainError> {
        self.put_agent_broken(agent, stamp)
    }

    fn agent_typed(&self, id: TerminalId) -> Result<(), DomainError> {
        self.set_agent_typed(id)
    }

    fn put_agent(&self, id: TerminalId, row: AgentRow) -> Result<(), DomainError> {
        self.put_agent_row(id, row)
    }

    fn detected(&self, adapter: &agentloft_protocol::PluginId) -> Option<(agentloft_protocol::Detected, i64)> {
        self.detected_of(adapter)
    }

    fn set_detected(
        &self,
        adapter: &agentloft_protocol::PluginId,
        detected: &agentloft_protocol::Detected,
        at: i64,
    ) -> Result<(), DomainError> {
        self.put_detected(adapter, detected, at)
    }

    fn set_frame(&self, id: TerminalId, change: FrameChange) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let mut frame = {
            let m = self.read();
            let record = m.terminal(id).ok_or(DomainError::NotFound)?;
            record.frame.clone().unwrap_or(agentloft_protocol::Frame {
                title: None,
                buttons: Vec::new(),
                by: change.by.clone(),
            })
        };
        let retitled = change.title.is_some();
        if let Some(title) = change.title {
            frame.title = Some(title).filter(|t| !t.trim().is_empty());
        }
        if let Some(buttons) = change.buttons {
            frame.buttons = buttons;
        }
        frame.by = change.by;
        // The title is kept across a restart; the buttons are memory only.
        if retitled {
            let by = serde_json::to_string(&frame.by).map_err(|e| DomainError::Invalid(e.to_string()))?;
            self.store.transact(|tx| {
                tx.execute(
                    "UPDATE terminals SET frame_title = ?1, frame_by = ?2 WHERE id = ?3",
                    params![frame.title, by, id.0],
                )?;
                Ok::<_, DomainError>(())
            })?;
        }
        if let Some(record) = self.write().terminals.iter_mut().find(|t| t.id == id) {
            record.frame = Some(frame);
        }
        self.send_tab(id);
        Ok(())
    }

    fn clear_buttons(&self, ids: &[TerminalId]) {
        let _emit = self.emitting();
        let cleared: Vec<TerminalId> = {
            let mut m = self.write();
            m.terminals
                .iter_mut()
                .filter(|t| ids.contains(&t.id))
                .filter_map(|t| {
                    let frame = t.frame.as_mut().filter(|f| !f.buttons.is_empty())?;
                    frame.buttons.clear();
                    Some(t.id)
                })
                .collect()
        };
        for id in cleared {
            self.send_tab(id);
        }
    }

    fn opened(&self, id: TerminalId) {
        let _emit = self.emitting();
        let project = self.read().terminal(id).map(|t| t.project.clone());
        match project {
            Some(project) => {
                self.send_layout(&project);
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
        // A writer of terminals and layouts like any other: never inside another's commit.
        let _emit = self.emitting();
        let m = self.read();
        let Some(project) = m.terminal(id).map(|t| t.project.clone()) else {
            eprintln!("domain: delete: no terminal {}", id.0);
            return Err(DomainError::NotFound);
        };
        // The stored document loses it now; memory keeps it placed until `forget_terminal`, so it still resolves as
        // it did (its guests are told its end).
        let layout = m.layouts.get(&project).map(|k| crate::layout::remove(&k.layout, id));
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
        drop(m);
        self.store.transact(|tx| {
            tx.execute("DELETE FROM terminals WHERE id = ?1", [id.0])?;
            for (invite, tabs) in &invites {
                tx.execute("UPDATE invites SET tabs_json = ?1 WHERE id = ?2", params![tabs, invite])?;
            }
            if let Some(layout) = &layout {
                layouts::save(tx, &project, layout)?;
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
            m.agents.remove(&id);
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
            let project = m.terminals.remove(at).project;
            if let Some(kept) = m.layouts.get_mut(&project) {
                kept.layout = crate::layout::remove(&kept.layout, id);
                kept.repaired.retain(|t| *t != id);
            }
            m.bump(&project);
            (project, scopes_changed)
        };
        self.send_layout(&project);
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

    fn file_opened_again(&self, id: TerminalId, from: TerminalId, typed: bool) {
        let _emit = self.emitting();
        if let Some(file) =
            self.write().terminals.iter_mut().find(|t| t.id == id).and_then(|record| record.file.as_mut())
        {
            file.agent_opens = file.agent_opens.saturating_add(1);
            file.typed_in = typed.then_some(from);
        }
        self.send_tab(id);
    }
}

#[cfg(test)]
mod tests {
    use crate::access::Identity;
    use crate::ports::CreateTab as _;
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
                (0..3).map(|_| d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id).collect();
            assert_eq!(ids, vec![TerminalId(1), TerminalId(2), TerminalId(3)]);
            d.remove_terminal(TerminalId(3)).unwrap();
        }
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        let next = d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap();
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
        let last = d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap();
        assert_eq!(last.id, TerminalId(u32::MAX));
        let err = d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap_err();
        assert_eq!(err, DomainError::Store("no terminal ids left".into()).into());
    }

    #[test]
    fn a_program_title_is_memory_only() {
        let data = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let id;
        {
            let d = SqlDomains::open(data.path(), clock()).unwrap();
            let p = d.add(work.path().to_path_buf()).unwrap().id;
            id = d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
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
