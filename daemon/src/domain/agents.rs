//! Agent tabs' records: the claim an adapter made on a terminal, whose work started it, whether it is isolated, the
//! latest session its agent reported, and its last run (number, session leader, start time). One row per agent tab in
//! `agents`, beside its terminal's; it goes with the terminal (`ON DELETE CASCADE`). Never the adapter's argv or env.

use std::collections::HashMap;

use agentloft_protocol::{AgentId, GuestAccess, GuestId, PluginId, SessionId, TerminalId};
use rusqlite::{OptionalExtension as _, params};
use serde_json::{Value, json};

use super::SqlDomains;
use crate::access::AgentOrigin;
use crate::ports::{AgentRow, DomainError, Leader};

/// An origin as the store keeps it.
pub(crate) fn origin_json(origin: &AgentOrigin) -> String {
    match origin {
        AgentOrigin::Owner => json!({ "kind": "owner" }),
        AgentOrigin::Plugin(id) => json!({ "kind": "plugin", "plugin": id.0 }),
        AgentOrigin::Agent(t) => json!({ "kind": "agent", "terminal": t.0 }),
        AgentOrigin::Guest { guest, access } => json!({ "kind": "guest", "guest": guest.0, "access": access }),
        AgentOrigin::Unknown => json!({ "kind": "unknown" }),
    }
    .to_string()
}

/// An origin read back; anything it cannot read is `Unknown`, which grants the least.
pub(crate) fn origin_from(text: &str) -> AgentOrigin {
    let read = || -> Option<AgentOrigin> {
        let v: Value = serde_json::from_str(text).ok()?;
        Some(match v["kind"].as_str()? {
            "owner" => AgentOrigin::Owner,
            "plugin" => AgentOrigin::Plugin(PluginId(v["plugin"].as_str()?.to_string())),
            "agent" => AgentOrigin::Agent(TerminalId(u32::try_from(v["terminal"].as_u64()?).ok()?)),
            "guest" => AgentOrigin::Guest {
                guest: GuestId(v["guest"].as_str()?.to_string()),
                access: serde_json::from_value::<GuestAccess>(v["access"].clone()).ok()?,
            },
            _ => return None,
        })
    };
    read().unwrap_or(AgentOrigin::Unknown)
}

/// Every agent tab's row. A session id outside the shape is dropped (no resume), never trusted.
pub(super) fn load(c: &rusqlite::Connection) -> rusqlite::Result<HashMap<TerminalId, AgentRow>> {
    let mut stmt = c.prepare(
        "SELECT terminal_id, adapter, agent, model, effort, origin_json, isolated, session, run, pid, started_at,
                label, mark, name, typed, mode
         FROM agents",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            (r.get::<_, u32>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?),
            (r.get::<_, Option<String>>(3)?, r.get::<_, Option<String>>(4)?),
            (r.get::<_, String>(5)?, r.get::<_, i64>(6)?, r.get::<_, Option<String>>(7)?),
            (r.get::<_, u32>(8)?, r.get::<_, Option<u32>>(9)?, r.get::<_, Option<i64>>(10)?),
            (r.get::<_, Option<String>>(11)?, r.get::<_, Option<String>>(12)?, r.get::<_, Option<String>>(13)?),
            (r.get::<_, bool>(14)?, r.get::<_, Option<String>>(15)?),
        ))
    })?;
    let mut out = HashMap::new();
    for row in rows {
        let (
            (id, adapter, agent),
            (model, effort),
            (origin, isolated, session),
            (run, pid, started_at),
            (label, mark, name),
            (typed, mode),
        ) = row?;
        out.insert(
            TerminalId(id),
            AgentRow {
                adapter: adapter.map(PluginId),
                agent: AgentId(agent),
                model,
                effort,
                origin: origin_from(&origin),
                isolated: isolated != 0,
                session: session.as_deref().and_then(SessionId::parse),
                run: run.max(1),
                leader: pid.zip(started_at).map(|(pid, started_at)| Leader { pid, started_at }),
                label,
                mark,
                name,
                typed,
                mode,
            }
            .fail_closed(),
        );
    }
    Ok(out)
}

/// Each adapter's last `detect` answer; one that no longer reads is left out (detected again at the next refresh).
pub(super) fn load_detected(
    c: &rusqlite::Connection,
) -> rusqlite::Result<HashMap<PluginId, (agentloft_protocol::Detected, i64)>> {
    let mut stmt = c.prepare("SELECT adapter, detected_json, checked_at FROM agent_detect")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))?;
    let mut out = HashMap::new();
    for row in rows {
        let (adapter, json, at) = row?;
        match serde_json::from_str(&json) {
            Ok(d) => {
                out.insert(PluginId(adapter), (d, at));
            }
            Err(e) => eprintln!("store: the agents {adapter} detected no longer read ({e}); left out"),
        }
    }
    Ok(out)
}

/// An agent tab's record, its adapter's `agent` entry (none: the adapter is gone) and its model's label, read under
/// the model's lock for [`with_agent`].
/// The last is whether the person titled the tab: a title of their own, not the adapter's label start keeps there.
pub(super) type Parts = HashMap<TerminalId, (AgentRow, Option<agentloft_protocol::AgentDecl>, Option<String>, bool)>;

pub(super) fn parts<'a>(m: &super::Mem, records: impl IntoIterator<Item = &'a crate::ports::TerminalRecord>) -> Parts {
    records
        .into_iter()
        .filter_map(|r| {
            let row = m.agents.get(&r.id)?.clone();
            let adapter = row.adapter.as_ref();
            let decl = adapter.and_then(|a| m.plugins.get(a)).and_then(|p| p.manifest.contributes.agent.clone());
            let label = adapter.and_then(|a| m.detected.get(a)).and_then(|(d, _)| {
                d.models.iter().find(|x| Some(&x.id) == row.model.as_ref()).map(|x| x.label.clone())
            });
            let default = decl.as_ref().map(|d| &d.label).or(row.label.as_ref());
            let titled = r.title.as_ref().is_some_and(|t| !t.is_empty() && Some(t) != default);
            Some((r.id, (row, decl, label, titled)))
        })
        .collect()
}

/// The tab's agent: its live view while one watches its run, else built from its record.
pub(super) fn with_agent(
    mut info: agentloft_protocol::TabInfo,
    parts: &Parts,
    live: Option<&dyn crate::ports::LiveStatus>,
) -> agentloft_protocol::TabInfo {
    if info.kind != agentloft_protocol::TabKind::Agent {
        return info;
    }
    let id = info.terminal;
    let view = live.and_then(|l| l.agent(id));
    // A tab with no run since the daemon started (stopped, or resuming) says why from its record; one that has run
    // shows the status its run reported. Texts queued for it count either way.
    let at_rest = matches!(info.state, agentloft_protocol::TabState::Stopped | agentloft_protocol::TabState::Resuming);
    match parts.get(&id) {
        Some((row, decl, label, _)) if at_rest || view.is_none() => {
            let note = live.and_then(|l| l.agent_note(id));
            let mut agent = crate::agents::start::at_rest(row, decl.as_ref(), label.clone(), &info.state, note);
            agent.queued = view.as_ref().map_or(0, |v| v.queued);
            info.agent = Some(agent);
        }
        Some((row, None, _, _)) => {
            // Its adapter is gone: the agent's own name as that adapter last declared it, not its id.
            info.agent = view.map(|mut v| {
                v.label = row.label.clone().unwrap_or(v.label);
                v.mark = row.mark.clone().unwrap_or(v.mark);
                v
            });
        }
        _ => info.agent = view.or(info.agent),
    }
    let ended = !matches!(info.state, agentloft_protocol::TabState::Running);
    let exited = matches!(info.state, agentloft_protocol::TabState::Exited { .. });
    // A tab the person gave no title (none, or still its adapter's label, as start keeps it) is named by its opener's
    // name for the agent, over any title its program sets. The person's own title always wins; a guest's title is the
    // record's, unchanged.
    if let Some((row, _, _, titled)) = parts.get(&id)
        && let Some(name) = row.name.as_ref().filter(|_| !titled)
    {
        info.title = name.clone();
    }
    if let Some(agent) = info.agent.as_mut() {
        // Its opener's name for it, and the agent tab whose act opened it: kept in its row, whatever its run says.
        if let Some((row, _, _, _)) = parts.get(&id) {
            agent.name = row.name.clone();
            agent.opened_by = match row.origin {
                crate::access::AgentOrigin::Agent(t) => Some(t),
                _ => None,
            };
        }
        // An exited run that had a session offers a new one beside Run again (which resumes it), whatever its exit.
        let had_session = parts.get(&id).is_some_and(|(row, _, _, _)| row.session.is_some());
        agent.fresh_offer |= exited && had_session;
        // An ended run whose Run again started nothing says why (its status says only that it ended).
        if ended && agent.why.is_none() {
            agent.why = live.and_then(|l| l.agent_note(id));
        }
        // The model as its adapter's check listed it (its label); its id when that list no longer has it.
        if let Some((row, _, label, _)) = parts.get(&id) {
            agent.model = label.clone().or_else(|| row.model.clone());
        }
    }
    info
}

/// Writes tab `id`'s row whole, inside the caller's transaction.
pub(super) fn save(tx: &rusqlite::Transaction<'_>, id: TerminalId, row: &AgentRow) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO agents
             (terminal_id, adapter, agent, model, effort, origin_json, isolated, session, run, pid, started_at, label,
              mark, name, typed, mode)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT (terminal_id) DO UPDATE SET
             adapter = excluded.adapter, agent = excluded.agent, model = excluded.model, effort = excluded.effort,
             origin_json = excluded.origin_json, isolated = excluded.isolated, session = excluded.session,
             run = excluded.run, pid = excluded.pid, started_at = excluded.started_at, label = excluded.label,
             mark = excluded.mark, name = excluded.name, typed = excluded.typed, mode = excluded.mode",
        params![
            id.0,
            row.adapter.as_ref().map(|p| &p.0),
            row.agent.0,
            row.model,
            row.effort,
            origin_json(&row.origin),
            i64::from(row.isolated),
            row.session.as_ref().map(SessionId::as_str),
            row.run,
            row.leader.map(|l| l.pid),
            row.leader.map(|l| l.started_at),
            row.label,
            row.mark,
            row.name,
            row.typed,
            row.mode,
        ],
    )?;
    Ok(())
}

impl SqlDomains {
    pub(crate) fn detected_of(&self, adapter: &PluginId) -> Option<(agentloft_protocol::Detected, i64)> {
        self.read().detected.get(adapter).cloned()
    }

    /// Keeps an adapter's `detect` answer: committed, then memory.
    pub(crate) fn put_detected(
        &self,
        adapter: &PluginId,
        detected: &agentloft_protocol::Detected,
        at: i64,
    ) -> Result<(), DomainError> {
        let json = serde_json::to_string(detected).map_err(|e| DomainError::Invalid(e.to_string()))?;
        let _emit = self.emitting();
        self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO agent_detect (adapter, detected_json, checked_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT (adapter) DO UPDATE SET detected_json = excluded.detected_json,
                     checked_at = excluded.checked_at",
                params![adapter.0, json, at],
            )?;
            Ok::<_, DomainError>(())
        })?;
        self.write().detected.insert(adapter.clone(), (detected.clone(), at));
        Ok(())
    }

    /// "Not now" was the answer to which agents the person wants (`meta.agents_not_now`).
    pub(crate) fn agents_not_now(&self) -> bool {
        let sql = "SELECT 1 FROM meta WHERE key = 'agents_not_now'";
        self.store.read(|c| c.prepare(sql)?.exists([])).unwrap_or(false)
    }

    pub(crate) fn put_agents_not_now(&self, on: bool) -> Result<(), DomainError> {
        self.store.transact(|tx| {
            match on {
                true => tx.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('agents_not_now', '1')", [])?,
                false => tx.execute("DELETE FROM meta WHERE key = 'agents_not_now'", [])?,
            };
            Ok::<_, DomainError>(())
        })
    }

    /// The program of `agent` that did not answer after its install (`meta.agent_broken.<agent>`).
    pub(crate) fn agent_broken(&self, agent: &str) -> Option<String> {
        let sql = "SELECT value FROM meta WHERE key = ?1";
        let key = format!("agent_broken.{agent}");
        self.store.read(|c| c.query_row(sql, [key], |r| r.get(0)).optional()).ok().flatten()
    }

    pub(crate) fn put_agent_broken(&self, agent: &str, stamp: Option<&str>) -> Result<(), DomainError> {
        let key = format!("agent_broken.{agent}");
        self.store.transact(|tx| {
            match stamp {
                Some(s) => tx.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)", params![key, s])?,
                None => tx.execute("DELETE FROM meta WHERE key = ?1", [key])?,
            };
            Ok::<_, DomainError>(())
        })
    }

    /// Tab `id`'s agent row, if it is an agent's.
    pub(crate) fn agent_row_of(&self, id: TerminalId) -> Option<AgentRow> {
        self.read().agents.get(&id).cloned()
    }

    /// Replaces an agent tab's row: committed, then memory. Isolation never goes once set (sticky for the tab's
    /// life). Refused for a tab that is not an agent's.
    pub(crate) fn put_agent_row(&self, id: TerminalId, row: AgentRow) -> Result<(), DomainError> {
        let _emit = self.emitting();
        self.put_row(id, row, false)
    }

    /// A guest's list says whether it sees tab `id`: the whole layout, then the ones who watch it. Under the emit mutex.
    pub(super) fn tell_guests_view(&self, project: &agentloft_protocol::ProjectId, id: TerminalId) {
        self.send_layout(project);
        self.send_tab(id);
    }

    /// Replaces tab `id`'s row; `private`: and hides the tab from guests, in the same commit. Under the emit mutex.
    pub(super) fn put_row(&self, id: TerminalId, mut row: AgentRow, private: bool) -> Result<(), DomainError> {
        let before = self.read().agents.get(&id).cloned().ok_or(DomainError::NotFound)?;
        row.isolated |= before.isolated;
        row.typed |= before.typed;
        let row = row.fail_closed();
        self.store.transact(|tx| {
            save(tx, id, &row)?;
            if private {
                tx.execute("UPDATE terminals SET sign_in = 1 WHERE id = ?1", [id.0])?;
            }
            Ok::<_, DomainError>(())
        })?;
        let mut m = self.write();
        if let Some(slot) = m.agents.get_mut(&id) {
            *slot = row;
        }
        if private && let Some(record) = m.terminals.iter_mut().find(|t| t.id == id) {
            record.sign_in = true;
        }
        Ok(())
    }

    /// The person typed in tab `id`: only that column, so nothing else kept of the tab meanwhile is lost.
    pub(crate) fn set_agent_typed(&self, id: TerminalId) -> Result<(), DomainError> {
        let _emit = self.emitting();
        if self.read().agents.get(&id).is_none_or(|r| r.typed) {
            return Ok(());
        }
        self.store.transact(|tx| {
            tx.execute("UPDATE agents SET typed = 1 WHERE terminal_id = ?1", [id.0])?;
            Ok::<_, DomainError>(())
        })?;
        if let Some(row) = self.write().agents.get_mut(&id) {
            row.typed = true;
        }
        Ok(())
    }

    /// The session run `run` of tab `id` reported: kept when it is the tab's current run and the id changed (a store
    /// write only then). A stale run's report changes nothing.
    pub(crate) fn set_agent_session(&self, id: TerminalId, run: u32, session: SessionId) {
        let Some(mut row) = self.agent_row_of(id) else { return };
        if row.run != run || row.session.as_ref() == Some(&session) {
            return;
        }
        row.session = Some(session);
        if let Err(e) = self.put_agent_row(id, row) {
            eprintln!("agents: terminal {}: its session was not kept: {e:?}", id.0);
        }
    }

    /// Run `run` of tab `id` exited: its leader is no longer kept, as its pid may be given to another program. Only
    /// while it is the tab's current run (a newer run's leader stays), under the lock every row write takes.
    pub(crate) fn forget_agent_leader(&self, id: TerminalId, run: u32) {
        let _emit = self.emitting();
        if !self.read().agents.get(&id).is_some_and(|r| r.run == run && r.leader.is_some()) {
            return;
        }
        let cleared = self.store.transact(|tx| {
            tx.execute(
                "UPDATE agents SET pid = NULL, started_at = NULL WHERE terminal_id = ?1 AND run = ?2",
                params![id.0, run],
            )?;
            Ok::<_, DomainError>(())
        });
        if let Err(e) = cleared {
            eprintln!("agents: terminal {}: its exited run's leader is still kept: {e:?}", id.0);
            return;
        }
        if let Some(row) = self.write().agents.get_mut(&id).filter(|r| r.run == run) {
            row.leader = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use agentloft_protocol::{AgentId, GuestAccess, GuestId, PluginId, ProjectId, SessionId, TerminalId};

    use super::*;
    use crate::access::{Grant, Identity};
    use crate::ports::fake::FixedClock;
    use crate::ports::{Launch, Model, NewTerminal, Projects, Records, Time};

    fn clock() -> Arc<FixedClock> {
        Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))))
    }

    fn row(origin: AgentOrigin, isolated: bool) -> AgentRow {
        AgentRow {
            adapter: Some(PluginId("agentloft.claude".into())),
            agent: AgentId("claude".into()),
            model: Some("opus".into()),
            effort: None,
            origin,
            isolated,
            session: None,
            run: 1,
            leader: None,
            label: None,
            mark: None,
            name: None,
            typed: false,
            mode: None,
        }
    }

    fn agent_tab(d: &SqlDomains, p: &ProjectId, row: AgentRow) -> TerminalId {
        let launch = Launch::Agent { agent: row.agent.clone(), model: row.model.clone(), effort: None };
        match d.create_agent_terminal(NewTerminal::tab(p, launch, None, &Identity::LocalShell), row).unwrap() {
            crate::ports::Created::New(r) => r.id,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn every_origin_reads_back_as_written() {
        let all = [
            AgentOrigin::Owner,
            AgentOrigin::Plugin(PluginId("a.b".into())),
            AgentOrigin::Agent(TerminalId(7)),
            AgentOrigin::Guest { guest: GuestId("g1".into()), access: GuestAccess::Read },
            AgentOrigin::Unknown,
        ];
        for o in all {
            assert_eq!(origin_from(&origin_json(&o)), o);
        }
        for bad in ["", "{}", r#"{"kind":"plugin"}"#, r#"{"kind":"agent","terminal":-1}"#, r#"{"kind":"owner!"}"#] {
            assert_eq!(origin_from(bad), AgentOrigin::Unknown, "{bad}");
        }
    }

    /// That the person typed there is kept at once and for good: over a row read before it, and across a restart.
    #[test]
    fn that_the_person_typed_is_kept_for_the_tab_s_life() {
        let data = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let (typed, untouched);
        {
            let d = SqlDomains::open(data.path(), clock()).unwrap();
            let p = d.add(work.path().to_path_buf()).unwrap().id;
            typed = agent_tab(&d, &p, AgentRow { mode: Some("code".into()), ..row(AgentOrigin::Owner, false) });
            untouched = agent_tab(&d, &p, row(AgentOrigin::Owner, false));
            let before = d.agent_row(typed).unwrap();
            d.agent_typed(typed).unwrap();
            d.put_agent(typed, before).unwrap();
            assert!(d.agent_row(typed).unwrap().typed);
        }
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        let kept = d.agent_row(typed).unwrap();
        assert_eq!((kept.typed, kept.mode.as_deref()), (true, Some("code")));
        assert!(!d.agent_row(untouched).unwrap().typed);
    }

    /// The row lives with its terminal: kept across a reopen, its isolation never lifted, a stale run's session
    /// ignored, and gone with the tab.
    #[test]
    fn an_agent_row_is_kept_and_its_isolation_is_sticky() {
        let data = tempfile::tempdir().unwrap();
        let work = tempfile::tempdir().unwrap();
        let guest = AgentOrigin::Guest { guest: GuestId("g1".into()), access: GuestAccess::Read };
        let (id, p);
        {
            let d = SqlDomains::open(data.path(), clock()).unwrap();
            p = d.add(work.path().to_path_buf()).unwrap().id;
            id = agent_tab(&d, &p, AgentRow { name: Some("reviewer".into()), ..row(guest.clone(), true) });
            let mut lifted = d.agent_row(id).unwrap();
            lifted.isolated = false;
            lifted.origin = AgentOrigin::Owner;
            d.put_agent(id, lifted).unwrap();
            assert!(d.agent_row(id).unwrap().isolated, "isolation stays for the tab's life");
            d.set_session(id, 2, SessionId::parse("stale").unwrap());
            assert_eq!(d.agent_row(id).unwrap().session, None, "a stale run's session changes nothing");
            d.set_session(id, 1, SessionId::parse("s-1").unwrap());
        }
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        let kept = d.agent_row(id).unwrap();
        assert!(kept.isolated, "and across a restart");
        assert_eq!(kept.session, SessionId::parse("s-1"));
        assert_eq!(kept.name.as_deref(), Some("reviewer"), "its opener's name for it too");
        assert_eq!(d.claim(id).unwrap().session, SessionId::parse("s-1"));
        let records = d.terminal_records();
        assert_eq!(
            records[0].launch,
            Launch::Agent { agent: AgentId("claude".into()), model: Some("opus".into()), effort: None }
        );
        d.remove_terminal(id).unwrap();
        assert_eq!(d.agent_row(id), None);
        let left: i64 = d.store().read(|c| c.query_row("SELECT count(*) FROM agents", [], |r| r.get(0))).unwrap();
        assert_eq!(left, 0, "the row went with its terminal");
    }

    /// An adapter's last `detect` is kept across a restart, and a newer one replaces it.
    #[test]
    fn a_detect_answer_outlives_a_restart() {
        let data = tempfile::tempdir().unwrap();
        let id = PluginId("agentloft.claude".into());
        let found = |v: &str| agentloft_protocol::Detected {
            installed: true,
            version: Some(v.into()),
            signed_in: Some(true),
            models: vec![],
            efforts: vec![],
            modes: vec![],
            note: None,
            unusable: None,
        };
        {
            let d = SqlDomains::open(data.path(), clock()).unwrap();
            assert_eq!(d.detected(&id), None);
            d.set_detected(&id, &found("1"), 10).unwrap();
            d.set_detected(&id, &found("2"), 20).unwrap();
        }
        let d = SqlDomains::open(data.path(), clock()).unwrap();
        assert_eq!(d.detected(&id), Some((found("2"), 20)));
    }

    /// An agent's grant is its record's origin; a guest's work is isolated whatever the column says.
    #[test]
    fn the_grant_is_the_record_s_origin() {
        let d = SqlDomains::memory(clock()).unwrap();
        let work = tempfile::tempdir().unwrap();
        let p = d.add(work.path().to_path_buf()).unwrap().id;
        let plugin = AgentOrigin::Plugin(PluginId("a.b".into()));
        let mine = agent_tab(&d, &p, row(plugin.clone(), false));
        let guest = AgentOrigin::Guest { guest: GuestId("g1".into()), access: GuestAccess::Read };
        let theirs = agent_tab(&d, &p, row(guest.clone(), false));
        let grant = |t: TerminalId| d.grant(&Identity::Agent { terminal: t });
        assert_eq!(
            grant(mine),
            Some(Grant::Agent { terminal: mine, project: p.clone(), isolated: false, origin: plugin })
        );
        assert_eq!(
            grant(theirs),
            Some(Grant::Agent { terminal: theirs, project: p.clone(), isolated: true, origin: guest })
        );
    }
}
