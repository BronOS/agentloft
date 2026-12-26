//! Who opens which kind of file (ADR 0055): one ordered list for every project, where the latest rule that can be used
//! wins. A plugin that is installed puts its kinds on top, the person's choice goes above, and an update never takes a
//! kind from anybody. A rule whose opener cannot be used here and now (its plugin is off in the project, crashed or gone)
//! is passed over, so the one below it is in force again with nothing to restore.
//!
//! Plain code over the list and the openers there are: the store keeps the list (`domain::files`), the registry changes it
//! with a plugin's row, and [`pick`] is the one place that chooses.

use std::collections::BTreeSet;

use agentloft_protocol::{FileOpener, FilePlace, OpenerDecl, PluginId};

use super::openers::Offer;

/// What a rule is for when no other is: every file.
pub const ANY: &str = "*";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    /// Set when the plugin was installed, or by an update that brought a new kind.
    Plugin,
    Person,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    /// An ending (`.d.ts`) or a file's whole name, in lower case; or [`ANY`].
    pub kind: String,
    pub opener: FileOpener,
    /// `None`: where its opener says.
    pub place: Option<FilePlace>,
    pub by: By,
}

/// The rules, the latest last.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Rules(pub Vec<Rule>);

/// The kinds a plugin's openers name, each with the first opener that names it, in the manifest's order. `*` is none: a
/// general editor takes nothing.
fn named(openers: &[OpenerDecl]) -> Vec<(String, &str)> {
    let mut seen = BTreeSet::new();
    let all = openers.iter().flat_map(|o| o.files.iter().map(move |kind| (kind.to_lowercase(), o.id.as_str())));
    all.filter(|(kind, _)| kind != ANY && seen.insert(kind.clone())).collect()
}

fn of(rule: &Rule, id: &PluginId) -> bool {
    matches!(&rule.opener, FileOpener::Plugin { plugin, .. } if plugin == id)
}

fn set_by_plugin(plugin: &PluginId, kind: String, opener: &str) -> Rule {
    let opener = FileOpener::Plugin { plugin: plugin.clone(), opener: opener.into() };
    Rule { kind, opener, place: None, by: By::Plugin }
}

impl Rules {
    /// The plugin was installed. `take`: its kinds go on top; else none does, and what the person once chose for it is over
    /// too: it is only offered.
    pub fn install(&mut self, plugin: &PluginId, openers: &[OpenerDecl], take: bool) {
        self.0.retain(|r| !of(r, plugin) || (take && r.by == By::Person));
        if take {
            self.0.extend(named(openers).into_iter().map(|(kind, opener)| set_by_plugin(plugin, kind, opener)));
        }
    }

    /// The plugin's openers changed from `was` to `now`. What it had stays where it is in the list, a kind it no longer
    /// names goes, and one it newly names goes under everything: it opens only what nobody had.
    pub fn update(&mut self, plugin: &PluginId, was: &[OpenerDecl], now: &[OpenerDecl]) {
        let (was, now) = (named(was), named(now));
        self.0.retain_mut(|r| {
            if r.by != By::Plugin || !of(r, plugin) {
                return true;
            }
            let Some((_, opener)) = now.iter().find(|(kind, _)| *kind == r.kind) else { return false };
            r.opener = FileOpener::Plugin { plugin: plugin.clone(), opener: (*opener).into() };
            true
        });
        // One it named before without a rule is one the person did not give it.
        let new = now.into_iter().filter(|(kind, _)| !was.iter().any(|(had, _)| had == kind));
        self.0.splice(0..0, new.map(|(kind, opener)| set_by_plugin(plugin, kind, opener)));
    }

    /// The plugin was uninstalled: its own rules go. What the person chose for it stays, passed over, as long as its data
    /// does (`forget`: that goes too).
    pub fn uninstall(&mut self, plugin: &PluginId, forget: bool) {
        self.0.retain(|r| !of(r, plugin) || (r.by == By::Person && !forget));
    }

    /// The person's choice for a kind, on top of everything and in place of the one before.
    pub fn choose(&mut self, kind: &str, opener: FileOpener, place: FilePlace) {
        let kind = kind.to_lowercase();
        self.0.retain(|r| r.by != By::Person || r.kind != kind);
        self.0.push(Rule { kind, opener, place: Some(place), by: By::Person });
    }
}

/// The kinds a file called `name` is of, the closest first: its whole name, then its endings from the longest.
fn kinds_of(name: &str) -> Vec<&str> {
    let ends = name.char_indices().filter(|(at, c)| *c == '.' && *at > 0).map(|(at, _)| &name[at..]);
    std::iter::once(name).chain(ends).collect()
}

/// The file's own name in a pane's path.
fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Whether this opener shows a file called `name` (in lower case): it names one of its kinds, or every text file.
fn shows(offer: &Offer, name: &str, text: bool) -> bool {
    names(offer, name) || (text && offer.opener.files.iter().any(|kind| kind == ANY))
}

fn names(offer: &Offer, name: &str) -> bool {
    let kinds = kinds_of(name);
    offer.opener.files.iter().any(|kind| kind != ANY && kinds.contains(&kind.to_lowercase().as_str()))
}

fn is(offer: &Offer, opener: &FileOpener) -> bool {
    matches!(opener, FileOpener::Plugin { plugin, opener } if *plugin == offer.plugin && *opener == offer.opener.id)
}

/// The rule in force for the file at `path`, with its opener: of the closest kind that has one that can be used, the
/// latest. A rule for every file counts last.
pub fn in_force<'a>(rules: &'a Rules, offers: &'a [Offer], path: &str, text: bool) -> Option<(&'a Rule, &'a Offer)> {
    let name = name_of(path).to_lowercase();
    kinds_of(&name).into_iter().filter(|kind| *kind != ANY).chain([ANY]).find_map(|kind| {
        rules.0.iter().rev().filter(|r| r.kind == kind).find_map(|r| {
            let offer = offers.iter().find(|o| is(o, &r.opener) && shows(o, &name, text))?;
            Some((r, offer))
        })
    })
}

/// What opens the file at `path`, and where when nobody says: the rule in force, else an opener for every text file,
/// agentloft's own first, else core itself.
pub fn pick(rules: &Rules, offers: &[Offer], path: &str, text: bool) -> (FileOpener, FilePlace) {
    let general = || {
        let mut any = offers.iter().filter(|o| text && o.opener.files.iter().any(|kind| kind == ANY));
        any.clone().find(|o| o.plugin.0.starts_with("agentloft.")).or_else(|| any.next())
    };
    let (offer, place) = match in_force(rules, offers, path, text) {
        Some((rule, offer)) => (offer, rule.place),
        None => match general() {
            Some(offer) => (offer, None),
            None => return (FileOpener::Card, FilePlace::Tab),
        },
    };
    (offer.as_opener(), place.or(offer.opener.place).unwrap_or(FilePlace::Tab))
}

/// Every opener that shows the file at `path`: those that name its kind, then those for every text file.
pub fn candidates<'a>(offers: &'a [Offer], path: &str, text: bool) -> Vec<&'a Offer> {
    let name = name_of(path).to_lowercase();
    let mut all: Vec<&Offer> = offers.iter().filter(|o| shows(o, &name, text)).collect();
    all.sort_by_key(|o| !names(o, &name));
    all
}

/// The kind the person's choice for the file at `path` is about, as its name spells it: the one whose rule is in force, so
/// the choice comes above it, else the file's last ending, or its whole name when it has none.
pub fn choice_kind(rules: &Rules, offers: &[Offer], path: &str, text: bool) -> Option<String> {
    let name = name_of(path);
    if let Some((rule, _)) = in_force(rules, offers, path, text).filter(|(rule, _)| rule.kind != ANY) {
        // Its letters in lower case may be of another length.
        let as_spelled = kinds_of(name).into_iter().find(|kind| kind.to_lowercase() == rule.kind);
        return Some(as_spelled.map_or_else(|| rule.kind.clone(), str::to_string));
    }
    let last = kinds_of(name).pop().filter(|kind| *kind != ".").unwrap_or(name);
    (last != ANY).then(|| last.to_string())
}

/// How many kinds one line of [`takes`] names: a dialog's line is not cut.
const A_LINE: usize = 8;

/// What installing a plugin with these openers takes over, a line for each opener that had them: "Opens .sh files,
/// instead of Shell". Those that take something come first. `offers`: the openers that are on in some project.
pub fn takes(rules: &Rules, offers: &[Offer], openers: &[OpenerDecl]) -> Vec<String> {
    let mut groups: Vec<(Option<String>, Vec<String>)> = Vec::new();
    // As the manifest writes it: Dockerfile.
    let spelled = |kind: &str| {
        let mut all = openers.iter().flat_map(|o| &o.files);
        all.find(|f| f.to_lowercase() == kind).cloned().unwrap_or_else(|| kind.to_string())
    };
    for (kind, _) in named(openers) {
        // Any file of that kind: whether one is text only its bytes say.
        let file = if kind.starts_with('.') { format!("x{kind}") } else { kind.clone() };
        let had = in_force(rules, offers, &file, true).filter(|(rule, _)| rule.kind != ANY).map(|(rule, offer)| {
            let yours = if rule.by == By::Person { ", your choice" } else { "" };
            format!("{}{yours}", offer.opener.title)
        });
        match groups.iter_mut().find(|(of, _)| *of == had) {
            Some((_, kinds)) => kinds.push(spelled(&kind)),
            None => groups.push((had, vec![spelled(&kind)])),
        }
    }
    groups.sort_by_key(|(had, _)| had.is_none());
    let line = |had: &Option<String>, kinds: &[String]| {
        let instead = had.as_ref().map(|had| format!(", instead of {had}")).unwrap_or_default();
        let kinds = match kinds {
            [one] => one.clone(),
            [some @ .., last] => format!("{} and {last}", some.join(", ")),
            [] => String::new(),
        };
        format!("Opens {kinds} files{instead}")
    };
    groups.iter().flat_map(|(had, kinds)| kinds.chunks(A_LINE).map(move |some| line(had, some))).collect()
}

#[cfg(test)]
#[path = "rules_tests.rs"]
mod tests;
