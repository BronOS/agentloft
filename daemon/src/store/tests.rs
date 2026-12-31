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
    assert_eq!((name.as_str(), trusted, hash), ("This computer", 1, None));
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
            "INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (1, 'p_one', 'robot', '{}', 0)",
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
                 INSERT INTO layouts (project_id, doc_json) VALUES ('p_one', '{}');
                 INSERT INTO invites (id, project_id, name, scope, token_hash, expires_at) VALUES ('i1', 'p_one', 'g', 'only', randomblob(32), 0);
                 INSERT INTO guests (id, project_id, name, scope, token_hash, invite_id, created_at) VALUES ('g1', 'p_one', 'g', 'only', randomblob(32), 'i1', 0);
                 INSERT INTO guest_tabs (guest_id, terminal_id) VALUES ('g1', 1);",
            )
        })
        .unwrap();
    store.write(|tx| tx.execute("DELETE FROM projects WHERE id = 'p_one'", [])).unwrap();
    for table in ["terminals", "layouts", "invites", "guests", "guest_tabs"] {
        assert_eq!(count(&store, &format!("SELECT count(*) FROM {table}")), 0, "{table}");
    }
}

#[test]
fn closing_a_terminal_removes_its_guest_rows() {
    let store = Store::memory().unwrap();
    store
        .write(|tx| {
            tx.execute(PROJECT, [])?;
            tx.execute_batch(
                "INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (1, 'p_one', 'shell', '{}', 0);
                 INSERT INTO guests (id, project_id, name, scope, token_hash, created_at) VALUES ('g1', 'p_one', 'g', 'only', randomblob(32), 0);
                 INSERT INTO guest_tabs (guest_id, terminal_id) VALUES ('g1', 1);",
            )
        })
        .unwrap();
    store.write(|tx| tx.execute("DELETE FROM terminals WHERE id = 1", [])).unwrap();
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

// ── Schema 3 ───────────────────────────────────────────────────────────────────────────────────────────────────────

/// A schema 2 store in `dir` (a 3.1 install) with `sql` run in it, closed again.
fn schema_2(dir: &Path, sql: &str) {
    let store = Store::open_with(dir, &migrate::MIGRATIONS[..2]).unwrap();
    store.write(|tx| tx.execute_batch(sql)).unwrap();
}

fn setting(store: &Store, key: &str) -> serde_json::Value {
    let text: String =
        store.read(|c| c.query_row("SELECT value_json FROM settings WHERE key = ?1", [key], |r| r.get(0))).unwrap();
    serde_json::from_str(&text).unwrap()
}

fn menu_of(store: &Store) -> Vec<agentloft_protocol::MenuEntry> {
    serde_json::from_value(setting(store, "newTabMenu")).expect("the migrated menu reads as this build's")
}

fn menu_sql(menu: serde_json::Value) -> String {
    format!("INSERT INTO settings (key, value_json) VALUES ('newTabMenu', '{menu}');")
}

#[test]
fn schema_2_becomes_layouts_in_order() {
    use agentloft_protocol::TerminalId;
    let dir = tempfile::tempdir().unwrap();
    schema_2(
        dir.path(),
        &format!(
            "{PROJECT};
             INSERT INTO projects (id, name, folder, color, open, position, created_at)
                 VALUES ('p_two', 'two', '/two', 'red', 1, 1, 0);
             INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (1, 'p_one', 'shell', '{{}}', 0);
             INSERT INTO terminals (id, project_id, kind, opened_by, created_at) VALUES (2, 'p_one', 'shell', '{{}}', 0);
             INSERT INTO terminals (id, project_id, kind, argv_json, opened_by, created_at)
                 VALUES (3, 'p_one', 'command', '[\"top\"]', '{{}}', 0);
             INSERT INTO tabs (project_id, terminal_id, position) VALUES ('p_one', 1, 2);
             INSERT INTO tabs (project_id, terminal_id, position) VALUES ('p_one', 2, 0);
             INSERT INTO tabs (project_id, terminal_id, position) VALUES ('p_one', 3, 1);"
        ),
    );
    let store = Store::open(dir.path()).unwrap();
    assert!(migrate::backup_path(&dir.path().join(DB_FILE), 2).exists(), "a backup first");
    let doc = |p: &str| -> String {
        store.read(|c| c.query_row("SELECT doc_json FROM layouts WHERE project_id = ?1", [p], |r| r.get(0))).unwrap()
    };
    let ids = |v: &[u32]| v.iter().map(|&i| TerminalId(i)).collect::<Vec<_>>();
    let mut mint = || panic!("a migrated layout has no node to name");
    let (one, moved) = crate::layout::repair(
        &doc("p_one"),
        &ids(&[1, 2, 3]),
        &Default::default(),
        &Default::default(),
        &Default::default(),
        &Default::default(),
        &mut mint,
    );
    assert_eq!(one, crate::layout::flat(&ids(&[2, 3, 1])), "the tabs' order, every one in the main area");
    assert!(moved.is_empty(), "nothing to repair");
    let (two, moved) = crate::layout::repair(
        &doc("p_two"),
        &[],
        &Default::default(),
        &Default::default(),
        &Default::default(),
        &Default::default(),
        &mut mint,
    );
    assert_eq!((two, moved), (crate::layout::flat(&[]), vec![]), "a project without tabs has an empty layout");
    let tabs: i64 = count(&store, "SELECT count(*) FROM sqlite_schema WHERE name = 'tabs'");
    assert_eq!(tabs, 0, "the tabs table is gone");
    assert_eq!(count(&store, "SELECT count(*) FROM terminals"), 3, "every terminal stays");
}

#[test]
fn only_plain_agent_entries_turn_into_agents() {
    use agentloft_protocol::Launch;
    let dir = tempfile::tempdir().unwrap();
    let entry = |id: &str, argv: serde_json::Value| serde_json::json!({ "id": id, "label": id, "launch": { "kind": "command", "argv": argv }, "scope": "all" });
    let menu = serde_json::json!([
        { "id": "shell", "label": "Shell", "launch": { "kind": "shell" }, "scope": "all" },
        entry("claude", serde_json::json!(["claude"])),
        entry("codex", serde_json::json!(["codex"])),
        entry("opus", serde_json::json!(["claude", "--model", "opus"])),
        entry("path", serde_json::json!(["/usr/local/bin/claude"])),
        entry("spaced", serde_json::json!(["codex "])),
    ]);
    schema_2(dir.path(), &menu_sql(menu));
    let store = Store::open(dir.path()).unwrap();
    let launches: Vec<(String, Launch)> = menu_of(&store).into_iter().map(|e| (e.id, e.launch)).collect();
    let agent = |a: &str| Launch::Agent { agent: agentloft_protocol::AgentId(a.into()), model: None, effort: None };
    let command = |argv: &[&str]| Launch::Command { argv: argv.iter().map(|s| s.to_string()).collect() };
    assert_eq!(
        launches,
        vec![
            ("shell".into(), Launch::Shell),
            ("claude".into(), agent("claude")),
            ("codex".into(), agent("codex")),
            ("opus".into(), command(&["claude", "--model", "opus"])),
            ("path".into(), command(&["/usr/local/bin/claude"])),
            ("spaced".into(), command(&["codex "])),
            ("quick".into(), Launch::Shell),
        ]
    );
}

#[test]
fn a_persons_quick_entry_is_renamed() {
    use agentloft_protocol::{EntryPlace, Shortcut};
    let dir = tempfile::tempdir().unwrap();
    let mine = Shortcut { code: "KeyH".into(), ctrl: true, alt: false, shift: false, meta: false };
    let menu = serde_json::json!([
        { "id": "shell", "label": "Shell", "launch": { "kind": "shell" }, "scope": "all" },
        { "id": "quick", "label": "htop", "launch": { "kind": "command", "argv": ["htop"] }, "scope": "all",
          "shortcut": mine },
    ]);
    schema_2(
        dir.path(),
        &format!("{} INSERT INTO settings (key, value_json) VALUES ('newTabDefault', '\"quick\"');", menu_sql(menu)),
    );
    let store = Store::open(dir.path()).unwrap();
    let menu = menu_of(&store);
    let theirs = menu.iter().find(|e| e.label == "htop").expect("the person's entry stays");
    assert_ne!(theirs.id, "quick", "under a fresh id");
    assert_eq!(theirs.launch, crate::ports::Launch::Command { argv: vec!["htop".into()] });
    assert_eq!(theirs.shortcut.as_ref(), Some(&mine), "with its shortcut");
    assert_eq!(setting(&store, "newTabDefault"), serde_json::json!(theirs.id), "the default follows it");
    let quick = menu.iter().find(|e| e.id == "quick").expect("the quick terminal is added");
    let seeded = crate::domain::settings::defaults().new_tab_menu.into_iter().find(|e| e.id == "quick").unwrap();
    assert_eq!(quick, &seeded, "as a new install has it");
    assert_eq!((quick.launch.clone(), quick.place), (crate::ports::Launch::Shell, EntryPlace::Overlay));
}

#[test]
fn the_quick_chord_a_person_holds_stays_theirs() {
    let dir = tempfile::tempdir().unwrap();
    let menu = serde_json::json!([
        { "id": "shell", "label": "Shell", "launch": { "kind": "shell" }, "scope": "all",
          "shortcut": { "code": "Backquote", "ctrl": true, "alt": false, "shift": false, "meta": false } },
    ]);
    schema_2(dir.path(), &menu_sql(menu));
    let store = Store::open(dir.path()).unwrap();
    let menu = menu_of(&store);
    assert!(menu[0].shortcut.is_some(), "the person's entry keeps Ctrl+`");
    assert_eq!(menu.iter().find(|e| e.id == "quick").map(|e| e.shortcut.clone()), Some(None), "the seed goes without");
}

#[test]
fn only_menlo_becomes_the_built_in_font() {
    for (stored, migrated) in
        [("Menlo", "JetBrains Mono"), ("Menlo Bold", "Menlo Bold"), ("Fira Code", "Fira Code"), ("menlo", "menlo")]
    {
        let dir = tempfile::tempdir().unwrap();
        schema_2(dir.path(), &format!("INSERT INTO settings (key, value_json) VALUES ('termFont', '\"{stored}\"');"));
        let store = Store::open(dir.path()).unwrap();
        assert_eq!(setting(&store, "termFont"), serde_json::json!(migrated), "{stored}");
    }
}

// ── Schema 25 ──────────────────────────────────────────────────────────────────────────────────────────────────────

/// A store of 0.12.1 with agent tabs in it opens: they are there as they were, none an installer's.
#[test]
fn a_store_of_0_12_1_keeps_its_agent_tabs() {
    use crate::ports::{Launch, Model as _, Records as _};
    use agentloft_protocol::TerminalId;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_with(dir.path(), &migrate::MIGRATIONS[..24]).unwrap();
    let sql = format!(
        "{PROJECT};
         INSERT INTO terminals (id, project_id, kind, argv_json, title, opened_by, created_at, agent) VALUES
             (1, 'p_one', 'agent', NULL, 'Claude Code', '{{}}', 0, 'claude'),
             (2, 'p_one', 'command', '[\"top\"]', NULL, '{{}}', 0, NULL),
             (3, 'p_one', 'agent', NULL, 'reviewer', '{{}}', 0, 'codex');
         INSERT INTO agents (terminal_id, adapter, agent, origin_json, isolated, session, run, label, mark, typed) VALUES
             (1, 'agentloft.claude', 'claude', '{{\"kind\":\"owner\"}}', 0, 's-1', 4, 'Claude Code', 'C', 1),
             (3, 'agentloft.codex', 'codex', '{{\"kind\":\"owner\"}}', 0, NULL, 1, 'Codex', 'X', 0);"
    );
    store.write(|tx| tx.execute_batch(&sql)).unwrap();
    drop(store);
    let d = crate::domain::SqlDomains::open(dir.path(), std::sync::Arc::new(crate::ports::SystemClock)).unwrap();
    assert!(migrate::backup_path(&dir.path().join(DB_FILE), 24).exists(), "a backup first");
    let tabs = d.terminal_records();
    assert_eq!(tabs.iter().map(|t| t.id).collect::<Vec<_>>(), [1, 2, 3].map(TerminalId));
    assert!(tabs.iter().all(|t| t.install.is_none()), "{tabs:?}");
    assert!(matches!(&tabs[0].launch, Launch::Agent { agent, .. } if agent.0 == "claude"), "{:?}", tabs[0]);
    assert_eq!(tabs[2].title.as_deref(), Some("reviewer"));
    let row = d.agent_row(TerminalId(1)).unwrap();
    assert_eq!((row.run, row.typed, row.session.is_some()), (4, true, true));
}
