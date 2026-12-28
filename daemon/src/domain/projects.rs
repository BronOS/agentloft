//! Projects: a folder on this machine, its name, colour and place in the rail. A folder is one project: adding it
//! again reopens it. Removing a project retires it first (it resolves to nothing from then on), and the handler ends
//! its guests and kills its terminals before its rows go.

use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;

use agentloft_protocol::{
    AskBeforeClose, MenuScope, ProjectChanged, ProjectColor, ProjectId, ProjectRemoved, ProjectRemovedData,
    SettingsChanged,
};
use rusqlite::params;

use super::{RECENT, SqlDomains, color_name, name_ok, new_id, settings};
use crate::access::Identity;
use crate::ports::{DomainError, ProjectChange, ProjectRecord, Projects};

/// The colour a new project takes: the first in `ProjectColor::ALL` not in use, else round the list again.
fn next_color(projects: &[ProjectRecord]) -> ProjectColor {
    let used: Vec<_> = projects.iter().map(|p| p.color).collect();
    ProjectColor::ALL
        .into_iter()
        .find(|c| !used.contains(c))
        .unwrap_or(ProjectColor::ALL[projects.len() % ProjectColor::ALL.len()])
}

/// The project on the same file as `folder` (a case-insensitive file system names one folder several ways), by
/// device and inode. Run outside the model lock: it stats every project's folder, and a slow mount must not hold up
/// `grant` and `resolve`.
fn same_file(folder: &std::path::Path, projects: &[(ProjectId, PathBuf)]) -> Option<ProjectId> {
    let meta = std::fs::metadata(folder).ok()?;
    projects
        .iter()
        .find(|(_, f)| std::fs::metadata(f).is_ok_and(|o| o.dev() == meta.dev() && o.ino() == meta.ino()))
        .map(|(id, _)| id.clone())
}

/// A project's own "ask before closing a tab" as stored: the wire's name.
pub(super) fn ask_name(a: AskBeforeClose) -> &'static str {
    match a {
        AskBeforeClose::Never => "never",
        AskBeforeClose::WhenRunning => "whenRunning",
        AskBeforeClose::Always => "always",
    }
}

/// A stored value read back; one this build does not know follows the setting.
pub(super) fn ask_from(s: &str) -> Option<AskBeforeClose> {
    [AskBeforeClose::Never, AskBeforeClose::WhenRunning, AskBeforeClose::Always].into_iter().find(|a| ask_name(*a) == s)
}

impl Projects for SqlDomains {
    fn add(&self, folder: PathBuf) -> Result<ProjectRecord, DomainError> {
        if !folder.is_absolute() {
            return Err(DomainError::Invalid("the folder is not an absolute path".into()));
        }
        let folder = std::fs::canonicalize(&folder)
            .map_err(|e| DomainError::Invalid(format!("cannot open {}: {e}", folder.display())))?;
        if !folder.is_dir() {
            return Err(DomainError::Invalid(format!("{} is not a folder", folder.display())));
        }
        let shown = folder.to_string_lossy().into_owned();
        let now = self.now();
        let projects: Vec<(ProjectId, PathBuf)> =
            self.read().projects.iter().map(|p| (p.id.clone(), p.folder.clone())).collect();
        let same = same_file(&folder, &projects);
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            // The same path, else the same file found above if that project is still there.
            let existing = m
                .projects
                .iter()
                .find(|p| p.folder == folder)
                .map(|p| p.id.clone())
                .or(same.filter(|id| m.projects.iter().any(|p| &p.id == id)));
            if let Some(id) = &existing
                && m.retired.contains(id)
            {
                return Err(DomainError::Invalid("this folder's project is being removed; try again".into()));
            }
            let record = match existing.and_then(|id| m.projects.iter().find(|p| p.id == id).cloned()) {
                Some(mut p) => {
                    p.open = true;
                    p
                }
                None => ProjectRecord {
                    id: ProjectId(new_id("p_")),
                    name: folder.file_name().map_or("/".into(), |n| n.to_string_lossy().into_owned()),
                    folder: folder.clone(),
                    color: next_color(&m.projects),
                    open: true,
                    ask_before_close: None,
                },
            };
            let is_new = !m.projects.iter().any(|p| p.id == record.id);
            self.store.transact(|tx| {
                if is_new {
                    tx.execute(
                        "INSERT INTO projects (id, name, folder, color, open, position, created_at)
                         SELECT ?1, ?2, ?3, ?4, 1, coalesce(max(position) + 1, 0), ?5 FROM projects",
                        params![record.id.0, record.name, shown, color_name(record.color), now.0],
                    )?;
                } else {
                    tx.execute("UPDATE projects SET open = 1 WHERE id = ?1", [&record.id.0])?;
                }
                tx.execute(
                    "INSERT INTO recent_folders (folder, used_at)
                     VALUES (?1, max(?2, (SELECT coalesce(max(used_at), 0) + 1 FROM recent_folders)))
                     ON CONFLICT (folder) DO UPDATE SET used_at = excluded.used_at",
                    params![shown, now.0],
                )?;
                tx.execute(
                    "DELETE FROM recent_folders WHERE folder NOT IN
                     (SELECT folder FROM recent_folders ORDER BY used_at DESC LIMIT ?1)",
                    [RECENT as i64],
                )?;
                Ok::<_, DomainError>(())
            })?;
            match m.projects.iter_mut().find(|p| p.id == record.id) {
                Some(slot) => *slot = record.clone(),
                None => m.projects.push(record.clone()),
            }
            m.recent.retain(|f| f != &shown);
            m.recent.insert(0, shown);
            m.recent.truncate(RECENT);
            record
        };
        self.send::<ProjectChanged>(&record.info());
        self.project_seq.send_modify(|n| *n += 1);
        Ok(record)
    }

    fn update(&self, id: &ProjectId, change: ProjectChange) -> Result<ProjectRecord, DomainError> {
        let name = change.name.as_deref().map(name_ok).transpose()?;
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            let mut p = m.project(id).cloned().ok_or(DomainError::NotFound)?;
            if let Some(name) = name {
                p.name = name;
            }
            if let Some(color) = change.color {
                p.color = color;
            }
            if let Some(open) = change.open {
                p.open = open;
            }
            if let Some(ask) = change.ask_before_close {
                p.ask_before_close = ask.own();
            }
            self.store.transact(|tx| {
                tx.execute(
                    "UPDATE projects SET name = ?1, color = ?2, open = ?3, ask_before_close = ?4 WHERE id = ?5",
                    params![p.name, color_name(p.color), p.open, p.ask_before_close.map(ask_name), id.0],
                )?;
                Ok::<_, DomainError>(())
            })?;
            if let Some(slot) = m.projects.iter_mut().find(|q| &q.id == id) {
                *slot = p.clone();
            }
            p
        };
        self.send::<ProjectChanged>(&record.info());
        self.project_seq.send_modify(|n| *n += 1);
        Ok(record)
    }

    fn retire(&self, id: &ProjectId) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let mut m = self.write();
        if m.project(id).is_none() {
            return Err(DomainError::NotFound);
        }
        m.retired.insert(id.clone());
        Ok(())
    }

    fn remove(&self, id: &ProjectId) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let menu_changed = {
            let mut m = self.write();
            if !m.projects.iter().any(|p| &p.id == id) {
                return Err(DomainError::NotFound);
            }
            let mut s = m.settings.clone();
            s.new_tab_menu.retain(|e| e.scope != MenuScope::Project(id.clone()));
            let menu_changed = s.new_tab_menu.len() != m.settings.new_tab_menu.len();
            settings::keep_default(&mut s);
            // Its terminals, tabs, guests, the guests' tabs and its invites go with it (ON DELETE CASCADE).
            let deleted = self.store.transact(|tx| {
                tx.execute("DELETE FROM projects WHERE id = ?1", [&id.0])?;
                if menu_changed {
                    settings::save(tx, &s)?;
                }
                Ok::<_, DomainError>(())
            });
            if let Err(e) = deleted {
                // Nothing was deleted: the project comes back, so the person can see it and remove it again.
                m.retired.remove(id);
                return Err(e);
            }
            m.projects.retain(|p| &p.id != id);
            m.retired.remove(id);
            let gone: Vec<_> = m.terminals.iter().filter(|t| &t.project == id).map(|t| t.id).collect();
            m.terminals.retain(|t| &t.project != id);
            m.layouts.remove(id);
            m.pages.retain(|_, p| &p.project != id);
            m.rooms.retain(|_, r| !r.is_in(id));
            m.files.retain(|_, f| &f.project != id);
            m.allowed_folders.retain(|(p, _), _| p != id);
            for t in gone {
                m.program_titles.remove(&t);
            }
            let guests: Vec<_> = m.guests.values().filter(|g| &g.project == id).map(|g| g.id.clone()).collect();
            for g in guests {
                m.guests.remove(&g);
                m.guest_hashes.retain(|_, x| x != &g);
                m.online.remove(&Identity::Guest { id: g });
            }
            m.invites.retain(|_, i| &i.project != id);
            m.settings = s;
            menu_changed
        };
        self.send::<ProjectRemoved>(&ProjectRemovedData { project: id.clone() });
        self.project_seq.send_modify(|n| *n += 1);
        self.send_access();
        if menu_changed {
            let s = self.read().settings.clone();
            self.send::<SettingsChanged>(&s);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::ports::CreateTab as _;
    use std::collections::BTreeSet;
    use std::sync::Arc;

    use agentloft_protocol::{MenuEntry, SettingChange, Target};

    use super::*;
    use crate::access::Scope;
    use crate::ports::fake::FixedClock;
    use crate::ports::{AccessStore, Launch, Model, NewInvite, Records, SettingsStore, Time};

    fn domains() -> SqlDomains {
        SqlDomains::memory(Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))))).unwrap()
    }

    fn count(d: &SqlDomains, table: &str) -> i64 {
        d.store().read(|c| c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))).unwrap()
    }

    #[test]
    fn remove_cascades_and_a_late_changed_is_a_no_op() {
        let work = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let d = domains();
        let p = d.add(work.path().to_path_buf()).unwrap().id;
        let keep = d.add(other.path().to_path_buf()).unwrap().id;
        let t = d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
        let kept = d.create_tab(&keep, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
        let invite = |hash, scope| NewInvite {
            project: p.clone(),
            name: "Ann".into(),
            scope,
            hash,
            expires: Time(9_000),
            by: crate::access::Identity::LocalShell,
        };
        d.create_invite(invite([1; 32], Scope::Only(BTreeSet::from([t])))).unwrap();
        let guest = d.redeem_invite(&[1; 32], Time(2_000), [2; 32]).unwrap();
        d.create_invite(invite([3; 32], Scope::All)).unwrap();
        let entry = |id: &str, scope| MenuEntry {
            id: id.into(),
            label: id.into(),
            launch: Launch::Shell,
            scope,
            place: Default::default(),
            size: None,
            shortcut: None,
        };
        d.set(SettingChange::NewTabMenu(vec![
            entry("shell", MenuScope::All),
            entry("here", MenuScope::Project(p.clone())),
            crate::domain::settings::quick_entry(),
        ]))
        .unwrap();
        d.set(SettingChange::NewTabDefault("here".into())).unwrap();

        d.retire(&p).unwrap();
        assert_eq!(d.resolve(&Target::Project(p.clone())), None, "retired: resolves to nothing");
        assert_eq!(d.resolve(&Target::Terminal(t)), None);
        assert!(d.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).is_err(), "no new tab");
        d.create_invite(invite([5; 32], Scope::All)).unwrap_err();
        assert!(d.redeem_invite(&[3; 32], Time(2_000), [4; 32]).is_err(), "no new guest");

        d.remove(&p).unwrap();
        assert_eq!(count(&d, "projects"), 1);
        assert_eq!(count(&d, "terminals"), 1, "only the other project's tab is left");
        for table in ["guests", "guest_tabs", "invites"] {
            assert_eq!(count(&d, table), 0, "{table}");
        }
        assert_eq!(d.grant(&Identity::Guest { id: guest.id.clone() }), None);
        assert_eq!(d.guest_by_hash(&[2; 32]), None);
        let snapshot = d.snapshot(&crate::domain::AllRunning, &mut || 0);
        assert_eq!(snapshot.projects.len(), 1);
        assert_eq!(snapshot.tabs.iter().map(|t| t.terminal).collect::<Vec<_>>(), vec![kept]);
        let settings = snapshot.settings.unwrap();
        assert_eq!(settings.new_tab_menu.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["shell", "quick"]);
        assert_eq!(settings.new_tab_default, "shell", "the default falls back to the shell");
        assert!(snapshot.access.unwrap().invites.is_empty());
        assert_eq!(snapshot.recent.unwrap().len(), 2, "the folder stays in the recent ones");

        // The terminal side may still report on a terminal of the removed project.
        let accesses = d.store().accesses();
        d.changed(t);
        d.set_program_title(t, "late".into());
        assert_eq!(d.remove_terminal(t), Err(DomainError::NotFound));
        assert_eq!(d.update_terminal(t, Default::default()), Err(DomainError::NotFound));
        assert_eq!(d.store().accesses(), accesses, "nothing reached the store");
        assert_eq!(d.remove(&p), Err(DomainError::NotFound));
    }

    #[test]
    fn a_project_comes_back_after_a_reopen_in_its_place() {
        let data = tempfile::tempdir().unwrap();
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let clock = Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))));
        let before = {
            let d = SqlDomains::open(data.path(), clock.clone()).unwrap();
            let one = d.add(a.path().to_path_buf()).unwrap();
            d.add(b.path().to_path_buf()).unwrap();
            d.update(
                &one.id,
                ProjectChange {
                    name: Some("Renamed".into()),
                    color: Some(ProjectColor::Red),
                    open: Some(false),
                    ask_before_close: None,
                },
            )
            .unwrap();
            d.snapshot(&crate::domain::AllRunning, &mut || 0)
        };
        let d = SqlDomains::open(data.path(), clock).unwrap();
        let after = d.snapshot(&crate::domain::AllRunning, &mut || 0);
        assert_eq!(after.projects, before.projects);
        assert_eq!(after.projects[0].name, "Renamed");
        assert_eq!((after.projects[0].color, after.projects[0].open), (ProjectColor::Red, false));
        assert_eq!(after.projects[1].color, ProjectColor::ALL[1], "the next colour not in use");
    }

    /// A project's own "ask before closing a tab" is kept across a reopen; `global` drops it, and the project follows
    /// the setting again.
    #[test]
    fn a_project_s_ask_before_close_survives_a_reopen_and_global_drops_it() {
        use agentloft_protocol::{AskBeforeClose, ProjectAskBeforeClose};
        let data = tempfile::tempdir().unwrap();
        let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let clock = Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))));
        let ask = |v| ProjectChange { ask_before_close: Some(v), ..Default::default() };
        let (one, two) = {
            let d = SqlDomains::open(data.path(), clock.clone()).unwrap();
            let one = d.add(a.path().to_path_buf()).unwrap().id;
            let two = d.add(b.path().to_path_buf()).unwrap().id;
            assert_eq!(
                d.update(&one, ask(ProjectAskBeforeClose::Never)).unwrap().info().ask_before_close,
                Some(AskBeforeClose::Never)
            );
            d.update(&two, ask(ProjectAskBeforeClose::Always)).unwrap();
            d.update(&two, ProjectChange { name: Some("Renamed".into()), ..Default::default() }).unwrap();
            (one, two)
        };
        let reopened = |data: &std::path::Path| {
            let d = SqlDomains::open(data, clock.clone()).unwrap();
            let s = d.snapshot(&crate::domain::AllRunning, &mut || 0);
            (d, s.projects.iter().map(|p| p.ask_before_close).collect::<Vec<_>>())
        };
        let (d, kept) = reopened(data.path());
        assert_eq!(kept, [Some(AskBeforeClose::Never), Some(AskBeforeClose::Always)], "a rename keeps it");
        d.update(&one, ask(ProjectAskBeforeClose::Global)).unwrap();
        d.update(&two, ask(ProjectAskBeforeClose::WhenRunning)).unwrap();
        drop(d);
        let (_, kept) = reopened(data.path());
        assert_eq!(kept, [None, Some(AskBeforeClose::WhenRunning)]);
    }

    #[test]
    fn each_project_event_ticks_the_project_changes() {
        let d = domains();
        let changes = d.project_changes();
        let folder = tempfile::tempdir().unwrap();
        let p = d.add(folder.path().to_path_buf()).unwrap();
        assert_eq!(*changes.borrow(), 1, "added");
        d.update(&p.id, ProjectChange { name: Some("x".into()), open: Some(false), ..Default::default() }).unwrap();
        assert_eq!(*changes.borrow(), 2, "renamed and closed");
        d.retire(&p.id).unwrap();
        d.remove(&p.id).unwrap();
        assert_eq!(*changes.borrow(), 3, "removed");
    }

    #[test]
    fn recent_folders_keep_the_newest_ten() {
        let d = domains();
        let root = tempfile::tempdir().unwrap();
        for i in 0..12 {
            let f = root.path().join(format!("f{i}"));
            std::fs::create_dir(&f).unwrap();
            d.add(f).unwrap();
        }
        let recent = d.snapshot(&crate::domain::AllRunning, &mut || 0).recent.unwrap();
        assert_eq!(recent.len(), RECENT);
        assert!(recent[0].ends_with("f11"), "newest first: {recent:?}");
        assert_eq!(count(&d, "recent_folders"), RECENT as i64);
    }
}
