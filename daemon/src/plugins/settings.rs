//! A plugin's settings (`contributes.settings`): values per field, for every project (`app`) or, on a `perProject`
//! field, for one project, which then overrides the app's. Kept in the store's `plugin_settings` and held in memory
//! (they are small and the fence reads the granted roots on every file call). A secret field's value is never here:
//! it lives in the secret store.
//!
//! **Grants from settings** (ADR 0027): a `folder`, `program`, `argv` or `host` field's value grants something only
//! when the owner saves it with `plugin.settings.grant`; the grant is stored beside the value in
//! `plugin_setting_grants`, and a changed value replaces it (re-asked: the old grant does not carry over). What the
//! plugin may use is what the store holds, never what a manifest or a value says.

use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path};
use std::sync::{Arc, Mutex};

use agentloft_protocol::{Access, Field, FieldType};
use rusqlite::params;
use serde_json::{Map, Value};
use tokio::sync::broadcast;

use super::storage::Scope;
use crate::store::Store;

/// A `string` field's longest value, in characters, when it names none.
pub const MAX_STRING: usize = 4096;
/// A `secret` field's longest value, in bytes.
pub const MAX_SECRET: usize = 64 * 1024;
/// An `argv` or `list` field's most items, when it names none.
pub const MAX_ITEMS: usize = 100;
/// The largest integer a JSON number carries exactly.
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum GrantKind {
    FolderRead,
    FolderWrite,
    Program,
    Host,
    /// One server, by its origin (`http://10.0.0.5:8080`), also on the person's own network.
    Server,
}

impl GrantKind {
    pub fn as_str(self) -> &'static str {
        match self {
            GrantKind::FolderRead => "folderRead",
            GrantKind::FolderWrite => "folderWrite",
            GrantKind::Program => "program",
            GrantKind::Host => "host",
            GrantKind::Server => "server",
        }
    }

    fn parse(s: &str) -> Option<GrantKind> {
        Some(match s {
            "folderRead" => GrantKind::FolderRead,
            "folderWrite" => GrantKind::FolderWrite,
            "program" => GrantKind::Program,
            "host" => GrantKind::Host,
            "server" => GrantKind::Server,
            _ => return None,
        })
    }
}

/// What a saved value grants: a folder (a real path), a program (a name or an absolute path) or a host.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Grant {
    pub kind: GrantKind,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SettingError {
    /// The manifest has no such field.
    NoField,
    /// A project value for a field that is the same in every project.
    NotPerProject,
    /// A field that grants, set without `plugin.settings.grant`; or the other way round.
    Granting,
    NotGranting,
    /// A secret field goes to the secret store.
    Secret,
    /// The value does not fit the field: why, in words.
    BadValue(String),
    Store(String),
}

impl std::fmt::Display for SettingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SettingError::NoField => write!(f, "the plugin has no such setting"),
            SettingError::NotPerProject => write!(f, "this setting is the same in every project"),
            SettingError::Granting => write!(f, "this setting grants access: save it with plugin.settings.grant"),
            SettingError::NotGranting => write!(f, "this setting grants nothing: save it with plugin.settings.set"),
            SettingError::Secret => write!(f, "a secret setting is kept in the secret store"),
            SettingError::BadValue(why) => write!(f, "{why}"),
            SettingError::Store(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for SettingError {}

impl From<crate::store::StoreError> for SettingError {
    fn from(e: crate::store::StoreError) -> Self {
        SettingError::Store(e.to_string())
    }
}

fn bad<T>(why: impl Into<String>) -> Result<T, SettingError> {
    Err(SettingError::BadValue(why.into()))
}

/// The field named `key`.
pub fn field<'a>(fields: &'a [Field], key: &str) -> Result<&'a Field, SettingError> {
    fields.iter().find(|f| f.key == key).ok_or(SettingError::NoField)
}

/// Checks `value` against `field` and answers it as stored (a folder as its real path when it exists, `~/` expanded
/// to the daemon's home first). `null` is never a value: it clears, and the caller handles it.
pub fn check(field: &Field, value: &Value) -> Result<Value, SettingError> {
    check_in(field, value, super::home::home().as_deref())
}

fn check_in(field: &Field, value: &Value, home: Option<&Path>) -> Result<Value, SettingError> {
    let label = &field.label;
    match field.kind {
        FieldType::String => {
            let Some(s) = value.as_str() else { return bad(format!("{label} takes text")) };
            let max = field.max_length.map_or(MAX_STRING, |m| (m as usize).min(MAX_STRING));
            if s.chars().count() > max {
                return bad(format!("{label} takes at most {max} characters"));
            }
            let multiline = field.multiline.unwrap_or(false);
            if s.chars().any(|c| c.is_control() && !(c == '\t' || multiline && c == '\n')) {
                return bad(format!("{label} takes no control characters"));
            }
            Ok(value.clone())
        }
        FieldType::Integer | FieldType::Number => {
            let Some(n) = value.as_f64().filter(|n| n.is_finite()) else {
                return bad(format!("{label} takes a number"));
            };
            if field.kind == FieldType::Integer && (n.fract() != 0.0 || n.abs() > MAX_SAFE) {
                return bad(format!("{label} takes a whole number"));
            }
            if field.min.is_some_and(|m| n < m) || field.max.is_some_and(|m| n > m) {
                return bad(format!("{label} is out of range"));
            }
            Ok(value.clone())
        }
        FieldType::Boolean => match value {
            Value::Bool(_) => Ok(value.clone()),
            _ => bad(format!("{label} is on or off")),
        },
        FieldType::Choice => {
            let ok = value.as_str().is_some_and(|s| field.options.iter().flatten().any(|o| o.id == s));
            if ok { Ok(value.clone()) } else { bad(format!("{label} takes one of its choices")) }
        }
        FieldType::Secret => match value.as_str() {
            Some(s) if !s.is_empty() && s.len() <= MAX_SECRET => Ok(value.clone()),
            _ => bad(format!("{label} takes text of at most 64 KiB")),
        },
        FieldType::Folder => {
            let Some(s) = value.as_str() else { return bad(format!("{label} takes a folder")) };
            folder(s, field.must_exist.unwrap_or(false), home)
                .map(Value::String)
                .or_else(|why| bad(format!("{label}: {why}")))
        }
        FieldType::Program => {
            let Some(s) = value.as_str().filter(|s| program_ok(s)) else {
                return bad(format!("{label} takes a program's name or absolute path"));
            };
            Ok(Value::String(s.to_string()))
        }
        FieldType::Argv => {
            let Some(items) = value.as_array() else { return bad(format!("{label} takes a command line")) };
            let max = field.max_items.map_or(MAX_ITEMS, |m| (m as usize).min(MAX_ITEMS));
            if items.is_empty() || items.len() > max {
                return bad(format!("{label} takes a program and at most {} arguments", max - 1));
            }
            if !items[0].as_str().is_some_and(program_ok) {
                return bad(format!("{label} starts with a program's name or absolute path"));
            }
            let args_ok = items
                .iter()
                .all(|a| a.as_str().is_some_and(|s| s.chars().count() <= MAX_STRING && !s.chars().any(|c| c == '\0')));
            if !args_ok {
                return bad(format!("{label} takes text arguments"));
            }
            Ok(value.clone())
        }
        FieldType::Host => {
            let Some(s) = value.as_str().filter(|s| host_ok(s)) else {
                return bad(format!("{label} takes a host name, with a port if needed"));
            };
            Ok(Value::String(s.to_ascii_lowercase()))
        }
        FieldType::Server => match value.as_str().map(super::server::address) {
            Some(Ok(a)) => Ok(Value::String(a.shown())),
            Some(Err(why)) => bad(format!("{label}: {why}")),
            None => bad(format!("{label} takes an address")),
        },
        FieldType::List => {
            let Some(items) = value.as_array() else { return bad(format!("{label} takes a list")) };
            let max = field.max_items.map_or(MAX_ITEMS, |m| (m as usize).min(MAX_ITEMS));
            if items.len() > max {
                return bad(format!("{label} takes at most {max} items"));
            }
            let of = field.of.as_deref().unwrap_or(&[]);
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let Some(obj) = item.as_object() else { return bad(format!("{label} takes records")) };
                let mut checked = Map::new();
                for (k, v) in obj {
                    let f = of.iter().find(|f| &f.key == k).ok_or_else(|| {
                        SettingError::BadValue(format!("{label} has no field {}", crate::label::clean(k)))
                    })?;
                    if !v.is_null() {
                        checked.insert(k.clone(), check_in(f, v, home)?);
                    }
                }
                out.push(Value::Object(checked));
            }
            Ok(Value::Array(out))
        }
    }
}

/// An absolute folder, or one under `~/` (`~` is the daemon's home, expanded here as "Open a project" does, so the
/// fence sees the full path), without `.` or `..`; its real path when it exists; refused when it must and does not.
fn folder(s: &str, must_exist: bool, home: Option<&Path>) -> Result<String, &'static str> {
    if s.chars().any(char::is_control) {
        return Err("a folder is a full path, or ~/…");
    }
    let s = super::home::expand(s, home)?;
    let s = s.as_str();
    let path = Path::new(s);
    if path.components().any(|c| matches!(c, Component::CurDir | Component::ParentDir)) {
        return Err("a folder's path has no . or ..");
    }
    match path.canonicalize() {
        Ok(real) if real.is_dir() => real.to_str().map(str::to_string).ok_or("the folder's path is not text"),
        Ok(_) => Err("not a folder"),
        Err(_) if must_exist => Err("the folder does not exist"),
        Err(_) => Ok(s.trim_end_matches('/').to_string()),
    }
}

/// A program's bare name (looked up on the fixed PATH), or an absolute path without `.` or `..`.
pub fn program_ok(s: &str) -> bool {
    if s.starts_with('/') {
        let path = Path::new(s);
        return s.len() <= 1024
            && !s.chars().any(char::is_control)
            && path.components().all(|c| !matches!(c, Component::CurDir | Component::ParentDir))
            && !s.ends_with('/');
    }
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && s.len() <= 128
        && chars.all(|c| c.is_ascii_alphanumeric() || "._+-".contains(c))
}

/// `host` or `host:port`: a DNS name or an IPv4 address, no scheme, path or user.
pub fn host_ok(s: &str) -> bool {
    let (host, port) = match s.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (s, None),
    };
    if let Some(p) = port
        && !p.parse::<u16>().is_ok_and(|p| p > 0)
    {
        return false;
    }
    !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        })
}

/// What saving `value` (already checked) in `field` grants. Empty for a field that grants nothing.
pub fn grants_of(field: &Field, value: &Value) -> Vec<Grant> {
    let mut out = Vec::new();
    let mut push = |kind, value: &str| out.push(Grant { kind, value: value.to_string() });
    match field.kind {
        FieldType::Folder => {
            let kind = if field.access == Some(Access::Write) { GrantKind::FolderWrite } else { GrantKind::FolderRead };
            if let Some(s) = value.as_str() {
                push(kind, s);
            }
        }
        FieldType::Program => {
            if let Some(s) = value.as_str() {
                push(GrantKind::Program, s);
            }
        }
        FieldType::Argv => {
            if let Some(s) = value.get(0).and_then(Value::as_str) {
                push(GrantKind::Program, s);
            }
        }
        FieldType::Host => {
            if let Some(s) = value.as_str() {
                push(GrantKind::Host, s);
            }
        }
        FieldType::Server => {
            if let Some(a) = value.as_str().and_then(|s| super::server::address(s).ok()) {
                push(GrantKind::Server, &a.origin());
            }
        }
        FieldType::List => {
            for item in value.as_array().into_iter().flatten() {
                for f in field.of.iter().flatten() {
                    if let Some(v) = item.get(&f.key) {
                        out.extend(grants_of(f, v));
                    }
                }
            }
        }
        _ => {}
    }
    out.sort();
    out.dedup();
    out
}

/// Whether saving a field may grant something (then only `plugin.settings.grant` saves it).
pub fn grants(field: &Field) -> bool {
    field.kind.grants() || field.kind == FieldType::List && field.of.iter().flatten().any(grants)
}

#[derive(Debug, Default, Clone)]
struct Loaded {
    values: BTreeMap<(Scope, String), Value>,
    grants: BTreeMap<(Scope, String), Vec<Grant>>,
}

/// A change: the plugin and the scope whose settings changed (watchers read the values again).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    pub plugin: String,
    pub scope: Scope,
    pub key: String,
    /// Its grants changed (a `host` grant restarts the plugin's backend).
    pub granted: bool,
}

pub struct Settings {
    store: Arc<Store>,
    loaded: Mutex<HashMap<String, Arc<Loaded>>>,
    /// Held from a plugin's copy read to its write and swap (a save, a load from the store, a forget), so no save
    /// swaps in a copy taken before another wrote.
    saves: Mutex<()>,
    changes: broadcast::Sender<Change>,
}

impl Settings {
    pub fn new(store: Arc<Store>) -> Settings {
        Settings {
            store,
            loaded: Mutex::new(HashMap::new()),
            saves: Mutex::new(()),
            changes: broadcast::channel(256).0,
        }
    }

    pub fn changes(&self) -> broadcast::Receiver<Change> {
        self.changes.subscribe()
    }

    /// A secret field was saved or cleared. It is not kept here, and its value is not in the change.
    pub fn secret_changed(&self, plugin: &str, project: Option<&str>, key: &str) {
        let scope = project.map_or(Scope::App, |p| Scope::Project(p.to_string()));
        let _ = self.changes.send(Change { plugin: plugin.to_string(), scope, key: key.to_string(), granted: false });
    }

    fn load(&self, plugin: &str) -> Result<Arc<Loaded>, SettingError> {
        if let Some(l) = self.loaded.lock().expect("settings lock").get(plugin) {
            return Ok(l.clone());
        }
        let _save = self.saves.lock().expect("settings saves");
        self.load_held(plugin)
    }

    /// [`Self::load`] with the save lock held.
    fn load_held(&self, plugin: &str) -> Result<Arc<Loaded>, SettingError> {
        if let Some(l) = self.loaded.lock().expect("settings lock").get(plugin) {
            return Ok(l.clone());
        }
        let (values, grants) = self.store.write(|tx| {
            // A gone project's values and grants go with it (a scope is not a reference).
            for table in ["plugin_settings", "plugin_setting_grants"] {
                tx.execute(
                    &format!(
                        "DELETE FROM {table} WHERE plugin = ?1 AND scope <> 'app'
                         AND scope NOT IN (SELECT id FROM projects)"
                    ),
                    [plugin],
                )?;
            }
            let mut stmt = tx.prepare("SELECT scope, key, value_json FROM plugin_settings WHERE plugin = ?1")?;
            let values: Vec<(String, String, String)> =
                stmt.query_map([plugin], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<_, _>>()?;
            let mut stmt = tx.prepare("SELECT scope, key, kind, value FROM plugin_setting_grants WHERE plugin = ?1")?;
            let grants: Vec<(String, String, String, String)> = stmt
                .query_map([plugin], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<Result<_, _>>()?;
            Ok((values, grants))
        })?;
        let mut loaded = Loaded::default();
        for (scope, key, json) in values {
            // An unreadable row is no value (fail closed: the default applies).
            if let Ok(v) = serde_json::from_str(&json) {
                loaded.values.insert((scope_of(scope), key), v);
            }
        }
        for (scope, key, kind, value) in grants {
            if let Some(kind) = GrantKind::parse(&kind) {
                loaded.grants.entry((scope_of(scope), key)).or_default().push(Grant { kind, value });
            }
        }
        let loaded = Arc::new(loaded);
        self.loaded.lock().expect("settings lock").insert(plugin.to_string(), loaded.clone());
        Ok(loaded)
    }

    /// The values a plugin sees in `project` (or the app's, with `None`): each field's project value on a
    /// `perProject` field, else its app value, else its default. Secret fields are never here.
    pub fn values(
        &self,
        plugin: &str,
        fields: &[Field],
        project: Option<&str>,
    ) -> Result<Map<String, Value>, SettingError> {
        let loaded = self.load(plugin)?;
        let mut out = Map::new();
        for f in fields.iter().filter(|f| f.kind != FieldType::Secret) {
            let own = project
                .filter(|_| f.per_project)
                .and_then(|p| loaded.values.get(&(Scope::Project(p.to_string()), f.key.clone())));
            let value = own.or_else(|| loaded.values.get(&(Scope::App, f.key.clone()))).or(f.default.as_ref());
            if let Some(v) = value {
                out.insert(f.key.clone(), v.clone());
            }
        }
        Ok(out)
    }

    fn scope_for(field: &Field, project: Option<&str>) -> Result<Scope, SettingError> {
        match project {
            None => Ok(Scope::App),
            Some(_) if !field.per_project => Err(SettingError::NotPerProject),
            Some(p) => Ok(Scope::Project(p.to_string())),
        }
    }

    /// Sets (or with `None`, clears) a field that grants nothing.
    pub fn set(
        &self,
        plugin: &str,
        fields: &[Field],
        project: Option<&str>,
        key: &str,
        value: Option<&Value>,
    ) -> Result<(), SettingError> {
        let field = field(fields, key)?;
        if field.kind == FieldType::Secret {
            return Err(SettingError::Secret);
        }
        if grants(field) {
            return Err(SettingError::Granting);
        }
        let scope = Self::scope_for(field, project)?;
        let value = value.map(|v| check(field, v)).transpose()?;
        // What an earlier version of the plugin had granted here goes with the value it was granted for: a later version
        // that makes the field a granting one again finds nothing.
        let held = self.load(plugin)?.grants.contains_key(&(scope.clone(), key.to_string()));
        self.save(plugin, scope, key, value, held.then(Vec::new))
    }

    /// What saving `value` in a granting field would grant, checked, saving nothing (the words come from this).
    pub fn preview(
        &self,
        fields: &[Field],
        project: Option<&str>,
        key: &str,
        value: &Value,
    ) -> Result<(Value, Vec<Grant>), SettingError> {
        let field = field(fields, key)?;
        if !grants(field) {
            return Err(SettingError::NotGranting);
        }
        Self::scope_for(field, project)?;
        let value = check(field, value)?;
        let grants = grants_of(field, &value);
        Ok((value, grants))
    }

    /// Saves a granting field: the value and what it grants, replacing what the field granted before. Only the
    /// owner's approved `plugin.settings.grant` calls this. `None` clears the value and its grants.
    pub fn grant(
        &self,
        plugin: &str,
        fields: &[Field],
        project: Option<&str>,
        key: &str,
        value: Option<&Value>,
    ) -> Result<Vec<Grant>, SettingError> {
        let field = field(fields, key)?;
        if !grants(field) {
            return Err(SettingError::NotGranting);
        }
        let scope = Self::scope_for(field, project)?;
        let value = value.map(|v| check(field, v)).transpose()?;
        let granted = value.as_ref().map(|v| grants_of(field, v)).unwrap_or_default();
        self.save(plugin, scope, key, value, Some(granted.clone()))?;
        Ok(granted)
    }

    fn save(
        &self,
        plugin: &str,
        scope: Scope,
        key: &str,
        value: Option<Value>,
        grants: Option<Vec<Grant>>,
    ) -> Result<(), SettingError> {
        let _save = self.saves.lock().expect("settings saves");
        let loaded = self.load_held(plugin)?;
        let json = value.as_ref().map(Value::to_string);
        self.store.write(|tx| {
            match &json {
                Some(j) => tx.execute(
                    "INSERT INTO plugin_settings (plugin, scope, key, value_json) VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT (plugin, scope, key) DO UPDATE SET value_json = ?4",
                    params![plugin, scope.as_str(), key, j],
                )?,
                None => tx.execute(
                    "DELETE FROM plugin_settings WHERE plugin = ?1 AND scope = ?2 AND key = ?3",
                    params![plugin, scope.as_str(), key],
                )?,
            };
            if let Some(grants) = &grants {
                tx.execute(
                    "DELETE FROM plugin_setting_grants WHERE plugin = ?1 AND scope = ?2 AND key = ?3",
                    params![plugin, scope.as_str(), key],
                )?;
                for g in grants {
                    tx.execute(
                        "INSERT INTO plugin_setting_grants (plugin, scope, key, kind, value) VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![plugin, scope.as_str(), key, g.kind.as_str(), g.value],
                    )?;
                }
            }
            Ok(())
        })?;
        let mut next = (*loaded).clone();
        let at = (scope.clone(), key.to_string());
        match value {
            Some(v) => next.values.insert(at.clone(), v),
            None => next.values.remove(&at),
        };
        let granted = grants.is_some();
        if let Some(g) = grants {
            if g.is_empty() {
                next.grants.remove(&at);
            } else {
                next.grants.insert(at, g);
            }
        }
        self.loaded.lock().expect("settings lock").insert(plugin.to_string(), Arc::new(next));
        let _ = self.changes.send(Change { plugin: plugin.to_string(), scope, key: key.to_string(), granted });
        Ok(())
    }

    /// The grants a plugin holds in `project` (the project's own on a key, else the app's), with their keys.
    pub fn granted(&self, plugin: &str, project: Option<&str>) -> Result<Vec<(String, Grant)>, SettingError> {
        let loaded = self.load(plugin)?;
        let mut by_key: BTreeMap<&str, &Vec<Grant>> = BTreeMap::new();
        for ((scope, key), g) in &loaded.grants {
            if *scope == Scope::App {
                by_key.entry(key).or_insert(g);
            }
        }
        if let Some(p) = project {
            for ((scope, key), g) in &loaded.grants {
                if matches!(scope, Scope::Project(q) if q == p) {
                    by_key.insert(key, g);
                }
            }
        }
        Ok(by_key.into_iter().flat_map(|(k, gs)| gs.iter().map(move |g| (k.to_string(), g.clone()))).collect())
    }

    /// The value saved for `key`: the project's own on a `perProject` field, else the one for every project. Never
    /// a default.
    pub fn saved(&self, plugin: &str, field: &Field, project: Option<&str>) -> Result<Option<Value>, SettingError> {
        let loaded = self.load(plugin)?;
        let own = project
            .filter(|_| field.per_project)
            .and_then(|p| loaded.values.get(&(Scope::Project(p.to_string()), field.key.clone())));
        Ok(own.or_else(|| loaded.values.get(&(Scope::App, field.key.clone()))).cloned())
    }

    /// The value saved for `key` and what it was granted, both from the same place at the same moment.
    pub fn saved_and_granted(
        &self,
        plugin: &str,
        field: &Field,
        project: Option<&str>,
    ) -> Result<Option<(Value, Vec<Grant>)>, SettingError> {
        let loaded = self.load(plugin)?;
        let own = project.filter(|_| field.per_project).map(|p| (Scope::Project(p.to_string()), field.key.clone()));
        let at = own.into_iter().chain([(Scope::App, field.key.clone())]).find(|at| loaded.values.contains_key(at));
        Ok(at.map(|at| (loaded.values[&at].clone(), loaded.grants.get(&at).cloned().unwrap_or_default())))
    }

    /// Every saved grant of a plugin, with its scope and key (for `PluginInfo.grants`).
    pub fn all_granted(&self, plugin: &str) -> Result<Vec<(Scope, String, Grant)>, SettingError> {
        let loaded = self.load(plugin)?;
        Ok(loaded
            .grants
            .iter()
            .flat_map(|((s, k), gs)| gs.iter().map(move |g| (s.clone(), k.clone(), g.clone())))
            .collect())
    }

    /// Forgets a plugin's settings and grants (uninstall).
    /// Drops what is cached of `plugin`'s settings, after its rows went in another write (the uninstall's own
    /// transaction deletes them with the plugin's row).
    pub fn forget_loaded(&self, plugin: &str) {
        let _save = self.saves.lock().expect("settings saves");
        self.loaded.lock().expect("settings lock").remove(plugin);
    }

    pub fn forget(&self, plugin: &str) -> Result<(), SettingError> {
        let _save = self.saves.lock().expect("settings saves");
        self.store.write(|tx| {
            tx.execute("DELETE FROM plugin_settings WHERE plugin = ?1", [plugin])?;
            tx.execute("DELETE FROM plugin_setting_grants WHERE plugin = ?1", [plugin])
        })?;
        self.loaded.lock().expect("settings lock").remove(plugin);
        Ok(())
    }
}

fn scope_of(s: String) -> Scope {
    if s == "app" { Scope::App } else { Scope::Project(s) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fields() -> Vec<Field> {
        serde_json::from_value(json!([
            { "key": "name", "type": "string", "label": "Name", "default": "x", "perProject": true, "maxLength": 5 },
            { "key": "count", "type": "integer", "label": "Count", "min": 1, "max": 10 },
            { "key": "token", "type": "secret", "label": "Token" },
            { "key": "mode", "type": "choice", "label": "Mode", "options": [{ "id": "a", "label": "A" }] },
            { "key": "exports", "type": "folder", "label": "Exports", "access": "write", "perProject": true },
            { "key": "server", "type": "host", "label": "Server" },
            { "key": "lsp", "type": "argv", "label": "LSP" },
            { "key": "repos", "type": "list", "label": "Repos",
              "of": [{ "key": "dir", "type": "folder", "label": "Dir", "access": "read" },
                     { "key": "title", "type": "string", "label": "Title" }] },
        ]))
        .unwrap()
    }

    fn store() -> Arc<Store> {
        let store = Arc::new(Store::memory().unwrap());
        store
            .write(|tx| {
                tx.execute(
                    "INSERT INTO projects (id, name, folder, color, open, position, created_at)
                     VALUES ('p1', 'P1', '/tmp/p1', 'blue', 1, 0, 0)",
                    [],
                )?;
                tx.execute(
                    "INSERT INTO plugins (id, version, source_json, first_source, manifest_json, manifest_hash,
                         grants_json, state) VALUES ('a.b', '1.0.0', '{}', '{}', '{}', 'h', '{}', 'ok')",
                    [],
                )
            })
            .unwrap();
        store
    }

    #[test]
    fn a_project_value_overrides_the_app_value() {
        let s = Settings::new(store());
        let f = fields();
        assert_eq!(s.values("a.b", &f, Some("p1")).unwrap()["name"], "x", "the default");
        s.set("a.b", &f, None, "name", Some(&json!("app"))).unwrap();
        s.set("a.b", &f, Some("p1"), "name", Some(&json!("mine"))).unwrap();
        assert_eq!(s.values("a.b", &f, Some("p1")).unwrap()["name"], "mine");
        assert_eq!(s.values("a.b", &f, Some("p2")).unwrap()["name"], "app");
        assert_eq!(s.values("a.b", &f, None).unwrap()["name"], "app");
        assert_eq!(s.set("a.b", &f, Some("p1"), "count", Some(&json!(2))), Err(SettingError::NotPerProject));
    }

    #[test]
    fn null_clears_a_setting() {
        let st = store();
        let s = Settings::new(st.clone());
        let f = fields();
        s.set("a.b", &f, None, "name", Some(&json!("app"))).unwrap();
        s.set("a.b", &f, Some("p1"), "name", Some(&json!("mine"))).unwrap();
        s.set("a.b", &f, Some("p1"), "name", None).unwrap();
        assert_eq!(s.values("a.b", &f, Some("p1")).unwrap()["name"], "app", "the project uses the app's again");
        s.set("a.b", &f, None, "name", None).unwrap();
        assert_eq!(Settings::new(st).values("a.b", &f, Some("p1")).unwrap()["name"], "x", "and after a restart");
    }

    #[test]
    fn a_folder_under_tilde_is_its_full_path_in_the_home_folder() {
        let home = tempfile::tempdir().unwrap();
        let real = home.path().canonicalize().unwrap();
        std::fs::create_dir(real.join("exports")).unwrap();
        let f = fields();
        let exports = field(&f, "exports").unwrap();
        let at = |v: &str| check_in(exports, &json!(v), Some(&real));
        let full = |rel: &str| json!(real.join(rel).to_str().unwrap().trim_end_matches('/'));
        assert_eq!(at("~/exports"), Ok(full("exports")), "expanded, then made real");
        assert_eq!(at("~/exports/"), Ok(full("exports")));
        assert_eq!(at("~"), Ok(full("")), "the home folder itself");
        assert_eq!(at("~/later"), Ok(full("later")), "a folder made later, expanded too");
        let repos = field(&f, "repos").unwrap();
        let listed = check_in(repos, &json!([{ "dir": "~/exports" }]), Some(&real)).unwrap();
        assert_eq!(listed[0]["dir"], full("exports"), "inside a list too");

        let refused = |v: &str, home: Option<&Path>| match check_in(exports, &json!(v), home) {
            Err(SettingError::BadValue(why)) => why,
            other => panic!("{v}: {other:?}"),
        };
        assert_eq!(refused("exports", Some(&real)), "Exports: a folder is a full path, or ~/…");
        assert_eq!(refused("~root/x", Some(&real)), "Exports: only ~/ is expanded, not another person's ~");
        assert_eq!(refused("~/../etc", Some(&real)), "Exports: a folder's path has no . or ..");
        assert_eq!(refused("~/x", None), "Exports: there is no home folder to expand ~ in");
        assert_eq!(refused("~/a\nb", Some(&real)), "Exports: a folder is a full path, or ~/…");

        // check() expands with the daemon's own home (only looked up, never made: a name nobody has).
        let mine = crate::plugins::home::home().expect("HOME is set in tests").join("agentloft-no-such-folder-7f3c");
        assert_eq!(check(exports, &json!("~/agentloft-no-such-folder-7f3c")), Ok(json!(mine.to_str().unwrap())));
    }

    #[test]
    fn a_secret_field_is_never_in_get() {
        let s = Settings::new(store());
        let f = fields();
        assert_eq!(s.set("a.b", &f, None, "token", Some(&json!("hunter2"))), Err(SettingError::Secret));
        assert!(!s.values("a.b", &f, None).unwrap().contains_key("token"));
    }

    #[test]
    fn values_fit_their_fields() {
        let f = fields();
        let get = |k: &str| field(&f, k).unwrap();
        assert!(check(get("name"), &json!("toolong")).is_err());
        assert!(check(get("name"), &json!("a\nb")).is_err(), "one line");
        assert!(check(get("count"), &json!(1.5)).is_err());
        assert!(check(get("count"), &json!(11)).is_err());
        assert!(check(get("count"), &json!(3)).is_ok());
        assert!(check(get("mode"), &json!("b")).is_err());
        assert!(check(get("server"), &json!("https://x.org")).is_err());
        assert!(check(get("server"), &json!("x.org:0")).is_err());
        assert_eq!(check(get("server"), &json!("API.x.org:8443")).unwrap(), json!("api.x.org:8443"));
        assert!(check(get("lsp"), &json!(["../x"])).is_err());
        assert!(check(get("lsp"), &json!(["rust-analyzer", "--stdio"])).is_ok());
        assert!(check(get("exports"), &json!("relative")).is_err());
        assert!(check(get("exports"), &json!("/a/../b")).is_err());
        assert!(check(get("repos"), &json!([{ "nope": 1 }])).is_err(), "unknown keys refused");
        assert_eq!(s_set_err(&f, "exports"), SettingError::Granting);
    }

    fn s_set_err(f: &[Field], key: &str) -> SettingError {
        Settings::new(store()).set("a.b", f, None, key, Some(&json!("/tmp"))).unwrap_err()
    }

    /// Two saves of one plugin at once: neither swaps in a copy taken before the other wrote, so a cleared grant
    /// stays cleared in memory, as in the store.
    #[test]
    fn concurrent_saves_never_restore_a_cleared_grant() {
        let st = store();
        let s = Arc::new(Settings::new(st.clone()));
        let f = Arc::new(fields());
        let dir = tempfile::tempdir().unwrap();
        for i in 0..200 {
            s.grant("a.b", &f, Some("p1"), "exports", Some(&json!(dir.path()))).unwrap();
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let (s2, f2, b2) = (s.clone(), f.clone(), barrier.clone());
            let other = std::thread::spawn(move || {
                b2.wait();
                s2.set("a.b", &f2, None, "count", Some(&json!(i % 10 + 1))).unwrap();
            });
            barrier.wait();
            s.grant("a.b", &f, Some("p1"), "exports", None).unwrap();
            other.join().unwrap();
            assert!(s.granted("a.b", Some("p1")).unwrap().is_empty(), "round {i}: the cleared grant came back");
        }
        assert!(Settings::new(st).granted("a.b", Some("p1")).unwrap().is_empty());
    }

    /// An update may turn a server's address into plain text and a later one back: what was saved between is not granted.
    #[test]
    fn a_grant_goes_with_the_value_it_was_for() {
        let s = Settings::new(store());
        let of = |kind: &str, per: bool| -> Vec<Field> {
            serde_json::from_value(json!([{ "key": "at", "type": kind, "label": "At", "perProject": per }])).unwrap()
        };
        let (server, text) = (of("server", false), of("string", false));
        let held = |f: &[Field], p| s.saved_and_granted("a.b", &f[0], p).unwrap();
        s.grant("a.b", &server, None, "at", Some(&json!("http://h.local/v1"))).unwrap();
        let grant = vec![Grant { kind: GrantKind::Server, value: "http://h.local".into() }];
        assert_eq!(held(&server, Some("p1")), Some((json!("http://h.local/v1"), grant)));
        s.set("a.b", &text, None, "at", Some(&json!("http://h.local/admin"))).unwrap();
        assert_eq!(held(&server, None), Some((json!("http://h.local/admin"), vec![])));
        assert!(s.granted("a.b", None).unwrap().is_empty());
        // A project's own from when each project had one hides nothing once there is one for all.
        s.grant("a.b", &of("server", true), Some("p1"), "at", Some(&json!("http://old.local"))).unwrap();
        s.grant("a.b", &server, None, "at", Some(&json!("http://new.local"))).unwrap();
        assert_eq!(held(&server, Some("p1")).unwrap().1[0].value, "http://new.local");
        assert_eq!(held(&of("server", true), Some("p1")).unwrap().1[0].value, "http://old.local");
    }

    #[test]
    fn a_changed_folder_drops_its_grant() {
        let st = store();
        let s = Settings::new(st.clone());
        let f = fields();
        let one = tempfile::tempdir().unwrap();
        let two = tempfile::tempdir().unwrap();
        let real = |d: &tempfile::TempDir| d.path().canonicalize().unwrap().to_str().unwrap().to_string();
        let mut changes = s.changes();
        let g = s.grant("a.b", &f, Some("p1"), "exports", Some(&json!(one.path()))).unwrap();
        assert_eq!(g, [Grant { kind: GrantKind::FolderWrite, value: real(&one) }]);
        assert!(changes.try_recv().unwrap().granted);
        s.grant("a.b", &f, Some("p1"), "exports", Some(&json!(two.path()))).unwrap();
        let held = s.granted("a.b", Some("p1")).unwrap();
        assert_eq!(held, [("exports".to_string(), Grant { kind: GrantKind::FolderWrite, value: real(&two) })]);
        assert!(s.granted("a.b", None).unwrap().is_empty(), "a project's grant is that project's");
        assert_eq!(Settings::new(st.clone()).granted("a.b", Some("p1")).unwrap(), held, "kept across a restart");
        s.grant("a.b", &f, Some("p1"), "exports", None).unwrap();
        assert!(s.granted("a.b", Some("p1")).unwrap().is_empty());
        // A list's folders grant each.
        let g = s
            .grant("a.b", &f, None, "repos", Some(&json!([{ "dir": one.path(), "title": "t" }, { "dir": two.path() }])))
            .unwrap();
        assert_eq!(g.len(), 2);
        assert!(g.iter().all(|g| g.kind == GrantKind::FolderRead));
        let (_, preview) = s.preview(&f, None, "server", &json!("x.org")).unwrap();
        assert_eq!(preview, [Grant { kind: GrantKind::Host, value: "x.org".into() }]);
        assert_eq!(s.grant("a.b", &f, None, "name", Some(&json!("n"))), Err(SettingError::NotGranting));
    }

    #[test]
    fn a_gone_projects_settings_go_and_forget_clears() {
        let st = store();
        let s = Settings::new(st.clone());
        let f = fields();
        s.set("a.b", &f, Some("p1"), "name", Some(&json!("mine"))).unwrap();
        st.write(|tx| tx.execute("DELETE FROM projects WHERE id = 'p1'", [])).unwrap();
        let again = Settings::new(st.clone());
        assert_eq!(again.values("a.b", &f, Some("p1")).unwrap()["name"], "x");
        again.set("a.b", &f, None, "name", Some(&json!("app"))).unwrap();
        again.forget("a.b").unwrap();
        assert_eq!(again.values("a.b", &f, None).unwrap()["name"], "x");
        let rows: i64 = st.read(|c| c.query_row("SELECT count(*) FROM plugin_settings", [], |r| r.get(0))).unwrap();
        assert_eq!(rows, 0);
    }
}
