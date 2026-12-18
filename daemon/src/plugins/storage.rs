//! A plugin's storage (`ctx.storage`): JSON values by key in two kinds of scope, the app's and each project's, in the
//! store's `plugin_storage` table. Values are read from SQLite when asked for (a plugin may keep 64 MiB, which must not
//! sit in the daemon's memory); memory holds each loaded plugin's keys, sizes and revisions, for the caps, the
//! revision checks and `list`. Calls run on a blocking thread: the store is one connection behind a mutex.
//!
//! Caps refuse, never cut (design §16): 1 MiB a value, 1,000 keys a scope, 64 MiB a plugin, and 4 writes of one plugin
//! waiting at once. A revision is a number from the plugin's own counter (`plugins.storage_rev`), never reused even
//! after a delete, and opaque on the wire. Every change is announced on [`Storage::changes`] with its key and
//! revision, never its value.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::{OptionalExtension, params};
use tokio::sync::broadcast;

use crate::store::Store;

/// The caps of design §16.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Bytes of one value's JSON.
    pub value: usize,
    /// Keys in one scope.
    pub keys: usize,
    /// Bytes of every value of one plugin, every scope.
    pub plugin: u64,
    /// Writes of one plugin waiting at once.
    pub writers: usize,
}

pub const LIMITS: Limits = Limits { value: 1024 * 1024, keys: 1_000, plugin: 64 * 1024 * 1024, writers: 4 };

/// The longest key, in bytes.
pub const MAX_KEY: usize = 512;
/// The most keys one `list` answers.
pub const MAX_PAGE: usize = 1_000;

/// `'app'`, or a project's id.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Scope {
    App,
    Project(String),
}

impl Scope {
    pub fn as_str(&self) -> &str {
        match self {
            Scope::App => APP,
            Scope::Project(p) => p,
        }
    }

    fn from_column(s: String) -> Scope {
        if s == APP { Scope::App } else { Scope::Project(s) }
    }
}

const APP: &str = "app";

/// What a write expects to find.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Expect {
    /// Whatever is there.
    Any,
    /// Nothing (`ifRevision: null`).
    Absent,
    /// This revision (`ifRevision: "<r>"`).
    Revision(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StorageError {
    /// A cap: which one, in words.
    Limited(&'static str),
    /// `ifRevision` did not match: what is there now (`None`: nothing).
    Stale { now: Option<String> },
    /// An empty key, one too long, or one with a control character.
    BadKey,
    /// The store failed.
    Store(String),
}

impl std::fmt::Display for StorageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StorageError::Limited(what) => write!(f, "storage limit: {what}"),
            StorageError::Stale { .. } => write!(f, "the value changed since that revision"),
            StorageError::BadKey => write!(f, "a key is 1 to {MAX_KEY} bytes with no control character"),
            StorageError::Store(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for StorageError {}

impl From<crate::store::StoreError> for StorageError {
    fn from(e: crate::store::StoreError) -> Self {
        StorageError::Store(e.to_string())
    }
}

/// A change, as watchers hear it: the key and its new revision (`None`: deleted). Never the value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Change {
    pub plugin: String,
    pub scope: Scope,
    pub key: String,
    pub revision: Option<String>,
}

/// One page of keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Page {
    pub keys: Vec<(String, String)>,
    /// Pass as `after` for the next page.
    pub next: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Entry {
    size: u64,
    rev: u64,
}

#[derive(Debug, Default)]
struct Index {
    total: u64,
    /// The plugin's counter: the last revision handed out.
    rev: u64,
    scopes: HashMap<Scope, BTreeMap<String, Entry>>,
}

struct Plugin {
    index: Mutex<Index>,
    writers: AtomicUsize,
}

pub struct Storage {
    store: Arc<Store>,
    limits: Limits,
    plugins: Mutex<HashMap<String, Arc<Plugin>>>,
    changes: broadcast::Sender<Change>,
}

fn key_ok(key: &str) -> Result<(), StorageError> {
    if key.is_empty() || key.len() > MAX_KEY || key.chars().any(char::is_control) {
        return Err(StorageError::BadKey);
    }
    Ok(())
}

fn rev_text(rev: u64) -> String {
    rev.to_string()
}

impl Storage {
    pub fn new(store: Arc<Store>) -> Storage {
        Storage::with_limits(store, LIMITS)
    }

    pub fn with_limits(store: Arc<Store>, limits: Limits) -> Storage {
        Storage { store, limits, plugins: Mutex::new(HashMap::new()), changes: broadcast::channel(1024).0 }
    }

    /// Every change from now on.
    pub fn changes(&self) -> broadcast::Receiver<Change> {
        self.changes.subscribe()
    }

    /// The plugin's index, read from the store the first time. Rows scoped to a project that is gone are deleted.
    fn plugin(&self, plugin: &str) -> Result<Arc<Plugin>, StorageError> {
        if let Some(p) = self.plugins.lock().expect("storage lock").get(plugin) {
            return Ok(p.clone());
        }
        let (rev, rows) = self.store.write(|tx| {
            tx.execute(
                "DELETE FROM plugin_storage WHERE plugin = ?1 AND scope <> 'app'
                 AND scope NOT IN (SELECT id FROM projects)",
                [plugin],
            )?;
            let rev: Option<i64> =
                tx.query_row("SELECT storage_rev FROM plugins WHERE id = ?1", [plugin], |r| r.get(0)).optional()?;
            let mut stmt = tx.prepare(
                "SELECT scope, key, length(CAST(value_json AS BLOB)), revision FROM plugin_storage WHERE plugin = ?1",
            )?;
            let rows = stmt
                .query_map([plugin], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok((rev, rows))
        })?;
        let Some(rev) = rev else { return Err(StorageError::Store(format!("no plugin {plugin}"))) };
        let mut index = Index { rev: u64::try_from(rev).unwrap_or(0), ..Index::default() };
        for (scope, key, size, r) in rows {
            let size = u64::try_from(size).unwrap_or(0);
            index.total += size;
            index
                .scopes
                .entry(Scope::from_column(scope))
                .or_default()
                .insert(key, Entry { size, rev: u64::try_from(r).unwrap_or(0) });
        }
        let loaded = Arc::new(Plugin { index: Mutex::new(index), writers: AtomicUsize::new(0) });
        Ok(self.plugins.lock().expect("storage lock").entry(plugin.to_string()).or_insert(loaded).clone())
    }

    /// The value's JSON and its revision.
    pub fn get(&self, plugin: &str, scope: &Scope, key: &str) -> Result<Option<(String, String)>, StorageError> {
        key_ok(key)?;
        let p = self.plugin(plugin)?;
        // Held while reading, so the row and the index agree.
        let index = p.index.lock().expect("index lock");
        if !index.scopes.get(scope).is_some_and(|s| s.contains_key(key)) {
            return Ok(None);
        }
        let row = self.store.read(|c| {
            c.query_row(
                "SELECT value_json, revision FROM plugin_storage WHERE plugin = ?1 AND scope = ?2 AND key = ?3",
                params![plugin, scope.as_str(), key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()
        })?;
        drop(index);
        Ok(row.map(|(v, r)| (v, rev_text(u64::try_from(r).unwrap_or(0)))))
    }

    /// Sets `key` to `value_json` (already JSON) when `expect` holds; the new revision.
    pub fn set(
        &self,
        plugin: &str,
        scope: &Scope,
        key: &str,
        value_json: &str,
        expect: &Expect,
    ) -> Result<String, StorageError> {
        key_ok(key)?;
        if value_json.len() > self.limits.value {
            return Err(StorageError::Limited("1 MiB a value"));
        }
        self.write(plugin, scope, key, Some(value_json), expect).map(|r| r.expect("a set has a revision"))
    }

    /// Deletes `key` when `expect` holds; whether it was there.
    pub fn delete(&self, plugin: &str, scope: &Scope, key: &str, expect: &Expect) -> Result<bool, StorageError> {
        key_ok(key)?;
        let p = self.plugin(plugin)?;
        let had = p.index.lock().expect("index lock").scopes.get(scope).is_some_and(|s| s.contains_key(key));
        self.write(plugin, scope, key, None, expect)?;
        Ok(had)
    }

    fn write(
        &self,
        plugin: &str,
        scope: &Scope,
        key: &str,
        value: Option<&str>,
        expect: &Expect,
    ) -> Result<Option<String>, StorageError> {
        let p = self.plugin(plugin)?;
        if p.writers.fetch_add(1, Ordering::SeqCst) >= self.limits.writers {
            p.writers.fetch_sub(1, Ordering::SeqCst);
            return Err(StorageError::Limited("4 writes at once"));
        }
        let result = self.write_locked(&p, plugin, scope, key, value, expect);
        p.writers.fetch_sub(1, Ordering::SeqCst);
        result
    }

    fn write_locked(
        &self,
        p: &Plugin,
        plugin: &str,
        scope: &Scope,
        key: &str,
        value: Option<&str>,
        expect: &Expect,
    ) -> Result<Option<String>, StorageError> {
        let mut index = p.index.lock().expect("index lock");
        let now = index.scopes.get(scope).and_then(|s| s.get(key)).copied();
        let ok = match (expect, now) {
            (Expect::Any, _) => true,
            (Expect::Absent, n) => n.is_none(),
            (Expect::Revision(r), Some(n)) => *r == rev_text(n.rev),
            (Expect::Revision(_), None) => false,
        };
        if !ok {
            return Err(StorageError::Stale { now: now.map(|n| rev_text(n.rev)) });
        }
        let Some(value) = value else {
            if now.is_none() {
                return Ok(None);
            }
            self.store.write(|tx| {
                tx.execute(
                    "DELETE FROM plugin_storage WHERE plugin = ?1 AND scope = ?2 AND key = ?3",
                    params![plugin, scope.as_str(), key],
                )
            })?;
            let old = index.scopes.get_mut(scope).and_then(|s| s.remove(key)).expect("checked above");
            index.total -= old.size;
            let _ = self.changes.send(Change {
                plugin: plugin.into(),
                scope: scope.clone(),
                key: key.into(),
                revision: None,
            });
            return Ok(None);
        };
        let size = value.len() as u64;
        let in_scope = index.scopes.get(scope).map_or(0, BTreeMap::len);
        if now.is_none() && in_scope >= self.limits.keys {
            return Err(StorageError::Limited("1,000 keys a scope"));
        }
        if index.total - now.map_or(0, |n| n.size) + size > self.limits.plugin {
            return Err(StorageError::Limited("64 MiB a plugin"));
        }
        let rev = index.rev + 1;
        let stored = i64::try_from(rev).map_err(|_| StorageError::Limited("revisions"))?;
        self.store.write(|tx| {
            tx.execute("UPDATE plugins SET storage_rev = ?2 WHERE id = ?1", params![plugin, stored])?;
            tx.execute(
                "INSERT INTO plugin_storage (plugin, scope, key, value_json, revision) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (plugin, scope, key) DO UPDATE SET value_json = ?4, revision = ?5",
                params![plugin, scope.as_str(), key, value, stored],
            )
        })?;
        index.rev = rev;
        index.total = index.total - now.map_or(0, |n| n.size) + size;
        index.scopes.entry(scope.clone()).or_default().insert(key.into(), Entry { size, rev });
        let _ = self.changes.send(Change {
            plugin: plugin.into(),
            scope: scope.clone(),
            key: key.into(),
            revision: Some(rev_text(rev)),
        });
        Ok(Some(rev_text(rev)))
    }

    /// Keys of `scope` starting with `prefix`, after `after`, in order, at most `limit` (and [`MAX_PAGE`]).
    pub fn list(
        &self,
        plugin: &str,
        scope: &Scope,
        prefix: &str,
        after: Option<&str>,
        limit: usize,
    ) -> Result<Page, StorageError> {
        let p = self.plugin(plugin)?;
        let index = p.index.lock().expect("index lock");
        let limit = limit.clamp(1, MAX_PAGE);
        let Some(keys) = index.scopes.get(scope) else { return Ok(Page { keys: vec![], next: None }) };
        let start = match after {
            Some(a) if a >= prefix => std::ops::Bound::Excluded(a.to_string()),
            _ => std::ops::Bound::Included(prefix.to_string()),
        };
        let mut matching = keys.range((start, std::ops::Bound::Unbounded)).take_while(|(k, _)| k.starts_with(prefix));
        let page: Vec<(String, String)> =
            matching.by_ref().take(limit).map(|(k, e)| (k.clone(), rev_text(e.rev))).collect();
        let next = if matching.next().is_some() { page.last().map(|(k, _)| k.clone()) } else { None };
        Ok(Page { keys: page, next })
    }

    /// The bytes a plugin keeps, every scope.
    pub fn used(&self, plugin: &str) -> Result<u64, StorageError> {
        Ok(self.plugin(plugin)?.index.lock().expect("index lock").total)
    }

    /// Forgets a plugin's index (its rows went with its record, or will be read again).
    pub fn forget(&self, plugin: &str) {
        self.plugins.lock().expect("storage lock").remove(plugin);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store_with(plugins: &[&str]) -> Arc<Store> {
        let store = Arc::new(Store::memory().unwrap());
        store
            .write(|tx| {
                tx.execute_batch(
                    "INSERT INTO projects (id, name, folder, color, open, position, created_at)
                         VALUES ('p1', 'one', '/one', 'blue', 1, 0, 0), ('p2', 'two', '/two', 'red', 1, 1, 0);",
                )?;
                for id in plugins {
                    tx.execute(
                        "INSERT INTO plugins (id, version, source_json, first_source, manifest_json, manifest_hash,
                             grants_json, state) VALUES (?1, '1.0.0', '{}', '{}', '{}', 'h', '{}', 'ok')",
                        [id],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        store
    }

    fn p(id: &str) -> Scope {
        Scope::Project(id.into())
    }

    #[test]
    fn values_round_trip_with_revisions() {
        let s = Storage::new(store_with(&["a.b"]));
        assert_eq!(s.get("a.b", &Scope::App, "k").unwrap(), None);
        let r1 = s.set("a.b", &Scope::App, "k", "{\"x\":1}", &Expect::Any).unwrap();
        assert_eq!(s.get("a.b", &Scope::App, "k").unwrap(), Some(("{\"x\":1}".into(), r1.clone())));
        assert_eq!(s.get("a.b", &p("p1"), "k").unwrap(), None, "scopes are apart");
        let r2 = s.set("a.b", &Scope::App, "k", "2", &Expect::Revision(r1.clone())).unwrap();
        assert_ne!(r1, r2);
        assert!(s.delete("a.b", &Scope::App, "k", &Expect::Any).unwrap());
        let r3 = s.set("a.b", &Scope::App, "k", "3", &Expect::Absent).unwrap();
        assert!(![r1, r2].contains(&r3), "a revision is never reused, even after a delete");
    }

    #[test]
    fn a_stale_write_is_refused() {
        let s = Storage::new(store_with(&["a.b"]));
        let r1 = s.set("a.b", &Scope::App, "k", "1", &Expect::Absent).unwrap();
        let r2 = s.set("a.b", &Scope::App, "k", "2", &Expect::Any).unwrap();
        assert_eq!(
            s.set("a.b", &Scope::App, "k", "x", &Expect::Revision(r1.clone())),
            Err(StorageError::Stale { now: Some(r2.clone()) })
        );
        assert_eq!(s.set("a.b", &Scope::App, "k", "x", &Expect::Absent), Err(StorageError::Stale { now: Some(r2) }));
        assert_eq!(
            s.delete("a.b", &Scope::App, "k", &Expect::Revision(r1)),
            Err(StorageError::Stale { now: Some("2".into()) })
        );
        assert_eq!(
            s.set("a.b", &Scope::App, "new", "x", &Expect::Revision("1".into())),
            Err(StorageError::Stale { now: None })
        );
        assert_eq!(s.get("a.b", &Scope::App, "k").unwrap().unwrap().0, "2", "nothing was written");
    }

    #[test]
    fn storage_caps_refuse() {
        let limits = Limits { value: 10, keys: 2, plugin: 25, writers: 4 };
        let s = Storage::with_limits(store_with(&["a.b"]), limits);
        assert_eq!(
            s.set("a.b", &Scope::App, "k", "12345678901", &Expect::Any),
            Err(StorageError::Limited("1 MiB a value"))
        );
        s.set("a.b", &Scope::App, "k1", "1234567890", &Expect::Any).unwrap();
        s.set("a.b", &Scope::App, "k2", "1234567890", &Expect::Any).unwrap();
        assert_eq!(
            s.set("a.b", &Scope::App, "k3", "1", &Expect::Any),
            Err(StorageError::Limited("1,000 keys a scope"))
        );
        s.set("a.b", &Scope::App, "k2", "1", &Expect::Any).expect("replacing a key is no new key");
        s.set("a.b", &p("p1"), "k1", "1234567890", &Expect::Any).unwrap();
        assert_eq!(s.used("a.b").unwrap(), 21);
        assert_eq!(s.set("a.b", &p("p1"), "k2", "12345", &Expect::Any), Err(StorageError::Limited("64 MiB a plugin")));
        s.set("a.b", &p("p1"), "k2", "1234", &Expect::Any).expect("up to the cap exactly");
        assert_eq!(s.get("a.b", &p("p1"), "k2").unwrap().unwrap().0, "1234");
        for bad in ["", "a\nb", &"k".repeat(MAX_KEY + 1)] {
            assert_eq!(s.set("a.b", &Scope::App, bad, "1", &Expect::Any), Err(StorageError::BadKey));
        }
    }

    #[test]
    fn a_plugin_reads_only_its_own_storage() {
        let s = Storage::new(store_with(&["a.one", "a.two"]));
        s.set("a.one", &Scope::App, "k", "1", &Expect::Any).unwrap();
        assert_eq!(s.get("a.two", &Scope::App, "k").unwrap(), None);
        assert!(s.list("a.two", &Scope::App, "", None, 10).unwrap().keys.is_empty());
        assert!(s.get("a.three", &Scope::App, "k").is_err(), "no record, no storage");
    }

    #[test]
    fn the_index_survives_a_restart_and_drops_gone_projects() {
        let store = store_with(&["a.b"]);
        let s = Storage::new(store.clone());
        s.set("a.b", &p("p1"), "k", "11", &Expect::Any).unwrap();
        s.set("a.b", &p("p2"), "k", "22", &Expect::Any).unwrap();
        let last = s.set("a.b", &Scope::App, "k", "333", &Expect::Any).unwrap();
        store.write(|tx| tx.execute("DELETE FROM projects WHERE id = 'p2'", [])).unwrap();
        let again = Storage::new(store);
        assert_eq!(again.used("a.b").unwrap(), 5, "p2's value is dropped at load");
        assert_eq!(again.get("a.b", &p("p2"), "k").unwrap(), None);
        let next = again.set("a.b", &Scope::App, "k2", "1", &Expect::Any).unwrap();
        assert!(next.parse::<u64>().unwrap() > last.parse::<u64>().unwrap(), "the counter is stored");
    }

    #[test]
    fn list_pages_by_prefix() {
        let s = Storage::new(store_with(&["a.b"]));
        for k in ["a/1", "a/2", "a/3", "b/1"] {
            s.set("a.b", &Scope::App, k, "1", &Expect::Any).unwrap();
        }
        let first = s.list("a.b", &Scope::App, "a/", None, 2).unwrap();
        assert_eq!(first.keys.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), ["a/1", "a/2"]);
        assert_eq!(first.next.as_deref(), Some("a/2"));
        let second = s.list("a.b", &Scope::App, "a/", first.next.as_deref(), 2).unwrap();
        assert_eq!(second.keys.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), ["a/3"]);
        assert_eq!(second.next, None);
    }

    #[test]
    fn changes_carry_keys_and_revisions_never_values() {
        let s = Storage::new(store_with(&["a.b"]));
        let mut rx = s.changes();
        let r = s.set("a.b", &p("p1"), "k", "\"secret-looking\"", &Expect::Any).unwrap();
        s.delete("a.b", &p("p1"), "k", &Expect::Any).unwrap();
        let set = rx.try_recv().unwrap();
        assert_eq!(set, Change { plugin: "a.b".into(), scope: p("p1"), key: "k".into(), revision: Some(r) });
        assert_eq!(rx.try_recv().unwrap().revision, None);
    }
}
