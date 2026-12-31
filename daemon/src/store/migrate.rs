//! Schema migrations: numbered SQL files, applied forward only, each in one transaction that also sets SQLite's
//! `user_version`. Foreign keys are off while they run, so a migration may rebuild a table, and every reference is
//! checked before each commit. Before the first pending migration of a store that already holds a schema, the file is copied
//! with `VACUUM INTO` to `agentloft.db.bak-v<N>` (mode 0600; the last three are kept). A file whose version is past
//! this build's is refused, unchanged. A migration may add a Rust step, run after its SQL in the same transaction,
//! for a change SQL says badly (JSON documents in the settings).

use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use rusqlite::Connection;

use super::{StoreError, io_error};

/// One migration: the schema version it brings the store to, its SQL, and a Rust step run after the SQL.
#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: u32,
    pub sql: &'static str,
    pub then: Option<fn(&Connection) -> rusqlite::Result<()>>,
}

/// Every migration this build knows, numbered from 1 without gaps.
pub const MIGRATIONS: &[Migration] = &[
    Migration { version: 1, sql: include_str!("../../migrations/0001_init.sql"), then: None },
    Migration { version: 2, sql: include_str!("../../migrations/0002_created_by.sql"), then: None },
    Migration { version: 3, sql: include_str!("../../migrations/0003_layouts.sql"), then: Some(v3_settings) },
    Migration { version: 4, sql: include_str!("../../migrations/0004_this_computer.sql"), then: None },
    Migration { version: 5, sql: include_str!("../../migrations/0005_plugins.sql"), then: None },
    Migration { version: 6, sql: include_str!("../../migrations/0006_view_overlay.sql"), then: None },
    Migration { version: 7, sql: include_str!("../../migrations/0007_terminal_cwd.sql"), then: None },
    Migration { version: 8, sql: include_str!("../../migrations/0008_agents.sql"), then: None },
    Migration { version: 9, sql: include_str!("../../migrations/0009_agent_label.sql"), then: None },
    Migration { version: 10, sql: include_str!("../../migrations/0010_view_send_to.sql"), then: None },
    Migration { version: 11, sql: include_str!("../../migrations/0011_project_ask_before_close.sql"), then: None },
    Migration { version: 12, sql: include_str!("../../migrations/0012_agent_name.sql"), then: None },
    Migration { version: 13, sql: include_str!("../../migrations/0013_browser.sql"), then: None },
    Migration { version: 14, sql: include_str!("../../migrations/0014_rooms.sql"), then: None },
    Migration { version: 15, sql: include_str!("../../migrations/0015_room_member_opened.sql"), then: None },
    Migration { version: 16, sql: include_str!("../../migrations/0016_network.sql"), then: None },
    Migration { version: 17, sql: include_str!("../../migrations/0017_new_clients.sql"), then: None },
    Migration { version: 18, sql: include_str!("../../migrations/0018_files.sql"), then: None },
    Migration { version: 19, sql: include_str!("../../migrations/0019_save_temps.sql"), then: None },
    Migration { version: 20, sql: include_str!("../../migrations/0020_from_the_start.sql"), then: None },
    Migration { version: 21, sql: include_str!("../../migrations/0021_terminal_file.sql"), then: None },
    Migration { version: 22, sql: include_str!("../../migrations/0022_allowed_folders.sql"), then: None },
    Migration { version: 23, sql: include_str!("../../migrations/0023_agent_typed_mode.sql"), then: None },
    Migration { version: 24, sql: include_str!("../../migrations/0024_server_grants.sql"), then: None },
    Migration { version: 25, sql: include_str!("../../migrations/0025_agent_install.sql"), then: None },
];

/// Schema 3's settings: menu entries that run exactly `claude` or `codex` become those agents (an edited one stays a
/// command); the quick terminal is added (a person's own entry with its id gets a fresh one first, and the default
/// follows it); the font "Menlo", and only it, becomes the built-in one. Written against JSON, not this build's types,
/// so it means the same whatever they become.
fn v3_settings(c: &Connection) -> rusqlite::Result<()> {
    use serde_json::{Value, json};
    let get = |key: &str| -> rusqlite::Result<Option<Value>> {
        let text: Option<String> = c
            .query_row("SELECT value_json FROM settings WHERE key = ?1", [key], |r| r.get(0))
            .map(Some)
            .or_else(|e| if e == rusqlite::Error::QueryReturnedNoRows { Ok(None) } else { Err(e) })?;
        Ok(text.and_then(|t| serde_json::from_str(&t).ok()))
    };
    let put = |key: &str, value: &Value| {
        c.execute("UPDATE settings SET value_json = ?1 WHERE key = ?2", [value.to_string(), key.to_string()])
    };
    if get("termFont")? == Some(json!("Menlo")) {
        put("termFont", &json!(BUILT_IN_FONT))?;
    }
    // A menu never stored is this build's defaults, which have all of it.
    let Some(Value::Array(mut menu)) = get("newTabMenu")? else { return Ok(()) };
    for e in &mut menu {
        let agent = match e.pointer("/launch/argv") {
            Some(argv) if argv == &json!(["claude"]) => "claude",
            Some(argv) if argv == &json!(["codex"]) => "codex",
            _ => continue,
        };
        e["launch"] = json!({ "kind": "agent", "agent": agent });
    }
    let quick = json!({
        "code": "Backquote", "ctrl": true, "alt": false, "shift": false, "meta": false
    });
    if let Some(mine) = menu.iter_mut().find(|e| e["id"] == json!(QUICK)) {
        let fresh = format!("entry-{:012x}", rand::random::<u64>() & 0xffff_ffff_ffff);
        mine["id"] = json!(fresh);
        if get("newTabDefault")? == Some(json!(QUICK)) {
            put("newTabDefault", &json!(fresh))?;
        }
    }
    // A chord one of the person's entries holds stays theirs.
    let taken = menu.iter().any(|e| e.get("shortcut") == Some(&quick));
    let mut seed = json!({
        "id": QUICK, "label": "Quick terminal", "launch": { "kind": "shell" }, "scope": "all", "place": "overlay"
    });
    if !taken {
        seed["shortcut"] = quick;
    }
    menu.push(seed);
    put("newTabMenu", &Value::Array(menu))?;
    Ok(())
}

/// The quick terminal's entry id (schema 3 seeds it).
const QUICK: &str = "quick";
/// The built-in terminal font that replaced "Menlo" (schema 3).
const BUILT_IN_FONT: &str = "JetBrains Mono";

/// How many backups are kept.
const KEEP_BACKUPS: usize = 3;

/// The newest version in `migrations` (0 for none).
pub fn known(migrations: &[Migration]) -> u32 {
    migrations.last().map_or(0, |m| m.version)
}

/// The store's schema version. A negative `user_version` (no agentloft writes one) reads as newer than anything.
pub fn version(conn: &Connection) -> rusqlite::Result<u32> {
    let v: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    Ok(u32::try_from(v).unwrap_or(u32::MAX))
}

/// The schema version of the file at `path`, read from its header (SQLite's `user_version` sits at byte 60, big
/// endian) without SQLite: even a read-only connection to a WAL file creates its `-wal` and `-shm` files, and a
/// newer agentloft's folder must be left exactly as it was. A file shorter than the header is new (version 0).
///
/// A newer version still held in a `-wal` file (a newer daemon that crashed) is missed here, and caught by
/// [`run`] once the store is open, after SQLite has recovered the WAL; the data is not lost either way.
pub(crate) fn version_from_header(path: &Path) -> Result<u32, StoreError> {
    let mut header = Vec::with_capacity(HEADER_LEN);
    File::open(path)
        .and_then(|f| f.take(HEADER_LEN as u64).read_to_end(&mut header))
        .map_err(|e| io_error("cannot read", path, e))?;
    if header.len() < HEADER_LEN {
        return Ok(0);
    }
    if !header.starts_with(SQLITE_MAGIC) {
        return Err(StoreError::Io(format!("{} is not an SQLite file", path.display())));
    }
    let v = i32::from_be_bytes(header[60..64].try_into().expect("four bytes"));
    // Negative: nothing agentloft writes, so newer than anything.
    Ok(u32::try_from(v).unwrap_or(u32::MAX))
}

/// The length of an SQLite file's header, and its first bytes.
const HEADER_LEN: usize = 100;
const SQLITE_MAGIC: &[u8] = b"SQLite format 3\0";

/// Brings the store to the newest version in `migrations`. `db` is the file's path (`None` in memory), where the
/// backup goes.
pub(crate) fn run(conn: &mut Connection, db: Option<&Path>, migrations: &[Migration]) -> Result<(), StoreError> {
    debug_assert!(numbered_from_one(migrations), "migrations must be numbered 1, 2, 3, ...");
    let found = version(conn)?;
    let known = known(migrations);
    if found > known {
        return Err(StoreError::Newer { found, known });
    }
    let pending: Vec<&Migration> = migrations.iter().filter(|m| m.version > found).collect();
    if pending.is_empty() {
        return Ok(());
    }
    // Version 0 is a new, empty file: there is nothing to back up.
    if found > 0
        && let Some(db) = db
    {
        backup(conn, db, found)?;
    }
    // SQLite's way to change a CHECK rebuilds the table (a new one, a copy, `DROP TABLE`, a rename), and with the
    // checks on, the `DROP` deletes every row that names the table (`ON DELETE CASCADE`): every tab, guest and invite.
    // Inside a transaction `PRAGMA foreign_keys` does nothing, so they go off around it, and every reference is
    // checked before the commit instead.
    let was_on: bool = conn.pragma_query_value(None, "foreign_keys", |r| r.get(0))?;
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    let applied = pending.into_iter().try_for_each(|m| apply(conn, m));
    let restored = conn.pragma_update(None, "foreign_keys", if was_on { "ON" } else { "OFF" });
    applied?;
    Ok(restored?)
}

/// One migration in one transaction, refused if it leaves a reference to a row that is not there.
fn apply(conn: &mut Connection, m: &Migration) -> Result<(), StoreError> {
    let failed = |e: rusqlite::Error| StoreError::Sql(format!("migration {}: {e}", m.version));
    let tx = conn.transaction()?;
    tx.execute_batch(m.sql).map_err(failed)?;
    if let Some(then) = m.then {
        then(&tx).map_err(failed)?;
    }
    let broken: Option<String> = tx
        .query_row("PRAGMA foreign_key_check", [], |r| {
            Ok(format!(
                "{} row {:?} -> {}",
                r.get::<_, String>(0)?,
                r.get::<_, Option<i64>>(1)?,
                r.get::<_, String>(2)?
            ))
        })
        .map(Some)
        .or_else(|e| if e == rusqlite::Error::QueryReturnedNoRows { Ok(None) } else { Err(e) })
        .map_err(failed)?;
    if let Some(broken) = broken {
        return Err(StoreError::Sql(format!("migration {}: a reference to nothing: {broken}", m.version)));
    }
    tx.pragma_update(None, "user_version", m.version)?;
    tx.commit()?;
    Ok(())
}

fn numbered_from_one(migrations: &[Migration]) -> bool {
    migrations.iter().enumerate().all(|(i, m)| usize::try_from(m.version).is_ok_and(|v| v == i + 1))
}

/// The backup of a store at `version`: `<db>.bak-v<version>`.
pub fn backup_path(db: &Path, version: u32) -> PathBuf {
    let mut name = db.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".bak-v{version}"));
    db.with_file_name(name)
}

/// Copies the store to its backup: into a temporary file created 0600 (a leftover from a crash is replaced), synced,
/// renamed into place and the folder synced, then the oldest backups past the last three are deleted.
fn backup(conn: &Connection, db: &Path, version: u32) -> Result<(), StoreError> {
    let target = backup_path(db, version);
    let mut tmp_name = target.file_name().unwrap_or_default().to_os_string();
    tmp_name.push(".tmp");
    let tmp = target.with_file_name(tmp_name);
    match fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(io_error("cannot remove", &tmp, e)),
    }
    // An empty file of our own mode: VACUUM INTO fills it and keeps the mode, where a file it created would follow
    // the umask.
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| io_error("cannot create", &tmp, e))?;
    let tmp_str = tmp.to_str().ok_or_else(|| StoreError::Io(format!("not a UTF-8 path: {}", tmp.display())))?;
    conn.execute("VACUUM INTO ?1", [tmp_str]).map_err(|e| StoreError::Sql(format!("backup to {tmp_str}: {e}")))?;
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)).map_err(|e| io_error("cannot chmod", &tmp, e))?;
    // On disk before the migration runs: the copy's bytes, then its name (the folder's entry).
    File::open(&tmp).and_then(|f| f.sync_all()).map_err(|e| io_error("cannot sync", &tmp, e))?;
    fs::rename(&tmp, &target).map_err(|e| io_error("cannot rename", &tmp, e))?;
    let dir = target.parent().unwrap_or(Path::new("."));
    File::open(dir).and_then(|f| f.sync_all()).map_err(|e| io_error("cannot sync", dir, e))?;
    prune_backups(db)
}

/// Deletes all but the newest three backups of `db`.
fn prune_backups(db: &Path) -> Result<(), StoreError> {
    let dir = db.parent().unwrap_or(Path::new("."));
    let mut prefix = db.file_name().unwrap_or_default().to_string_lossy().into_owned();
    prefix.push_str(".bak-v");
    let mut found: Vec<(u32, PathBuf)> = fs::read_dir(dir)
        .map_err(|e| io_error("cannot list", dir, e))?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name().into_string().ok()?;
            let version = name.strip_prefix(&prefix)?.parse().ok()?;
            Some((version, entry.path()))
        })
        .collect();
    found.sort_by_key(|f| std::cmp::Reverse(f.0));
    for (_, path) in found.into_iter().skip(KEEP_BACKUPS) {
        fs::remove_file(&path).map_err(|e| io_error("cannot remove", &path, e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{DB_FILE, Store};
    use rusqlite::OpenFlags;

    /// The version a test migration brings a store to: one past this build's.
    const NEXT: u32 = MIGRATIONS.len() as u32 + 1;
    /// This build's version, where a test store starts.
    const NOW: u32 = NEXT - 1;
    const TEST_V2: Migration =
        Migration { version: NEXT, sql: "CREATE TABLE test_extra (x INTEGER) STRICT;", then: None };
    const BROKEN_V2: Migration =
        Migration { version: NEXT, sql: "CREATE TABLE test_extra (x INTEGER) STRICT; NOT SQL;", then: None };

    fn with(extra: &[Migration]) -> Vec<Migration> {
        MIGRATIONS.iter().copied().chain(extra.iter().copied()).collect()
    }

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    fn backups(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.unwrap().file_name().into_string().ok())
            .filter(|n| n.contains(".bak-v"))
            .collect();
        // By version, not by text: v10 comes after v9.
        names.sort_by_key(|n| n.rsplit("-v").next().and_then(|v| v.parse::<u32>().ok()));
        names
    }

    fn tables(conn: &Connection) -> Vec<String> {
        let mut stmt = conn.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").unwrap();
        stmt.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    }

    /// A v1 store in `dir` with one project row.
    fn v1_with_a_row(dir: &Path) {
        let store = Store::open(dir).unwrap();
        store
            .write(|tx| {
                tx.execute(
                    "INSERT INTO projects (id, name, folder, color, open, position, created_at)
                     VALUES ('p_one', 'one', '/one', 'blue', 1, 0, 0)",
                    [],
                )
            })
            .unwrap();
    }

    /// A migration that changes a CHECK the way SQLite documents it: a new table, a copy, `DROP TABLE`, a rename.
    const REBUILD_PROJECTS_V2: Migration = Migration {
        version: NEXT,
        sql: "CREATE TABLE projects_new (
                  id TEXT PRIMARY KEY,
                  name TEXT NOT NULL,
                  folder TEXT NOT NULL UNIQUE,
                  color TEXT NOT NULL CHECK (color IN ('red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple',
                                                       'grey', 'pink')),
                  open INTEGER NOT NULL CHECK (open IN (0, 1)),
                  position INTEGER NOT NULL,
                  created_at INTEGER NOT NULL,
                  ask_before_close TEXT
              ) STRICT;
              INSERT INTO projects_new SELECT * FROM projects;
              DROP TABLE projects;
              ALTER TABLE projects_new RENAME TO projects;",
        then: None,
    };

    /// The same rebuild, but it copies no row: every child row is left naming a project that is gone.
    const ORPHANING_V2: Migration = Migration {
        version: NEXT,
        sql: "CREATE TABLE projects_new (
                  id TEXT PRIMARY KEY,
                  name TEXT NOT NULL,
                  folder TEXT NOT NULL UNIQUE,
                  color TEXT NOT NULL,
                  open INTEGER NOT NULL,
                  position INTEGER NOT NULL,
                  created_at INTEGER NOT NULL
              ) STRICT;
              DROP TABLE projects;
              ALTER TABLE projects_new RENAME TO projects;",
        then: None,
    };

    /// A v1 store in `dir` with a project and a row in every table that goes with it.
    fn v1_with_children(dir: &Path) {
        v1_with_a_row(dir);
        let store = Store::open(dir).unwrap();
        store
            .write(|tx| {
                tx.execute_batch(
                    "INSERT INTO terminals (id, project_id, kind, argv_json, title, opened_by, created_at)
                         VALUES (1, 'p_one', 'shell', NULL, NULL, 'local', 0);
                     INSERT INTO layouts (project_id, doc_json) VALUES ('p_one', '{}');
                     INSERT INTO invites (id, project_id, name, scope, tabs_json, token_hash, expires_at)
                         VALUES ('i_one', 'p_one', 'Guest', 'only', '[1]', zeroblob(32), 0);
                     INSERT INTO guests (id, project_id, name, scope, token_hash, invite_id, created_at)
                         VALUES ('g_one', 'p_one', 'Guest', 'only', randomblob(32), 'i_one', 0);
                     INSERT INTO guest_tabs (guest_id, terminal_id) VALUES ('g_one', 1);",
                )
            })
            .unwrap();
    }

    fn counts(store: &Store) -> Vec<(&'static str, i64)> {
        ["projects", "terminals", "layouts", "invites", "guests", "guest_tabs"]
            .into_iter()
            .map(|t| (t, store.read(|c| c.query_row(&format!("SELECT count(*) FROM {t}"), [], |r| r.get(0))).unwrap()))
            .collect()
    }

    fn foreign_keys(store: &Store) -> bool {
        store.read(|c| c.pragma_query_value(None, "foreign_keys", |r| r.get(0))).unwrap()
    }

    #[test]
    fn a_migration_that_rebuilds_a_table_keeps_the_rows_that_go_with_it() {
        let dir = tempfile::tempdir().unwrap();
        v1_with_children(dir.path());
        let before = counts(&Store::open(dir.path()).unwrap());
        assert!(before.iter().all(|(_, n)| *n == 1), "{before:?}");

        let store = Store::open_with(dir.path(), &with(&[REBUILD_PROJECTS_V2])).unwrap();
        assert_eq!(store.read(version).unwrap(), NEXT);
        assert_eq!(counts(&store), before, "dropping the old table deleted the rows that name it");
        assert!(foreign_keys(&store), "the checks are back on after the migration");
        store.write(|tx| tx.execute("UPDATE projects SET color = 'pink'", [])).expect("the new CHECK is in place");
        let orphan =
            store.write(|tx| tx.execute("INSERT INTO layouts (project_id, doc_json) VALUES ('p_gone', '{}')", []));
        assert!(orphan.is_err(), "the renamed table is the one the children reference");
    }

    #[test]
    fn a_migration_that_leaves_a_broken_reference_is_refused_and_rolled_back() {
        let dir = tempfile::tempdir().unwrap();
        v1_with_children(dir.path());
        let before = counts(&Store::open(dir.path()).unwrap());

        let err = Store::open_with(dir.path(), &with(&[ORPHANING_V2])).err().expect("a broken reference fails");
        assert!(matches!(&err, StoreError::Sql(m) if m.starts_with(&format!("migration {NEXT}"))), "{err:?}");
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(store.read(version).unwrap(), NOW);
        assert_eq!(counts(&store), before, "rolled back whole");
        assert!(foreign_keys(&store));
    }

    /// After a migration fails, the connection it ran on has its checks back on.
    #[test]
    fn a_failed_migration_turns_the_checks_back_on() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", "ON").unwrap();
        assert!(run(&mut conn, None, &with(&[BROKEN_V2])).is_err());
        let on: bool = conn.pragma_query_value(None, "foreign_keys", |r| r.get(0)).unwrap();
        assert!(on);
    }

    #[test]
    fn the_shipped_list_is_numbered_from_one() {
        assert!(numbered_from_one(MIGRATIONS));
        assert!(!numbered_from_one(&[TEST_V2]));
    }

    #[test]
    fn a_migration_backs_up_first() {
        let dir = tempfile::tempdir().unwrap();
        v1_with_a_row(dir.path());
        assert!(backups(dir.path()).is_empty(), "nothing was pending past a fresh store");

        let store = Store::open_with(dir.path(), &with(&[TEST_V2])).unwrap();
        assert_eq!(store.read(version).unwrap(), NEXT);
        let bak = backup_path(&dir.path().join(DB_FILE), NOW);
        assert_eq!(backups(dir.path()), vec![format!("{DB_FILE}.bak-v{NOW}")]);
        assert_eq!(mode(&bak), 0o600, "the backup holds what the store holds");
        let copy = Connection::open_with_flags(&bak, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(version(&copy).unwrap(), NOW, "the backup is the store before the migration");
        let name: String = copy.query_row("SELECT name FROM projects WHERE id = 'p_one'", [], |r| r.get(0)).unwrap();
        assert_eq!(name, "one");
        assert!(!tables(&copy).contains(&"test_extra".to_string()));
    }

    #[test]
    fn a_failed_migration_leaves_the_store_at_its_version_with_its_backup() {
        let dir = tempfile::tempdir().unwrap();
        v1_with_a_row(dir.path());
        let err = Store::open_with(dir.path(), &with(&[BROKEN_V2])).err().expect("a broken migration fails");
        assert!(matches!(&err, StoreError::Sql(m) if m.starts_with(&format!("migration {NEXT}"))), "{err:?}");
        assert_eq!(backups(dir.path()), vec![format!("{DB_FILE}.bak-v{NOW}")]);
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(store.read(version).unwrap(), NOW);
        assert!(!store.read(|c| Ok(tables(c))).unwrap().contains(&"test_extra".to_string()), "rolled back whole");
    }

    /// The local device was seeded as "This Mac", wrong on Linux: a store at version 3 has it renamed to "This
    /// computer", unless the person named it otherwise.
    #[test]
    fn the_local_device_s_seeded_name_becomes_this_computer() {
        for (named, now) in [("This Mac", "This computer"), ("Studio", "Studio")] {
            let dir = tempfile::tempdir().unwrap();
            let db = dir.path().join(DB_FILE);
            {
                let mut raw = Connection::open(&db).unwrap();
                run(&mut raw, Some(&db), &MIGRATIONS[..3]).unwrap();
                raw.execute("UPDATE devices SET name = ?1 WHERE id = 'local'", [named]).unwrap();
            }
            let store = Store::open(dir.path()).unwrap();
            let name: String =
                store.read(|c| c.query_row("SELECT name FROM devices WHERE id = 'local'", [], |r| r.get(0))).unwrap();
            assert_eq!(name, now, "named {named:?}");
        }
    }

    /// Schema 5's plugin rows go with their plugin or project; a plugin uninstalled with its data kept ('removed')
    /// keeps its storage; no secret column exists to fill.
    #[test]
    fn plugin_rows_go_with_their_plugin_or_project() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join(DB_FILE);
        {
            let mut raw = Connection::open(&db).unwrap();
            run(&mut raw, Some(&db), &MIGRATIONS[..4]).unwrap();
            raw.execute_batch(
                "INSERT INTO projects (id, name, folder, color, open, position, created_at)
                     VALUES ('p_one', 'one', '/one', 'blue', 1, 0, 0), ('p_two', 'two', '/two', 'red', 1, 1, 0);",
            )
            .unwrap();
        }
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(store.read(version).unwrap(), known(MIGRATIONS));
        assert_eq!(backups(dir.path()), vec![format!("{DB_FILE}.bak-v4")]);
        let next: String = store
            .read(|c| c.query_row("SELECT value FROM meta WHERE key = 'next_placement_id'", [], |r| r.get(0)))
            .unwrap();
        assert_eq!(next, "1");
        let add = |id: &str| {
            store
                .write(|tx| {
                    tx.execute_batch(&format!(
                        "INSERT INTO plugins (id, version, source_json, first_source, manifest_json, manifest_hash,
                             grants_json, state)
                             VALUES ('{id}', '1.0.0', '{{}}', '{{}}', '{{}}', 'h', '{{}}', 'ok');
                         INSERT INTO plugin_on (plugin, project) VALUES ('{id}', 'p_one'), ('{id}', 'p_two');
                         INSERT INTO plugin_guests (plugin, project) VALUES ('{id}', 'p_one');
                         INSERT INTO plugin_picks (project, service, provider) VALUES ('p_one', 'svc-{id}', '{id}');
                         INSERT INTO plugin_storage (plugin, scope, key, value_json, revision)
                             VALUES ('{id}', 'app', 'k', '1', 1);
                         INSERT INTO plugin_settings (plugin, scope, key, value_json) VALUES ('{id}', 'p_one', 'k', '1');
                         INSERT INTO plugin_setting_grants (plugin, scope, key, kind, value)
                             VALUES ('{id}', 'app', 'dir', 'folderRead', '/x');
                         INSERT INTO plugin_timers (plugin, scope, name, seconds, due) VALUES ('{id}', 'app', 't', 60, 0);
                         INSERT INTO views (placement, project, plugin, view) VALUES (
                             (SELECT coalesce(max(placement), 0) + 1 FROM views), 'p_one', '{id}', 'panel');"
                    ))
                })
                .unwrap();
        };
        let rows = |table: &str, plugin_column: &str, id: &str| -> i64 {
            store
                .read(|c| {
                    c.query_row(&format!("SELECT count(*) FROM {table} WHERE {plugin_column} = ?1"), [id], |r| r.get(0))
                })
                .unwrap()
        };
        let children = [
            ("plugin_on", "plugin"),
            ("plugin_guests", "plugin"),
            ("plugin_picks", "provider"),
            ("plugin_storage", "plugin"),
            ("plugin_settings", "plugin"),
            ("plugin_setting_grants", "plugin"),
            ("plugin_timers", "plugin"),
            ("views", "plugin"),
        ];
        add("a.one");
        add("a.two");
        store.write(|tx| tx.execute("DELETE FROM projects WHERE id = 'p_one'", [])).unwrap();
        assert_eq!(rows("plugin_on", "plugin", "a.one"), 1, "the other project's row stays");
        for (table, column) in [("plugin_guests", "plugin"), ("plugin_picks", "provider"), ("views", "plugin")] {
            assert_eq!(rows(table, column, "a.one"), 0, "{table} went with its project");
        }
        assert_eq!(rows("plugin_storage", "plugin", "a.one"), 1, "storage is scoped, not tied to a project row");

        store.write(|tx| tx.execute("DELETE FROM plugins WHERE id = 'a.two'", [])).unwrap();
        for (table, column) in children {
            assert_eq!(rows(table, column, "a.two"), 0, "{table} went with its plugin");
        }
        // A removed row holds no manifest, grants or hash, and keeps its storage.
        let removed = store.write(|tx| {
            tx.execute(
                "UPDATE plugins SET state = 'removed', manifest_json = NULL, manifest_hash = NULL, grants_json = NULL
                 WHERE id = 'a.one'",
                [],
            )
        });
        assert!(removed.is_ok(), "{removed:?}");
        assert_eq!(rows("plugin_storage", "plugin", "a.one"), 1);
        let half = store.write(|tx| tx.execute("UPDATE plugins SET state = 'ok' WHERE id = 'a.one'", []));
        assert!(half.is_err(), "an installed plugin has its manifest");
        let unexplained = store.write(|tx| {
            tx.execute(
                "INSERT INTO plugins (id, version, source_json, first_source, manifest_json, manifest_hash,
                     grants_json, state) VALUES ('a.three', '1.0.0', '{}', '{}', '{}', 'h', '{}', 'revoked')",
                [],
            )
        });
        assert!(unexplained.is_err(), "a revocation says why");
        let columns: Vec<String> = store
            .read(|c| {
                let mut s = c.prepare(
                    "SELECT p.name FROM sqlite_schema m, pragma_table_info(m.name) p
                     WHERE m.type = 'table' AND (m.name LIKE 'plugin%' OR m.name = 'views')",
                )?;
                s.query_map([], |r| r.get(0))?.collect()
            })
            .unwrap();
        assert!(!columns.iter().any(|c| c.contains("secret") || c.contains("token")), "{columns:?}");
    }

    #[test]
    fn a_fresh_store_makes_no_backup() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(store.read(version).unwrap(), known(MIGRATIONS));
        assert!(backups(dir.path()).is_empty());
    }

    #[test]
    fn migrations_apply_to_an_empty_store_and_to_v1() {
        let expected = [
            "agent_detect",
            "agents",
            "allowed_folders",
            "devices",
            "file_rules",
            "files",
            "guest_tabs",
            "guests",
            "invites",
            "layouts",
            "meta",
            "network",
            "page_ports",
            "pages",
            "plugin_guests",
            "plugin_on",
            "plugin_picks",
            "plugin_setting_grants",
            "plugin_settings",
            "plugin_storage",
            "plugin_timers",
            "plugins",
            "projects",
            "recent_folders",
            "room_docs",
            "room_members",
            "room_messages",
            "room_unread",
            "rooms",
            "save_temps",
            "settings",
            "terminals",
            "views",
        ];
        let memory = Store::memory().unwrap();
        assert_eq!(memory.read(version).unwrap(), NOW);
        assert_eq!(memory.read(|c| Ok(tables(c))).unwrap(), expected);

        let dir = tempfile::tempdir().unwrap();
        v1_with_a_row(dir.path());
        let reopened = Store::open(dir.path()).unwrap();
        assert_eq!(reopened.read(version).unwrap(), NOW);
        assert_eq!(reopened.read(|c| Ok(tables(c))).unwrap(), expected);
        let rows: i64 = reopened.read(|c| c.query_row("SELECT count(*) FROM projects", [], |r| r.get(0))).unwrap();
        assert_eq!(rows, 1, "a store at the newest version is opened as it is");
        assert!(backups(dir.path()).is_empty(), "no backup when nothing is pending");
    }

    /// What the person allowed the Browser in an earlier version was asked for showing: it stays, and never becomes a
    /// right to change files.
    #[test]
    fn folders_allowed_before_are_for_showing_only() {
        let dir = tempfile::tempdir().unwrap();
        drop(Store::open_with(dir.path(), &MIGRATIONS[..21]).unwrap());
        {
            let raw = Connection::open(dir.path().join(DB_FILE)).unwrap();
            raw.execute_batch(
                "INSERT INTO projects (id, name, folder, color, open, position, created_at)
                     VALUES ('p1', 'harbor', '/srv/harbor', 'blue', 1, 0, 0);
                 INSERT INTO page_folders (project, folder) VALUES ('p1', '/srv/mocks');",
            )
            .unwrap();
        }
        let store = Store::open(dir.path()).unwrap();
        let row = |r: &rusqlite::Row<'_>| Ok((r.get(0)?, r.get(1)?, r.get(2)?));
        let kept: (String, String, bool) =
            store.read(|c| c.query_row("SELECT project, folder, change FROM allowed_folders", [], row)).unwrap();
        assert_eq!(kept, ("p1".into(), "/srv/mocks".into(), false));
    }

    /// The table of grants is made anew for the new kind: what was granted before stays granted, and goes with its plugin.
    #[test]
    fn what_settings_granted_before_stays_beside_the_new_kind() {
        let dir = tempfile::tempdir().unwrap();
        drop(Store::open(dir.path()).unwrap());
        let insert = |raw: &Connection, key: &str, kind: &str| {
            raw.execute("INSERT INTO plugin_setting_grants VALUES ('dev.a.b', 'app', ?1, ?2, 'v')", [key, kind])
        };
        let plugin = {
            let raw = Connection::open(dir.path().join(DB_FILE)).unwrap();
            let not_null =
                "SELECT group_concat(name), group_concat(CASE type WHEN 'INTEGER' THEN '0' ELSE '''{}''' END)
                FROM pragma_table_info('plugins') WHERE \"notnull\" = 1 AND dflt_value IS NULL AND name <> 'id'";
            let (names, values): (String, String) =
                raw.query_row(not_null, [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
            format!(
                "PRAGMA ignore_check_constraints = 1; INSERT INTO plugins (id, {names}) VALUES ('dev.a.b', {values});
                PRAGMA ignore_check_constraints = 0;"
            )
        };
        let dir = tempfile::tempdir().unwrap();
        drop(Store::open_with(dir.path(), &MIGRATIONS[..23]).unwrap());
        {
            let raw = Connection::open(dir.path().join(DB_FILE)).unwrap();
            raw.execute_batch(&plugin).unwrap();
            for kind in ["folderRead", "folderWrite", "program", "host"] {
                insert(&raw, kind, kind).unwrap();
            }
            assert!(insert(&raw, "model", "server").is_err());
        }
        drop(Store::open(dir.path()).unwrap());
        let raw = Connection::open(dir.path().join(DB_FILE)).unwrap();
        let count = || raw.query_row("SELECT count(*) FROM plugin_setting_grants", [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(count(), 4);
        insert(&raw, "model", "server").unwrap();
        assert!(insert(&raw, "x", "anything").is_err());
        raw.execute_batch("PRAGMA foreign_keys = 1; DELETE FROM plugins;").unwrap();
        assert_eq!(count(), 0);
    }

    /// Nobody can tell whether the person typed in an agent's tab from before: it counts as typed in.
    #[test]
    fn an_earlier_agent_tab_counts_as_typed_in() {
        let dir = tempfile::tempdir().unwrap();
        drop(Store::open_with(dir.path(), &MIGRATIONS[..22]).unwrap());
        {
            let raw = Connection::open(dir.path().join(DB_FILE)).unwrap();
            raw.execute_batch(
                "INSERT INTO projects (id, name, folder, color, open, position, created_at)
                     VALUES ('p1', 'harbor', '/srv/harbor', 'blue', 1, 0, 0);
                 INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (1, 'p1', 'agent', '{}', 0);
                 INSERT INTO agents (terminal_id, agent, origin_json, isolated, run) VALUES (1, 'claude', '{}', 0, 1);",
            )
            .unwrap();
        }
        let store = Store::open(dir.path()).unwrap();
        assert!(store.read(|c| c.query_row("SELECT typed FROM agents", [], |r| r.get::<_, bool>(0))).unwrap());
    }

    #[test]
    fn a_newer_store_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        v1_with_a_row(dir.path());
        let db = dir.path().join(DB_FILE);
        {
            let raw = Connection::open(&db).unwrap();
            raw.pragma_update(None, "user_version", 99).unwrap();
        }
        let listing = |d: &Path| {
            let mut v: Vec<String> =
                fs::read_dir(d).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            v.sort();
            v
        };
        let before = (fs::read(&db).unwrap(), fs::metadata(&db).unwrap().modified().unwrap(), listing(dir.path()));
        // A file system with a coarse clock would hide a write made in the same tick.
        std::thread::sleep(std::time::Duration::from_millis(20));

        let err = Store::open(dir.path()).err().expect("a newer store is refused");
        assert_eq!(err, StoreError::Newer { found: 99, known: known(MIGRATIONS) });
        assert!(err.to_string().contains("this store was written by a newer agentloft"));
        let after = (fs::read(&db).unwrap(), fs::metadata(&db).unwrap().modified().unwrap(), listing(dir.path()));
        assert!(before.0 == after.0, "the file's bytes changed");
        assert_eq!(before.1, after.1, "the file's mtime changed");
        assert_eq!(before.2, after.2, "files appeared or went");
    }

    #[test]
    fn the_header_version_is_sqlites_user_version() {
        let dir = tempfile::tempdir().unwrap();
        v1_with_a_row(dir.path());
        let db = dir.path().join(DB_FILE);
        assert_eq!(version_from_header(&db).unwrap(), NOW);
        for v in [7, -1] {
            Connection::open(&db).unwrap().pragma_update(None, "user_version", v).unwrap();
            assert_eq!(version_from_header(&db).unwrap(), if v < 0 { u32::MAX } else { 7 });
        }
        let empty = dir.path().join("empty");
        fs::write(&empty, b"").unwrap();
        assert_eq!(version_from_header(&empty).unwrap(), 0, "a file created but never written is new");
        let other = dir.path().join("other");
        fs::write(&other, [b'x'; 200]).unwrap();
        assert!(version_from_header(&other).is_err());
    }

    /// A newer daemon that crashed leaves its version in the `-wal` file, past the header: the store opens (SQLite
    /// recovers the WAL), then refuses before migrating anything.
    #[test]
    fn a_newer_version_still_in_the_wal_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        v1_with_a_row(dir.path());
        let db = dir.path().join(DB_FILE);
        let crashed = Connection::open(&db).unwrap();
        crashed.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
        crashed.pragma_update(None, "user_version", 99).unwrap();
        // Never closed, as in a crash: no checkpoint moves the version into the header.
        std::mem::forget(crashed);
        assert_eq!(version_from_header(&db).unwrap(), NOW);
        let err = Store::open(dir.path()).err().expect("refused");
        assert_eq!(err, StoreError::Newer { found: 99, known: known(MIGRATIONS) });
        assert!(backups(dir.path()).is_empty(), "nothing was migrated or backed up");
    }

    #[test]
    fn only_the_last_three_backups_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let steps: Vec<Migration> = (NEXT..=NEXT + 3)
            .map(|v| Migration {
                version: v,
                sql: Box::leak(format!("CREATE TABLE t{v} (x INTEGER) STRICT;").into_boxed_str()),
                then: None,
            })
            .collect();
        v1_with_a_row(dir.path());
        for n in 1..=steps.len() {
            drop(Store::open_with(dir.path(), &with(&steps[..n])).unwrap());
        }
        assert_eq!(
            backups(dir.path()),
            vec![
                format!("{DB_FILE}.bak-v{NEXT}"),
                format!("{DB_FILE}.bak-v{}", NEXT + 1),
                format!("{DB_FILE}.bak-v{}", NEXT + 2)
            ]
        );
    }

    #[test]
    fn a_leftover_temporary_backup_is_replaced() {
        let dir = tempfile::tempdir().unwrap();
        v1_with_a_row(dir.path());
        let db = dir.path().join(DB_FILE);
        let mut stale = backup_path(&db, NOW).into_os_string();
        stale.push(".tmp");
        fs::write(&stale, b"left by a crash").unwrap();
        drop(Store::open_with(dir.path(), &with(&[TEST_V2])).unwrap());
        assert_eq!(backups(dir.path()), vec![format!("{DB_FILE}.bak-v{NOW}")]);
    }
}
