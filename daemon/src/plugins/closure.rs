//! The plugins a project's guests may see (ADR 0015 G2, ADR 0031): the static closure. A plugin is seen only when it
//! is guest-aware, on in the project and marked visible there by the owner, and every plugin linked to it through
//! services is seen too, in either direction. Two plugins on in the project are linked when one uses or collects a
//! service the other provides. That is every provider in the project, not only the picked one, so a pick never widens
//! what a guest sees (coarser than the picks, failing closed). A whole linked group is seen, or none of it.

use std::collections::BTreeSet;

use agentloft_protocol::{PluginId, ProjectId};

use super::record::PluginRecord;

/// The services a plugin calls: those it uses and those it collects.
fn needs(r: &PluginRecord) -> BTreeSet<&str> {
    r.manifest
        .contributes
        .services
        .iter()
        .flat_map(|s| s.uses.keys().chain(s.collects.iter()))
        .map(String::as_str)
        .collect()
}

fn offers(r: &PluginRecord) -> BTreeSet<&str> {
    r.manifest.contributes.services.iter().flat_map(|s| s.provides.keys()).map(String::as_str).collect()
}

/// Whether two plugins are linked through a service, either way.
fn linked(a: &PluginRecord, b: &PluginRecord) -> bool {
    a.id != b.id && (!needs(a).is_disjoint(&offers(b)) || !needs(b).is_disjoint(&offers(a)))
}

/// The plugins `project`'s guests may see, from every record.
pub fn compute<'a>(records: impl IntoIterator<Item = &'a PluginRecord>, project: &ProjectId) -> BTreeSet<PluginId> {
    let on: Vec<&PluginRecord> = records.into_iter().filter(|r| r.on.contains(project)).collect();
    let mut seen: BTreeSet<PluginId> =
        on.iter().filter(|r| r.seen_by_guests_of(project)).map(|r| r.id.clone()).collect();
    // Drop every plugin linked to one not seen, until nothing changes.
    loop {
        let hidden: Vec<PluginId> = on
            .iter()
            .filter(|r| seen.contains(&r.id))
            .filter(|r| on.iter().any(|other| linked(r, other) && !seen.contains(&other.id)))
            .map(|r| r.id.clone())
            .collect();
        if hidden.is_empty() {
            return seen;
        }
        for id in hidden {
            seen.remove(&id);
        }
    }
}

/// Why `id`, marked visible in `project`, is still hidden from its guests: the plugins of its linked group there that
/// guests cannot see themselves (not marked, or not written for guests). Empty when it is seen, or not marked.
pub fn held_by<'a>(
    records: impl IntoIterator<Item = &'a PluginRecord>,
    project: &ProjectId,
    id: &PluginId,
) -> BTreeSet<PluginId> {
    let on: Vec<&PluginRecord> = records.into_iter().filter(|r| r.on.contains(project)).collect();
    let Some(me) = on.iter().copied().find(|r| &r.id == id) else { return BTreeSet::new() };
    if !me.seen_by_guests_of(project) || compute(on.iter().copied(), project).contains(id) {
        return BTreeSet::new();
    }
    // Its linked group: the closure shows the whole of it or none.
    let mut group = BTreeSet::from([id.clone()]);
    let mut todo = vec![me];
    while let Some(r) = todo.pop() {
        for other in on.iter().copied().filter(|o| linked(r, o)) {
            if group.insert(other.id.clone()) {
                todo.push(other);
            }
        }
    }
    on.iter().filter(|r| group.contains(&r.id) && !r.seen_by_guests_of(project)).map(|r| r.id.clone()).collect()
}

#[cfg(test)]
#[path = "closure_tests.rs"]
mod tests;
