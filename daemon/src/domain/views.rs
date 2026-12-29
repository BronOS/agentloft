//! View placements as the domain keeps them: one `views` row per placement (its plugin, its view, the dedupe key, the
//! opener's params, the backend's title and meta, a typed overlay's type and data, its send default) and its leaf in the
//! project's
//! layout, written in one transaction.
//! The id comes from the store's counter (`meta.next_placement_id`), never reused. A badge is memory only. The loader
//! drops a leaf with no row and a row with no leaf.

use std::collections::{BTreeMap, BTreeSet};

use agentloft_protocol::{Layout, LayoutRefusal, OverlayData, PlacementId, PluginId, ProjectId, SendTo, ViewHost};
use rusqlite::{Connection, params};

use super::{Mem, SqlDomains, layouts};
use crate::layout;
use crate::plugins::views::live::opener_of;
use crate::ports::{
    DomainError, InFile, LayoutError, NewPlacement, Opened, PlacementChange, PlacementRecord, Placements,
};

#[cfg(test)]
#[path = "views_tests.rs"]
mod tests;

/// Every readable row; one that cannot be read is left out with a line on stderr (its leaf goes at the repair).
pub(super) fn load(c: &Connection) -> rusqlite::Result<BTreeMap<PlacementId, PlacementRecord>> {
    let mut stmt = c.prepare(
        "SELECT placement, project, plugin, view, key, params_json, title, meta_json, overlay_json, send_to_json
         FROM views",
    )?;
    type Text = Option<String>;
    type Row = (u32, String, String, String, Text, Text, Text, Text, Text, Text);
    let rows: Vec<Row> = stmt
        .query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
            ))
        })?
        .collect::<Result<_, _>>()?;
    let mut out = BTreeMap::new();
    for (id, project, plugin, view, key, params, title, meta, overlay, send_to) in rows {
        let params = match params.map(|p| serde_json::from_str(&p)).transpose() {
            Ok(p) => p,
            Err(_) => {
                eprintln!("store: placement {id} has unreadable params; it is left out");
                continue;
            }
        };
        let meta = match meta.map(|m| serde_json::from_str::<String>(&m)).transpose() {
            Ok(m) => m,
            Err(_) => {
                eprintln!("store: placement {id} has an unreadable meta line; it is left out");
                continue;
            }
        };
        let overlay = match overlay.map(|o| serde_json::from_str::<OverlayData>(&o)).transpose() {
            Ok(o) => o,
            Err(_) => {
                eprintln!("store: placement {id} has an unreadable overlay type; it is left out");
                continue;
            }
        };
        // A send default this build cannot read is dropped, never the view: the person picks where to send instead.
        let send_to = send_to.and_then(|s| match serde_json::from_str::<SendTo>(&s) {
            Ok(to) => Some(to),
            Err(_) => {
                eprintln!("store: placement {id} has an unreadable send default; it is left out of the view");
                None
            }
        });
        let id = PlacementId(id);
        let record = PlacementRecord {
            id,
            project: Some(ProjectId(project)),
            plugin: PluginId(plugin),
            view,
            key,
            params,
            title,
            meta,
            badge: None,
            settings: false,
            file: None,
            overlay,
            send_to,
        };
        out.insert(id, record);
    }
    Ok(out)
}

/// The placements of `project` that have a row: what its layout may name.
pub(super) fn of_project(views: &BTreeMap<PlacementId, PlacementRecord>, project: &ProjectId) -> BTreeSet<PlacementId> {
    views.values().filter(|r| r.project.as_ref() == Some(project)).map(|r| r.id).collect()
}

/// The rows whose leaf the layouts lack: the loader deletes them.
pub(super) fn orphans(m: &Mem) -> Vec<PlacementId> {
    m.views
        .values()
        .filter(|r| match &r.project {
            Some(_) if !r.kept() => false,
            Some(p) => {
                let l = m.layouts.get(p).map(|k| &k.layout);
                l.and_then(|l| layout::place_of(l, r.id)).is_none()
            }
            None => false,
        })
        .map(|r| r.id)
        .collect()
}

pub(super) fn delete(c: &Connection, ids: &[PlacementId]) -> rusqlite::Result<()> {
    for id in ids {
        c.execute("DELETE FROM views WHERE placement = ?1", [id.0])?;
    }
    Ok(())
}

impl Mem {
    /// Whether the pane still shows the file it showed then.
    pub(super) fn shows(&self, at: &InFile) -> bool {
        self.files.get(&at.file).is_some_and(|f| f.generation == at.generation)
    }

    /// The hosts a placement's view lists in its plugin's manifest; none for an unknown placement or plugin.
    pub(super) fn view_hosts(&self, id: PlacementId) -> Option<Vec<ViewHost>> {
        let r = self.views.get(&id)?;
        let plugin = self.plugins.get(&r.plugin)?;
        plugin.manifest.contributes.views.iter().find(|d| d.id == r.view).map(|d| d.hosts.clone())
    }
}

/// A placement with no row and no leaf; its id comes with [`SqlDomains::add_unkept`].
fn unkept(plugin: &PluginId, project: Option<&ProjectId>, view: &str) -> PlacementRecord {
    PlacementRecord {
        id: PlacementId(0),
        project: project.cloned(),
        plugin: plugin.clone(),
        view: view.to_string(),
        key: None,
        params: None,
        title: None,
        meta: None,
        badge: None,
        settings: false,
        file: None,
        overlay: None,
        send_to: None,
    }
}

fn words(s: Option<String>) -> Option<String> {
    s.filter(|s| !s.is_empty())
}

impl SqlDomains {
    /// Adds a placement that is in memory only, under the next id. Its caller holds the emit mutex.
    fn add_unkept(&self, record: PlacementRecord) -> Result<PlacementId, DomainError> {
        let id = u32::try_from(self.read().next_placement)
            .ok()
            .filter(|id| *id > 0)
            .map(PlacementId)
            .ok_or_else(|| DomainError::Store("no placement ids left".into()))?;
        // The counter is kept even for a placement with no row: an id is never reused, across a restart too.
        self.store.transact(|tx| {
            tx.execute(
                "UPDATE meta SET value = ?1 WHERE key = 'next_placement_id'",
                [(u64::from(id.0) + 1).to_string()],
            )?;
            Ok::<_, DomainError>(())
        })?;
        let mut m = self.write();
        m.next_placement = u64::from(id.0) + 1;
        m.views.insert(id, PlacementRecord { id, ..record });
        Ok(id)
    }

    /// Commits a project's new layout and the row deletes that go with it, swaps memory, emits `layout.changed`.
    /// Under the emit mutex.
    fn commit_views(&self, project: &ProjectId, after: &Layout, gone: &[PlacementId]) -> Result<u32, DomainError> {
        self.store.transact(|tx| {
            delete(tx, gone)?;
            layouts::save(tx, project, after)?;
            Ok::<_, DomainError>(())
        })?;
        let rev = {
            let mut m = self.write();
            for id in gone {
                m.views.remove(id);
            }
            m.layouts.entry(project.clone()).or_default().layout = after.clone();
            m.bump(project)
        };
        self.send_layout(project);
        Ok(rev)
    }
}

impl Placements for SqlDomains {
    fn open_placement(&self, new: NewPlacement) -> Result<Opened, LayoutError> {
        let NewPlacement { project, plugin, view, key, params, title, hosts, spot, overlay, send_to } = new;
        let params_json =
            params.as_ref().map(serde_json::to_string).transpose().map_err(|e| DomainError::Invalid(e.to_string()))?;
        let overlay_json =
            overlay.as_ref().map(serde_json::to_string).transpose().map_err(|e| DomainError::Invalid(e.to_string()))?;
        let send_to_json =
            send_to.as_ref().map(serde_json::to_string).transpose().map_err(|e| DomainError::Invalid(e.to_string()))?;
        let _emit = self.emitting();
        let (id, after) = {
            let m = self.read();
            m.project(&project).ok_or(DomainError::NotFound)?;
            // Here, where a plugin switched off meanwhile is known: its record says so before its views close, and they
            // close under the same mutex.
            if !m.plugins.get(&plugin).is_some_and(|r| r.on.contains(&project)) {
                return Err(LayoutError::Refused(LayoutRefusal::Gone));
            }
            if let Some(k) = &key {
                let same = |r: &&PlacementRecord| {
                    r.project.as_ref() == Some(&project)
                        && r.plugin == plugin
                        && r.view == view
                        && r.key.as_ref() == Some(k)
                };
                if let Some(r) = m.views.values().find(same) {
                    return Ok(Opened::Existing(r.id));
                }
            }
            let id = u32::try_from(m.next_placement)
                .ok()
                .filter(|id| *id > 0)
                .map(PlacementId)
                .ok_or_else(|| DomainError::Store("no placement ids left".into()))?;
            let before = m.layouts.get(&project).map(|k| k.layout.clone()).unwrap_or_default();
            let after = crate::plugins::views::open_in(&before, id, &hosts, spot, &mut layouts::new_node)
                .map_err(LayoutError::Refused)?;
            (id, after)
        };
        let title = words(title);
        self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO views (placement, project, plugin, view, key, params_json, title, overlay_json, send_to_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![id.0, project.0, plugin.0, view, key, params_json, title, overlay_json, send_to_json],
            )?;
            layouts::save(tx, &project, &after)?;
            tx.execute(
                "UPDATE meta SET value = ?1 WHERE key = 'next_placement_id'",
                [(u64::from(id.0) + 1).to_string()],
            )?;
            Ok::<_, DomainError>(())
        })?;
        {
            let mut m = self.write();
            m.next_placement = u64::from(id.0) + 1;
            let record = PlacementRecord {
                id,
                project: Some(project.clone()),
                plugin,
                view,
                key,
                params,
                title,
                meta: None,
                badge: None,
                settings: false,
                file: None,
                overlay,
                send_to,
            };
            m.views.insert(id, record);
            m.layouts.entry(project.clone()).or_default().layout = after;
            m.bump(&project);
        }
        self.send_layout(&project);
        Ok(Opened::New(id))
    }

    fn close_placement(&self, id: PlacementId) -> Result<PlacementRecord, DomainError> {
        let _emit = self.emitting();
        let (record, before) = {
            let m = self.read();
            let r = m.views.get(&id).filter(|r| r.kept()).cloned().ok_or(DomainError::NotFound)?;
            let project = r.project.clone().ok_or(DomainError::NotFound)?;
            let before = m.layouts.get(&project).map(|k| k.layout.clone()).unwrap_or_default();
            (r, before)
        };
        let project = record.project.clone().expect("checked above");
        self.commit_views(&project, &layout::remove(&before, id), &[id])?;
        Ok(record)
    }

    fn close_plugin(&self, plugin: &PluginId, keep: &dyn Fn(&PlacementRecord) -> bool) -> Vec<PlacementRecord> {
        let _emit = self.emitting();
        let by_project: BTreeMap<ProjectId, (Vec<PlacementRecord>, Layout)> = {
            let m = self.read();
            let mut out: BTreeMap<ProjectId, (Vec<PlacementRecord>, Layout)> = BTreeMap::new();
            for r in m.views.values().filter(|r| &r.plugin == plugin && r.kept() && !keep(r)) {
                let Some(p) = r.project.clone() else { continue };
                let entry = out
                    .entry(p.clone())
                    .or_insert_with(|| (Vec::new(), m.layouts.get(&p).map(|k| k.layout.clone()).unwrap_or_default()));
                entry.0.push(r.clone());
            }
            out
        };
        // Its settings and files placements where it is off now: memory only.
        let off: Vec<PlacementRecord> = {
            let mut m = self.write();
            let ids: Vec<PlacementId> = m
                .views
                .values()
                .filter(|r| &r.plugin == plugin && !r.kept() && r.project.is_some() && !keep(r))
                .map(|r| r.id)
                .collect();
            ids.iter().filter_map(|id| m.views.remove(id)).collect()
        };
        let mut closed = off;
        for (project, (records, before)) in by_project {
            let ids: Vec<PlacementId> = records.iter().map(|r| r.id).collect();
            let after = ids.iter().fold(before, |l, id| layout::remove(&l, *id));
            match self.commit_views(&project, &after, &ids) {
                Ok(_) => closed.extend(records),
                Err(e) => eprintln!("store: closing a plugin's views in project {} failed: {e:?}", project.0),
            }
        }
        closed
    }

    fn settings_placement(
        &self,
        plugin: &PluginId,
        project: Option<&ProjectId>,
        view: &str,
    ) -> Result<PlacementId, DomainError> {
        let _emit = self.emitting();
        {
            let m = self.read();
            if let Some(p) = project {
                m.project(p).ok_or(DomainError::NotFound)?;
            }
            let same = |r: &&PlacementRecord| {
                r.settings && &r.plugin == plugin && r.project.as_ref() == project && r.view == view
            };
            if let Some(r) = m.views.values().find(same) {
                return Ok(r.id);
            }
        }
        self.add_unkept(PlacementRecord { settings: true, ..unkept(plugin, project, view) })
    }

    fn file_placement(&self, plugin: &PluginId, view: &str, at: InFile) -> Result<(PlacementId, bool), DomainError> {
        let _emit = self.emitting();
        let project = {
            let m = self.read();
            if !m.shows(&at) {
                return Err(DomainError::NotFound);
            }
            let same = |r: &&PlacementRecord| r.file.as_ref() == Some(&at) && &r.plugin == plugin && r.view == view;
            if let Some(r) = m.views.values().find(same) {
                return Ok((r.id, false));
            }
            m.files[&at.file].project.clone()
        };
        let record = PlacementRecord { file: Some(at), ..unkept(plugin, Some(&project), view) };
        Ok((self.add_unkept(record)?, true))
    }

    fn take_stale_files(&self) -> Vec<PlacementRecord> {
        let _emit = self.emitting();
        let mut m = self.write();
        // A plugin that is gone or off has its views closed by itself (`close_plugin`).
        let lost = |r: &PlacementRecord| m.plugins.get(&r.plugin).is_some_and(|p| opener_of(p, r).is_none());
        let stale = |r: &PlacementRecord| r.file.as_ref().is_some_and(|f| !m.shows(f) || lost(r));
        let ids: Vec<PlacementId> = m.views.values().filter(|r| stale(r)).map(|r| r.id).collect();
        ids.iter().filter_map(|id| m.views.remove(id)).collect()
    }

    fn forget_settings(&self, plugin: &PluginId) -> Vec<PlacementRecord> {
        let _emit = self.emitting();
        let mut m = self.write();
        let ids: Vec<PlacementId> =
            m.views.values().filter(|r| r.settings && &r.plugin == plugin).map(|r| r.id).collect();
        ids.iter().filter_map(|id| m.views.remove(id)).collect()
    }

    fn set_placement(&self, id: PlacementId, change: PlacementChange) -> Result<PlacementRecord, DomainError> {
        let _emit = self.emitting();
        let mut r = self.read().views.get(&id).cloned().ok_or(DomainError::NotFound)?;
        let kept = change.title.is_some() || change.meta.is_some() || change.send_to.is_some();
        if let Some(t) = change.title {
            r.title = words(Some(t));
        }
        if let Some(m) = change.meta {
            r.meta = words(Some(m));
        }
        if let Some(b) = change.badge {
            r.badge = words(Some(b));
        }
        if let Some(to) = change.send_to {
            r.send_to = to;
        }
        if kept && r.kept() {
            let meta = r.meta.as_ref().map(|m| serde_json::to_string(m).expect("a string serializes"));
            let send_to = r.send_to.as_ref().map(|s| serde_json::to_string(s).expect("a send default serializes"));
            self.store.transact(|tx| {
                tx.execute(
                    "UPDATE views SET title = ?1, meta_json = ?2, send_to_json = ?3 WHERE placement = ?4",
                    params![r.title, meta, send_to, id.0],
                )?;
                Ok::<_, DomainError>(())
            })?;
        }
        self.write().views.insert(id, r.clone());
        Ok(r)
    }

    fn raise_placement(&self, id: PlacementId) -> Result<u32, LayoutError> {
        let _emit = self.emitting();
        let (project, before, rev) = {
            let m = self.read();
            let project =
                m.views.get(&id).filter(|r| r.kept()).and_then(|r| r.project.clone()).ok_or(DomainError::NotFound)?;
            let kept = m.layouts.get(&project).cloned().unwrap_or_default();
            (project, kept.layout, kept.rev)
        };
        let after = layout::raise(&before, id).map_err(LayoutError::Refused)?;
        if after == before {
            return Ok(rev);
        }
        Ok(self.commit_views(&project, &after, &[])?)
    }

    fn placement(&self, id: PlacementId) -> Option<PlacementRecord> {
        self.read().views.get(&id).cloned()
    }

    fn placements_of(&self, plugin: &PluginId) -> Vec<PlacementRecord> {
        self.read().views.values().filter(|r| &r.plugin == plugin).cloned().collect()
    }
}
