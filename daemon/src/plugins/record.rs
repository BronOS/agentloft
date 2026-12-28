//! A plugin's record, as the grant check reads it: its manifest, where it is on, what the owner approved, and where
//! guests may see it. The domain keeps them in memory ([`super::ports::PluginRecords`]); this file is the one rule
//! from a record to a grant, shared by the domain and its test model.

use std::collections::BTreeSet;
use std::sync::Arc;

use agentloft_protocol::{Manifest, PluginId, PluginScope, ProjectId};

use crate::access::{Cause, Grant, Identity, PluginGrant, Rights, Via};

#[derive(Debug, Clone, PartialEq)]
pub struct PluginRecord {
    pub id: PluginId,
    /// The manifest in force (an edited one that widens waits for approval; this stays until then).
    pub manifest: Arc<Manifest>,
    /// Linked from a folder (a developer's), rather than installed from a package.
    pub linked: bool,
    /// The projects it is turned on in (enablement is per project).
    pub on: BTreeSet<ProjectId>,
    /// The projects whose guests the owner lets see it (only for a guest-aware plugin).
    pub guests: BTreeSet<ProjectId>,
    /// What the owner approved.
    pub rights: Rights,
}

impl PluginRecord {
    pub fn scope(&self) -> PluginScope {
        self.manifest.scope
    }

    /// Whether its backend runs now, called or not: it asks for that, and is on somewhere.
    pub fn keeps_running(&self) -> bool {
        self.manifest.keep_running && self.scope() == PluginScope::App && !self.on.is_empty()
    }

    /// Written with guests in mind.
    pub fn guest_aware(&self) -> bool {
        self.manifest.guests.as_ref().is_some_and(|g| g.aware)
    }

    /// The grant of one of its identities, given which projects are live; `None` (nobody) when it is on in no live
    /// project, when a project host's project is not one of those, or when the identity's scope is not the
    /// manifest's.
    pub fn grant(&self, who: &Identity, live: impl Fn(&ProjectId) -> bool) -> Option<Grant> {
        let (home, via) = match who {
            Identity::Plugin { id, project } if id == &self.id => (project.clone(), Via::Link),
            Identity::PluginChild { id, project, .. } if id == &self.id => (project.clone(), Via::Child),
            _ => return None,
        };
        let on: BTreeSet<ProjectId> = self.on.iter().filter(|p| live(p)).cloned().collect();
        if on.is_empty() {
            return None;
        }
        match (self.scope(), &home) {
            (PluginScope::App, None) => {}
            (PluginScope::Project, Some(p)) if on.contains(p) => {}
            _ => return None,
        }
        Some(Grant::Plugin(PluginGrant {
            id: self.id.clone(),
            home,
            on,
            rights: self.rights.clone(),
            via,
            cause: Cause::Own,
        }))
    }

    /// Whether a project's guests may see it: guest-aware, on there, and marked visible there by the owner.
    pub fn seen_by_guests_of(&self, project: &ProjectId) -> bool {
        self.guest_aware() && self.on.contains(project) && self.guests.contains(project)
    }
}

/// The plugins a project's guests may see: what a guest's grant carries.
pub fn guest_plugins<'a>(
    records: impl IntoIterator<Item = &'a PluginRecord>,
    project: &ProjectId,
) -> BTreeSet<PluginId> {
    // Marked and aware is not enough: nothing linked to it through services may be hidden (the closure).
    super::closure::compute(records, project)
}

/// A record for tests: an app or project plugin on in `on`, with `rights` and a minimal manifest.
#[cfg(test)]
pub fn test_record(id: &str, scope: PluginScope, on: &[&str], rights: Rights) -> PluginRecord {
    let scope_word = match scope {
        PluginScope::App => "app",
        PluginScope::Project => "project",
    };
    let manifest = serde_json::json!({
        "api": 2,
        "id": id,
        "name": id,
        "version": "1.0.0",
        "sdk": "^1.0.0",
        "scope": scope_word,
        "main": "main.ts",
    });
    PluginRecord {
        id: PluginId(id.into()),
        manifest: Arc::new(serde_json::from_value(manifest).expect("a test manifest")),
        linked: false,
        on: on.iter().map(|p| ProjectId(p.to_string())).collect(),
        guests: BTreeSet::new(),
        rights,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agentloft_protocol::ChildId;

    fn p(s: &str) -> ProjectId {
        ProjectId(s.into())
    }

    fn link(id: &str, project: Option<&str>) -> Identity {
        Identity::Plugin { id: PluginId(id.into()), project: project.map(p) }
    }

    #[test]
    fn a_grant_needs_a_live_project_it_is_on_in() {
        let app = test_record("a", PluginScope::App, &["p1", "p2"], Rights::default());
        let all = |_: &ProjectId| true;
        let Some(Grant::Plugin(g)) = app.grant(&link("a", None), all) else { panic!("granted") };
        assert_eq!(g.on, [p("p1"), p("p2")].into());
        let only_p2 = |x: &ProjectId| x == &p("p2");
        let Some(Grant::Plugin(g)) = app.grant(&link("a", None), only_p2) else { panic!("granted") };
        assert_eq!(g.on, [p("p2")].into(), "a removed project drops out");
        assert!(app.grant(&link("a", None), |_| false).is_none(), "on in no live project: nobody");
        assert!(app.grant(&link("a", Some("p1")), all).is_none(), "an app plugin has no project hosts");
        assert!(app.grant(&link("b", None), all).is_none(), "another plugin's identity");
    }

    #[test]
    fn a_project_host_is_one_of_its_projects() {
        let proj = test_record("a", PluginScope::Project, &["p1"], Rights::default());
        let all = |_: &ProjectId| true;
        assert!(proj.grant(&link("a", Some("p1")), all).is_some());
        assert!(proj.grant(&link("a", Some("p2")), all).is_none(), "off there");
        assert!(proj.grant(&link("a", None), all).is_none(), "a project plugin has no app host");
        let child = Identity::PluginChild { id: PluginId("a".into()), project: Some(p("p1")), child: ChildId(1) };
        let Some(Grant::Plugin(g)) = proj.grant(&child, all) else { panic!("granted") };
        assert_eq!((g.via, g.home), (Via::Child, Some(p("p1"))));
    }

    #[test]
    fn guests_see_only_an_aware_plugin_marked_visible() {
        let mut r = test_record("a", PluginScope::App, &["p1"], Rights::default());
        r.guests.insert(p("p1"));
        assert!(guest_plugins([&r], &p("p1")).is_empty(), "not guest-aware");
        let mut aware = (*r.manifest).clone();
        aware.guests = serde_json::from_value(serde_json::json!({"aware": true})).unwrap();
        r.manifest = Arc::new(aware);
        assert_eq!(guest_plugins([&r], &p("p1")), [PluginId("a".into())].into());
        r.guests.clear();
        assert!(guest_plugins([&r], &p("p1")).is_empty(), "not marked visible");
    }
}
