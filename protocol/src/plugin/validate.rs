//! Every rule of the manifest beyond its shape, in one place: names and lengths, references between fields, reserved
//! names, and the `sdk` lower bound against the fields used. Run at link, install, update and enable. The first broken
//! rule is answered, naming its field.

use std::collections::BTreeSet;

use unicode_segmentation::UnicodeSegmentation;

use super::{
    ALOFT_COMMANDS, Access, ActionOnly, ActionPlace, ActionTargetKind, AgentDecl, Field, FieldType, LATER_COMMANDS,
    Manifest, PluginScope, ViewHost, since::since,
};

/// Where the manifest comes from, for the rules that depend on it.
#[derive(Debug, Clone, Copy, Default)]
pub struct ValidateOptions {
    /// From the plugins bundled with the daemon: only these may use an `agentloft.*` id.
    pub bundled: bool,
}

/// Why a manifest was refused: the field, and words a person can act on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestError {
    pub field: String,
    pub message: String,
}

impl std::fmt::Display for ManifestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.field, self.message)
    }
}

impl std::error::Error for ManifestError {}

fn err<T>(field: impl Into<String>, message: impl Into<String>) -> Result<T, ManifestError> {
    Err(ManifestError { field: inert(&field.into()), message: inert(&message.into()) })
}

/// The most of a manifest error's part shown, in characters.
const MAX_ERROR_CHARS: usize = 300;

/// Text from the manifest as an error may quote it (S21): its control and invisible characters dropped (an escape
/// sequence in a key would reach the terminal that prints the error), cut to [`MAX_ERROR_CHARS`].
fn inert(text: &str) -> String {
    let mut kept = text.chars().filter(|&c| !c.is_control() && !is_invisible(c));
    let mut out: String = kept.by_ref().take(MAX_ERROR_CHARS).collect();
    if kept.next().is_some() {
        out.push('…');
    }
    out
}

/// The words for a cc-cockpit manifest.
pub const API_1_WORDS: &str = "a cc-cockpit plugin: agentloft needs a rewrite";

/// The largest `plugin.json` read.
pub const MAX_MANIFEST_BYTES: usize = 256 * 1024;
/// The hosts a plugin may list in `capabilities.net`.
pub const MAX_NET: usize = 64;
/// The sign-in hosts a plugin may list in `capabilities.oauth`.
pub const MAX_OAUTH: usize = 16;

impl Manifest {
    /// Parses `plugin.json`: an API 1 manifest gets its own words before any shape is checked.
    pub fn parse(text: &str) -> Result<Manifest, ManifestError> {
        if text.len() > MAX_MANIFEST_BYTES {
            return err("plugin.json", "larger than 256 KiB");
        }
        let value: serde_json::Value = match serde_json::from_str(text) {
            Ok(v) => v,
            Err(e) => return err("plugin.json", format!("not JSON: {e}")),
        };
        if value.get("api").and_then(serde_json::Value::as_u64) == Some(1) {
            return err("api", API_1_WORDS);
        }
        serde_json::from_value(value).or_else(|e| err("plugin.json", e.to_string()))
    }

    /// The `sdk` range's lower bound, `(major, minor)`.
    pub fn sdk_floor(&self) -> Option<(u32, u32)> {
        let (major, minor) = self.sdk.strip_prefix('^')?.split_once('.')?;
        Some((number(major)?, number(minor)?))
    }

    /// Every rule beyond the shape.
    pub fn validate(&self, options: &ValidateOptions) -> Result<(), ManifestError> {
        if self.api != 2 {
            return if self.api == 1 { err("api", API_1_WORDS) } else { err("api", "must be 2") };
        }
        let id = &self.id.0;
        if !plugin_id(id) {
            return err("id", "reverse-DNS, lowercase letters, digits and dashes, at most 64 characters");
        }
        if (id == "agentloft" || id.starts_with("agentloft.")) && !options.bundled {
            return err("id", "agentloft.* is reserved for plugins bundled with agentloft");
        }
        text("name", &self.name, 40, true)?;
        if !semver(&self.version) {
            return err("version", "MAJOR.MINOR.PATCH, with an optional pre-release");
        }
        let Some(floor) = self.sdk_floor() else { return err("sdk", "^MAJOR.MINOR, as ^1.0") };
        if !package_path(&self.main) || !(self.main.ends_with(".ts") || self.main.ends_with(".js")) {
            return err("main", "a .ts or .js file inside the package");
        }
        if let Some(d) = &self.description {
            text("description", d, 200, false)?;
        }
        if let Some(a) = &self.author {
            text("author", a, 80, false)?;
        }
        if let Some(h) = &self.homepage
            && (!h.starts_with("https://") || h.len() > 200 || h.chars().any(char::is_control))
        {
            return err("homepage", "an https:// address");
        }
        self.counts()?;
        let mut used = Used { floor, paths: Vec::new() };
        if self.keep_running {
            if self.scope != PluginScope::App {
                return err("keepRunning", "only with \"scope\": \"app\": one backend, not one for each project");
            }
            used.note("keepRunning");
        }
        self.validate_setup(&mut used)?;
        let fields = self.validate_settings(&mut used)?;
        self.validate_capabilities(&fields, &mut used)?;
        self.validate_contributes(&mut used, options)?;
        used.check()
    }

    /// Every list's count cap: the daemon words a manifest for each installed plugin on every sync, so no list may be
    /// long enough to make that slow.
    fn counts(&self) -> Result<(), ManifestError> {
        let c = &self.capabilities;
        let k = &self.contributes;
        let services = k.services.as_ref();
        let lists: [(&str, usize, usize); 18] = [
            ("capabilities.net", c.net.len(), MAX_NET),
            ("capabilities.files", c.files.len(), 32),
            ("capabilities.files[].also", c.files.iter().map(|f| f.also.len()).max().unwrap_or(0), 64),
            ("capabilities.run", c.run.len(), 64),
            ("capabilities.protocol", c.protocol.len(), 32),
            ("capabilities.oauth", c.oauth.len(), MAX_OAUTH),
            ("contributes.views", k.views.len(), 32),
            ("contributes.actions", k.actions.len(), 64),
            ("contributes.commands", k.commands.len(), 64),
            ("contributes.skills", k.skills.len(), 32),
            ("contributes.settings.fields", k.settings.as_ref().map_or(0, |s| s.fields.len()), 100),
            ("contributes.services.provides", services.map_or(0, |s| s.provides.len()), 64),
            ("contributes.services.uses", services.map_or(0, |s| s.uses.len()), 64),
            ("contributes.services.collects", services.map_or(0, |s| s.collects.len()), 64),
            ("contributes.overlayTypes", k.overlay_types.len(), 32),
            ("contributes.openers", k.openers.len(), 16),
            (
                "contributes.openers[].files",
                k.openers.iter().map(|o| o.files.len()).max().unwrap_or(0),
                MAX_OPENER_FILES,
            ),
            ("setup.steps", self.setup.as_ref().map_or(0, |s| s.steps.len()), 16),
        ];
        for (field, n, max) in lists {
            if n > max {
                return err(field, format!("at most {max}"));
            }
        }
        Ok(())
    }

    fn validate_setup(&self, used: &mut Used) -> Result<(), ManifestError> {
        if self.guests.is_some() {
            used.note("guests");
        }
        let Some(setup) = &self.setup else { return Ok(()) };
        used.note("setup");
        let mut ids = BTreeSet::new();
        for (i, s) in setup.steps.iter().enumerate() {
            let f = format!("setup.steps[{i}]");
            if !name_like(&s.id, 40) || !ids.insert(&s.id) {
                return err(f, "an id of letters, digits, dots and dashes, unique");
            }
            text(&f, &s.title, 80, true)?;
            text(&f, &s.text, 400, true)?;
            text(&f, &s.button, 40, true)?;
        }
        Ok(())
    }

    /// The settings fields, checked, by key.
    fn validate_settings(&self, used: &mut Used) -> Result<Vec<&Field>, ManifestError> {
        let Some(settings) = &self.contributes.settings else { return Ok(Vec::new()) };
        used.note("contributes.settings");
        let mut keys = BTreeSet::new();
        for (i, f) in settings.fields.iter().enumerate() {
            let at = format!("contributes.settings.fields[{i}]");
            field(&at, f, true, used)?;
            if !keys.insert(&f.key) {
                return err(at, format!("the key {} is used twice", f.key));
            }
        }
        Ok(settings.fields.iter().collect())
    }

    fn validate_capabilities(&self, fields: &[&Field], used: &mut Used) -> Result<(), ManifestError> {
        let caps = &self.capabilities;
        let setting = |at: &str, entry: &str, kinds: &[FieldType]| -> Result<(), ManifestError> {
            let key = entry.strip_prefix("$setting:").unwrap_or_default();
            match fields.iter().find(|f| f.key == key) {
                Some(f) if kinds.contains(&f.kind) => Ok(()),
                _ => err(at, format!("{entry} names no setting of type {}", names(kinds))),
            }
        };
        if caps.net.len() > MAX_NET {
            return err("capabilities.net", format!("at most {MAX_NET} hosts"));
        }
        if caps.oauth.len() > MAX_OAUTH {
            return err("capabilities.oauth", format!("at most {MAX_OAUTH} hosts"));
        }
        let mut seen = BTreeSet::new();
        for (i, n) in caps.net.iter().enumerate() {
            let at = format!("capabilities.net[{i}]");
            if n == "public" {
                used.note("capabilities.net[]=public");
            } else if n.starts_with("$setting:") {
                setting(&at, n, &[FieldType::Host, FieldType::Server])?;
            } else if !host_port(n) {
                return err(at, "a host name with an optional port, \"public\" or \"$setting:<key>\"");
            }
            if !seen.insert(n) {
                return err(at, "listed twice");
            }
        }
        for (i, g) in caps.files.iter().enumerate() {
            let at = format!("capabilities.files[{i}]");
            match g.root.as_str() {
                "$project" | "$data" => {}
                r if r.starts_with("$setting:") => setting(&at, r, &[FieldType::Folder])?,
                _ => return err(at, "$project, $data or $setting:<key>"),
            }
            if !g.also.is_empty() {
                used.note("capabilities.files[].also");
                if g.access != Access::Write || g.root == "$data" {
                    return err(at, "also needs write access to $project or a folder setting");
                }
                for a in &g.also {
                    if !package_path(a.trim_end_matches('/')) {
                        return err(&at, format!("{a} is not a path under the folder"));
                    }
                }
            }
        }
        for (i, r) in caps.run.iter().enumerate() {
            let at = format!("capabilities.run[{i}]");
            if r.starts_with("$setting:") {
                setting(&at, r, &[FieldType::Program, FieldType::Argv])?;
            } else if !program(r) {
                return err(at, "a program's name or absolute path");
            }
        }
        let mut rights = BTreeSet::new();
        for (i, p) in caps.protocol.iter().enumerate() {
            let at = format!("capabilities.protocol[{i}]");
            if !rights.insert(*p) {
                return err(at, "listed twice");
            }
            used.note(&format!("capabilities.protocol[]={}", p.name()));
        }
        let mut signs_in = BTreeSet::new();
        for (i, h) in caps.oauth.iter().enumerate() {
            let at = format!("capabilities.oauth[{i}]");
            if !host_port(h) || h.contains(':') {
                return err(at, "a host name");
            }
            if !signs_in.insert(h) {
                return err(at, "listed twice");
            }
            if !seen.contains(h) {
                return err(at, format!("{h} must also be in capabilities.net"));
            }
            used.note("capabilities.oauth");
        }
        Ok(())
    }

    fn validate_contributes(&self, used: &mut Used, options: &ValidateOptions) -> Result<(), ManifestError> {
        let c = &self.contributes;
        let mut views = BTreeSet::new();
        for (i, v) in c.views.iter().enumerate() {
            let at = format!("contributes.views[{i}]");
            if !name_like(&v.id, 40) || !views.insert(v.id.as_str()) {
                return err(at, "an id of letters, digits, dots and dashes, unique");
            }
            if !package_path(&v.page) || !(v.page.ends_with(".html")) {
                return err(at, "page: an .html file inside the package");
            }
            text(&at, &v.title, 60, true)?;
            if v.hosts.is_empty() {
                return err(at, "hosts: at least one");
            }
            let mut hosts = BTreeSet::new();
            for h in &v.hosts {
                if !hosts.insert(*h) {
                    return err(&at, "a host listed twice");
                }
                used.note(&format!("contributes.views[].hosts[]={}", host_name(*h)));
            }
            if v.zone.is_some() && !hosts.contains(&ViewHost::Zone) {
                return err(at, "zone without the zone host");
            }
            if v.overlay_type.is_some() && !hosts.contains(&ViewHost::Overlay) {
                return err(at, "overlayType without the overlay host");
            }
            if v.notes {
                if hosts.iter().any(|h| !matches!(h, ViewHost::Tab | ViewHost::Overlay)) {
                    return err(at, "notes: only with the hosts tab and overlay");
                }
                used.note("contributes.views[].notes");
            }
            for k in &v.keys {
                if !chord(k) {
                    return err(&at, format!("{k} is not a chord as Ctrl+Shift+KeyD"));
                }
            }
        }
        self.validate_openers(used)?;
        let mut actions = BTreeSet::new();
        for (i, a) in c.actions.iter().enumerate() {
            let at = format!("contributes.actions[{i}]");
            if !name_like(&a.id, 40) || !actions.insert(a.id.as_str()) {
                return err(at, "an id of letters, digits, dots and dashes, unique");
            }
            text(&at, &a.label, 40, true)?;
            used.note(&format!("contributes.actions[].place={}", place_name(a.place)));
            match (a.place, &a.view) {
                (ActionPlace::ViewFrame, Some(v)) if views.contains(v.as_str()) => {}
                (ActionPlace::ViewFrame, _) => return err(at, "viewFrame names one of the plugin's views"),
                (_, Some(_)) => return err(at, "view only with viewFrame"),
                _ => {}
            }
            if a.overlay_type.is_some() && a.place != ActionPlace::OverlayToolbar {
                return err(at, "overlayType only with overlayToolbar");
            }
            if let Some(only) = a.only {
                used.note(&format!("contributes.actions[].only={}", only_name(only)));
                let terminal_place =
                    matches!(a.place, ActionPlace::TabMenu | ActionPlace::TerminalHover | ActionPlace::TabSwitch);
                if !terminal_place || !(a.targets.is_empty() || a.targets.contains(&ActionTargetKind::Terminal)) {
                    return err(at, "only on a place that shows on terminals, with terminal among its targets");
                }
            }
        }
        let mut commands = BTreeSet::new();
        for (i, cmd) in c.commands.iter().enumerate() {
            let at = format!("contributes.commands[{i}]");
            if !command_name(&cmd.name) {
                return err(at, "a name of lowercase letters, digits and dashes, at most 32");
            }
            let name = cmd.name.as_str();
            if ALOFT_COMMANDS.contains(&name) || (LATER_COMMANDS.contains(&name) && !options.bundled) {
                return err(at, format!("{} is a command of agentloft itself", cmd.name));
            }
            if !commands.insert(cmd.name.as_str()) {
                return err(at, "listed twice");
            }
            text(&at, &cmd.summary, 120, true)?;
        }
        let mut skill_names = BTreeSet::new();
        for (i, s) in c.skills.iter().enumerate() {
            if !package_path(&s.dir) {
                return err(format!("contributes.skills[{i}]"), "a folder inside the package");
            }
            // Each skill is installed under its folder's last name: two with one name would collide.
            let name = s.dir.rsplit('/').next().unwrap_or(&s.dir);
            if !skill_names.insert(name) {
                return err(format!("contributes.skills[{i}]"), format!("another skill's folder is also named {name}"));
            }
        }
        if let Some(agent) = &c.agent {
            self.validate_agent(agent, used)?;
        }
        if let Some(services) = &c.services {
            used.note("contributes.services");
            for (name, v) in &services.provides {
                if !service_name(name) || !minor_version(v) {
                    return err("contributes.services.provides", format!("{name}: a name and M.m"));
                }
            }
            for (name, v) in &services.uses {
                if !service_name(name) || !v.strip_prefix('^').is_some_and(minor_version) {
                    return err("contributes.services.uses", format!("{name}: a name and ^M.m"));
                }
            }
            for name in &services.collects {
                if !service_name(name) {
                    return err("contributes.services.collects", format!("{name}: a service name"));
                }
            }
        }
        for (i, t) in c.overlay_types.iter().enumerate() {
            let at = format!("contributes.overlayTypes[{i}]");
            if !name_like(&t.name, 40) {
                return err(at, "a type name of letters, digits, dots and dashes");
            }
            for (j, f) in t.schema.iter().enumerate() {
                field(&format!("{at}.schema[{j}]"), f, false, used)?;
            }
        }
        Ok(())
    }
}

/// The most kinds of file one opener names.
pub const MAX_OPENER_FILES: usize = 128;

impl Manifest {
    fn validate_openers(&self, used: &mut Used) -> Result<(), ManifestError> {
        let c = &self.contributes;
        let mut ids = BTreeSet::new();
        for (i, o) in c.openers.iter().enumerate() {
            let at = format!("contributes.openers[{i}]");
            used.note("contributes.openers");
            if !name_like(&o.id, 40) || !ids.insert(o.id.as_str()) {
                return err(at, "an id of letters, digits, dots and dashes, unique");
            }
            text(&at, &o.title, 40, true)?;
            if !c.views.iter().any(|v| v.id == o.view && v.hosts.contains(&ViewHost::File)) {
                return err(at, "view names one of the plugin's views with the host file");
            }
            if o.files.is_empty() {
                return err(at, "files: at least one");
            }
            let mut files = BTreeSet::new();
            for f in &o.files {
                if !file_kind(f) {
                    return err(&at, format!("{f}: an ending as .pdf, a file's whole name, or * for every text file"));
                }
                if !files.insert(f.to_lowercase()) {
                    return err(&at, format!("{f} is listed twice"));
                }
            }
        }
        Ok(())
    }
}

/// What an opener names: `*`, an ending from its dot on, or a file's whole name. Never a path or a pattern.
fn file_kind(f: &str) -> bool {
    f == "*"
        || (!f.is_empty()
            && f.chars().count() <= 64
            && !matches!(f, "." | "..")
            && f.trim() == f
            && !f.chars().any(|c| hidden(c) || matches!(c, '/' | '\\' | '*' | '?')))
}

/// The most one-character prefixes an adapter adds, and the most paths in each of its home's lists.
pub const MAX_AGENT_REFUSES: usize = 8;
pub const MAX_HOME_PATHS: usize = 8;

impl Manifest {
    fn validate_agent(&self, a: &AgentDecl, used: &mut Used) -> Result<(), ManifestError> {
        used.note("contributes.agent");
        let at = "contributes.agent";
        if self.scope != PluginScope::App {
            return err(at, "an agent adapter needs scope app: one backend serves every project");
        }
        if !agent_id(&a.id) {
            return err(
                format!("{at}.id"),
                "a lowercase letter, then lowercase letters, digits and dashes, at most 32",
            );
        }
        text(&format!("{at}.label"), &a.label, 40, true)?;
        if !mark(&a.mark) {
            return err(format!("{at}.mark"), "one visible character");
        }
        if a.refuses.len() > MAX_AGENT_REFUSES {
            return err(format!("{at}.refuses"), format!("at most {MAX_AGENT_REFUSES}"));
        }
        for r in &a.refuses {
            let mut chars = r.chars();
            let ok = match (chars.next(), chars.next()) {
                (Some(c), None) => !c.is_alphanumeric() && !c.is_whitespace() && !hidden(c),
                _ => false,
            };
            if !ok {
                return err(format!("{at}.refuses"), format!("{r:?}: one sign, not a letter, digit or space"));
            }
        }
        let Some(home) = &a.home else { return Ok(()) };
        used.note("contributes.agent.home");
        let at = "contributes.agent.home";
        if !env_name(&home.env) {
            return err(
                format!("{at}.env"),
                "a variable name of capitals, digits and _, not PATH, LD_*, DYLD_* or AGENTLOFT_*",
            );
        }
        let mut names = BTreeSet::new();
        for (list, paths) in [("link", &home.link), ("copy", &home.copy)] {
            if paths.len() > MAX_HOME_PATHS {
                return err(format!("{at}.{list}"), format!("at most {MAX_HOME_PATHS}"));
            }
            for p in paths {
                if !home_path(p) {
                    return err(format!("{at}.{list}"), format!("{p}: a path under your home, as ~/.tool/file"));
                }
                let name = p.rsplit('/').next().unwrap_or(p);
                if !names.insert(name) {
                    return err(at, format!("two paths are named {name}: each lands at the home's top by its name"));
                }
            }
        }
        if !home.allows.is_empty() {
            used.note("contributes.agent.home.allows");
            if home.allows.len() > 1 {
                return err(format!("{at}.allows"), "each command once");
            }
        }
        if let Some(skills) = &home.skills {
            used.note("contributes.agent.home.skills");
            if !package_path(skills) || skills.contains('/') {
                return err(format!("{at}.skills"), "one folder name");
            }
            if names.contains(skills.as_str()) {
                return err(format!("{at}.skills"), format!("{skills} is also a linked or copied name"));
            }
        }
        Ok(())
    }
}

/// An agent's id: `[a-z][a-z0-9-]{0,31}`.
fn agent_id(s: &str) -> bool {
    s.len() <= 32
        && s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// One grapheme a person can see: no control, not blank, not starting with an invisible character (a joiner inside
/// an emoji sequence is part of what is drawn).
fn mark(s: &str) -> bool {
    s.graphemes(true).count() == 1
        && !s.chars().any(char::is_control)
        && !s.trim().is_empty()
        && s.chars().next().is_some_and(|c| !is_invisible(c))
}

/// An environment variable an adapter's home may be named by; never one that changes what programs run or load.
fn env_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.starts_with(|c: char| c.is_ascii_uppercase() || c == '_')
        && s.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && s != "PATH"
        && !s.starts_with("LD_")
        && !s.starts_with("DYLD_")
        && !s.starts_with("AGENTLOFT_")
}

/// A path under the person's home: `~/`, then a relative path with no `..`, `.` or empty part.
fn home_path(p: &str) -> bool {
    p.len() <= 200 && p.strip_prefix("~/").is_some_and(package_path)
}

/// The fields used that have a "since" entry, checked against the `sdk` lower bound at the end.
struct Used {
    floor: (u32, u32),
    paths: Vec<String>,
}

impl Used {
    fn note(&mut self, path: &str) {
        self.paths.push(path.to_string());
    }

    fn check(&self) -> Result<(), ManifestError> {
        for p in &self.paths {
            if let Some((major, minor)) = since(p)
                && (major, minor) > self.floor
            {
                let shown = p.rsplit(['=', '.']).next().unwrap_or(p);
                return err(p.clone(), format!("`{shown}` needs `sdk: ^{major}.{minor}`"));
            }
        }
        Ok(())
    }
}

fn field(at: &str, f: &Field, top: bool, used: &mut Used) -> Result<(), ManifestError> {
    let t = f.kind;
    used.note(&format!("contributes.settings.fields[].type={}", type_name(t)));
    if !(f.key.len() <= 41
        && f.key.starts_with(|c: char| c.is_ascii_alphabetic())
        && f.key.chars().all(|c| c.is_ascii_alphanumeric()))
    {
        return err(at, "key: a letter, then letters and digits, at most 41");
    }
    text(at, &f.label, 80, true)?;
    if let Some(d) = &f.description {
        text(at, d, 400, false)?;
    }
    let only = |present: bool, types: &[FieldType], what: &str| -> Result<(), ManifestError> {
        if present && !types.contains(&t) { err(at, format!("{what} only on {}", names(types))) } else { Ok(()) }
    };
    only(f.max_length.is_some() || f.multiline.is_some(), &[FieldType::String], "maxLength and multiline")?;
    only(f.min.is_some() || f.max.is_some(), &[FieldType::Integer, FieldType::Number], "min and max")?;
    only(f.options.is_some(), &[FieldType::Choice], "options")?;
    only(f.access.is_some() || f.must_exist.is_some(), &[FieldType::Folder], "access and mustExist")?;
    only(f.max_items.is_some(), &[FieldType::Argv, FieldType::List], "maxItems")?;
    only(f.of.is_some(), &[FieldType::List], "of")?;
    if f.max_length.is_some_and(|n| n > 4096) {
        return err(at, "maxLength: at most 4096");
    }
    if f.max_items.is_some_and(|n| n > 100) {
        return err(at, "maxItems: at most 100");
    }
    match t {
        FieldType::Secret => {
            if !top {
                return err(at, "a secret only at the top level");
            }
            if f.default.is_some() {
                return err(at, "a secret has no default");
            }
        }
        FieldType::Choice => match &f.options {
            Some(o) if !o.is_empty() => {
                let ids: BTreeSet<&str> = o.iter().map(|o| o.id.as_str()).collect();
                if ids.len() != o.len() {
                    return err(at, "options: unique ids");
                }
            }
            _ => return err(at, "a choice needs options"),
        },
        FieldType::List => {
            if !top {
                return err(at, "a list only at the top level");
            }
            let Some(of) = &f.of else { return err(at, "a list needs of") };
            for (i, inner) in of.iter().enumerate() {
                if matches!(inner.kind, FieldType::Secret | FieldType::List | FieldType::Server) {
                    return err(format!("{at}.of[{i}]"), "no secret, server or list inside a list");
                }
                field(&format!("{at}.of[{i}]"), inner, false, used)?;
            }
        }
        FieldType::Folder if f.access.is_none() => return err(at, "a folder needs access: read or write"),
        _ => {}
    }
    if let Some(d) = &f.default
        && !default_fits(f, d)
    {
        return err(at, "the default does not fit the field's type");
    }
    Ok(())
}

fn default_fits(f: &Field, d: &serde_json::Value) -> bool {
    use serde_json::Value as V;
    match (f.kind, d) {
        (
            FieldType::String | FieldType::Host | FieldType::Server | FieldType::Folder | FieldType::Program,
            V::String(_),
        ) => true,
        (FieldType::Integer, V::Number(n)) => n.as_i64().is_some(),
        (FieldType::Number, V::Number(_)) => true,
        (FieldType::Boolean, V::Bool(_)) => true,
        (FieldType::Choice, V::String(s)) => f.options.iter().flatten().any(|o| &o.id == s),
        (FieldType::Argv, V::Array(a)) => a.iter().all(V::is_string),
        (FieldType::List, V::Array(_)) => true,
        _ => false,
    }
}

fn number(s: &str) -> Option<u32> {
    (!s.is_empty() && s.len() <= 6 && s.bytes().all(|b| b.is_ascii_digit()) && (s == "0" || !s.starts_with('0')))
        .then(|| s.parse().ok())
        .flatten()
}

fn minor_version(s: &str) -> bool {
    s.split_once('.').is_some_and(|(a, b)| number(a).is_some() && number(b).is_some())
}

fn semver(s: &str) -> bool {
    let (core, pre) = match s.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (s, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| number(p).is_some())
        && pre.is_none_or(|p| {
            !p.is_empty() && p.split('.').all(|x| !x.is_empty() && x.bytes().all(|b| b.is_ascii_alphanumeric()))
        })
}

fn plugin_id(id: &str) -> bool {
    let label = |l: &str| !l.is_empty() && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    id.len() <= 64 && id.split('.').count() >= 2 && id.split('.').all(label)
}

fn name_like(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_' || b == b'/')
}

/// A service's name: no '.' and no '/', so it never reads as a plugin id or as a type `<owner>/<name>` (S19).
fn service_name(s: &str) -> bool {
    name_like(s, 60) && !s.contains(['.', '/'])
}

fn command_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 32
        && s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Text shown to a person: no control or invisible characters, within its length.
fn text(at: &str, s: &str, max: usize, required: bool) -> Result<(), ManifestError> {
    if required && s.trim().is_empty() {
        return err(at, "must not be empty");
    }
    if s.chars().count() > max || s.chars().any(hidden) {
        return err(at, format!("plain text of at most {max} characters"));
    }
    Ok(())
}

/// A character a person cannot see where it is: a control, or an invisible format character (S20).
fn hidden(c: char) -> bool {
    c.is_control() || is_invisible(c)
}

/// The invisible format characters: the bidirectional controls that reorder what is drawn, the zero-width spaces and
/// joiners, the fillers and the tag characters, and the line and paragraph separators. Shown text holds none.
pub fn is_invisible(c: char) -> bool {
    matches!(c,
        '\u{00AD}'
        | '\u{034F}'
        | '\u{0600}'..='\u{0605}'
        | '\u{061C}'
        | '\u{06DD}'
        | '\u{070F}'
        | '\u{08E2}'
        | '\u{115F}'..='\u{1160}'
        | '\u{17B4}'..='\u{17B5}'
        | '\u{180B}'..='\u{180F}'
        | '\u{200B}'..='\u{200F}'
        | '\u{2028}'..='\u{202E}'
        | '\u{2060}'..='\u{206F}'
        | '\u{3164}'
        | '\u{FEFF}'
        | '\u{FFA0}'
        | '\u{FFF9}'..='\u{FFFB}'
        | '\u{110BD}'
        | '\u{110CD}'
        | '\u{13430}'..='\u{1343F}'
        | '\u{1BCA0}'..='\u{1BCA3}'
        | '\u{1D173}'..='\u{1D17A}'
        | '\u{E0000}'..='\u{E0FFF}'
    )
}

/// Whether `s` is a plain semver (`M.m.p`, an optional pre-release of letters, digits and dots).
pub fn is_semver(s: &str) -> bool {
    semver(s)
}

/// A relative path inside the package: no `..`, no absolute path, no backslash, no NUL, nothing hidden.
fn package_path(p: &str) -> bool {
    !p.is_empty()
        && !p.starts_with('/')
        && !p.contains('\\')
        && !p.chars().any(hidden)
        && p.split('/').all(|c| !c.is_empty() && c != "." && c != "..")
}

fn program(p: &str) -> bool {
    if let Some(rest) = p.strip_prefix('/') {
        !rest.is_empty() && package_path(rest)
    } else {
        !p.is_empty() && p.len() <= 64 && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
    }
}

/// A DNS name with an optional port: letters, digits and dashes in dot-separated labels.
fn host_port(h: &str) -> bool {
    let (name, port) = match h.rsplit_once(':') {
        Some((n, p)) => (n, Some(p)),
        None => (h, None),
    };
    let label = |l: &str| {
        !l.is_empty()
            && l.len() <= 63
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    name.len() <= 253
        && name.split('.').count() >= 2
        && name.split('.').all(label)
        && !name.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && port.is_none_or(|p| p.parse::<u16>().is_ok_and(|n| n > 0))
}

/// A chord as `keymap.ts` writes it: modifiers in the order Ctrl, Alt, Shift, Meta, each at most once, then a key code.
fn chord(k: &str) -> bool {
    let parts: Vec<&str> = k.split('+').collect();
    let Some((code, mods)) = parts.split_last() else { return false };
    let order = ["Ctrl", "Alt", "Shift", "Meta"];
    let mut last = None;
    for m in mods {
        let Some(i) = order.iter().position(|o| o == m) else { return false };
        if last.is_some_and(|l| l >= i) {
            return false;
        }
        last = Some(i);
    }
    !code.is_empty() && code.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn host_name(h: ViewHost) -> &'static str {
    match h {
        ViewHost::Zone => "zone",
        ViewHost::Slot => "slot",
        ViewHost::Tab => "tab",
        ViewHost::Overlay => "overlay",
        ViewHost::Settings => "settings",
        ViewHost::File => "file",
    }
}

fn only_name(o: ActionOnly) -> &'static str {
    match o {
        ActionOnly::AgentReplies => "agentReplies",
    }
}

fn place_name(p: ActionPlace) -> &'static str {
    match p {
        ActionPlace::TabMenu => "tabMenu",
        ActionPlace::TerminalHover => "terminalHover",
        ActionPlace::ViewFrame => "viewFrame",
        ActionPlace::OverlayToolbar => "overlayToolbar",
        ActionPlace::Palette => "palette",
        ActionPlace::TabSwitch => "tabSwitch",
    }
}

fn type_name(t: FieldType) -> &'static str {
    match t {
        FieldType::String => "string",
        FieldType::Integer => "integer",
        FieldType::Number => "number",
        FieldType::Boolean => "boolean",
        FieldType::Choice => "choice",
        FieldType::Secret => "secret",
        FieldType::Folder => "folder",
        FieldType::Program => "program",
        FieldType::Argv => "argv",
        FieldType::Host => "host",
        FieldType::Server => "server",
        FieldType::List => "list",
    }
}

fn names(types: &[FieldType]) -> String {
    types.iter().map(|t| type_name(*t)).collect::<Vec<_>>().join(" or ")
}

#[cfg(test)]
mod tests;
