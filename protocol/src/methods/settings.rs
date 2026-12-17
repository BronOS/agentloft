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
}

/// One setting changed: `{ key, value }`. `newTabMenu`'s value replaces the whole list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "key", content = "value", rename_all = "camelCase")]
pub enum SettingChange {
    Theme(Theme),
    Scheme(Scheme),
    TermFont(String),
    TermSize(u16),
    CursorBlink(bool),
    NewTabMenu(Vec<MenuEntry>),
    NewTabDefault(String),
    SwitchToOpened(bool),
    CloseOnExit(CloseOnExit),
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
