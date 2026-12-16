use super::*;
use std::os::unix::fs::PermissionsExt;

fn mode(path: &Path) -> u32 {
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

fn count(store: &Store, sql: &str) -> i64 {
    store.read(|c| c.query_row(sql, [], |r| r.get(0))).unwrap()
}

const PROJECT: &str = "INSERT INTO projects (id, name, folder, color, open, position, created_at)
                       VALUES ('p_one', 'one', '/one', 'blue', 1, 0, 0)";

#[test]
fn two_daemons_on_one_folder_are_locked() {
    let dir = tempfile::tempdir().unwrap();
    let first = Store::open(dir.path()).unwrap();
    assert_eq!(Store::open(dir.path()).err(), Some(StoreError::Locked));
    assert_eq!(StoreError::Locked.to_string(), "another agentloft uses this folder");
    drop(first);
    Store::open(dir.path()).expect("the lock goes with the store");
}

/// A lock released while `open` waits (as when a forked child execs and drops its copy) is taken, not refused.
#[test]
fn a_lock_released_within_the_wait_is_taken() {
    let dir = tempfile::tempdir().unwrap();
    let first = Store::open(dir.path()).unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(LOCK_WAIT / 5);
        drop(first);
    });
    Store::open(dir.path()).expect("taken once released");
    release.join().unwrap();
}

#[test]
fn the_store_files_are_private() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    store.write(|tx| tx.execute(PROJECT, [])).unwrap();
    for name in [DB_FILE, LOCK_FILE, "agentloft.db-wal", "agentloft.db-shm"] {
        assert_eq!(mode(&dir.path().join(name)), 0o600, "{name}");
    }
    let journal: String = store.read(|c| c.pragma_query_value(None, "journal_mode", |r| r.get(0))).unwrap();
    assert_eq!(journal, "wal");
    let fk: i64 = store.read(|c| c.pragma_query_value(None, "foreign_keys", |r| r.get(0))).unwrap();
    assert_eq!(fk, 1);
}

#[test]
fn a_failed_write_rolls_back_whole() {
    let store = Store::memory().unwrap();
    let err = store
        .write(|tx| {
            tx.execute(PROJECT, [])?;
            tx.execute("INSERT INTO nowhere VALUES (1)", [])
        })
        .unwrap_err();
    assert!(matches!(err, StoreError::Sql(_)), "{err:?}");
    assert_eq!(count(&store, "SELECT count(*) FROM projects"), 0);
}

/// The fault the domain tests inject: SQLite's own commit fails, and nothing of the transaction stays.
#[test]
fn a_failed_commit_keeps_nothing() {
    let store = Store::memory().unwrap();
    store.fail_commits(true);
    let err = store.write(|tx| tx.execute(PROJECT, [])).unwrap_err();
    assert!(matches!(err, StoreError::Sql(_)), "{err:?}");
    assert_eq!(count(&store, "SELECT count(*) FROM projects"), 0);
    store.fail_commits(false);
    store.write(|tx| tx.execute(PROJECT, [])).unwrap();
    assert_eq!(count(&store, "SELECT count(*) FROM projects"), 1);
}

#[test]
fn every_use_of_the_connection_is_counted() {
    let store = Store::memory().unwrap();
    let before = store.accesses();
    let _ = count(&store, "SELECT 1");
    store.write(|tx| tx.execute(PROJECT, [])).unwrap();
    assert_eq!(store.accesses(), before + 2);
}

#[test]
fn the_local_device_is_seeded_trusted_without_a_hash() {
    let store = Store::memory().unwrap();
    let (name, trusted, hash): (String, i64, Option<Vec<u8>>) = store
        .read(|c| {
            c.query_row("SELECT name, trusted, token_hash FROM devices WHERE id = 'local'", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
        })
        .unwrap();
    assert_eq!((name.as_str(), trusted, hash), ("This Mac", 1, None));
    // Any other device needs a hash.
    let err = store
        .write(|tx| tx.execute("INSERT INTO devices (id, name, trusted, created_at) VALUES ('d_x', 'x', 0, 0)", []));
    assert!(err.is_err());
    assert_eq!(count(&store, "SELECT count(*) FROM meta WHERE key IN ('install_id', 'next_terminal_id')"), 2);
}

#[test]
fn the_schema_refuses_what_it_must() {
    let store = Store::memory().unwrap();
    store.write(|tx| tx.execute(PROJECT, [])).unwrap();
    let refused = [
        (
            "a colour outside the eight",
            "INSERT INTO projects (id, name, folder, color, open, position, created_at) VALUES ('p2', 'n', '/two', 'pink', 1, 1, 0)",
        ),
        (
            "a second project on one folder",
            "INSERT INTO projects (id, name, folder, color, open, position, created_at) VALUES ('p2', 'n', '/one', 'red', 1, 1, 0)",
        ),
        (
            "terminal id 0",
            "INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (0, 'p_one', 'shell', '{}', 0)",
        ),
        (
            "a terminal id past u32",
            "INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (4294967296, 'p_one', 'shell', '{}', 0)",
        ),
        (
            "an unknown kind",
            "INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (1, 'p_one', 'agent', '{}', 0)",
        ),
        (
            "a command without argv",
            "INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (1, 'p_one', 'command', '{}', 0)",
        ),
        (
            "a shell with argv",
            "INSERT INTO terminals (id, project_id, kind, argv_json, opened_by, created_at) VALUES (1, 'p_one', 'shell', '[\"zsh\"]', '{}', 0)",
        ),
        (
            "a terminal of no project",
            "INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (1, 'p_none', 'shell', '{}', 0)",
        ),
        (
            "a guest who can type",
            "INSERT INTO guests (id, project_id, name, scope, write, token_hash, created_at) VALUES ('g1', 'p_one', 'g', 'all', 1, zeroblob(32), 0)",
        ),
        (
            "a short token hash",
            "INSERT INTO guests (id, project_id, name, scope, token_hash, created_at) VALUES ('g1', 'p_one', 'g', 'all', zeroblob(31), 0)",
        ),
        (
            "an unknown scope",
            "INSERT INTO invites (id, project_id, name, scope, token_hash, expires_at) VALUES ('i1', 'p_one', 'g', 'some', zeroblob(32), 0)",
        ),
    ];
    for (what, sql) in refused {
        assert!(store.write(|tx| tx.execute(sql, [])).is_err(), "the store took {what}");
    }
    store
        .write(|tx| tx.execute("INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (4294967295, 'p_one', 'shell', '{}', 0)", []))
        .expect("the largest u32 is a terminal id");
}

#[test]
fn removing_a_project_removes_its_rows() {
    let store = Store::memory().unwrap();
    store
        .write(|tx| {
            tx.execute(PROJECT, [])?;
            tx.execute_batch(
                "INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (1, 'p_one', 'shell', '{}', 0);
                 INSERT INTO tabs (project_id, terminal_id, position) VALUES ('p_one', 1, 0);
                 INSERT INTO invites (id, project_id, name, scope, token_hash, expires_at) VALUES ('i1', 'p_one', 'g', 'only', randomblob(32), 0);
                 INSERT INTO guests (id, project_id, name, scope, token_hash, invite_id, created_at) VALUES ('g1', 'p_one', 'g', 'only', randomblob(32), 'i1', 0);
                 INSERT INTO guest_tabs (guest_id, terminal_id) VALUES ('g1', 1);",
            )
        })
        .unwrap();
    store.write(|tx| tx.execute("DELETE FROM projects WHERE id = 'p_one'", [])).unwrap();
    for table in ["terminals", "tabs", "invites", "guests", "guest_tabs"] {
        assert_eq!(count(&store, &format!("SELECT count(*) FROM {table}")), 0, "{table}");
    }
}

#[test]
fn closing_a_terminal_removes_its_tab_and_guest_rows() {
    let store = Store::memory().unwrap();
    store
        .write(|tx| {
            tx.execute(PROJECT, [])?;
            tx.execute_batch(
                "INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (1, 'p_one', 'shell', '{}', 0);
                 INSERT INTO tabs (project_id, terminal_id, position) VALUES ('p_one', 1, 0);
                 INSERT INTO guests (id, project_id, name, scope, token_hash, created_at) VALUES ('g1', 'p_one', 'g', 'only', randomblob(32), 0);
                 INSERT INTO guest_tabs (guest_id, terminal_id) VALUES ('g1', 1);",
            )
        })
        .unwrap();
    store.write(|tx| tx.execute("DELETE FROM terminals WHERE id = 1", [])).unwrap();
    assert_eq!(count(&store, "SELECT count(*) FROM tabs"), 0);
    assert_eq!(count(&store, "SELECT count(*) FROM guest_tabs"), 0);
    assert_eq!(count(&store, "SELECT count(*) FROM guests"), 1, "the guest stays, with an empty scope");
}

/// Tests never touch the person's data: nothing in the store or the domains picks a folder by itself. The data folder
/// is resolved once, by the daemon's entry point, and handed in.
#[test]
fn no_default_path_in_store_or_domain() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    // Built from pieces, so this file does not match itself.
    let needles = [
        ["AGENTLOFT_", "DATA_DIR"].concat(),
        ["data", "_dir("].concat(),
        ["home", "_dir"].concat(),
        ["Application", " Support"].concat(),
        ["XDG_", "DATA_HOME"].concat(),
        ["env::", "var"].concat(),
        ["\"", "HOME\""].concat(),
    ];
    let mut checked = 0;
    for sub in ["store", "domain"] {
        let Ok(entries) = std::fs::read_dir(root.join(sub)) else { continue };
        for entry in entries {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|e| e == "rs") {
                let text = std::fs::read_to_string(&path).unwrap();
                for needle in &needles {
                    assert!(!text.contains(needle.as_str()), "{} mentions {needle}", path.display());
                }
                checked += 1;
            }
        }
    }
    assert!(checked >= 3, "the scan found the store's files ({checked})");
}
