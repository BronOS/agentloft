//! The plugins' openers that are usable in a project; [`super::rules`] chooses between them.

use std::sync::Arc;

use agentloft_protocol::{FileOpener, HostState, OpenerDecl, PluginId, ProjectId};

use super::rules::With;
use crate::plugins::hub::Hub;
use crate::plugins::record::PluginRecord;

/// An opener a plugin offers in a project now.
#[derive(Debug, Clone)]
pub struct Offer {
    pub plugin: PluginId,
    pub opener: OpenerDecl,
}

impl Offer {
    /// Every opener of a plugin, as its manifest lists them.
    pub fn all(plugin: &PluginRecord) -> Vec<Offer> {
        let openers = plugin.manifest.contributes.openers.iter().cloned();
        openers.map(|opener| Offer { plugin: plugin.id.clone(), opener }).collect()
    }

    pub fn as_opener(&self) -> FileOpener {
        FileOpener::Plugin { plugin: self.plugin.clone(), opener: self.opener.id.clone() }
    }
}

/// The openers usable in `project`: of plugins on there whose backend has not failed (one stopped because nobody used
/// it counts). By plugin id, then as each manifest lists them.
pub fn offers(plugins: &Hub, project: &ProjectId) -> Vec<Offer> {
    let mut on = plugins.registry.on_in(project);
    on.sort();
    let failed = |id: &PluginId| {
        let here = |p: &Option<ProjectId>| p.as_ref().is_none_or(|p| p == project);
        plugins.hosts.status(id).iter().any(|h| here(&h.project) && h.state == HostState::Failed)
    };
    on.into_iter()
        .filter(|id| !failed(id))
        .filter_map(|id| plugins.registry.record(&id))
        .flat_map(|r| Offer::all(&r))
        .collect()
}

/// The openers usable in at least one project, in the order they have in one.
pub fn anywhere(plugins: &Hub, projects: &[ProjectId]) -> Vec<Offer> {
    let mut all: Vec<Offer> = Vec::new();
    for offer in projects.iter().flat_map(|p| offers(plugins, p)) {
        if !all.iter().any(|o| o.plugin == offer.plugin && o.opener.id == offer.opener.id) {
            all.push(offer);
        }
    }
    all.sort_by(|a, b| a.plugin.cmp(&b.plugin));
    all
}

/// The name of an opener, also of one that cannot be used now.
pub fn title(plugins: &Hub, opener: &FileOpener) -> String {
    match opener {
        FileOpener::Card => "agentloft".into(),
        FileOpener::System => With::System.title(),
        FileOpener::Command { argv } => With::Command(argv).title(),
        FileOpener::Plugin { plugin, opener } => {
            let record = plugins.registry.record(plugin);
            let decl = record.as_ref().and_then(|r| r.manifest.contributes.openers.iter().find(|o| &o.id == opener));
            decl.map_or_else(|| plugin.0.clone(), |o| o.title.clone())
        }
    }
}

/// Whether a file opened with `with` is changed by it: its plugin's manifest says `write`. Asked of the manifest alone: what
/// was typed just before the plugin was turned off, or failed, is still saved.
pub fn writes(plugins: &Hub, with: &FileOpener) -> bool {
    let FileOpener::Plugin { plugin, opener } = with else { return false };
    let record = plugins.registry.record(plugin);
    record.is_some_and(|r| r.manifest.contributes.openers.iter().any(|o| &o.id == opener && o.write))
}

/// The plugin whose page shows a file of `project` that is opened with `with`, while it is on there: what such a page may
/// have beside its file (ADR 0079) ends as the plugin is turned off, though the pane keeps its opener.
pub fn page(plugins: &Hub, project: &ProjectId, with: &FileOpener) -> Option<Arc<PluginRecord>> {
    let FileOpener::Plugin { plugin, .. } = with else { return None };
    plugins.registry.record(plugin).filter(|r| r.on.contains(project))
}

/// [`page`], of an opener that may change the disk.
pub fn page_writes(plugins: &Hub, project: &ProjectId, with: &FileOpener) -> bool {
    page(plugins, project, with).is_some() && writes(plugins, with)
}

/// Whether a file is opened with a plugin that is not agentloft's own. Only what comes with agentloft may have such an id.
pub fn foreign(with: &FileOpener) -> bool {
    matches!(with, FileOpener::Plugin { plugin, .. } if is_foreign(plugin))
}

pub fn is_foreign(plugin: &PluginId) -> bool {
    !plugin.0.starts_with("agentloft.")
}
