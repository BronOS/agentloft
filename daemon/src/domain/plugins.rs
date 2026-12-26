//! The plugin rows (migration 0005): loading them at start and writing what the registry changes. The registry is
//! their one writer; it turns a row into the record the grant check reads (`PluginRecords`, in the domain's memory).
//!
//! A row is the approved state: the manifest and grants in force, never one waiting for approval. A plugin
//! uninstalled with its data kept stays as a `removed` row (its version and first source, no manifest), so a later
//! install of the same id knows where the data came from.

use std::collections::BTreeSet;
use std::sync::Arc;

use agentloft_protocol::{Manifest, PluginId, PluginSource, ProjectId};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

use super::SqlDomains;
use crate::store::Store;

impl SqlDomains {
    /// The store, shared with the plugin runtime (it is one connection: the plugin rows, storage and settings go
    /// through the same one).
    pub fn plugin_store(&self) -> Arc<Store> {
        self.store.clone()
    }
}

/// A row's stored state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RowState {
    Ok,
    /// A linked plugin's edited manifest asks for more; the stored one stays in force.
    NeedsApproval,
    /// Its index revoked it: nothing of it runs.
    Revoked,
    /// Uninstalled, its data kept.
    Removed,
}

impl RowState {
    fn as_str(self) -> &'static str {
        match self {
            RowState::Ok => "ok",
            RowState::NeedsApproval => "needsApproval",
            RowState::Revoked => "revoked",
            RowState::Removed => "removed",
        }
    }

    fn parse(s: &str) -> Option<RowState> {
        Some(match s {
            "ok" => RowState::Ok,
            "needsApproval" => RowState::NeedsApproval,
            "revoked" => RowState::Revoked,
            "removed" => RowState::Removed,
            _ => return None,
        })
    }
}

/// An installed (or removed) plugin, as stored.
#[derive(Debug, Clone, PartialEq)]
pub struct PluginRow {
    pub id: PluginId,
    pub version: String,
    /// `None` for a linked folder.
    pub commit: Option<String>,
    pub source: PluginSource,
    pub first_source: PluginSource,
    /// The approved manifest and its hash; `None` when removed.
    pub manifest: Option<(Arc<Manifest>, String)>,
    pub state: RowState,
    pub revoked_reason: Option<String>,
    /// A refetch of the pinned tag found this commit instead.
    pub tag_moved: Option<String>,
    /// Milliseconds since the epoch.
    pub approved_at: Option<i64>,
    pub on: BTreeSet<ProjectId>,
    pub guests: BTreeSet<ProjectId>,
    /// Turned off everywhere, so a project added later does not get it: only of a plugin on from the start (ADR 0059).
    pub off_for_new: bool,
}

/// A service pick: the project, the service, the provider.
pub type Pick = (ProjectId, String, PluginId);

fn source_json(s: &PluginSource) -> String {
    serde_json::to_string(s).expect("a source serializes")
}

/// Every row; one that cannot be read is left out with a line on stderr (it grants nothing: fail closed).
pub fn load(c: &Connection) -> rusqlite::Result<Vec<PluginRow>> {
    let mut stmt = c.prepare(
        "SELECT id, version, git_commit, source_json, first_source, manifest_json, manifest_hash, state,
                revoked_reason, tag_moved, approved_at, off_for_new FROM plugins ORDER BY id",
    )?;
    type Raw = (String, String, Option<String>, String, String, Option<String>, Option<String>, String);
    type Row = (Raw, Option<String>, Option<String>, Option<i64>, bool);
    let raw: Vec<Row> = stmt
        .query_map([], |r| {
            Ok((
                (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?),
                r.get(8)?,
                r.get(9)?,
                r.get(10)?,
                r.get(11)?,
            ))
        })?
        .collect::<Result<_, _>>()?;
    let mut rows = Vec::new();
    for (
        (id, version, commit, source, first, manifest, hash, state),
        revoked_reason,
        tag_moved,
        approved_at,
        off_for_new,
    ) in raw
    {
        let parsed = (|| {
            let manifest = match (manifest, hash) {
                (Some(m), Some(h)) => Some((Arc::new(serde_json::from_str::<Manifest>(&m).ok()?), h)),
                _ => None,
            };
            Some(PluginRow {
                id: PluginId(id.clone()),
                version,
                commit,
                source: serde_json::from_str(&source).ok()?,
                first_source: serde_json::from_str(&first).ok()?,
                manifest,
                state: RowState::parse(&state)?,
                revoked_reason,
                tag_moved,
                approved_at,
                on: BTreeSet::new(),
                guests: BTreeSet::new(),
                off_for_new,
            })
        })();
        match parsed {
            Some(row) => rows.push(row),
            None => eprintln!("store: plugin {id} has an unreadable row; it is left out"),
        }
    }
    for (table, guests) in [("plugin_on", false), ("plugin_guests", true)] {
        let mut stmt = c.prepare(&format!("SELECT plugin, project FROM {table}"))?;
        let pairs: Vec<(String, String)> =
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
        for (plugin, project) in pairs {
            if let Some(row) = rows.iter_mut().find(|r| r.id.0 == plugin) {
                let set = if guests { &mut row.guests } else { &mut row.on };
                set.insert(ProjectId(project));
            }
        }
    }
    Ok(rows)
}

pub fn load_picks(c: &Connection) -> rusqlite::Result<Vec<Pick>> {
    let mut stmt = c.prepare("SELECT project, service, provider FROM plugin_picks")?;
    stmt.query_map([], |r| Ok((ProjectId(r.get(0)?), r.get(1)?, PluginId(r.get(2)?))))?.collect()
}

/// Writes a row whole: the plugin's columns (never its storage counter) and where it is on and seen by guests.
pub fn save(tx: &Transaction<'_>, row: &PluginRow) -> rusqlite::Result<()> {
    let (manifest, hash, grants) = match &row.manifest {
        Some((m, h)) => (
            Some(serde_json::to_string(&**m).expect("a manifest serializes")),
            Some(h.clone()),
            Some(serde_json::to_string(&m.capabilities).expect("capabilities serialize")),
        ),
        None => (None, None, None),
    };
    tx.execute(
        "INSERT INTO plugins (id, version, git_commit, source_json, first_source, manifest_json, manifest_hash,
             grants_json, state, revoked_reason, tag_moved, approved_at, off_for_new)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT (id) DO UPDATE SET version = ?2, git_commit = ?3, source_json = ?4, first_source = ?5,
             manifest_json = ?6, manifest_hash = ?7, grants_json = ?8, state = ?9, revoked_reason = ?10,
             tag_moved = ?11, approved_at = ?12, off_for_new = ?13",
        params![
            row.id.0,
            row.version,
            row.commit,
            source_json(&row.source),
            source_json(&row.first_source),
            manifest,
            hash,
            grants,
            row.state.as_str(),
            row.revoked_reason,
            row.tag_moved,
            row.approved_at,
            row.off_for_new,
        ],
    )?;
    for (table, set) in [("plugin_on", &row.on), ("plugin_guests", &row.guests)] {
        tx.execute(&format!("DELETE FROM {table} WHERE plugin = ?1"), [&row.id.0])?;
        for p in set {
            // A project removed meanwhile is skipped rather than failing the write.
            tx.execute(
                &format!("INSERT INTO {table} (plugin, project) SELECT ?1, id FROM projects WHERE id = ?2"),
                params![row.id.0, p.0],
            )?;
        }
    }
    Ok(())
}

/// Uninstall with the data kept: the row stays `removed`; where it was on, its guests mark, picks, settings, their
/// grants, timers and view placements go. Storage stays.
pub fn remove_keeping_data(tx: &Transaction<'_>, id: &PluginId) -> rusqlite::Result<()> {
    tx.execute(
        "UPDATE plugins SET manifest_json = NULL, manifest_hash = NULL, grants_json = NULL, state = 'removed',
             revoked_reason = NULL, tag_moved = NULL WHERE id = ?1",
        [&id.0],
    )?;
    for table in ["plugin_on", "plugin_guests", "plugin_settings", "plugin_setting_grants", "plugin_timers", "views"] {
        tx.execute(&format!("DELETE FROM {table} WHERE plugin = ?1"), [&id.0])?;
    }
    tx.execute("DELETE FROM plugin_picks WHERE provider = ?1", [&id.0])?;
    Ok(())
}

/// Uninstall with the data deleted: the row and everything that references it.
pub fn delete(tx: &Transaction<'_>, id: &PluginId) -> rusqlite::Result<()> {
    for table in ["plugin_settings", "plugin_setting_grants", "plugin_timers", "plugin_storage", "views"] {
        tx.execute(&format!("DELETE FROM {table} WHERE plugin = ?1"), [&id.0])?;
    }
    tx.execute("DELETE FROM plugins WHERE id = ?1", [&id.0])?;
    Ok(())
}

pub fn set_pick(
    tx: &Transaction<'_>,
    project: &ProjectId,
    service: &str,
    provider: Option<&PluginId>,
) -> rusqlite::Result<()> {
    match provider {
        Some(p) => tx.execute(
            "INSERT INTO plugin_picks (project, service, provider) VALUES (?1, ?2, ?3)
             ON CONFLICT (project, service) DO UPDATE SET provider = ?3",
            params![project.0, service, p.0],
        )?,
        None => {
            tx.execute("DELETE FROM plugin_picks WHERE project = ?1 AND service = ?2", params![project.0, service])?
        }
    };
    Ok(())
}

/// The storage counter and the row's existence, for tests and checks.
pub fn exists(c: &Connection, id: &PluginId) -> rusqlite::Result<bool> {
    Ok(c.query_row("SELECT 1 FROM plugins WHERE id = ?1", [&id.0], |_| Ok(())).optional()?.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        let store = Store::memory().unwrap();
        store
            .write(|tx| {
                for p in ["p1", "p2"] {
                    tx.execute(
                        "INSERT INTO projects (id, name, folder, color, open, position, created_at)
                         VALUES (?1, ?1, '/tmp/' || ?1, 'blue', 1, 0, 0)",
                        [p],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        store
    }

    fn row(id: &str) -> PluginRow {
        let m: Manifest = serde_json::from_value(serde_json::json!({
            "api": 2, "id": id, "name": "N", "version": "1.0.0", "sdk": "^1.0", "scope": "app", "main": "main.ts",
            "capabilities": { "net": ["api.example.com"] }
        }))
        .unwrap();
        let source = PluginSource::Git { url: "https://h.org/a/b".into(), tag: "v1".into(), commit: "c1".into() };
        PluginRow {
            id: PluginId(id.into()),
            version: "1.0.0".into(),
            commit: Some("c1".into()),
            source: source.clone(),
            first_source: source,
            manifest: Some((Arc::new(m), "h1".into())),
            state: RowState::Ok,
            revoked_reason: None,
            tag_moved: None,
            approved_at: Some(5),
            on: [ProjectId("p1".into())].into(),
            guests: BTreeSet::new(),
            off_for_new: false,
        }
    }

    #[test]
    fn rows_round_trip() {
        let s = store();
        let mut r = row("dev.a.b");
        r.on.insert(ProjectId("gone".into()));
        s.write(|tx| save(tx, &r)).unwrap();
        let back = s.read(load).unwrap();
        r.on.remove(&ProjectId("gone".into()));
        assert_eq!(back, [r.clone()], "a project that does not exist is skipped");
        r.state = RowState::Revoked;
        r.revoked_reason = Some("malware".into());
        r.on.insert(ProjectId("p2".into()));
        r.off_for_new = true;
        s.write(|tx| save(tx, &r)).unwrap();
        assert_eq!(s.read(load).unwrap(), [r]);
    }

    #[test]
    fn uninstall_keeps_a_removed_row() {
        let s = store();
        let r = row("dev.a.b");
        s.write(|tx| {
            save(tx, &r)?;
            tx.execute(
                "INSERT INTO plugin_storage (plugin, scope, key, value_json, revision) VALUES ('dev.a.b', 'app', 'k', '1', 1)",
                [],
            )?;
            set_pick(tx, &ProjectId("p1".into()), "editor", Some(&r.id))
        })
        .unwrap();
        assert_eq!(s.read(load_picks).unwrap().len(), 1);
        s.write(|tx| remove_keeping_data(tx, &r.id)).unwrap();
        let back = s.read(load).unwrap();
        assert_eq!(back[0].state, RowState::Removed);
        assert!(back[0].manifest.is_none() && back[0].on.is_empty());
        assert_eq!(back[0].first_source, r.first_source, "where its data came from");
        assert!(s.read(load_picks).unwrap().is_empty());
        let kept: i64 = s.read(|c| c.query_row("SELECT count(*) FROM plugin_storage", [], |r| r.get(0))).unwrap();
        assert_eq!(kept, 1, "storage stays");
        s.write(|tx| delete(tx, &r.id)).unwrap();
        assert!(!s.read(|c| exists(c, &r.id)).unwrap());
        let kept: i64 = s.read(|c| c.query_row("SELECT count(*) FROM plugin_storage", [], |r| r.get(0))).unwrap();
        assert_eq!(kept, 0);
    }

    #[test]
    fn an_unreadable_row_is_left_out() {
        let s = store();
        s.write(|tx| save(tx, &row("dev.a.b"))).unwrap();
        s.write(|tx| tx.execute("UPDATE plugins SET manifest_json = '{\"api\": 9}' WHERE id = 'dev.a.b'", [])).unwrap();
        assert!(s.read(load).unwrap().is_empty());
    }
}
