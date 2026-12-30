//! Who opens which kind of file (ADR 0055): one ordered list for every project, where the latest rule that can be used
//! wins. A plugin that is installed puts its kinds on top, the person's choice goes above, and an update never takes a
//! file from anybody: a kind it brings counts only for a file that nobody else names. A rule whose opener cannot be used
//! here and now (its plugin is off in the project, crashed or gone) is passed over, so the one below it is in force again
//! with nothing to restore.
//!
//! Plain code over the list and the openers there are: the store keeps the list (`domain::files`), the registry changes it
//! with a plugin's row, and [`pick`] is the one place that chooses.

use std::collections::BTreeSet;

use agentloft_protocol::{FileOpener, FilePlace, OpenerDecl, PluginId};

use super::command;
use super::openers::Offer;

/// What a rule is for when no other is: every file.
pub const ANY: &str = "*";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum By {
    /// Set when the plugin was installed.
    Plugin,
    /// Brought by an update of the plugin: it counts after every install and choice, however close its kind is.
    Update,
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

/// A kind as the manifest writes it: Dockerfile.
fn spelled(openers: &[OpenerDecl], kind: &str) -> String {
    let mut all = openers.iter().flat_map(|o| &o.files);
    all.find(|f| f.to_lowercase() == kind).cloned().unwrap_or_else(|| kind.to_string())
}

fn set_by_plugin(plugin: &PluginId, kind: String, opener: &str, by: By) -> Rule {
    let opener = FileOpener::Plugin { plugin: plugin.clone(), opener: opener.into() };
    Rule { kind, opener, place: None, by }
}

impl Rules {
    /// The plugin was installed. `take`: its kinds go on top; else none does, and what the person once chose for it is over
    /// too: it is only offered.
    pub fn install(&mut self, plugin: &PluginId, openers: &[OpenerDecl], take: bool) {
        self.0.retain(|r| !of(r, plugin) || (take && r.by == By::Person));
        if take {
            let new = named(openers).into_iter();
            self.0.extend(new.map(|(kind, opener)| set_by_plugin(plugin, kind, opener, By::Plugin)));
        }
    }

    /// The plugin's openers changed from `was` to `now`. What it had stays where it is in the list, a kind it no longer
    /// names goes, and one it newly names goes under everything: it opens only what nobody had, until the plugin is
    /// installed anew or the person chooses it.
    pub fn update(&mut self, plugin: &PluginId, was: &[OpenerDecl], now: &[OpenerDecl]) {
        let (was, now) = (named(was), named(now));
        self.0.retain_mut(|r| {
            if r.by == By::Person || !of(r, plugin) {
                return true;
            }
            let Some((_, opener)) = now.iter().find(|(kind, _)| *kind == r.kind) else { return false };
            r.opener = FileOpener::Plugin { plugin: plugin.clone(), opener: (*opener).into() };
            true
        });
        // One it named before without a rule is one the person did not give it.
        let mut new: Vec<_> = now.into_iter().filter(|(kind, _)| !was.iter().any(|(had, _)| had == kind)).collect();
        // Of the kinds of one file the longer is the closer: it goes above.
        new.sort_by_key(|(kind, _)| kind.len());
        self.0.splice(0..0, new.into_iter().map(|(kind, opener)| set_by_plugin(plugin, kind, opener, By::Update)));
    }

    /// The kinds updates brought to the plugin with these `openers`, as its manifest spells them.
    pub fn brought(&self, plugin: &PluginId, openers: &[OpenerDecl]) -> Vec<String> {
        let brought = self.0.iter().rev().filter(|r| r.by == By::Update && of(r, plugin));
        brought.map(|r| spelled(openers, &r.kind)).collect()
    }

    /// The plugin was uninstalled: its own rules go. What the person chose for it stays, passed over, as long as its data
    /// does (`forget`: that goes too).
    pub fn uninstall(&mut self, plugin: &PluginId, forget: bool) {
        self.0.retain(|r| !of(r, plugin) || (r.by == By::Person && !forget));
    }

    /// The person's choice for a kind, on top of everything and in place of the one before.
    pub fn choose(&mut self, kind: &str, opener: FileOpener, place: FilePlace) {
        self.take_back(kind);
        let kind = kind.to_lowercase();
        self.0.push(Rule { kind, opener, place: Some(place), by: By::Person });
    }

    /// The person has no choice for a kind any more: what is below it counts.
    pub fn take_back(&mut self, kind: &str) {
        let kind = kind.to_lowercase();
        self.0.retain(|r| r.by != By::Person || r.kind != kind);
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

/// Whether this opener's manifest names the kind of the file at `path`, by an ending or a whole name. Not by [`ANY`].
pub fn names_kind(offer: &Offer, path: &str) -> bool {
    names(offer, &name_of(path).to_lowercase())
}

fn is(offer: &Offer, opener: &FileOpener) -> bool {
    matches!(opener, FileOpener::Plugin { plugin, opener } if *plugin == offer.plugin && *opener == offer.opener.id)
}

/// What may open a file here and for whoever asks.
#[derive(Debug, Clone, Copy)]
pub struct May<'a> {
    pub offers: &'a [Offer],
    /// The person's commands: for them and an agent, never for a plugin that may not open terminals.
    pub command: bool,
    /// The system's app: only for a window of the desktop app on this computer.
    pub system: bool,
}

/// An opener that can be used.
#[derive(Debug, Clone, Copy)]
pub enum With<'a> {
    Offer(&'a Offer),
    Command(&'a [String]),
    System,
}

impl With<'_> {
    pub fn as_opener(&self) -> FileOpener {
        match self {
            With::Offer(offer) => offer.as_opener(),
            With::Command(argv) => FileOpener::Command { argv: argv.to_vec() },
            With::System => FileOpener::System,
        }
    }

    /// As the person knows it.
    pub fn title(&self) -> String {
        match self {
            With::Offer(offer) => offer.opener.title.clone(),
            With::Command(argv) => command::program(argv).to_string(),
            With::System => "System app".into(),
        }
    }

    /// Whether it opens a file called `name` (in lower case) by a rule for `kind`. A command opens what the person named it
    /// for, and by a rule for every file only text: it runs in a terminal.
    fn shows(&self, kind: &str, name: &str, text: bool) -> bool {
        match self {
            With::Offer(offer) => shows(offer, name, text),
            With::Command(_) => text || kind != ANY,
            With::System => true,
        }
    }
}

impl<'a> May<'a> {
    /// The plugins' openers alone.
    pub fn plugins(offers: &'a [Offer]) -> May<'a> {
        May { offers, command: false, system: false }
    }

    /// Everything the person has.
    pub fn all(offers: &'a [Offer]) -> May<'a> {
        May { offers, command: true, system: true }
    }

    pub fn with(&self, opener: &'a FileOpener) -> Option<With<'a>> {
        match opener {
            FileOpener::Plugin { .. } => self.offers.iter().find(|o| is(o, opener)).map(With::Offer),
            FileOpener::Command { argv } => {
                (self.command && command::check(argv).is_ok()).then_some(With::Command(argv))
            }
            FileOpener::System => self.system.then_some(With::System),
            FileOpener::Card => None,
        }
    }
}

/// The rule in force for the file at `path`, with its opener: of the closest kind an install or a choice names that can be
/// used, the latest. Then what updates brought, the first of them first: none takes a file from another. A rule for every
/// file counts last.
pub fn in_force<'a>(rules: &'a Rules, may: May<'a>, path: &str, text: bool) -> Option<(&'a Rule, With<'a>)> {
    let name = name_of(path).to_lowercase();
    let kinds: Vec<&str> = kinds_of(&name).into_iter().filter(|kind| *kind != ANY).collect();
    let latest = |counts: &dyn Fn(&Rule) -> bool| {
        rules.0.iter().rev().filter(|r| counts(r)).find_map(|r| {
            let with = may.with(&r.opener).filter(|with| with.shows(&r.kind, &name, text))?;
            Some((r, with))
        })
    };
    let given = kinds.iter().find_map(|kind| latest(&|r| r.by != By::Update && r.kind == *kind));
    let brought = || latest(&|r| r.by == By::Update && kinds.contains(&r.kind.as_str()));
    given.or_else(brought).or_else(|| latest(&|r| r.kind == ANY))
}

/// The opener for every text file when no rule says: agentloft's own first.
fn general(offers: &[Offer]) -> Option<&Offer> {
    let mut any = offers.iter().filter(|o| o.opener.files.iter().any(|kind| kind == ANY));
    any.clone().find(|o| o.plugin.0.starts_with("agentloft.")).or_else(|| any.next())
}

/// What opens the file at `path`, and where when nobody says: the rule in force, else an opener for every text file,
/// agentloft's own first, else core itself.
pub fn pick(rules: &Rules, may: May<'_>, path: &str, text: bool) -> (FileOpener, FilePlace) {
    let (with, place) = match in_force(rules, may, path, text) {
        Some((rule, with)) => (with, rule.place),
        None => match general(may.offers).filter(|_| text) {
            Some(offer) => (With::Offer(offer), None),
            None => return (FileOpener::Card, FilePlace::Tab),
        },
    };
    let own = if let With::Offer(offer) = with { offer.opener.place } else { None };
    (with.as_opener(), place.or(own).unwrap_or(FilePlace::Tab))
}

/// The commands the person has chosen for some kind of file, the latest first.
pub fn commands(rules: &Rules) -> Vec<&FileOpener> {
    let mut all: Vec<&FileOpener> = Vec::new();
    for rule in rules.0.iter().rev() {
        if matches!(&rule.opener, FileOpener::Command { .. }) && !all.contains(&&rule.opener) {
            all.push(&rule.opener);
        }
    }
    all
}

/// Every opener that shows the file at `path`: those that name its kind, then those for every text file.
pub fn candidates<'a>(offers: &'a [Offer], path: &str, text: bool) -> Vec<&'a Offer> {
    let name = name_of(path).to_lowercase();
    let mut all: Vec<&Offer> = offers.iter().filter(|o| shows(o, &name, text)).collect();
    all.sort_by_key(|o| !names(o, &name));
    all
}

/// The kind the person's choice of `with` for the file at `path` is about, as its name spells it. The kind whose rule is
/// in force, so the choice comes above it, else the file's last ending, or its whole name when it has none. When `with`
/// does not show every file of that kind, the next closer one it does: a choice never names files it cannot open.
pub fn choice_kind(rules: &Rules, may: May<'_>, with: With<'_>, path: &str, text: bool) -> Option<String> {
    let name = name_of(path);
    // The farthest first. An ending is a kind of its own, with the endings in it: `.d.ts` files are `.ts` files.
    let kinds: Vec<&str> = kinds_of(name).into_iter().rev().filter(|kind| *kind != "." && *kind != ANY).collect();
    let now = in_force(rules, may, path, text).map(|(rule, _)| rule.kind.as_str());
    let from = kinds.iter().position(|kind| now == Some(kind.to_lowercase().as_str())).unwrap_or(0);
    let fits = |kind: &&&str| with.shows(kind, &kind.to_lowercase(), true);
    kinds[from..].iter().find(fits).map(|kind| kind.to_string())
}

/// What the person can choose something for: an ending with its dot, a whole name, or [`ANY`]. Refused with a word for them.
pub fn check_kind(kind: &str) -> Result<(), &'static str> {
    let odd = |c: char| c == '/' || c.is_control();
    if kind.trim() != kind
        || kind.is_empty()
        || kind.len() > 255
        || kind.contains(odd)
        || kind.trim_matches('.').is_empty()
    {
        return Err("name an ending with its dot, or a file's whole name");
    }
    if kind != ANY && kind.contains('*') { Err("name one kind of file, without *") } else { Ok(()) }
}

/// A kind of file with what opens it now, for Settings.
pub struct Now<'a> {
    /// As a manifest spells it.
    pub kind: String,
    /// `None`: core's card.
    pub with: Option<With<'a>>,
    pub place: FilePlace,
    /// Whose rule for this very kind that is.
    pub by: Option<By>,
    /// The person's choice for it, usable or not.
    pub choice: Option<&'a Rule>,
    /// What opens it once the rule in force is gone.
    pub below: Option<FileOpener>,
}

/// What opens the files of `kind` now, where they are text as well as where not: the one that names the kind.
pub fn now<'a>(rules: &'a Rules, may: May<'a>, kind: &str) -> Now<'a> {
    let low = kind.to_lowercase();
    let found = in_force(rules, may, kind, true);
    let rule = found.map(|(rule, _)| rule);
    let rest = Rules(rules.0.iter().filter(|r| rule.is_none_or(|had| *r != had)).cloned().collect());
    let spell = may.offers.iter().map(|o| spelled(std::slice::from_ref(&o.opener), kind)).find(|s| *s != low);
    let by = rule.filter(|r| r.kind == low);
    Now {
        kind: spell.unwrap_or_else(|| kind.to_string()),
        with: found.map(|(_, with)| with).or_else(|| general(may.offers).map(With::Offer)),
        place: pick(rules, may, kind, true).1,
        by: by.map(|r| r.by),
        choice: rules.0.iter().find(|r| r.by == By::Person && r.kind == low),
        below: by.map(|_| pick(&rest, may, kind, true).0).filter(|o| *o != FileOpener::Card),
    }
}

/// The kinds that have an opener of their own now, or a choice of the person's, by name.
pub fn types<'a>(rules: &'a Rules, may: May<'a>) -> Vec<Now<'a>> {
    let kinds: BTreeSet<&str> = rules.0.iter().map(|r| r.kind.as_str()).filter(|kind| *kind != ANY).collect();
    let all = kinds.into_iter().map(|kind| now(rules, may, kind));
    all.filter(|now| now.by.is_some() || now.choice.is_some()).collect()
}

/// How many kinds one line of [`takes`] names, in how many characters, and how many openers that had them: a line is
/// under 300 characters, so that no dialog cuts it.
const A_LINE: usize = 8;
const A_LINE_CHARS: usize = 80;
const HOLDERS: usize = 2;

/// Who opens the files of a kind before an install takes it.
#[derive(Default, PartialEq, Eq)]
struct Had {
    choice: Option<String>,
    named: Vec<String>,
    /// The openers for every text file, where nobody names the kind.
    general: Vec<String>,
}

impl Had {
    fn add(list: &mut Vec<String>, title: &str) {
        if !list.iter().any(|had| had == title) {
            list.push(title.to_string());
        }
    }

    fn rank(&self) -> u8 {
        match self {
            Had { choice: Some(_), .. } => 0,
            Had { named, .. } if !named.is_empty() => 1,
            Had { general, .. } if !general.is_empty() => 2,
            _ => 3,
        }
    }

    fn words(&self) -> String {
        let mut all: Vec<String> = self.choice.iter().map(|had| format!("{had}, your choice")).collect();
        all.extend(self.named.iter().filter(|had| self.choice.as_ref() != Some(had)).cloned());
        if all.len() > HOLDERS {
            let more = all.split_off(HOLDERS).len();
            all.push(if more == 1 { "1 other".into() } else { format!("{more} others") });
        }
        all.extend(self.general.first().map(|had| format!("{had} where they are text")));
        if all.is_empty() { String::new() } else { format!(", instead of {}", all.join(", or ")) }
    }
}

/// An opener in the middle of a sentence.
fn in_words(with: With<'_>) -> String {
    match with {
        With::System => "the system's app".into(),
        // A program's name is the person's text, and may be long.
        With::Command(_) => with.title().chars().take(40).collect(),
        With::Offer(_) => with.title(),
    }
}

/// `kinds` in lines that are short enough to be read whole.
fn in_lines(kinds: Vec<String>) -> Vec<Vec<String>> {
    let mut lines: Vec<Vec<String>> = Vec::new();
    for kind in kinds {
        let long = |line: &[String]| line.iter().chain([&kind]).map(|k| k.chars().count() + 2).sum::<usize>();
        match lines.last_mut().filter(|line| line.len() < A_LINE && long(line) <= A_LINE_CHARS) {
            Some(line) => line.push(kind),
            None => lines.push(vec![kind]),
        }
    }
    lines
}

/// What installing a plugin with these openers takes over, a line for each opener that had them: "Opens .sh files,
/// instead of Shell". The person's choices come first, then what else is taken, and short kinds before long ones: what
/// matters is never at the end of a long list. `projects`: the openers on in each project, since the holder may be another
/// in each. `all`: those of every plugin, on or off: a choice of one that is off is taken over too.
pub fn takes(rules: &Rules, projects: &[Vec<Offer>], all: &[Offer], openers: &[OpenerDecl]) -> Vec<String> {
    let mut groups: Vec<(Had, Vec<String>)> = Vec::new();
    let named = named(openers);
    for (kind, _) in &named {
        let mut had = Had::default();
        // Any file of that kind: whether one is text only its bytes say.
        let chosen = in_force(rules, May::all(all), kind, true).filter(|(r, _)| r.by == By::Person && r.kind != ANY);
        had.choice = chosen.map(|(_, with)| in_words(with));
        // What an update brought gives way to an install, also with a closer kind.
        let closer = rules.0.iter().filter(|r| {
            let within = kind.starts_with('.') && r.kind.ends_with(kind.as_str()) && r.kind != *kind;
            r.by == By::Update && within && !named.iter().any(|(k, _)| *k == r.kind)
        });
        let closer: Vec<&str> = closer.map(|r| r.kind.as_str()).collect();
        for offers in projects {
            let may = May::all(offers);
            match in_force(rules, may, kind, true) {
                // The system's app has them whether they are text or not.
                Some((rule, with)) if rule.kind != ANY || matches!(with, With::System) => {
                    Had::add(&mut had.named, &in_words(with))
                }
                Some((_, with)) => Had::add(&mut had.general, &in_words(with)),
                None => general(offers).into_iter().for_each(|o| Had::add(&mut had.general, &o.opener.title)),
            }
            let brought = closer.iter().filter_map(|kind| in_force(rules, may, kind, true));
            brought.filter(|(r, _)| r.by == By::Update).for_each(|(_, with)| Had::add(&mut had.named, &with.title()));
        }
        // Projects have no order.
        had.named.sort();
        had.general.sort();
        match groups.iter_mut().find(|(of, _)| *of == had) {
            Some((_, kinds)) => kinds.push(spelled(openers, kind)),
            None => groups.push((had, vec![spelled(openers, kind)])),
        }
    }
    groups.sort_by_key(|(had, _)| had.rank());
    let mut lines = Vec::new();
    for (had, mut kinds) in groups {
        kinds.sort_by_key(|kind| kind.chars().count());
        for some in in_lines(kinds) {
            let kinds = match some.as_slice() {
                [some @ .., last] if !some.is_empty() => format!("{} and {last}", some.join(", ")),
                one => one.concat(),
            };
            lines.push(format!("Opens {kinds} files{}", had.words()));
        }
    }
    lines
}

#[cfg(test)]
#[path = "rules_tests.rs"]
mod tests;
