//! Settings: typed keys, one row each (`settings(key, value_json)`). A key the store holds but this build does not
//! know is ignored and logged; a known key whose value no longer reads falls back to its default.

use std::collections::BTreeSet;

use agentloft_protocol::{
    CloseOnExit, EntryPlace, KeyPreset, MenuEntry, MenuScope, Preset, Scheme, SettingChange, Settings, SettingsChanged,
    Theme, WhenAppQuits,
};
use rusqlite::{Connection, params};

use super::{Mem, SqlDomains, name_ok};
use crate::ports::{DomainError, Launch, SettingsStore};

/// The id of the menu entry that starts the login shell; `newTabDefault` may always name it.
pub const SHELL: &str = "shell";
/// The terminal font sizes accepted, in CSS pixels.
const TERM_SIZES: std::ops::RangeInclusive<u16> = 8..=32;
/// A menu entry's label and id lengths, in characters.
const MAX_LABEL: usize = 60;
const MAX_ENTRY_ID: usize = 64;

/// The settings of a new install (the settings mock-up's defaults). `claude` and `codex` are plain commands the
/// person may edit or delete: no behaviour hangs on them.
pub fn defaults() -> Settings {
    let entry = |id: &str, label: &str, launch| MenuEntry {
        id: id.into(),
        label: label.into(),
        launch,
        scope: MenuScope::All,
        place: EntryPlace::Tab,
        size: None,
        shortcut: None,
    };
    let command = |p: &str| Launch::Command { argv: vec![p.into()] };
    Settings {
        theme: Theme::Hearth,
        scheme: Scheme::System,
        term_font: "Menlo".into(),
        term_size: 13,
        cursor_blink: false,
        new_tab_menu: vec![
            entry(SHELL, "Shell", Launch::Shell),
            entry("claude", "claude", command("claude")),
            entry("codex", "codex", command("codex")),
        ],
        new_tab_default: SHELL.into(),
        switch_to_opened: true,
        close_on_exit: CloseOnExit::Success,
        overlay_size: 90,
        key_preset: KeyPreset { mac: Preset::Cmd, other: Preset::Ctrl },
        when_app_quits: WhenAppQuits::Keep,
    }
}

/// The overlay sizes the setting takes, percent of the window.
pub const OVERLAY_SIZES: [u8; 5] = [100, 90, 80, 70, 60];

/// Every setting as stored: one key per field, named as on the wire.
fn rows(s: &Settings) -> Vec<(&'static str, serde_json::Value)> {
    fn v<T: serde::Serialize>(x: &T) -> serde_json::Value {
        serde_json::to_value(x).unwrap_or(serde_json::Value::Null)
    }
    vec![
        ("theme", v(&s.theme)),
        ("scheme", v(&s.scheme)),
        ("termFont", v(&s.term_font)),
        ("termSize", v(&s.term_size)),
        ("cursorBlink", v(&s.cursor_blink)),
        ("newTabMenu", v(&s.new_tab_menu)),
        ("newTabDefault", v(&s.new_tab_default)),
        ("switchToOpened", v(&s.switch_to_opened)),
        ("closeOnExit", v(&s.close_on_exit)),
        ("overlaySize", v(&s.overlay_size)),
        ("keyPreset", v(&s.key_preset)),
        ("whenAppQuits", v(&s.when_app_quits)),
    ]
}

/// Writes every setting.
pub(super) fn save(tx: &Connection, s: &Settings) -> rusqlite::Result<()> {
    for (key, value) in rows(s) {
        tx.execute(
            "INSERT INTO settings (key, value_json) VALUES (?1, ?2)
             ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json",
            params![key, value.to_string()],
        )?;
    }
    Ok(())
}

/// Reads the settings: the defaults, with each stored key that reads laid over them.
pub(super) fn load(c: &Connection) -> rusqlite::Result<Settings> {
    let mut s = defaults();
    let mut stmt = c.prepare("SELECT key, value_json FROM settings ORDER BY key")?;
    let rows: Vec<(String, String)> = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?;
    for (key, text) in rows {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
            eprintln!("settings: {key} does not read; its default stays");
            continue;
        };
        let mut obj = serde_json::Map::new();
        obj.insert("key".into(), serde_json::Value::String(key.clone()));
        obj.insert("value".into(), value);
        match serde_json::from_value::<SettingChange>(serde_json::Value::Object(obj)) {
            Ok(change) => apply(&mut s, change),
            Err(_) => {
                eprintln!("settings: {key} is not a setting this build knows, or its value does not read; ignored")
            }
        }
    }
    keep_default(&mut s);
    Ok(s)
}

fn apply(s: &mut Settings, change: SettingChange) {
    match change {
        SettingChange::Theme(v) => s.theme = v,
        SettingChange::Scheme(v) => s.scheme = v,
        SettingChange::TermFont(v) => s.term_font = v,
        SettingChange::TermSize(v) => s.term_size = v,
        SettingChange::CursorBlink(v) => s.cursor_blink = v,
        SettingChange::NewTabMenu(v) => s.new_tab_menu = v,
        SettingChange::NewTabDefault(v) => s.new_tab_default = v,
        SettingChange::SwitchToOpened(v) => s.switch_to_opened = v,
        SettingChange::CloseOnExit(v) => s.close_on_exit = v,
        SettingChange::OverlaySize(v) => s.overlay_size = v,
        SettingChange::KeyPreset(v) => s.key_preset = v,
        SettingChange::WhenAppQuits(v) => s.when_app_quits = v,
    }
}

/// `newTabDefault` names the shell or an entry in the menu; if its entry went, the shell.
pub(super) fn keep_default(s: &mut Settings) {
    if s.new_tab_default != SHELL && !s.new_tab_menu.iter().any(|e| e.id == s.new_tab_default) {
        s.new_tab_default = SHELL.into();
    }
}

/// The checks serde cannot make: ranges, lengths and references.
fn check(m: &Mem, change: &SettingChange) -> Result<(), DomainError> {
    let invalid = |why: String| Err(DomainError::Invalid(why));
    match change {
        SettingChange::TermSize(v) if !TERM_SIZES.contains(v) => {
            invalid(format!("termSize is {} to {}", TERM_SIZES.start(), TERM_SIZES.end()))
        }
        SettingChange::TermFont(v) => name_ok(v).map(drop),
        SettingChange::OverlaySize(v) if !OVERLAY_SIZES.contains(v) => {
            invalid("overlaySize is 100, 90, 80, 70 or 60".into())
        }
        SettingChange::NewTabMenu(entries) => {
            let mut ids = BTreeSet::new();
            for e in entries {
                let label = e.label.trim().chars().count();
                if label == 0 || label > MAX_LABEL {
                    return invalid(format!("a menu label is 1 to {MAX_LABEL} characters"));
                }
                let id = e.id.chars().count();
                if id == 0 || id > MAX_ENTRY_ID {
                    return invalid(format!("a menu entry's id is 1 to {MAX_ENTRY_ID} characters"));
                }
                if !ids.insert(e.id.as_str()) {
                    return invalid(format!("two menu entries are {}", e.id));
                }
                if let Launch::Command { argv } = &e.launch
                    && argv.first().is_none_or(|p| p.is_empty())
                {
                    return invalid(format!("the entry {} needs a program", e.label));
                }
                if let MenuScope::Project(p) = &e.scope
                    && m.project(p).is_none()
                {
                    return invalid(format!("the entry {} names a project that does not exist", e.label));
                }
            }
            Ok(())
        }
        SettingChange::NewTabDefault(id) => {
            if id != SHELL && !m.settings.new_tab_menu.iter().any(|e| &e.id == id) {
                return invalid(format!("no menu entry {id}"));
            }
            Ok(())
        }
        SettingChange::TermSize(_)
        | SettingChange::Theme(_)
        | SettingChange::Scheme(_)
        | SettingChange::CursorBlink(_)
        | SettingChange::SwitchToOpened(_)
        | SettingChange::CloseOnExit(_)
        | SettingChange::OverlaySize(_)
        | SettingChange::KeyPreset(_)
        | SettingChange::WhenAppQuits(_) => Ok(()),
    }
}

impl SettingsStore for SqlDomains {
    fn set(&self, change: SettingChange) -> Result<Settings, DomainError> {
        let _emit = self.emitting();
        let settings = {
            let mut m = self.write();
            check(&m, &change)?;
            let mut s = m.settings.clone();
            let change = match change {
                SettingChange::TermFont(v) => SettingChange::TermFont(v.trim().to_string()),
                SettingChange::NewTabMenu(entries) => SettingChange::NewTabMenu(
                    entries.into_iter().map(|e| MenuEntry { label: e.label.trim().to_string(), ..e }).collect(),
                ),
                other => other,
            };
            apply(&mut s, change);
            keep_default(&mut s);
            self.store.transact(|tx| {
                save(tx, &s)?;
                Ok::<_, DomainError>(())
            })?;
            m.settings = s.clone();
            s
        };
        self.send::<SettingsChanged>(&settings);
        Ok(settings)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use agentloft_protocol::ProjectId;

    use super::*;
    use crate::ports::fake::FixedClock;
    use crate::ports::{Model, Projects, Time};

    fn domains() -> SqlDomains {
        SqlDomains::memory(Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))))).unwrap()
    }

    fn entry(id: &str, label: &str, launch: Launch, scope: MenuScope) -> MenuEntry {
        MenuEntry {
            id: id.into(),
            label: label.into(),
            launch,
            scope,
            place: Default::default(),
            size: None,
            shortcut: None,
        }
    }

    #[test]
    fn a_new_install_has_the_mock_up_s_defaults() {
        let s = domains().snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap();
        assert_eq!((s.theme, s.scheme), (Theme::Hearth, Scheme::System));
        assert_eq!((s.term_font.as_str(), s.term_size, s.cursor_blink, s.switch_to_opened), ("Menlo", 13, false, true));
        let ids: Vec<_> = s.new_tab_menu.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, ["shell", "claude", "codex"]);
        assert_eq!(s.new_tab_menu[1].launch, Launch::Command { argv: vec!["claude".into()] });
        assert_eq!(s.new_tab_default, "shell");
    }

    #[test]
    fn out_of_range_and_dangling_values_are_bad_params() {
        let d = domains();
        let work = tempfile::tempdir().unwrap();
        let p = d.add(work.path().to_path_buf()).unwrap().id;
        let shell = |id: &str| entry(id, id, Launch::Shell, MenuScope::All);
        let bad = [
            SettingChange::TermSize(7),
            SettingChange::TermSize(33),
            SettingChange::TermFont("  ".into()),
            SettingChange::NewTabDefault("nowhere".into()),
            SettingChange::NewTabMenu(vec![entry("a", "", Launch::Shell, MenuScope::All)]),
            SettingChange::NewTabMenu(vec![entry("a", &"x".repeat(61), Launch::Shell, MenuScope::All)]),
            SettingChange::NewTabMenu(vec![shell("")]),
            SettingChange::NewTabMenu(vec![shell(&"i".repeat(65))]),
            SettingChange::NewTabMenu(vec![shell("a"), shell("a")]),
            SettingChange::NewTabMenu(vec![entry("a", "a", Launch::Command { argv: vec![] }, MenuScope::All)]),
            SettingChange::NewTabMenu(vec![entry("a", "a", Launch::Command { argv: vec!["".into()] }, MenuScope::All)]),
            SettingChange::NewTabMenu(vec![entry(
                "a",
                "a",
                Launch::Shell,
                MenuScope::Project(ProjectId("p_gone".into())),
            )]),
        ];
        let before = d.snapshot(&crate::domain::AllRunning, &mut || 0).settings;
        for change in bad {
            let err = d.set(change.clone()).unwrap_err();
            assert!(matches!(err, DomainError::Invalid(_)), "{change:?}: {err:?}");
            let handler: crate::router::HandlerError = err.into();
            assert_eq!(handler.0.code, agentloft_protocol::ErrorCode::BadParams, "{change:?}");
        }
        assert_eq!(d.snapshot(&crate::domain::AllRunning, &mut || 0).settings, before, "nothing changed");

        // The edges are accepted.
        d.set(SettingChange::TermSize(8)).unwrap();
        d.set(SettingChange::TermSize(32)).unwrap();
        let here = entry("here", &"x".repeat(60), Launch::Shell, MenuScope::Project(p));
        d.set(SettingChange::NewTabMenu(vec![entry(&"i".repeat(64), "Shell", Launch::Shell, MenuScope::All), here]))
            .unwrap();
        d.set(SettingChange::NewTabDefault("here".into())).unwrap();
        d.set(SettingChange::NewTabDefault(SHELL.into())).expect("the shell is always a default");
    }

    #[test]
    fn settings_survive_a_reopen_and_an_unknown_key_is_ignored() {
        let data = tempfile::tempdir().unwrap();
        let clock = Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))));
        let before = {
            let d = SqlDomains::open(data.path(), clock.clone()).unwrap();
            d.set(SettingChange::Theme(Theme::Sage)).unwrap();
            d.set(SettingChange::TermSize(16)).unwrap();
            d.set(SettingChange::CloseOnExit(CloseOnExit::Never)).unwrap();
            d.set(SettingChange::NewTabMenu(vec![entry(
                "vim",
                "Vim",
                Launch::Command { argv: vec!["vim".into()] },
                MenuScope::All,
            )]))
            .unwrap();
            let s = d.set(SettingChange::NewTabDefault("vim".into())).unwrap();
            d.store()
                .write(|tx| {
                    tx.execute("INSERT INTO settings (key, value_json) VALUES ('fromTheFuture', '1')", [])?;
                    tx.execute("UPDATE settings SET value_json = '\"loud\"' WHERE key = 'scheme'", [])
                })
                .unwrap();
            s
        };
        let d = SqlDomains::open(data.path(), clock).unwrap();
        let after = d.snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap();
        assert_eq!(
            after,
            Settings { scheme: Scheme::System, ..before },
            "an unreadable value falls back to its default"
        );
    }

    /// A store saved before closeOnExit existed has no row for it, and the try-out stored it as a bool: both read as
    /// the default, and the other settings as saved.
    #[test]
    fn a_missing_or_old_close_on_exit_reads_as_the_default() {
        for old in [None, Some("true"), Some("false"), Some("\"sometimes\"")] {
            let data = tempfile::tempdir().unwrap();
            let clock = Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))));
            {
                let d = SqlDomains::open(data.path(), clock.clone()).unwrap();
                d.set(SettingChange::CloseOnExit(CloseOnExit::Never)).unwrap();
                d.set(SettingChange::TermSize(16)).unwrap();
                d.store()
                    .write(|tx| match old {
                        None => tx.execute("DELETE FROM settings WHERE key = 'closeOnExit'", []),
                        Some(v) => tx.execute("UPDATE settings SET value_json = ?1 WHERE key = 'closeOnExit'", [v]),
                    })
                    .unwrap();
            }
            let d = SqlDomains::open(data.path(), clock).unwrap();
            let s = d.snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap();
            assert_eq!((s.close_on_exit, s.term_size), (CloseOnExit::Success, 16), "{old:?}");
        }
    }

    #[test]
    fn dropping_the_default_s_entry_falls_back_to_the_shell() {
        let d = domains();
        d.set(SettingChange::NewTabDefault("claude".into())).unwrap();
        let s = d.set(SettingChange::NewTabMenu(vec![entry(SHELL, "Shell", Launch::Shell, MenuScope::All)])).unwrap();
        assert_eq!(s.new_tab_default, SHELL);
    }
}
