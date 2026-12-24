//! `settings.*`: the owner's settings, typed. Each key is one variant of [`SettingChange`]; a key the protocol does
//! not know fails to parse (`badParams`). Shapes and enum values are checked here; ranges and references (a menu
//! entry's project, the default entry's id) are the daemon's.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Launch, ProjectId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Theme {
    Hearth,
    Sage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Scheme {
    System,
    Light,
    Dark,
}

/// When a tab closes as its program exits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum CloseOnExit {
    /// On every exit.
    Always,
    /// When the program exits successfully (status 0); a failure stays open to be read.
    Success,
    /// Never: every exit keeps the exited view.
    Never,
}

/// When closing one tab asks first.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AskBeforeClose {
    /// Never: the tab closes at once.
    Never,
    /// When it is running something: an agent busy, starting or needing the person, or a command still running. An
    /// idle shell, or an agent waiting at its prompt, closes at once.
    #[default]
    WhenRunning,
    /// Every time.
    Always,
}

/// Which side of a tab, and of a frame's header, its ✕ sits on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum CloseButton {
    /// Before the tab's title, and first in a frame's header.
    #[default]
    Left,
    /// After the tab's title, and last in a frame's header.
    Right,
}

/// A project's own value for [`AskBeforeClose`]; `global` drops it, so the project follows the setting again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ProjectAskBeforeClose {
    Global,
    Never,
    WhenRunning,
    Always,
}

impl ProjectAskBeforeClose {
    /// The project's own value; `None` follows the setting.
    pub fn own(self) -> Option<AskBeforeClose> {
        match self {
            Self::Global => None,
            Self::Never => Some(AskBeforeClose::Never),
            Self::WhenRunning => Some(AskBeforeClose::WhenRunning),
            Self::Always => Some(AskBeforeClose::Always),
        }
    }
}

/// Where a New tab menu entry shows: `"all"` projects, or `{ "project": id }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum MenuScope {
    All,
    Project(ProjectId),
}

/// One entry of the + menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MenuEntry {
    /// Stable within the list; `newTabDefault` names one.
    pub id: String,
    pub label: String,
    pub launch: Launch,
    pub scope: MenuScope,
    /// Where it opens; an entry stored before this existed opens as a tab.
    #[serde(default)]
    pub place: EntryPlace,
    /// An overlay's size, percent of the window (40 to 100); absent, the `overlaySize` setting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub size: Option<u8>,
    /// Its own key, at most one entry per chord.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shortcut: Option<Shortcut>,
}

/// Where a New tab menu entry opens. Copied when it opens, so editing the entry never moves a running program.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum EntryPlace {
    /// A tab of its own.
    #[default]
    Tab,
    /// Beside the focused pane, to its right.
    Split,
    /// A tab in the bottom panel.
    Bottom,
    /// A tab in the right panel.
    Right,
    /// A tab in the left panel.
    Left,
    /// Over the window, in the stack of overlays.
    Overlay,
}

/// A key chord, by the key's place on the keyboard (`KeyboardEvent.code`), so it works under any layout. `meta` is
/// the preset's main key: ⌘ under the ⌘ preset, Ctrl under the Ctrl presets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Shortcut {
    pub code: String,
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub meta: bool,
}

/// A keyboard preset: which keys the app takes from programs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Preset {
    /// ⌘ keys (the default on macOS).
    Cmd,
    /// Ctrl in place of ⌘ (the default elsewhere).
    Ctrl,
    /// Ctrl+Shift, so every Ctrl key stays with the program.
    CtrlShift,
}

/// The keyboard preset per kind of device: a Mac's, and every other's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct KeyPreset {
    pub mac: Preset,
    pub other: Preset,
}

/// What an explicit Quit of the desktop app does with the daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum WhenAppQuits {
    /// The daemon and every program keep running.
    Keep,
    /// The daemon stops, and every program with it.
    Stop,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
/// The daemon's settings. `theme`, `scheme`, `termFont`, `termSize`, `cursorBlink`, `closeButton`, `overlaySize`,
/// `keyPreset` and `pluginKeys` are what a client with none of its own starts with; from then on it keeps its own, and
/// nothing changes them here.
pub struct Settings {
    pub theme: Theme,
    pub scheme: Scheme,
    pub term_font: String,
    /// The terminal font size, in CSS pixels.
    pub term_size: u16,
    pub cursor_blink: bool,
    pub new_tab_menu: Vec<MenuEntry>,
    /// The id of the entry New tab (⌘T) starts.
    pub new_tab_default: String,
    /// Whether a tab the person opens takes the keyboard (tabs that others open never do).
    pub switch_to_opened: bool,
    /// When a tab closes as its program exits; a tab not closed keeps its exited view with Run again. Tabs restored as
    /// stopped after a daemon restart are not closed.
    pub close_on_exit: CloseOnExit,
    /// When closing one tab asks first; a project may have its own value (`ProjectInfo.askBeforeClose`).
    #[serde(default)]
    pub ask_before_close: AskBeforeClose,
    /// Which side the ✕ sits on: on every tab, and in the header of every frame (an overlay's, a split's pane, a
    /// panel's, a view's).
    #[serde(default)]
    pub close_button: CloseButton,
    /// An overlay's size when it names none: 100, 90, 80, 70 or 60 percent of the window.
    pub overlay_size: u8,
    /// Where a page opens when its opener names no place.
    pub browser_place: super::PagePlace,
    /// What a new, empty page shows: an address, or empty for none.
    pub browser_home: String,
    /// Where an agent opened into a room goes when its opener names no place.
    pub room_member_place: RoomMemberPlace,
    /// A room pauses after telling its agents of messages this many times with no input from the person; null: never.
    pub room_pause_after: Option<u32>,
    /// The keyboard preset of each kind of device.
    pub key_preset: KeyPreset,
    /// What an explicit Quit of the desktop app does with the daemon.
    pub when_app_quits: WhenAppQuits,
    /// The plugin index's address: a public git repository whose `index.json` lists plugins one can add.
    pub plugin_index: String,
    /// The person's own keys for plugins' palette actions.
    pub plugin_keys: Vec<crate::plugin::PluginKey>,
    /// The agents whose offer in the New tab menu the person dismissed, by agent id.
    #[serde(default)]
    pub new_tab_dismissed: Vec<String>,
}

/// Where an agent opened into a room goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RoomMemberPlace {
    /// A tab group with the members there are.
    Group,
    /// A split with them.
    Split,
    /// A tab of its own.
    Tab,
}

/// One of the daemon's settings changed: `{ key, value }`. `newTabMenu`'s value replaces the whole list. A client's own
/// (its look, its keys) are not here: the client keeps them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "key", content = "value", rename_all = "camelCase")]
pub enum SettingChange {
    NewTabMenu(Vec<MenuEntry>),
    NewTabDefault(String),
    SwitchToOpened(bool),
    CloseOnExit(CloseOnExit),
    AskBeforeClose(AskBeforeClose),
    BrowserPlace(super::PagePlace),
    BrowserHome(String),
    RoomMemberPlace(RoomMemberPlace),
    RoomPauseAfter(Option<u32>),
    WhenAppQuits(WhenAppQuits),
    PluginIndex(String),
    /// Replaces the whole list.
    NewTabDismissed(Vec<String>),
}

pub struct SettingsSet;

impl Method for SettingsSet {
    const NAME: &'static str = "settings.set";
    const DOC: &'static str = "Change one setting; answers every setting.";
    const CAPABILITY: Capability = Capability::SettingsEdit;
    type Params = SettingChange;
    type Result = Settings;
    fn target(_: &SettingChange) -> Target {
        Target::None
    }
}

pub struct SettingsChanged;

impl Event for SettingsChanged {
    const TOPIC: &'static str = "settings.changed";
    const DOC: &'static str = "A setting changed; carries every setting.";
    const CAPABILITY: Capability = Capability::SettingsRead;
    type Data = Settings;
    fn target(_: &Settings) -> Target {
        Target::None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A menu stored before entries had a place, a size or a shortcut still reads: as a tab, with neither.
    #[test]
    fn an_old_menu_entry_reads() {
        let old = json!({"id": "vim", "label": "Vim", "launch": {"kind": "command", "argv": ["vim"]}, "scope": "all"});
        let entry: MenuEntry = serde_json::from_value(old).unwrap();
        assert_eq!((entry.place, entry.size, entry.shortcut), (EntryPlace::Tab, None, None));
    }
}
