//! Views: a plugin's pages, placed in a project (a tab, a zone, a slot, an overlay) or on its settings page, each shown in
//! a sandboxed frame with a channel to its backend through the client and the daemon. Also a backend's terminals and
//! links, which share the views' rules for clients and gestures.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{
    CallFrom, FileId, FileKind, FileRoot, InstanceId, OverlayData, PlacementId, PluginId, SubId, SubResult, ViewHost,
};
use crate::capability::Target;
use crate::methods::{CoreIcon, Empty, FilePlace, Launch, ProjectId, Shortcut, TerminalId};

/// Whether the plugin's backend answers its views now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Backend {
    Up,
    Restarting,
    Stopped,
}

/// Where a view's notes go by default: what its header's send button sends to, and the line it types after them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SendTo {
    #[serde(flatten)]
    #[ts(flatten)]
    pub target: SendTarget,
    /// The line the button's direct press types after the text, before its Enter (shown whole beside the button): one
    /// line of at most 100 characters, no control or format character, no `@`, not starting with a space or a refused
    /// sign. A press types exactly this line, or none when it is absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub typed: Option<String>,
}

impl SendTo {
    /// An agent's tab, with no line to type.
    pub fn terminal(terminal: TerminalId) -> SendTo {
        SendTo { target: SendTarget::Terminal(terminal), typed: None }
    }

    /// A new tab of an agent, with no line to type.
    pub fn new_tab(agent: impl Into<String>, model: Option<String>) -> SendTo {
        SendTo { target: SendTarget::NewTab { agent: agent.into(), model }, typed: None }
    }
}

/// Which agent a view's send default names. @open
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SendTarget {
    /// An agent's tab, by its terminal: the one the view was opened from.
    Terminal(TerminalId),
    /// A new tab of this agent (an adapter's agent id), in the view's project.
    #[serde(rename_all = "camelCase")]
    NewTab {
        agent: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        model: Option<String>,
    },
}

/// A placement as clients draw it. Never carries the opener's `params`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ViewInfo {
    pub placement: PlacementId,
    /// Absent for a plugin's settings view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    pub plugin: PluginId,
    /// Core chrome names the plugin on every view, guests' included (they get no plugin list).
    pub plugin_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub plugin_icon: Option<CoreIcon>,
    /// The view's id in the manifest.
    pub view: String,
    /// Where it is now.
    pub place: ViewHost,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub meta: Option<String>,
    pub backend: Backend,
    /// Some client marks it changed.
    pub dirty: bool,
    /// The hosts its manifest lists ("Move to…" offers these).
    pub hosts: Vec<ViewHost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub overlay_type: Option<OverlayData>,
    /// The plugin that opened it, when it is a typed overlay another plugin opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub opener: Option<PluginId>,
    /// The chords its page takes while it has focus (the manifest's `keys`): the client forwards only the others.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub keys: Vec<String>,
    /// Where its notes go by default: the owner's only (a guest's view never carries it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub send_to: Option<SendTo>,
    /// The pane it shows the file of, when its place is `file`: the owner's only, as such a view is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub file: Option<ViewFile>,
    /// What it shows, for the person's notes: its manifest says `notes`. The owner's only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub notes: Option<ViewNotes>,
}

/// The item a view with `notes` shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ViewNotes {
    /// Its plugin's own name for it, the same wherever it is open: the notes are kept by the plugin and this.
    pub key: String,
    /// What it is, in a word or two: the view's title in the manifest ("Mail"), never the item's.
    pub kind: String,
}

/// Which file a view shows. It is bound to the pane's generation: once the pane shows another file, the view is gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ViewFile {
    pub file: FileId,
    pub generation: u32,
    /// Its opener may change the file.
    pub write: bool,
}

// ---- owner side: the view channel ------------------------------------------------------------------------------

/// The theme and scheme a client shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ViewLook {
    pub theme: crate::methods::Theme,
    pub scheme: crate::methods::Scheme,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ViewAttachParams {
    pub placement: PlacementId,
    /// This client's look, so the page's first paint has it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub look: Option<ViewLook>,
}

/// This connection's instance of a placement: the URL its frame loads (under a ticket) and the nonce its `al-ready`
/// must carry.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ViewAttachResult {
    pub instance: InstanceId,
    pub url: String,
    pub nonce: String,
    /// The opener's params: an owner's instance only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub params: Option<serde_json::Value>,
    pub from: CallFrom,
    /// The page may know which tab its window shows (ADR 0073): the version it is of has the right `terminals.read`. Never
    /// for a guest's.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub shown_tab: bool,
}

method!(
    ViewAttach,
    "view.attach",
    "Attach this connection to a placement: an instance, the URL its frame loads and the nonce of its first message.",
    ViewUse,
    ViewAttachParams => ViewAttachResult,
    |p| Target::View(p.placement)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ViewInstanceParams {
    pub placement: PlacementId,
    pub instance: InstanceId,
}

method!(
    ViewDetach,
    "view.detach",
    "End this connection's instance of a placement.",
    ViewUse,
    ViewInstanceParams => Empty,
    |p| Target::View(p.placement)
);

method!(
    ViewLeft,
    "view.left",
    "The instance's frame loaded a second page (it navigated itself): the instance ends.",
    ViewUse,
    ViewInstanceParams => Empty,
    |p| Target::View(p.placement)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ViewShownParams {
    pub placement: PlacementId,
    pub instance: InstanceId,
    pub shown: bool,
}

method!(
    ViewShownSet,
    "view.shown",
    "The instance became visible or hidden in this client.",
    ViewUse,
    ViewShownParams => Empty,
    |p| Target::View(p.placement)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ViewPostParams {
    pub placement: PlacementId,
    pub instance: InstanceId,
    pub data: serde_json::Value,
    /// The client's own reading of a recent user activation in the frame.
    pub gesture: bool,
    /// The person's act in the page this message comes from, as this window counts them: the same number is the same
    /// act. It is good for one file opened, or one question about the Trash. Absent: none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub act: Option<u32>,
    /// A request: the backend's answer comes back as `view.message` with `re`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub req: Option<u32>,
}

method!(
    ViewPost,
    "view.post",
    "A page's message to its backend; answered when the backend's handler returns.",
    ViewUse,
    ViewPostParams => Empty,
    |p| Target::View(p.placement)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ViewDirtyParams {
    pub placement: PlacementId,
    pub instance: InstanceId,
    pub dirty: bool,
}

method!(
    ViewDirty,
    "view.dirty",
    "The page has unsaved changes in this client (core asks before closing it).",
    ViewUse,
    ViewDirtyParams => Empty,
    |p| Target::View(p.placement)
);

/// What a page asks core to do for it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ViewAct {
    /// Open an `http(s)` address in the person's browser, or a `mailto:` one in their mail program.
    Open { url: String },
    /// Put text on the clipboard (at most 1 MiB).
    Copy { text: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ViewActParams {
    pub placement: PlacementId,
    pub instance: InstanceId,
    pub act: ViewAct,
    pub gesture: bool,
    /// The person's act in the page that this is of, counted as in `view.post`: one that went to another plugin does
    /// nothing at once here. Absent: none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub press: Option<u32>,
}

method!(
    ViewActCall,
    "view.act",
    "A page asks for a link or the clipboard; needs a gesture within 2 s, else the one-click notice.",
    ViewUse,
    ViewActParams => Empty,
    |p| Target::View(p.placement)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ViewAnswerCloseParams {
    pub placement: PlacementId,
    pub ask: u32,
    pub close: bool,
}

method!(
    ViewAnswerClose,
    "view.answerClose",
    "The person's answer to closing a view with unsaved changes.",
    ViewUse,
    ViewAnswerCloseParams => Empty,
    |p| Target::View(p.placement)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ViewCloseParams {
    pub project: ProjectId,
    pub placement: PlacementId,
}

method!(
    ViewClose,
    "view.close",
    "Close a view's placement (a person's ✕).",
    LayoutEdit,
    ViewCloseParams => Empty,
    |p| Target::View(p.placement)
);

// ---- events ----------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ViewChangedData {
    pub view: ViewInfo,
}

event!(
    ViewChanged,
    "view.changed",
    "A placement was opened or changed (never its params).",
    ViewUse,
    ViewChangedData,
    |d| Target::View(d.view.placement)
);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ViewRemovedData {
    pub project: ProjectId,
    pub placement: PlacementId,
}

event!(ViewRemoved, "view.removed", "A placement was closed.", ViewUse, ViewRemovedData, |d| {
    Target::Project(d.project.clone())
});

/// A backend's message to one instance (directed to that instance's connection).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ViewMessageData {
    pub placement: PlacementId,
    pub instance: InstanceId,
    pub data: serde_json::Value,
    /// The page's request this answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub re: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<super::AgentloftError>,
}

event!(
    ViewMessage,
    "view.message",
    "A backend's message to one instance of its view.",
    ViewUse,
    ViewMessageData,
    |d| Target::View(d.placement)
);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ViewAskCloseData {
    pub placement: PlacementId,
    pub ask: u32,
}

event!(
    ViewAskClose,
    "view.askClose",
    "Ask this client whether to close a view it marks changed.",
    ViewUse,
    ViewAskCloseData,
    |d| Target::View(d.placement)
);

event!(
    ViewAskEnded,
    "view.askEnded",
    "A close question this client was asked has ended (answered in any window, timed out, or its close cancelled): its \
     dialog goes away.",
    ViewUse,
    ViewAskCloseData,
    |d| Target::View(d.placement)
);

/// What goes to the Trash if the person says yes: this very file or folder, whatever has its name by then.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TrashAskData {
    pub ask: u32,
    pub plugin: PluginId,
    /// In the folder it was granted, as the disk spells it.
    pub path: String,
    /// That folder: this project's...
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    /// ...or one of the plugin's settings, by its whole path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub folder: Option<String>,
    /// `link`: the link goes, not what it leads to.
    pub kind: FileKind,
    /// How many files a folder has in it.
    pub files: u32,
    /// They were not all counted: there are more.
    pub more: bool,
}

event!(
    TrashAsk,
    "trash.ask",
    "A plugin wants a file or a folder in the Trash: ask the person in this client.",
    Connected,
    TrashAskData,
    |_d| Target::None
);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TrashAskEndedData {
    pub ask: u32,
}

event!(
    TrashAskEnded,
    "trash.askEnded",
    "A question this client was asked about the Trash has ended without its answer: its dialog goes away.",
    Connected,
    TrashAskEndedData,
    |_d| Target::None
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TrashAnswerParams {
    pub ask: u32,
    pub trash: bool,
}

method!(
    TrashAnswer,
    "trash.answer",
    "The person's answer to `trash.ask`, from the client that was asked.",
    FileUse,
    TrashAnswerParams => Empty,
    |_p| Target::None
);

/// What core does in a client for a plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Effect {
    Open {
        url: String,
    },
    Copy {
        text: String,
    },
    Focus {
        placement: PlacementId,
    },
    Reveal {
        target: RevealTarget,
    },
    /// `files.open` with these and `by`, the plugin.
    OpenFile {
        project: ProjectId,
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        line: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        place: Option<FilePlace>,
        keep: bool,
    },
    /// The "Open with…" dialog for the file.
    OpenFileWith {
        project: ProjectId,
        path: String,
    },
    /// Finder or the file manager, at the file. Sent only to the desktop app's windows on the daemon's computer.
    RevealFile {
        project: ProjectId,
        path: String,
    },
    /// A download of the file, or of the folder as a .zip; in the desktop app on the daemon's computer, where it is.
    DownloadFile {
        project: ProjectId,
        path: String,
    },
    /// Settings › Files: what opens which file.
    ShowFileTypes {},
    /// Nothing: a click that was handed on was used up at the other plugin, and nothing came of it. The window counts it as
    /// used, so that the person's next press is a new one.
    Nothing {},
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RevealTarget {
    Terminal(TerminalId),
    Placement(PlacementId),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ClientEffectData {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub placement: Option<PlacementId>,
    pub plugin: PluginId,
    pub effect: Effect,
    /// The daemon's verdict: a gesture came within 2 s, so the client acts at once; else it shows the one-click notice.
    pub click: bool,
    /// The click was made in another plugin's page, which handed it on: this effect is what it was for, so the window counts
    /// it as used, and nothing is left of it for the page that comes to the front.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub handed: bool,
}

event!(
    ClientEffect,
    "client.effect",
    "Do something in this client for a plugin (a link, the clipboard, focus).",
    Connected,
    ClientEffectData,
    |_d| Target::None
);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum NoticeLevel {
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NoticeShowData {
    pub plugin: PluginId,
    pub text: String,
    pub level: NoticeLevel,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub placement: Option<PlacementId>,
    /// The project the notice is about: a client shows it only in that project's windows. None: every window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

event!(NoticeShow, "notice.show", "A plugin's notice, in this client.", Connected, NoticeShowData, |_d| Target::None);

// ---- backend side: views ---------------------------------------------------------------------------------------

/// Whether opening a view takes the keyboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Focus {
    /// Take focus (only in answer to a gesture).
    Take,
    /// Mark it for the person's attention.
    Mark,
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostViewsOpenParams {
    pub view: String,
    pub host: ViewHost,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    /// One placement per key: opening it again answers the same one. A view with `notes` needs one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub key: Option<String>,
    /// Given to owner instances only; kept with the placement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub params: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    /// An overlay's size, percent of the window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub size: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub focus: Option<Focus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub overlay: Option<OverlayData>,
    /// Where the view's notes go by default (its backend needs `agents.send`); kept with the placement. A view with
    /// `notes` in its manifest needs no right for a new tab, and declares no line: core sends, with its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub send_to: Option<SendTo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostViewsOpenResult {
    pub placement: PlacementId,
    /// Its outcome (`closed { how }`) arrives on this.
    pub sub: SubId,
}

method!(
    HostViewsOpen,
    "host.views.open",
    "Place one of the plugin's views; refused at once on a cap.",
    PluginSelf,
    HostViewsOpenParams => HostViewsOpenResult,
    |p| super::project_target(&p.project)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostPlacementParams {
    pub placement: PlacementId,
}

method!(HostViewsClose, "host.views.close", "Close one of the plugin's placements.", PluginSelf, HostPlacementParams => Empty, |p| {
    Target::View(p.placement)
});

method!(HostViewsRaise, "host.views.raise", "Bring one of the plugin's overlays to the top of its stack.", PluginSelf, HostPlacementParams => Empty, |p| {
    Target::View(p.placement)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostViewsRevealParams {
    pub placement: PlacementId,
    pub client: u32,
}

method!(
    HostViewsReveal,
    "host.views.reveal",
    "Show and focus a placement in one client, in answer to a gesture there.",
    PluginSelf,
    HostViewsRevealParams => Empty,
    |p| Target::View(p.placement)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostViewsSetParams {
    pub placement: PlacementId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    /// `""` clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub badge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub meta: Option<String>,
    /// Where the view's notes go by default; `null` clears it.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "super::host::double_option")]
    #[ts(optional, as = "Option<Option<SendTo>>")]
    pub send_to: Option<Option<SendTo>>,
}

method!(HostViewsSet, "host.views.set", "Set a placement's title, badge, meta line or send default.", PluginSelf, HostViewsSetParams => Empty, |p| {
    Target::View(p.placement)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostViewsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub view: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

/// One of the plugin's placements, as its backend sees it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct PlacementInfo {
    pub placement: PlacementId,
    pub view: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    pub host: ViewHost,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub params: Option<serde_json::Value>,
    /// The backend's handle on the placement, as `host.views.open` answers it: its close is signalled there. Absent
    /// when the backend is not running.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub sub: Option<SubId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostViewsListResult {
    pub placements: Vec<PlacementInfo>,
}

method!(HostViewsList, "host.views.list", "The plugin's placements.", PluginSelf, HostViewsListParams => HostViewsListResult, |p| {
    super::project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostViewsPostParams {
    pub placement: PlacementId,
    pub instance: InstanceId,
    pub data: serde_json::Value,
    /// The page's request this answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub re: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<super::AgentloftError>,
}

method!(HostViewsPost, "host.views.post", "A message to one instance of one of the plugin's views.", PluginSelf, HostViewsPostParams => Empty, |p| {
    Target::View(p.placement)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostViewsWatchParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub view: Option<String>,
}

/// One instance of one of the plugin's views, as `host.views.watch` sends it: which page, who acts in it, whether it
/// is in sight.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ViewInstanceInfo {
    pub placement: PlacementId,
    pub instance: InstanceId,
    pub view: String,
    /// Who acts in it, as each message from it says.
    pub from: CallFrom,
    pub shown: bool,
}

method!(
    HostViewsWatch,
    "host.views.watch",
    "Watch the instances of the plugin's views (who, shown): a snapshot of every ViewInstanceInfo first, then again after each change.",
    PluginSelf,
    HostViewsWatchParams => SubResult,
    |_p| Target::None
);

// ---- backend side: terminals -----------------------------------------------------------------------------------

/// Where a plugin's terminal opens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TerminalPlace {
    Tab,
    Beside {
        terminal: TerminalId,
    },
    Into {
        terminal: TerminalId,
    },
    Overlay {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        size: Option<u8>,
    },
}

/// A place under a granted root (a project, a `folder` setting).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RootPath {
    pub root: FileRoot,
    /// Relative, `/`-separated; `""` is the root.
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostTerminalsOpenParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    pub launch: Launch,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<RootPath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<TerminalPlace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub focus: Option<Focus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostTerminalsOpenResult {
    pub terminal: TerminalId,
    /// Its end (`ended { code }`) arrives on this.
    pub sub: SubId,
}

method!(
    HostTerminalsOpen,
    "host.terminals.open",
    "Open a terminal in a project for the plugin (it runs as the person).",
    HostTerminalsOpen,
    HostTerminalsOpenParams => HostTerminalsOpenResult,
    |p| super::project_target(&p.project)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostTerminalParams {
    pub terminal: TerminalId,
}

method!(
    HostTerminalsClose,
    "host.terminals.close",
    "Close a terminal the plugin opened (never a typed one).",
    HostTerminalsOpen,
    HostTerminalParams => Empty,
    |p| Target::Terminal(p.terminal)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostTerminalsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

/// A terminal as a plugin sees it: its name and state, never what it shows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TerminalSummary {
    pub terminal: TerminalId,
    pub project: ProjectId,
    pub title: String,
    /// It is running.
    pub running: bool,
    /// This plugin opened it.
    pub mine: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostTerminalsListResult {
    pub terminals: Vec<TerminalSummary>,
}

method!(
    HostTerminalsList,
    "host.terminals.list",
    "The project's terminals: names and states, never content.",
    HostTerminalsRead,
    HostTerminalsListParams => HostTerminalsListResult,
    |p| super::project_target(&p.project)
);

method!(
    HostTerminalsWatch,
    "host.terminals.watch",
    "Watch the project's terminals (names and states); the first signal is the snapshot.",
    HostTerminalsRead,
    HostTerminalsListParams => SubResult,
    |p| super::project_target(&p.project)
);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostTerminalsRevealParams {
    pub terminal: TerminalId,
    pub client: u32,
}

method!(
    HostTerminalsReveal,
    "host.terminals.reveal",
    "Bring a terminal to the front in one client, in answer to an owner's gesture there.",
    HostTerminalsReveal,
    HostTerminalsRevealParams => Empty,
    |p| Target::Terminal(p.terminal)
);

// ---- backend side: links -----------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostLinksOpenParams {
    pub url: String,
    pub client: u32,
}

method!(
    HostLinksOpen,
    "host.links.open",
    "Open an http(s) address in the person's browser, on one client.",
    LinksOpen,
    HostLinksOpenParams => Empty,
    |_p| Target::None
);

/// A plugin's key binding (a palette action bound by the person).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PluginKey {
    pub plugin: PluginId,
    pub action: String,
    pub shortcut: Shortcut,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Both defaults keep their shape on the wire, a new tab's model only when given.
    #[test]
    fn send_to_round_trips() {
        let cases = [
            (SendTo::terminal(TerminalId(7)), serde_json::json!({"terminal": 7})),
            (SendTo::new_tab("qa", Some("m".into())), serde_json::json!({"newTab": {"agent": "qa", "model": "m"}})),
            (SendTo::new_tab("qa", None), serde_json::json!({"newTab": {"agent": "qa"}})),
            (
                SendTo { typed: Some("please".into()), ..SendTo::terminal(TerminalId(7)) },
                serde_json::json!({"terminal": 7, "typed": "please"}),
            ),
            (
                SendTo { typed: Some("please".into()), ..SendTo::new_tab("qa", None) },
                serde_json::json!({"newTab": {"agent": "qa"}, "typed": "please"}),
            ),
        ];
        for (to, wire) in cases {
            assert_eq!(serde_json::to_value(&to).unwrap(), wire);
            assert_eq!(serde_json::from_value::<SendTo>(wire).unwrap(), to);
        }
    }

    /// A set leaves the default as it is when the field is absent, clears it on `null`, and sets it on a value.
    #[test]
    fn a_set_keeps_absent_and_null_apart() {
        let parse = |s: &str| serde_json::from_str::<HostViewsSetParams>(s).unwrap().send_to;
        assert_eq!(parse(r#"{"placement":1}"#), None);
        assert_eq!(parse(r#"{"placement":1,"sendTo":null}"#), Some(None));
        let to = SendTo::terminal(TerminalId(2));
        assert_eq!(parse(r#"{"placement":1,"sendTo":{"terminal":2}}"#), Some(Some(to.clone())));
        let back = |send_to| {
            serde_json::to_value(HostViewsSetParams {
                placement: PlacementId(1),
                title: None,
                badge: None,
                meta: None,
                send_to,
            })
            .unwrap()
        };
        assert_eq!(back(None), serde_json::json!({"placement": 1}));
        assert_eq!(back(Some(None)), serde_json::json!({"placement": 1, "sendTo": null}));
        assert_eq!(back(Some(Some(to))), serde_json::json!({"placement": 1, "sendTo": {"terminal": 2}}));
    }
}
