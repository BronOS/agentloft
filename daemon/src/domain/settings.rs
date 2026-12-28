//! Settings: typed keys, one row each (`settings(key, value_json)`). A key the store holds but this build does not
//! know is ignored and logged; a known key whose value no longer reads falls back to its default.

use std::collections::BTreeSet;

use agentloft_protocol::{
    AgentId, AskBeforeClose, CloseButton, CloseOnExit, EntryPlace, KeyPreset, MenuEntry, MenuScope, Preset, Scheme,
    SettingChange, Settings, SettingsChanged, Shortcut, Theme, WhenAppQuits,
};
use rusqlite::{Connection, params};

use super::{Mem, SqlDomains};
use crate::ports::{DomainError, Launch, SettingsStore};

/// The id of the menu entry that starts the login shell; `newTabDefault` may always name it.
pub const SHELL: &str = "shell";
/// The quick terminal's entry: always in the menu, always an overlay.
pub const QUICK: &str = "quick";
/// The built-in terminal font, the default.
pub const BUILT_IN_FONT: &str = "JetBrains Mono";
/// An overlay entry's size, percent of the window.
const ENTRY_SIZES: std::ops::RangeInclusive<u8> = 40..=100;
/// The most entries the menu holds.
const MAX_ENTRIES: usize = crate::layout::MAX_ENTRIES as usize;
/// An agent's id length, in characters.
const MAX_AGENT_ID: usize = 64;
/// A menu entry's label and id lengths, in characters.
const MAX_LABEL: usize = 60;
const MAX_ENTRY_ID: usize = 64;

/// The settings of a new install (the settings mock-up's defaults). `claude` and `codex` are entries the person may
/// edit or delete: no behaviour hangs on them. The quick terminal may change its key, never go.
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
    let agent = |a: &str| Launch::Agent { agent: AgentId(a.into()), model: None, effort: None };
    Settings {
        theme: Theme::Hearth,
        scheme: Scheme::System,
        term_font: BUILT_IN_FONT.into(),
        term_size: 13,
        cursor_blink: false,
        new_tab_menu: vec![
            entry(SHELL, "Shell", Launch::Shell),
            entry("claude", "Claude Code", agent("claude")),
            entry("codex", "Codex", agent("codex")),
            quick_entry(),
        ],
        new_tab_default: SHELL.into(),
        switch_to_opened: true,
        close_on_exit: CloseOnExit::Success,
        ask_before_close: AskBeforeClose::WhenRunning,
        close_button: CloseButton::Left,
        overlay_size: 90,
        browser_place: agentloft_protocol::PagePlace::Panel,
        browser_home: String::new(),
        room_member_place: agentloft_protocol::RoomMemberPlace::Group,
        room_pause_after: Some(100),
        key_preset: KeyPreset { mac: Preset::Cmd, other: Preset::Ctrl },
        when_app_quits: WhenAppQuits::Keep,
        plugin_index: PLUGIN_INDEX.into(),
        plugin_keys: Vec::new(),
        new_tab_dismissed: Vec::new(),
    }
}

/// The plugin index a new install reads.
pub const PLUGIN_INDEX: &str = "https://github.com/BronOS/agentloft-plugins";
/// The longest index address kept.
const MAX_INDEX_URL: usize = 512;

/// The index is a public https address, one line.
pub(crate) fn plugin_index_ok(url: &str) -> Result<(), DomainError> {
    let ok = url.len() <= MAX_INDEX_URL
        && url.strip_prefix("https://").is_some_and(|rest| !rest.is_empty())
        && !url.chars().any(|c| c.is_whitespace() || c.is_control());
    if ok {
        Ok(())
    } else {
        Err(DomainError::Invalid(format!("pluginIndex is an https:// address of at most {MAX_INDEX_URL} characters")))
    }
}

/// The quick terminal as seeded: the login shell, over the window, on Ctrl+`.
pub fn quick_entry() -> MenuEntry {
    MenuEntry {
        id: QUICK.into(),
        label: "Quick terminal".into(),
        launch: Launch::Shell,
        scope: MenuScope::All,
        place: EntryPlace::Overlay,
        size: None,
        shortcut: Some(Shortcut { code: "Backquote".into(), ctrl: true, alt: false, shift: false, meta: false }),
    }
}

/// Whether two entries' scopes can show in one project: then one chord cannot serve both.
fn meet(a: &MenuScope, b: &MenuScope) -> bool {
    match (a, b) {
        (MenuScope::All, _) | (_, MenuScope::All) => true,
        (MenuScope::Project(x), MenuScope::Project(y)) => x == y,
    }
}

/// The checks every menu passes, in both models: lengths, ids, sizes, chords, and the quick terminal.
pub(crate) fn menu_ok(
    entries: &[MenuEntry],
    project_exists: &dyn Fn(&agentloft_protocol::ProjectId) -> bool,
) -> Result<(), DomainError> {
    let invalid = |why: String| Err(DomainError::Invalid(why));
    if entries.len() > MAX_ENTRIES {
        return invalid(format!("the menu holds at most {MAX_ENTRIES} entries"));
    }
    let mut ids = BTreeSet::new();
    for (i, e) in entries.iter().enumerate() {
        let label = crate::label::clean(&e.label).trim().chars().count();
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
        match &e.launch {
            Launch::Command { argv } if argv.first().is_none_or(|p| p.is_empty()) => {
                return invalid(format!("the entry {} needs a program", e.label));
            }
            Launch::Line { line } if !crate::shell_line::ok(line) => {
                return invalid(format!("the entry {} needs a command of one line, at most 4096 characters", e.label));
            }
            Launch::Agent { agent, .. } if agent.0.is_empty() || agent.0.chars().count() > MAX_AGENT_ID => {
                return invalid(format!("an agent's id is 1 to {MAX_AGENT_ID} characters"));
            }
            _ => {}
        }
        if e.size.is_some_and(|s| !ENTRY_SIZES.contains(&s)) {
            return invalid(format!("an overlay's size is {} to {}", ENTRY_SIZES.start(), ENTRY_SIZES.end()));
        }
        if let MenuScope::Project(p) = &e.scope
            && !project_exists(p)
        {
            return invalid(format!("the entry {} names a project that does not exist", e.label));
        }
        if let Some(chord) = &e.shortcut
            && let Some(other) =
                entries[..i].iter().find(|o| o.shortcut.as_ref() == Some(chord) && meet(&o.scope, &e.scope))
        {
            return invalid(format!("the entries {} and {} have one key", other.label, e.label));
        }
    }
    match entries.iter().find(|e| e.id == QUICK) {
        None => invalid("the quick terminal stays in the menu".into()),
        Some(q) if q.place != EntryPlace::Overlay => invalid("the quick terminal stays an overlay".into()),
        Some(_) => Ok(()),
    }
}

/// The settings as stored: one key per field, named as on the wire.
fn fields(s: &Settings) -> serde_json::Map<String, serde_json::Value> {
    match serde_json::to_value(s) {
        Ok(serde_json::Value::Object(fields)) => fields,
        _ => unreachable!("the settings serialise as an object"),
    }
}

/// Writes every setting.
pub(super) fn save(tx: &Connection, s: &Settings) -> rusqlite::Result<()> {
    for (key, value) in fields(s) {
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
        let mut laid = fields(&s);
        let value = serde_json::from_str(&text).ok().filter(|_| laid.contains_key(&key));
        let read = value.and_then(|v: serde_json::Value| {
            laid.insert(key.clone(), v);
            serde_json::from_value(serde_json::Value::Object(laid)).ok()
        });
        match read {
            Some(with) => s = with,
            None => {
                eprintln!("settings: {key} is not a setting this build knows, or its value does not read; ignored")
            }
        }
    }
    keep_default(&mut s);
    Ok(s)
}

fn apply(s: &mut Settings, change: SettingChange) {
    match change {
        SettingChange::NewTabMenu(v) => s.new_tab_menu = v,
        SettingChange::NewTabDefault(v) => s.new_tab_default = v,
        SettingChange::SwitchToOpened(v) => s.switch_to_opened = v,
        SettingChange::CloseOnExit(v) => s.close_on_exit = v,
        SettingChange::AskBeforeClose(v) => s.ask_before_close = v,
        SettingChange::BrowserPlace(v) => s.browser_place = v,
        SettingChange::BrowserHome(v) => s.browser_home = v.trim().into(),
        SettingChange::RoomMemberPlace(v) => s.room_member_place = v,
        SettingChange::RoomPauseAfter(v) => s.room_pause_after = v,
        SettingChange::WhenAppQuits(v) => s.when_app_quits = v,
        SettingChange::PluginIndex(v) => s.plugin_index = v,
        SettingChange::NewTabDismissed(v) => s.new_tab_dismissed = v,
    }
}

/// `newTabDefault` names the shell or an entry in the menu; if its entry went, the shell.
pub(super) fn keep_default(s: &mut Settings) {
    if s.new_tab_default != SHELL && !s.new_tab_menu.iter().any(|e| e.id == s.new_tab_default) {
        s.new_tab_default = SHELL.into();
    }
}

/// The checks serde cannot make: ranges, lengths and references.
/// The most agents the + menu keeps as removed: more than any person has adapters for.
pub const DISMISSED_MAX: usize = 64;

/// The agents removed from the + menu: at most [`DISMISSED_MAX`], each an agent's id as a manifest declares one
/// (`[a-z][a-z0-9-]{0,31}`).
fn dismissed_ok(ids: &[String]) -> Result<(), DomainError> {
    let agent_id = |s: &str| {
        s.len() <= 32
            && s.starts_with(|c: char| c.is_ascii_lowercase())
            && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    if ids.len() > DISMISSED_MAX {
        return Err(DomainError::Invalid(format!("newTabDismissed holds at most {DISMISSED_MAX} agents")));
    }
    match ids.iter().find(|id| !agent_id(id)) {
        Some(bad) => Err(DomainError::Invalid(format!("newTabDismissed: {bad:?} is not an agent's id"))),
        None => Ok(()),
    }
}

fn check(m: &Mem, change: &SettingChange) -> Result<(), DomainError> {
    let invalid = |why: String| Err(DomainError::Invalid(why));
    match change {
        SettingChange::BrowserHome(v) if v.len() > 2048 || v.chars().any(char::is_control) => {
            invalid("browserHome is one address of at most 2048 characters".into())
        }
        SettingChange::RoomPauseAfter(Some(v)) if !(1..=1000).contains(v) => {
            invalid("roomPauseAfter is 1 to 1000, or null".into())
        }
        SettingChange::NewTabMenu(entries) => menu_ok(entries, &|p| m.project(p).is_some()),
        SettingChange::PluginIndex(url) => plugin_index_ok(url),
        SettingChange::NewTabDismissed(ids) => dismissed_ok(ids),
        SettingChange::NewTabDefault(id) => {
            if id != SHELL && !m.settings.new_tab_menu.iter().any(|e| &e.id == id) {
                return invalid(format!("no menu entry {id}"));
            }
            Ok(())
        }
        SettingChange::SwitchToOpened(_)
        | SettingChange::CloseOnExit(_)
        | SettingChange::AskBeforeClose(_)
        | SettingChange::BrowserPlace(_)
        | SettingChange::BrowserHome(_)
        | SettingChange::RoomMemberPlace(_)
        | SettingChange::RoomPauseAfter(_)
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
                SettingChange::NewTabMenu(entries) => SettingChange::NewTabMenu(
                    entries
                        .into_iter()
                        .map(|e| MenuEntry { label: crate::label::clean(&e.label).trim().to_string(), ..e })
                        .collect(),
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

    /// A menu change with the quick terminal, which every menu keeps.
    fn menu(mut entries: Vec<MenuEntry>) -> SettingChange {
        entries.push(quick_entry());
        SettingChange::NewTabMenu(entries)
    }

    #[test]
    fn a_new_install_has_the_mock_up_s_defaults() {
        let s = domains().snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap();
        assert_eq!((s.theme, s.scheme), (Theme::Hearth, Scheme::System));
        assert_eq!(
            (s.term_font.as_str(), s.term_size, s.cursor_blink, s.switch_to_opened),
            (BUILT_IN_FONT, 13, false, true)
        );
        let ids: Vec<_> = s.new_tab_menu.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, ["shell", "claude", "codex", QUICK]);
        let agent = Launch::Agent { agent: AgentId("claude".into()), model: None, effort: None };
        assert_eq!(s.new_tab_menu[1].launch, agent);
        assert_eq!(s.new_tab_menu[3], quick_entry());
        assert_eq!(s.new_tab_default, "shell");
    }

    /// A default agent entry is titled as its bundled adapter labels the agent, so one name shows everywhere.
    #[test]
    fn default_agent_entries_are_titled_by_the_bundled_labels() {
        let s = domains().snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap();
        for agent in ["claude", "codex"] {
            let path = format!("{}/../bundled/agentloft.{agent}/plugin.json", env!("CARGO_MANIFEST_DIR"));
            let manifest: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            let label =
                manifest["contributes"]["agent"]["label"].as_str().unwrap_or_else(|| panic!("{path} has no label"));
            let entry = s.new_tab_menu.iter().find(|e| e.id == agent).unwrap();
            assert_eq!(entry.label, label, "{agent}");
        }
    }

    #[test]
    fn out_of_range_and_dangling_values_are_bad_params() {
        let d = domains();
        let work = tempfile::tempdir().unwrap();
        let p = d.add(work.path().to_path_buf()).unwrap().id;
        let shell = |id: &str| entry(id, id, Launch::Shell, MenuScope::All);
        let bad = [
            SettingChange::RoomPauseAfter(Some(0)),
            SettingChange::RoomPauseAfter(Some(1001)),
            SettingChange::NewTabDefault("nowhere".into()),
            menu(vec![entry("a", "", Launch::Shell, MenuScope::All)]),
            menu(vec![entry("a", &"x".repeat(61), Launch::Shell, MenuScope::All)]),
            menu(vec![shell("")]),
            menu(vec![shell(&"i".repeat(65))]),
            menu(vec![shell("a"), shell("a")]),
            menu(vec![entry("a", "a", Launch::Command { argv: vec![] }, MenuScope::All)]),
            menu(vec![entry("a", "a", Launch::Command { argv: vec!["".into()] }, MenuScope::All)]),
            menu(vec![entry("a", "a", Launch::Shell, MenuScope::Project(ProjectId("p_gone".into())))]),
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
        d.set(SettingChange::RoomPauseAfter(Some(1))).unwrap();
        d.set(SettingChange::RoomPauseAfter(Some(1000))).unwrap();
        let here = entry("here", &"x".repeat(60), Launch::Shell, MenuScope::Project(p));
        d.set(menu(vec![entry(&"i".repeat(64), "Shell", Launch::Shell, MenuScope::All), here])).unwrap();
        d.set(SettingChange::NewTabDefault("here".into())).unwrap();
        d.set(SettingChange::NewTabDefault(SHELL.into())).expect("the shell is always a default");
    }

    /// The agents removed from the + menu are kept across a reopen; too many, or one that is not an agent's id, is
    /// refused and changes nothing.
    #[test]
    fn dismissed_agents_are_kept_and_bounded() {
        let data = tempfile::tempdir().unwrap();
        let clock = Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))));
        {
            let d = SqlDomains::open(data.path(), clock.clone()).unwrap();
            assert!(d.snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap().new_tab_dismissed.is_empty());
            d.set(SettingChange::NewTabDismissed(vec!["claude".into(), "qa-2".into()])).unwrap();
            let many = (0..=DISMISSED_MAX).map(|i| format!("a{i}")).collect();
            assert!(matches!(d.set(SettingChange::NewTabDismissed(many)), Err(DomainError::Invalid(_))));
            for bad in ["Claude", "", "1x", "a/b", &"a".repeat(33)] {
                let refused = d.set(SettingChange::NewTabDismissed(vec![bad.to_string()]));
                assert!(matches!(refused, Err(DomainError::Invalid(_))), "{bad:?}");
            }
        }
        let d = SqlDomains::open(data.path(), clock).unwrap();
        let kept = d.snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap().new_tab_dismissed;
        assert_eq!(kept, ["claude", "qa-2"]);
    }

    #[test]
    fn settings_survive_a_reopen_and_an_unknown_key_is_ignored() {
        let data = tempfile::tempdir().unwrap();
        let clock = Arc::new(FixedClock(std::sync::Mutex::new(Time(1_000))));
        let before = {
            let d = SqlDomains::open(data.path(), clock.clone()).unwrap();
            d.set(SettingChange::PluginIndex("https://example.com/index".into())).unwrap();
            d.set(SettingChange::CloseOnExit(CloseOnExit::Never)).unwrap();
            d.set(SettingChange::AskBeforeClose(agentloft_protocol::AskBeforeClose::Always)).unwrap();
            d.set(menu(vec![entry("vim", "Vim", Launch::Command { argv: vec!["vim".into()] }, MenuScope::All)]))
                .unwrap();
            let s = d.set(SettingChange::NewTabDefault("vim".into())).unwrap();
            d.store()
                .write(|tx| {
                    tx.execute("INSERT INTO settings (key, value_json) VALUES ('fromTheFuture', '1')", [])?;
                    // What a client starts with, set here before clients kept their own.
                    tx.execute("UPDATE settings SET value_json = '\"sage\"' WHERE key = 'theme'", [])?;
                    tx.execute("UPDATE settings SET value_json = '16' WHERE key = 'termSize'", [])?;
                    tx.execute("UPDATE settings SET value_json = '\"loud\"' WHERE key = 'scheme'", [])
                })
                .unwrap();
            Settings { theme: Theme::Sage, term_size: 16, ..s }
        };
        let d = SqlDomains::open(data.path(), clock).unwrap();
        let after = d.snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap();
        assert_eq!(
            after,
            Settings { scheme: Scheme::System, ..before.clone() },
            "an unreadable value falls back to its default"
        );
        assert_eq!(before.plugin_index, "https://example.com/index");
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
                d.set(SettingChange::RoomPauseAfter(Some(16))).unwrap();
                d.store()
                    .write(|tx| match old {
                        None => tx.execute("DELETE FROM settings WHERE key = 'closeOnExit'", []),
                        Some(v) => tx.execute("UPDATE settings SET value_json = ?1 WHERE key = 'closeOnExit'", [v]),
                    })
                    .unwrap();
            }
            let d = SqlDomains::open(data.path(), clock).unwrap();
            let s = d.snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap();
            assert_eq!((s.close_on_exit, s.room_pause_after), (CloseOnExit::Success, Some(16)), "{old:?}");
            assert_eq!(s.ask_before_close, agentloft_protocol::AskBeforeClose::WhenRunning, "a store from before it");
            assert_eq!(s.close_button, CloseButton::Left, "a store from before it");
        }
    }

    #[test]
    fn dropping_the_default_s_entry_falls_back_to_the_shell() {
        let d = domains();
        d.set(SettingChange::NewTabDefault("claude".into())).unwrap();
        let s = d.set(menu(vec![entry(SHELL, "Shell", Launch::Shell, MenuScope::All)])).unwrap();
        assert_eq!(s.new_tab_default, SHELL);
    }

    #[test]
    fn the_quick_terminal_cannot_be_removed() {
        let d = domains();
        let menu = d.snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap().new_tab_menu;
        let without: Vec<MenuEntry> = menu.iter().filter(|e| e.id != QUICK).cloned().collect();
        let tabbed: Vec<MenuEntry> = menu
            .iter()
            .map(|e| if e.id == QUICK { MenuEntry { place: EntryPlace::Tab, ..e.clone() } } else { e.clone() })
            .collect();
        for (what, bad) in [("removed", without), ("out of the overlay", tabbed)] {
            let err = d.set(SettingChange::NewTabMenu(bad)).unwrap_err();
            assert!(matches!(err, DomainError::Invalid(_)), "{what}: {err:?}");
        }
        let keyless: Vec<MenuEntry> = menu
            .iter()
            .map(|e| if e.id == QUICK { MenuEntry { shortcut: None, ..e.clone() } } else { e.clone() })
            .collect();
        let s = d.set(SettingChange::NewTabMenu(keyless)).expect("its shortcut may go");
        assert_eq!(s.new_tab_menu.iter().find(|e| e.id == QUICK).map(|e| e.shortcut.clone()), Some(None));
    }

    #[test]
    fn menu_entries_keep_their_bounds() {
        let d = domains();
        let menu = d.snapshot(&crate::domain::AllRunning, &mut || 0).settings.unwrap().new_tab_menu;
        let with = |e: MenuEntry| -> Vec<MenuEntry> { menu.iter().cloned().chain([e]).collect() };
        let quick = menu.iter().find(|e| e.id == QUICK).unwrap().clone();
        let mut extra = entry("x", "x", Launch::Shell, MenuScope::All);
        let refused = [
            ("a size under 40", with(MenuEntry { size: Some(39), ..extra.clone() })),
            ("a size over 100", with(MenuEntry { size: Some(101), ..extra.clone() })),
            ("the quick terminal's chord twice", with(MenuEntry { shortcut: quick.shortcut.clone(), ..extra.clone() })),
            (
                "an empty agent id",
                with(MenuEntry {
                    launch: Launch::Agent { agent: AgentId(String::new()), model: None, effort: None },
                    ..extra.clone()
                }),
            ),
            (
                "a 65-character agent id",
                with(MenuEntry {
                    launch: Launch::Agent { agent: AgentId("a".repeat(65)), model: None, effort: None },
                    ..extra.clone()
                }),
            ),
            (
                "65 entries",
                menu.iter()
                    .cloned()
                    .chain((0..65 - menu.len()).map(|i| entry(&format!("e{i}"), "e", Launch::Shell, MenuScope::All)))
                    .collect(),
            ),
        ];
        for (what, bad) in refused {
            assert!(matches!(d.set(SettingChange::NewTabMenu(bad)), Err(DomainError::Invalid(_))), "{what} was taken");
        }
        extra.size = Some(40);
        d.set(SettingChange::NewTabMenu(with(extra))).expect("40 is a size");
    }
}
