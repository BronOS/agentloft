//! What opens a file: the plugins' openers that are usable in its project, and [`pick`], the one place that chooses
//! between them.

use agentloft_protocol::{FileOpener, FilePlace, HostState, OpenerDecl, PluginId, ProjectId};

use crate::plugins::hub::Hub;

/// An opener a plugin offers in a project now.
#[derive(Debug, Clone)]
pub struct Offer {
    pub plugin: PluginId,
    pub opener: OpenerDecl,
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
        .flat_map(|r| {
            let openers = r.manifest.contributes.openers.clone();
            openers.into_iter().map(move |opener| Offer { plugin: r.id.clone(), opener }).collect::<Vec<_>>()
        })
        .collect()
}

/// Whether a file opened with `with` is changed by it: its plugin's manifest says `write`. Asked of the manifest alone: what
/// was typed just before the plugin was turned off, or failed, is still saved.
pub fn writes(plugins: &Hub, with: &FileOpener) -> bool {
    let FileOpener::Plugin { plugin, opener } = with else { return false };
    let record = plugins.registry.record(plugin);
    record.is_some_and(|r| r.manifest.contributes.openers.iter().any(|o| &o.id == opener && o.write))
}

/// Whether a file is opened with a plugin that is not agentloft's own. Only what comes with agentloft may have such an id.
pub fn foreign(with: &FileOpener) -> bool {
    matches!(with, FileOpener::Plugin { plugin, .. } if !plugin.0.starts_with("agentloft."))
}

/// What opens the file at `path`, and where when nobody says: the opener that names its kind most closely (a whole name,
/// then the longest ending), then one for every text file, else core itself. Of two alike, the first offered.
pub fn pick(offers: &[Offer], path: &str, text: bool) -> (FileOpener, FilePlace) {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    let mut best: Option<(usize, &Offer)> = None;
    for offer in offers {
        let Some(close) = offer.opener.files.iter().filter_map(|kind| closeness(kind, &name, text)).max() else {
            continue;
        };
        if best.is_none_or(|(so_far, _)| close > so_far) {
            best = Some((close, offer));
        }
    }
    match best {
        Some((_, o)) => (
            FileOpener::Plugin { plugin: o.plugin.clone(), opener: o.opener.id.clone() },
            o.opener.place.unwrap_or(FilePlace::Tab),
        ),
        None => (FileOpener::Card, FilePlace::Tab),
    }
}

/// How closely `kind` names a file called `name` (in lower case): `None` not at all, 0 for `*`.
fn closeness(kind: &str, name: &str, text: bool) -> Option<usize> {
    let kind = kind.to_lowercase();
    if kind == "*" {
        text.then_some(0)
    } else if kind == name {
        Some(usize::MAX)
    } else {
        (kind.starts_with('.') && name.ends_with(&kind)).then_some(kind.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(plugin: &str, files: &[&str]) -> Offer {
        let opener = serde_json::json!({"id": "o", "title": "O", "view": "v", "files": files});
        Offer { plugin: PluginId(plugin.into()), opener: serde_json::from_value(opener).unwrap() }
    }

    fn by(offers: &[Offer], path: &str, text: bool) -> Option<String> {
        match pick(offers, path, text).0 {
            FileOpener::Plugin { plugin, .. } => Some(plugin.0),
            FileOpener::Card => None,
        }
    }

    /// The closest name wins wherever it is in the list, and `*` only where nothing names the file, for text alone.
    #[test]
    fn the_closest_name_wins() {
        let all = [
            offer("any", &["*"]),
            offer("ts", &[".ts", ".PDF"]),
            offer("types", &[".d.ts"]),
            offer("docker", &["Dockerfile", ".gitignore"]),
            offer("late", &[".ts", "*"]),
        ];
        let mut back = all.to_vec();
        back.reverse();
        for (path, text, plugin) in [
            ("src/lib.d.ts", true, "types"),
            ("SRC/LIB.D.TS", true, "types"),
            ("a.pdf", false, "ts"),
            ("deep/dockerfile", true, "docker"),
            (".gitignore", true, "docker"),
        ] {
            assert_eq!(by(&all, path, text).as_deref(), Some(plugin), "{path}");
            assert_eq!(by(&back, path, text).as_deref(), Some(plugin), "{path}, the other way round");
        }
        assert_eq!(by(&all, "a.ts", true).as_deref(), Some("ts"), "of two alike, the first");
        assert_eq!(by(&all, "notes", true).as_deref(), Some("any"));
        assert_eq!(by(&all, "notes", false), None, "a file that is no text is core's when nobody names it");
        assert_eq!(by(&all, "x.dockerfile", false), None, "a whole name is no ending");
        assert_eq!(by(&all, "folder.ts/data", false), None, "only the file's own name counts");
        assert_eq!(by(&[], "a.ts", true), None);
    }

    #[test]
    fn an_opener_s_place_is_where_it_opens() {
        let mut o = offer("a", &[".md"]);
        assert_eq!(pick(&[o.clone()], "a.md", true).1, FilePlace::Tab);
        o.opener.place = Some(FilePlace::Overlay);
        assert_eq!(pick(&[o.clone()], "a.md", true).1, FilePlace::Overlay);
        assert_eq!(pick(&[o], "a.txt", true), (FileOpener::Card, FilePlace::Tab));
    }
}
