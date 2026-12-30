//! The manifest, `plugin.json` (API 2): one Rust type with `deny_unknown_fields` everywhere, so a typo or a field newer
//! than this daemon is refused rather than ignored. Shapes are checked by serde; every rule beyond the shape (names,
//! lengths, references between fields, the `sdk` lower bound) is [`Manifest::validate`]'s (`validate.rs`).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::PluginId;
use crate::methods::{CoreIcon, FilePlace, Zone};

/// A plugin's whole declaration.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Manifest {
    /// The manifest dialect: always 2. A cc-cockpit manifest (`1`) is refused with its own words.
    pub api: u32,
    pub id: PluginId,
    /// At most 40 characters, shown as text.
    pub name: String,
    /// `MAJOR.MINOR.PATCH`, an optional pre-release, no build metadata.
    pub version: String,
    /// The SDK range it was written for: `^M.m` only.
    pub sdk: String,
    pub scope: PluginScope,
    /// Its one backend runs all the time while the plugin is on in any project: from the daemon's start, with no idle stop.
    /// App scope only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub keep_running: bool,
    /// The backend's module, relative to the package, `.ts` or `.js`.
    pub main: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub author: Option<String>,
    /// An `https:` address.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<CoreIcon>,
    /// Absent or `aware: false`: hidden from guests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub guests: Option<Guests>,
    /// The steps that make the plugin work (a sign-in, a program to install), and whether it has an "it works" check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub setup: Option<Setup>,
    #[serde(default)]
    pub capabilities: Capabilities,
    #[serde(default)]
    pub contributes: Contributes,
}

/// One backend per machine (`app`, the project passed per call) or one per open project (`project`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PluginScope {
    App,
    Project,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Guests {
    /// The plugin was written with guests in mind: what a guest causes is narrowed, and its views may be shown to
    /// guests the owner lets see them.
    pub aware: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Setup {
    #[serde(default)]
    pub steps: Vec<SetupStep>,
    /// The plugin answers "it works" (`plugin.check`).
    #[serde(default)]
    pub check: bool,
}

/// One step of the plugin's setup, drawn by core with the plugin's words; its button runs the plugin's `setup`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SetupStep {
    pub id: String,
    pub title: String,
    pub text: String,
    pub button: String,
}

/// What the plugin may reach. Absent: nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Capabilities {
    /// Host names with an optional port, `"public"` (any public host, through the daemon's fetch), and
    /// `"$setting:<key>"` for a `host` or a `server` setting (a grant when the owner saves it).
    #[serde(default)]
    pub net: Vec<String>,
    /// Folders: `$project`, `$data`, `$setting:<key>` for a `folder` setting.
    #[serde(default)]
    pub files: Vec<FilesGrant>,
    /// Programs: names, absolute paths, or `$setting:<key>` for a `program` or `argv` setting.
    #[serde(default)]
    pub run: Vec<String>,
    /// Core rights.
    #[serde(default)]
    pub protocol: Vec<ProtocolRight>,
    /// The hosts it signs in at (OAuth authorization hosts); each is also in `net`.
    #[serde(default)]
    pub oauth: Vec<String>,
}

/// One folder grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FilesGrant {
    /// `$project`, `$data` or `$setting:<key>`.
    pub root: String,
    pub access: Access,
    /// Paths under the root a write may touch although the deny list protects them (`.git/`), exactly there.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub also: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum Access {
    Read,
    Write,
}

/// A core right a plugin may ask for. The reserved ones are for later steps and refused by this daemon.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS, schemars::JsonSchema,
)]
pub enum ProtocolRight {
    #[serde(rename = "notify")]
    Notify,
    #[serde(rename = "terminals.open")]
    TerminalsOpen,
    /// Names, list, watch and bringing one to the front; never what a terminal shows.
    #[serde(rename = "terminals.read")]
    TerminalsRead,
    #[serde(rename = "files.outside")]
    FilesOutside,
    /// Have the person's click open a file of the project, by the person's rules.
    #[serde(rename = "files.open")]
    FilesOpen,
    #[serde(rename = "links.open")]
    LinksOpen,
    #[serde(rename = "transfers.offer")]
    TransfersOffer,
    /// See the agents and their status.
    #[serde(rename = "agents.read")]
    AgentsRead,
    #[serde(rename = "agents.open")]
    AgentsOpen,
    #[serde(rename = "agents.send")]
    AgentsSend,
    /// Make rooms, where agents message each other and share documents.
    #[serde(rename = "rooms")]
    Rooms,
}

impl ProtocolRight {
    pub fn name(self) -> &'static str {
        match self {
            ProtocolRight::Notify => "notify",
            ProtocolRight::TerminalsOpen => "terminals.open",
            ProtocolRight::TerminalsRead => "terminals.read",
            ProtocolRight::FilesOutside => "files.outside",
            ProtocolRight::FilesOpen => "files.open",
            ProtocolRight::LinksOpen => "links.open",
            ProtocolRight::TransfersOffer => "transfers.offer",
            ProtocolRight::AgentsRead => "agents.read",
            ProtocolRight::AgentsOpen => "agents.open",
            ProtocolRight::AgentsSend => "agents.send",
            ProtocolRight::Rooms => "rooms",
        }
    }
}

/// What the plugin adds to the app.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Contributes {
    #[serde(default)]
    pub views: Vec<ViewDecl>,
    #[serde(default)]
    pub actions: Vec<ActionDecl>,
    #[serde(default)]
    pub commands: Vec<CommandDecl>,
    #[serde(default)]
    pub skills: Vec<SkillDecl>,
    /// The agent this plugin starts and claims: it is an agent adapter (app scope only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent: Option<AgentDecl>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub settings: Option<SettingsDecl>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub services: Option<ServicesDecl>,
    #[serde(default)]
    pub overlay_types: Vec<OverlayTypeDecl>,
    /// The kinds of file its views show, each in a pane of its own.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<OpenerDecl>>")]
    pub openers: Vec<OpenerDecl>,
}

/// Opens files in one of the plugin's views. The view gets the one file its pane shows, and needs no right to the
/// project's files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct OpenerDecl {
    pub id: String,
    /// What the file's bar calls it.
    pub title: String,
    /// One of the plugin's views, with the host `file`.
    pub view: String,
    /// Endings (`.pdf`, `.d.ts`) and whole names (`Dockerfile`), in any case. `*` is every text file, for a general
    /// editor: it never comes before an opener that names the file's kind.
    pub files: Vec<String>,
    /// Where a file opens when the person names no place; absent, a tab. A file an agent opens is always a tab.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<FilePlace>,
    /// It also changes the files opened with it.
    #[serde(default)]
    pub write: bool,
}

/// Where a view may be shown.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum ViewHost {
    /// A tab in the left, right or bottom panel.
    Zone,
    /// The top bar.
    Slot,
    /// A tab of the main area.
    Tab,
    /// Over the window, in the project's stack of overlays.
    Overlay,
    /// Under the plugin's settings rows, on its settings page.
    Settings,
    /// In a file's pane, below core's bar: the view of an opener.
    File,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ViewDecl {
    pub id: String,
    /// The page, relative to the package (`views/editor/index.html`); its folder is what the view's ticket serves.
    pub page: String,
    pub hosts: Vec<ViewHost>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<CoreIcon>,
    /// The panel a zone view opens in when it names none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub zone: Option<Zone>,
    /// Chords the page takes while it has focus (`Ctrl+Shift+KeyD`); the app's own keys win.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub keys: Vec<String>,
    /// The overlay type this view shows, when it opens as a typed overlay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub overlay_type: Option<String>,
    /// The person may write notes for an agent on what it shows, and send it with them (ADR 0065): core keeps the notes,
    /// draws them and sends. Only with the hosts `tab` and `overlay`; `title` is then also the word for what it shows
    /// ("Mail"), and each is opened with a `key`, its item's own.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub notes: bool,
}

/// Where an action's button is drawn.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum ActionPlace {
    TabMenu,
    TerminalHover,
    ViewFrame,
    OverlayToolbar,
    Palette,
    TabSwitch,
}

/// Where else an action must be to show: a narrowing, never a widening.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum ActionOnly {
    /// Only on an agent's terminal whose adapter declares `replies`.
    AgentReplies,
}

/// The kinds of thing an action may act on.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum ActionTargetKind {
    Terminal,
    View,
    Overlay,
    Project,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ActionDecl {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<CoreIcon>,
    pub place: ActionPlace,
    /// For `viewFrame`: which of its own views.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub view: Option<String>,
    /// For `overlayToolbar`: overlays of this type, opened by any plugin allowed to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub overlay_type: Option<String>,
    /// What it acts on; absent, what its place implies.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<ActionTargetKind>>")]
    pub targets: Vec<ActionTargetKind>,
    /// Shows only on some of its targets: `agentReplies`, an agent's terminal whose adapter declares `replies`
    /// (`tabMenu`, `terminalHover` and `tabSwitch` only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub only: Option<ActionOnly>,
}

/// Who may run a plugin's command.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum CommandCaller {
    Agent,
    LocalShell,
    Plugin,
    Owner,
}

/// `aloft <name>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CommandDecl {
    /// `[a-z][a-z0-9-]{0,31}`, not a core command.
    pub name: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub usage: Option<String>,
    /// It reads its standard input.
    #[serde(default)]
    pub stdin: bool,
    /// Who may run it; absent, every caller.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<CommandCaller>>")]
    pub callers: Vec<CommandCaller>,
}

/// An agent adapter's agent: what the + menu shows, and what core does for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AgentDecl {
    /// `[a-z][a-z0-9-]{0,31}`, unique among the adapters that are on.
    pub id: String,
    /// The agent's name, as the + menu shows it.
    pub label: String,
    /// One grapheme, drawn on its tabs.
    pub mark: String,
    /// One-character prefixes refused in sent text, beside core's own (`/ ! # &`). An adapter adds, never removes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub refuses: Vec<String>,
    /// It has an isolated mode; without it, an open that needs isolation is refused.
    #[serde(default)]
    pub isolated: bool,
    /// It answers `latestReply`.
    #[serde(default)]
    pub replies: bool,
    /// A private home core builds before each launch, outside every plugin's folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub home: Option<HomeDecl>,
}

/// The home core builds for an adapter's agent: `env` names it, the person's `link` paths are linked into it and
/// their `copy` paths copied (read only, by core), and `skills` is the folder core fills with the skill folders.
/// Isolated: links only. Each name lands at the home's top, by its last part.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct HomeDecl {
    /// The environment variable set to the home's path, `[A-Z_][A-Z0-9_]*`.
    pub env: String,
    /// Paths under the person's home (`~/…`), at most 8.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub link: Vec<String>,
    /// Paths under the person's home (`~/…`), at most 8.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub copy: Vec<String>,
    /// One folder name in the home that core fills with the skill folders.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub skills: Option<String>,
    /// The commands the adapter's files let its agent run without asking, outside the agent's own sandbox: said to the
    /// person before they approve the plugin.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<HomeAllow>>")]
    pub allows: Vec<HomeAllow>,
}

/// A command an agent's CLI may be told to run without asking. A closed list: `aloft room` reaches only the agent's own
/// room.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
pub enum HomeAllow {
    #[serde(rename = "aloft room")]
    AloftRoom,
}

impl HomeAllow {
    pub fn command(self) -> &'static str {
        match self {
            HomeAllow::AloftRoom => "aloft room",
        }
    }
}

/// A folder holding `SKILL.md`, installed for agents by their adapters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SkillDecl {
    pub dir: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SettingsDecl {
    pub fields: Vec<Field>,
}

/// The type of a settings field: a closed list (no regex, no references).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum FieldType {
    String,
    Integer,
    Number,
    Boolean,
    Choice,
    /// Kept in the secret store; never in `settings.get`; top level only, no default.
    Secret,
    /// A folder: a grant when the owner saves it.
    Folder,
    /// A program: a grant when the owner saves it.
    Program,
    /// A command line whose first item is a program: a grant when the owner saves it.
    Argv,
    /// A host name with an optional port: a net grant when the owner saves it.
    Host,
    /// The address of one server, also at home (`http://studio.local:8080/v1`): a grant when the owner saves it. The daemon
    /// makes the requests (`ctx.net.server`). Top level only.
    Server,
    /// A list of records of the fields in `of`.
    List,
}

impl FieldType {
    /// A field whose saved value grants something: set only with `plugin.settings.grant`.
    pub fn grants(self) -> bool {
        matches!(self, FieldType::Folder | FieldType::Program | FieldType::Argv | FieldType::Host | FieldType::Server)
    }
}

/// One choice of a `choice` field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ChoiceOption {
    pub id: String,
    pub label: String,
}

/// One settings field. The type-specific keys are allowed only on their type (`validate`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Field {
    /// `[a-zA-Z][a-zA-Z0-9]{0,40}`.
    pub key: String,
    #[serde(rename = "type")]
    #[ts(rename = "type")]
    pub kind: FieldType,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub default: Option<serde_json::Value>,
    /// Each project may have its own value (default no).
    #[serde(default)]
    pub per_project: bool,
    /// `string`: at most 4096.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_length: Option<u32>,
    /// `string`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub multiline: Option<bool>,
    /// `integer`, `number`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max: Option<f64>,
    /// `choice`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub options: Option<Vec<ChoiceOption>>,
    /// `folder`: read or write.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub access: Option<Access>,
    /// `folder`: the folder must exist when saved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub must_exist: Option<bool>,
    /// `argv`, `list`: at most 100.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_items: Option<u32>,
    /// `list`: the fields of each item (no `secret`, no `list`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub of: Option<Vec<Field>>,
}

/// Versioned service contracts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ServicesDecl {
    /// Name → the version it provides, `M.m`.
    #[serde(default)]
    pub provides: BTreeMap<String, String>,
    /// Name → the range it needs, `^M.m`.
    #[serde(default)]
    pub uses: BTreeMap<String, String>,
    /// Names whose every provider in the project it calls.
    #[serde(default)]
    pub collects: Vec<String>,
}

/// An overlay type this plugin opens overlays with: `<pluginId>/<name>` by its full name, its data declared.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OverlayTypeDecl {
    pub name: String,
    #[serde(default)]
    pub schema: Vec<Field>,
}
