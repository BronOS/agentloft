//! `files.*`: the files a project has open (ADR 0055). A file is a leaf of the layout, moved with `layout.move`; its
//! content changes in place under one id. The daemon keeps which file a pane shows and what opens it. A file's bytes go
//! over HTTP: `files.read` and `files.picture` answer a token, and `GET /d/<token>` the bytes; `files.save` and
//! `files.uploadFile` answer one for `PUT /u/<token>` (ADR 0058).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Empty, ProjectId, TerminalId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;
use crate::plugin::{FileId, PlacementId, PluginId};

/// Where a file opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum FilePlace {
    Tab,
    Overlay,
}

/// What opens a file. A pane has one of the first two; a command runs in a terminal of its own, and the system's app
/// outside agentloft.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FileOpener {
    /// Core's own card: the file's name and size.
    Card,
    /// One of a plugin's openers, by its id in the manifest.
    Plugin { plugin: PluginId, opener: String },
    /// The person's own command: the program and its arguments, one of which is `{file}`, the file's absolute path. Run
    /// as it is, never by a shell.
    Command { argv: Vec<String> },
    /// The app the system opens it with, on the daemon's own computer.
    System,
}

/// How the address of a file begins that a plugin keeps itself (ADR 0070): `plugin://<plugin>/<its key>/<within>/<name>`,
/// without `<within>/` when it is nowhere. No path in a project begins like it, and nothing there is on the disk.
pub const PLUGIN_FILE: &str = "plugin://";

/// What stands for the file's path in a command: a word of its own.
pub const FILE_WORD: &str = "{file}";

/// An open file as the owner's windows see it. A guest gets no path, opener, line or anything else of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub id: FileId,
    pub project: ProjectId,
    /// Relative to the project when the file is in it, else absolute. One a plugin keeps itself has an address instead
    /// ([`PLUGIN_FILE`]).
    pub path: String,
    pub opener: FileOpener,
    /// The line it was opened at, from 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line: Option<u32>,
    /// The project's one preview: the next file looked at takes its place.
    pub preview: bool,
    /// The terminal it was opened from, mostly an agent's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub opened_by: Option<TerminalId>,
    /// Grows each time it is opened from a terminal, also one the person has open: what a window marks as new. From 0 again after
    /// the daemon restarts.
    #[serde(default, skip_serializing_if = "is_zero")]
    #[ts(optional, as = "Option<u32>")]
    pub agent_opens: u32,
    /// The shell the person typed the last of those opens in, themselves: the window where they still type there brings
    /// the file in front; any other marks it as new. Absent when an agent did it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub typed_in: Option<TerminalId>,
    /// Grows each time the pane shows another file or opener. What was meant for an earlier one is refused.
    pub generation: u32,
    /// Grows each time the file is opened again in this pane, by anybody: `files.close` names what it closes by it. From 0
    /// again after the daemon restarts.
    #[serde(default, skip_serializing_if = "is_zero")]
    #[ts(optional, as = "Option<u32>")]
    pub opens: u32,
    /// The file is outside the project, and the person has not said yet whether it may show files from this folder
    /// (`folders.allow`). Until then nothing of it is read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub asks: Option<String>,
}

pub(super) fn is_zero(n: &u32) -> bool {
    *n == 0
}

// ---- open, read, keep, place, close ------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FilesOpenParams {
    pub project: ProjectId,
    /// Relative to the project, or absolute. One outside it opens too, and its pane asks the person about its folder
    /// first ([`FileInfo::asks`]); a folder that holds far too much is refused, as in the Browser.
    pub path: String,
    /// From 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line: Option<u32>,
    /// For a file not open yet; absent, what its opener says, else a tab. The person's alone: an agent that sends it is refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<FilePlace>,
    /// It stays when the next file is looked at. Without it the file is the project's preview; an agent's always stays.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub keep: bool,
    /// In a pane, whatever command or app has such files: the window has text of the person's for it. A window's alone.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub pane: bool,
    /// The plugin the person clicked in ([`crate::Effect::OpenFile`]): what it may not have, it does not get this way.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub by: Option<PluginId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FileResult {
    pub file: FileInfo,
}

/// Where a file came up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FilesOpened {
    File {
        file: FileInfo,
    },
    /// The person's command runs for it there ([`TabInfo::file`](super::TabInfo::file)), since before or from now on.
    /// `path` as in [`FileInfo`].
    Terminal {
        terminal: TerminalId,
        path: String,
    },
    /// Nothing opened here: the window asks its app to open it with the system's. Only a window of the desktop app on the
    /// daemon's own computer gets this. `path` as in [`FileInfo`].
    System {
        path: String,
    },
}

pub struct FilesOpen;

impl Method for FilesOpen {
    const NAME: &'static str = "files.open";
    const DOC: &'static str = "Show a project's file in its windows, or run the person's command for it. One already open \
                               is brought up, at the new line; an agent's call never puts it over another overlay.";
    const CAPABILITY: Capability = Capability::FileOpen;
    type Params = FilesOpenParams;
    type Result = FilesOpened;
    fn target(params: &FilesOpenParams) -> Target {
        Target::Project(params.project.clone())
    }
}

/// What a view wants of its file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FileForm {
    /// Text to show or edit: up to 16 MiB, the end cut off past that. Refused (`notText`) for any other file.
    Text,
    /// The bytes as they are: up to 64 MiB, refused (`tooBig`) past that.
    Bytes,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FilesReadParams {
    pub file: FileId,
    /// The pane's generation this is for. One that shows another file by now is refused (`changed`).
    pub generation: u32,
    /// Absent: only what the file is, no bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub form: Option<FileForm>,
}

/// How a text's lines end.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum LineEnds {
    Lf,
    Crlf,
    /// Some of each: every line keeps its own.
    Mixed,
}

/// What a text file is made of, as far as it is shown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileText {
    /// Whether it is UTF-8. Text in another encoding is shown as well as it can be, and never changed.
    pub utf8: bool,
    pub line_ends: LineEnds,
    /// It begins with UTF-8's byte order mark, which is in the bytes too.
    pub bom: bool,
}

/// Why a file cannot be edited.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FileReadOnly {
    NotText,
    NotUtf8,
    /// Above 5 MiB.
    TooBig,
    /// It has other names (hard links): a save would leave them with the old content.
    HardLinks,
    /// The system does not let agentloft change the file or its folder, or a save could not leave it to its owner.
    NoWrite,
    /// It can make something run (`.git`, `.vscode`, `.envrc` and the like), and the plugin that opens it is not
    /// agentloft's own.
    Runs,
}

/// Where a file's bytes are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileBytes {
    /// For one `GET /d/<token>`, within 60 s, while this connection lives. Never shown, never kept.
    pub token: String,
    /// How many bytes come.
    pub length: u32,
    /// The file goes on after them.
    pub cut: bool,
}

/// What a file is now.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FilesReadResult {
    /// In bytes; a double, so a file above 4 GiB fits.
    pub size: f64,
    /// Any change to the file changes it. For text that can be edited it covers the bytes themselves, so it also tells
    /// two writes within one tick of the disk's clock apart.
    pub revision: String,
    /// Absent: not text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<FileText>,
    /// Absent: it can be edited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub read_only: Option<FileReadOnly>,
    /// The folder outside the project it is in, which the person allowed for showing only: a save is refused
    /// (`showOnly`) until they allow changes there as well.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub show_only: Option<String>,
    /// The bytes of this very revision, when a `form` was asked for. Once the file no longer has them, the answer to
    /// their request is empty or breaks off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bytes: Option<FileBytes>,
}

pub struct FilesRead;

impl Method for FilesRead {
    const NAME: &'static str = "files.read";
    const DOC: &'static str =
        "What an open file is (size, text or not, whether it can be edited), and a token for its bytes.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesReadParams;
    type Result = FilesReadResult;
    fn target(params: &FilesReadParams) -> Target {
        Target::File(params.file)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FilesSaveParams {
    pub file: FileId,
    /// As in `files.read`: text typed into one file never lands in the next.
    pub generation: u32,
    /// The `revision` the new text is based on: the one of `files.read`, of the last save's answer, or, when the person
    /// chose their own text in a conflict, of the version they were shown. Any other file there is refused (`stale`).
    /// Absent: there is no such file any more, and it is made again, with the mode it last had where that is known; one
    /// that is there after all is `stale` too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub revision: Option<String>,
}

/// Where the new text goes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FilesSaveResult {
    /// For one `PUT /u/<token>` with the whole text as its body, within 60 s, while this connection lives. Never shown,
    /// never kept.
    pub token: String,
    /// The most bytes the body may have.
    pub max: u32,
    /// Names this save in `files.changed`, whose event may come before the answer to the request.
    pub save: u32,
}

pub struct FilesSave;

impl Method for FilesSave {
    const NAME: &'static str = "files.save";
    const DOC: &'static str = "Save new text over the version of an open file it is based on, never over another: a token \
                               for the text. The file stays (`files.keep`).";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesSaveParams;
    type Result = FilesSaveResult;
    fn target(params: &FilesSaveParams) -> Target {
        Target::File(params.file)
    }
}

/// The answer to `PUT /u/<token>`: the text is on the disk. Otherwise the body is `{ error: WireError }`, and the text was
/// not saved: `stale` (409: the file is not the version the text is based on), a `FileReadOnly` word (403), `tooBig`
/// (413), `limited` (429), `noSpace` (507). `kept` (409) is a `stale` where others wrote twice while the save was under
/// way: the message names the file beside this one that has the text not in it, for the person to know. Then, or when the
/// disk failed, the text that was refused can be in the file, so it is read again as after any `stale`. A body that is cut
/// (400), without its length (411) or too slow (408) has no answer but the status. A token that is used, late, unknown or
/// of a pane that shows another file by now is an empty 204.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileSaved {
    /// The file's now: what the next save is based on.
    pub revision: String,
    /// In bytes, with the line ends and the byte order mark the file has.
    pub size: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesViewParams {
    pub file: FileId,
    /// As in `files.read`: the view is this generation's, and goes with it.
    pub generation: u32,
}

/// The view that shows the file: attached as any other (`view.attach`).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesViewResult {
    pub placement: PlacementId,
}

pub struct FilesView;

impl Method for FilesView {
    const NAME: &'static str = "files.view";
    const DOC: &'static str = "The view of the plugin that opens a file, in its pane; refused while that plugin cannot \
                               show it.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesViewParams;
    type Result = FilesViewResult;
    fn target(params: &FilesViewParams) -> Target {
        Target::File(params.file)
    }
}

/// Which file "Open with..." is about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum FileAt {
    /// The one a pane shows, as in `files.read`: a choice made for one preview never changes the next.
    Pane { file: FileId, generation: u32 },
    /// One of the project's, open or not. Its pane, if it has one, is the one that changes.
    Path { project: ProjectId, path: String },
}

impl FileAt {
    fn target(&self) -> Target {
        match self {
            FileAt::Pane { file, .. } => Target::File(*file),
            FileAt::Path { project, .. } => Target::Project(project.clone()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesOpenersParams {
    #[serde(flatten)]
    pub at: FileAt,
}

/// One of the openers a file can be opened with now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct OfferedOpener {
    pub opener: FileOpener,
    pub title: String,
    /// The plugin it is of; absent for agentloft's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub plugin: Option<String>,
    /// What a choice of it from now on is for: an ending (`.svg`) of the file, or its whole name, whose every file it
    /// shows. Absent when there is none to choose for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilesOpenersResult {
    /// Those that name its kind first, then those for every text file, the person's commands, and the system's app where
    /// there is one.
    pub openers: Vec<OfferedOpener>,
    /// What opens it when nobody chooses: `card` when nothing here does.
    pub now: FileOpener,
    /// As [`OfferedOpener::kind`], for a command that is not in the list yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kind: Option<String>,
}

pub struct FilesOpeners;

impl Method for FilesOpeners {
    const NAME: &'static str = "files.openers";
    const DOC: &'static str = "What a file can be opened with now, for \"Open with...\".";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesOpenersParams;
    type Result = FilesOpenersResult;
    fn target(params: &FilesOpenersParams) -> Target {
        params.at.target()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesOpenWithParams {
    #[serde(flatten)]
    pub at: FileAt,
    /// One that `files.openers` offers, or a command.
    pub opener: FileOpener,
    /// `tab` leaves a file that is in a tab, a split or a panel where it is.
    pub place: FilePlace,
    /// From now on every file of its kind opens so, in every project where the opener is on.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub always: bool,
}

pub struct FilesOpenWith;

impl Method for FilesOpenWith {
    const NAME: &'static str = "files.openWith";
    const DOC: &'static str = "Show a file with another opener, and keep it: this once, or every file of its kind from \
                               now on. A command takes the place of the file's pane.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesOpenWithParams;
    type Result = FilesOpened;
    fn target(params: &FilesOpenWithParams) -> Target {
        params.at.target()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesKeepParams {
    pub file: FileId,
    /// As in `files.read`: a click on one preview never keeps the next.
    pub generation: u32,
}

pub struct FilesKeep;

impl Method for FilesKeep {
    const NAME: &'static str = "files.keep";
    const DOC: &'static str = "Keep the preview: the next file looked at no longer takes its place.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesKeepParams;
    type Result = FileResult;
    fn target(params: &FilesKeepParams) -> Target {
        Target::File(params.file)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesPlaceParams {
    pub file: FileId,
    /// As in `files.keep`: a click meant for one preview never moves the next.
    pub generation: u32,
    pub place: FilePlace,
}

pub struct FilesPlace;

impl Method for FilesPlace {
    const NAME: &'static str = "files.place";
    const DOC: &'static str = "Move a file to a tab of its own or an overlay, and keep it; one already there stays.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesPlaceParams;
    type Result = Empty;
    fn target(params: &FilesPlaceParams) -> Target {
        Target::File(params.file)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesCloseParams {
    pub file: FileId,
    /// As in `files.keep`: a click meant for one preview never closes the next.
    pub generation: u32,
    /// The pane's `opens` as the person closed it: opened again since, it stays, and the close is refused (`changed`). Without it
    /// the pane closes however often it was opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub opens: Option<u32>,
}

pub struct FilesClose;

impl Method for FilesClose {
    const NAME: &'static str = "files.close";
    const DOC: &'static str = "Close a file's pane. The file itself stays.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesCloseParams;
    type Result = Empty;
    fn target(params: &FilesCloseParams) -> Target {
        Target::File(params.file)
    }
}

// ---- what lies near an open file (ADR 0079) -----------------------------------------------------------------------

/// The most paths one `files.beside` asks about.
pub const BESIDE_MAX: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesBesideParams {
    pub file: FileId,
    /// As in `files.read`.
    pub generation: u32,
    /// At most [`BESIDE_MAX`], each from the folder of the pane's file, or from the project's with a `/` in front.
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilesBesideResult {
    /// For each, in order: whether a file is there that the project may show. A folder is none, and what lies where the
    /// person allowed nothing is not told apart from what is not there.
    pub there: Vec<bool>,
}

pub struct FilesBeside;

impl Method for FilesBeside {
    const NAME: &'static str = "files.beside";
    const DOC: &'static str = "Which of these paths, as an open file would link to them, are files that the project may show. \
                               Nothing is opened, and no folder is asked about.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesBesideParams;
    type Result = FilesBesideResult;
    fn target(params: &FilesBesideParams) -> Target {
        Target::File(params.file)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesPictureParams {
    pub file: FileId,
    /// As in `files.read`.
    pub generation: u32,
    /// As one of [`FilesBesideParams::paths`].
    pub path: String,
}

/// The kinds of pictures a page gets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum FilePictureType {
    #[serde(rename = "image/png")]
    Png,
    #[serde(rename = "image/jpeg")]
    Jpeg,
    #[serde(rename = "image/gif")]
    Gif,
    #[serde(rename = "image/webp")]
    Webp,
    #[serde(rename = "image/avif")]
    Avif,
    #[serde(rename = "image/svg+xml")]
    Svg,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilesPictureResult {
    /// As [`FileBytes::token`].
    pub token: String,
    /// How many bytes come.
    pub length: u32,
    #[serde(rename = "type")]
    #[ts(rename = "type")]
    pub kind: FilePictureType,
}

pub struct FilesPicture;

impl Method for FilesPicture {
    const NAME: &'static str = "files.picture";
    const DOC: &'static str = "A token for the bytes of a picture near an open file, of at most 20 MiB. `notFound` for all else: \
                               nothing there, not allowed, no picture, too big.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesPictureParams;
    type Result = FilesPictureResult;
    fn target(params: &FilesPictureParams) -> Target {
        Target::File(params.file)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesFollowParams {
    pub file: FileId,
    /// As in `files.read`.
    pub generation: u32,
    /// As one of [`FilesBesideParams::paths`].
    pub path: String,
    /// From 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line: Option<u32>,
    /// A file not open yet goes beside this one, in a tab that stays. Where no split can be (this one is an overlay or
    /// in a panel, the split is full, a terminal opens the file) it is a tab like any other.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub split: bool,
}

/// What became of a link that the person followed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FilesFollowed {
    Opened {
        opened: FilesOpened,
    },
    /// No file is there that the project may show. `makes`: the path in the project of the one `files.make` would make
    /// for it, to name in the question; absent, none can be made. For the window: the page hears `notFound` for both.
    Missing {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        makes: Option<String>,
    },
}

pub struct FilesFollow;

impl Method for FilesFollow {
    const NAME: &'static str = "files.follow";
    const DOC: &'static str = "Open the file that an open file links to, after the person's click on the link. The \
                               plugin whose page it is gets it only when its manifest names that kind of file, and the \
                               person's command or the system's app has it only when that plugin may open terminals.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesFollowParams;
    type Result = FilesFollowed;
    fn target(params: &FilesFollowParams) -> Target {
        Target::File(params.file)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesMakeParams {
    pub file: FileId,
    /// As in `files.read`.
    pub generation: u32,
    /// As one of [`FilesBesideParams::paths`].
    pub path: String,
    /// The path the person said yes to, as [`FilesFollowed::Missing`] gave it. When `path` leads elsewhere by now (a
    /// link on the way was changed), nothing is made: `stale`.
    pub makes: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilesMakeResult {
    /// Its path in the project.
    pub path: String,
}

pub struct FilesMake;

impl Method for FilesMake {
    const NAME: &'static str = "files.make";
    const DOC: &'static str = "Make the empty file that an open file links to, after the person's yes to its path: \
                               there and nowhere else, in a folder of the project that is there, and only when \
                               nothing has its name. Needs an opener that writes.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesMakeParams;
    type Result = FilesMakeResult;
    fn target(params: &FilesMakeParams) -> Target {
        Target::File(params.file)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesAddPictureParams {
    pub file: FileId,
    /// As in `files.read`.
    pub generation: u32,
    /// What it would like to be called. Its ending is that of the picture it is, and a name that is taken gets a
    /// number.
    pub name: String,
    /// In bytes, 20 MiB at most.
    pub size: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilesAddPictureResult {
    /// For one `PUT /u/<token>` with all its bytes, as [`FilesSaveResult::token`]; the answer is [`PictureAdded`].
    pub token: String,
}

pub struct FilesAddPicture;

impl Method for FilesAddPicture {
    const NAME: &'static str = "files.addPicture";
    const DOC: &'static str = "A token to save a picture into `images/` beside an open file of the project, after the \
                               person's paste or drop: PNG, JPEG, GIF, WebP or AVIF by its bytes, 20 MiB at most, \
                               never over a file. Needs an opener that writes.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesAddPictureParams;
    type Result = FilesAddPictureResult;
    fn target(params: &FilesAddPictureParams) -> Target {
        Target::File(params.file)
    }
}

/// What `PUT /u/<token>` answers for a picture.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PictureAdded {
    /// From the folder of the open file, as it links to it: `images/a.png`.
    pub path: String,
}

// ---- which opener for which file (Settings > Files) ---------------------------------------------------------------

/// One opener, as a person chooses it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NamedOpener {
    pub opener: FileOpener,
    pub title: String,
}

/// Who had a kind of file opened so.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FileTypeBy {
    Person,
    /// Its plugin's install.
    Install,
    /// An update of its plugin: it counts only where nobody else has the file.
    Update,
}

/// A kind of file with a rule, and what opens it now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileType {
    /// An ending (`.d.ts`), a file's whole name, or `*`: every file no other rule is for.
    pub kind: String,
    /// Absent: nothing opens it now but core's card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub now: Option<NamedOpener>,
    pub place: FilePlace,
    /// Whose rule that is; absent when it is the one for every other file, or for every text file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub by: Option<FileTypeBy>,
    /// The person's choice for the kind, also while it cannot be used and `now` is the next one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub choice: Option<NamedOpener>,
    /// What opens it once the rule in force is gone, a choice first of all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub below: Option<NamedOpener>,
    /// What can be chosen for it: what names the kind, then what opens every text file. Commands and the system's app
    /// open any kind, and are not listed.
    pub openers: Vec<NamedOpener>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileTypes {
    /// What opens every file no type is for.
    pub others: FileType,
    /// By name.
    pub types: Vec<FileType>,
    /// Whether this window can open a file with the system's app.
    pub system: bool,
}

pub struct FilesTypes;

impl Method for FilesTypes {
    const NAME: &'static str = "files.types";
    const DOC: &'static str = "What opens which kind of file, in every project where the opener is on.";
    const CAPABILITY: Capability = Capability::SettingsRead;
    type Params = Empty;
    type Result = FileTypes;
    fn target(_: &Empty) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesSetTypeParams {
    /// As in [`FileType`].
    pub kind: String,
    /// The person's choice for it from now on, in place of the one before. Absent: they have none any more.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub choice: Option<FileChoice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileChoice {
    pub opener: FileOpener,
    pub place: FilePlace,
}

pub struct FilesSetType;

impl Method for FilesSetType {
    const NAME: &'static str = "files.setType";
    const DOC: &'static str = "Choose what opens a kind of file from now on, or take the choice back.";
    const CAPABILITY: Capability = Capability::SettingsEdit;
    type Params = FilesSetTypeParams;
    type Result = FileTypes;
    fn target(_: &FilesSetTypeParams) -> Target {
        Target::None
    }
}

// ---- for the desktop app's main process --------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesLocateParams {
    pub project: ProjectId,
    /// As in `files.open`.
    pub path: String,
    /// To show where it is: a folder will do.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub folder: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FilesLocateResult {
    /// Where the file really is, with no link in it.
    pub path: String,
    /// The file itself says which app opens it (macOS keeps that beside its bytes): not the app its kind has.
    pub own_app: bool,
}

pub struct FilesLocate;

impl Method for FilesLocate {
    const NAME: &'static str = "files.locate";
    const DOC: &'static str = "Where a project's file is on this computer, for the system's app and Reveal in Finder. The \
                               local socket's alone, without a token: a window never gets it.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesLocateParams;
    type Result = FilesLocateResult;
    fn target(params: &FilesLocateParams) -> Target {
        Target::Project(params.project.clone())
    }
}

// ---- downloads ---------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesDownloadParams {
    pub project: ProjectId,
    /// A file or a folder: relative to the project, or a whole path in a folder the person allowed there.
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilesDownloadResult {
    /// What `files.download.progress` calls it.
    pub download: u32,
    /// For `GET /d/<token>`: once, within a minute, for as long as this connection lives.
    pub token: String,
    /// What it is saved as, if the person does not say otherwise.
    pub name: String,
    /// The file or folder itself, as a pane that shows it names it: another path than the one asked for when that leads
    /// there by a link.
    pub path: String,
}

pub struct FilesDownload;

impl Method for FilesDownload {
    const NAME: &'static str = "files.download";
    const DOC: &'static str = "A token for a file's bytes, or for a folder as a .zip: 2 GB and 20,000 files at most, \
                               without .git, links left out. How it goes comes as `files.download.progress`.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesDownloadParams;
    type Result = FilesDownloadResult;
    fn target(params: &FilesDownloadParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesCancelDownloadParams {
    pub download: u32,
}

pub struct FilesCancelDownload;

impl Method for FilesCancelDownload {
    const NAME: &'static str = "files.cancelDownload";
    const DOC: &'static str = "End a download this connection asked for. One that has ended already is no error.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesCancelDownloadParams;
    type Result = Empty;
    fn target(_: &FilesCancelDownloadParams) -> Target {
        Target::None
    }
}

// ---- uploads -----------------------------------------------------------------------------------------------------

/// The most bytes one `PUT /u/<token>` of an upload carries.
pub const UPLOAD_PIECE_MAX: u32 = 4 << 20;
/// The most files of one upload into a project.
pub const UPLOAD_FILES_MAX: u32 = 2000;
/// The most files dropped on a terminal at once: each is a path that is typed there.
pub const DROP_FILES_MAX: u32 = 100;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct UploadFile {
    /// Its name, after the folders it comes in (`docs/a.md`), whatever the sender's computer allows in one.
    pub path: String,
    /// In bytes, 2 GB at most: a file of 4 GB and more, which has no number here, is as big as the biggest one, and is
    /// refused in words like any that is too big.
    pub size: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesUploadParams {
    pub project: ProjectId,
    /// The folder they go into, relative to the project; empty for the project's own.
    pub folder: String,
    pub files: Vec<UploadFile>,
    /// The view whose page asks for it: its plugin needs the right to write in the project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub view: Option<PlacementId>,
}

/// A name of an upload that is on the disk already.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TakenName {
    /// The files that what the person says of it is for, by their places in the list, from 0: the one of that name, or all
    /// that come in the folder. Never told by the path: that one is cleaned.
    pub files: Vec<u32>,
    /// The file's own path, or that of a folder it comes in, as it would be on the disk: a sign that is not seen is `_`.
    pub path: String,
    /// It is a folder of the upload: a file or a link has its name there.
    pub folder: bool,
    /// What is there can be replaced: a file by a file.
    pub replace: bool,
}

/// A file of an upload that does not go up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RefusedFile {
    /// Its place in the list, from 0.
    pub file: u32,
    /// For a person to read.
    pub why: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct UploadBegun {
    /// Its number, for the calls after this.
    pub upload: u32,
    pub taken: Vec<TakenName>,
    pub refused: Vec<RefusedFile>,
}

pub struct FilesUpload;

impl Method for FilesUpload {
    const NAME: &'static str = "files.upload";
    const DOC: &'static str = "Begin an upload into a folder of a project: looks at the names and the room on the disk, and \
                               writes nothing. Up to 2,000 files, 2 GB each; 1 GB of the disk stays free.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesUploadParams;
    type Result = UploadBegun;
    fn target(params: &FilesUploadParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesUploadFileParams {
    pub upload: u32,
    /// Its place in the list, from 0.
    pub file: u32,
    /// The person said Replace of the file that has its name. Otherwise a taken name gives the new file another one
    /// (`a (2).md`).
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub replace: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilesUploadFileResult {
    /// For `PUT /u/<token>`, once for each piece of the file, 60 s apart at most, for as long as this connection lives.
    pub token: String,
}

pub struct FilesUploadFile;

impl Method for FilesUploadFile {
    const NAME: &'static str = "files.uploadFile";
    const DOC: &'static str = "A token for one file of an upload of this connection. Its pieces go in order to a temporary \
                               file beside its place, and with the last one it is put there.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesUploadFileParams;
    type Result = FilesUploadFileResult;
    fn target(_: &FilesUploadFileParams) -> Target {
        Target::None
    }
}

/// What `PUT /u/<token>` answers a piece of an upload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct UploadPiece {
    /// The bytes the daemon has: where the next piece begins.
    pub received: u32,
    /// The file is in its place, under this path: relative to the project, or whole for a file dropped on a terminal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesEndUploadParams {
    pub upload: u32,
    /// Of files dropped on a terminal: nobody will be told where they are, so those that are up go too. Without it they
    /// stay when all of them are up. Of an upload into a project the files in their places always stay.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub discard: bool,
}

/// A file of an upload that is in its place.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PlacedFile {
    /// Its place in the list, from 0.
    pub file: u32,
    /// As in [`UploadPiece`].
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilesEndUploadResult {
    /// What stays, also a file whose last piece was on its way while it ended. Empty for an upload that ended before.
    pub files: Vec<PlacedFile>,
}

pub struct FilesEndUpload;

impl Method for FilesEndUpload {
    const NAME: &'static str = "files.endUpload";
    const DOC: &'static str = "End an upload of this connection, done or not: the files in their places stay, and it says \
                               which; nothing of the others is left. One that has ended already is no error.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesEndUploadParams;
    type Result = FilesEndUploadResult;
    fn target(_: &FilesEndUploadParams) -> Target {
        Target::None
    }
}

// ---- copies ------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesCopyParams {
    pub project: ProjectId,
    /// The folder they go into, relative to the project; empty for the project's own.
    pub folder: String,
    /// Where the dropped files and folders are, whole: the app's own answer for each, never a page's.
    pub paths: Vec<String>,
    /// The view they were dropped on: its plugin needs the right to write in the project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub view: Option<PlacementId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CopyBegun {
    /// Its number, as an upload's.
    pub upload: u32,
    /// Its files, each with the folders it comes in; the numbers below and later are their places here, from 0.
    pub files: Vec<String>,
    /// Their sizes, in bytes.
    pub sizes: Vec<f64>,
    pub taken: Vec<TakenName>,
    pub refused: Vec<RefusedFile>,
    /// What it is without: links, pipes and devices in the folders, and what cannot be read there.
    pub left_out: u32,
}

pub struct FilesCopy;

impl Method for FilesCopy {
    const NAME: &'static str = "files.copy";
    const DOC: &'static str = "Begin a copy of files and folders of this computer that the person dropped on the project in the \
                               desktop app here, whose window alone may ask: looks at them and at the names, and writes \
                               nothing. Up to 2,000 files, 2 GB each; links and .git are left out. Then `files.startCopy`, \
                               and at the end `files.endUpload`.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesCopyParams;
    type Result = CopyBegun;
    fn target(params: &FilesCopyParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct FilesStartCopyParams {
    /// The one `files.copy` began, by this connection.
    pub upload: u32,
    /// The files the person skips.
    pub skip: Vec<u32>,
    /// Those that take the place of the file of their name. Any other whose name is taken gets another one.
    pub replace: Vec<u32>,
}

pub struct FilesStartCopy;

impl Method for FilesStartCopy {
    const NAME: &'static str = "files.startCopy";
    const DOC: &'static str = "Copy the files of a copy of this connection. How it goes comes as `files.copy.progress`; \
                               `files.endUpload` ends it, also in the middle, and says what is in its place.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Params = FilesStartCopyParams;
    type Result = Empty;
    fn target(_: &FilesStartCopyParams) -> Target {
        Target::None
    }
}

// ---- events ------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FilePaneData {
    pub file: FileInfo,
}

/// The pane's record changed. A file changed on disk is [`FileChanged`].
pub struct FilePaneChanged;

impl Event for FilePaneChanged {
    const TOPIC: &'static str = "files.pane";
    const DOC: &'static str = "A file opened, or its pane shows another file, opener or line, or is kept.";
    const CAPABILITY: Capability = Capability::ProjectRead;
    type Data = FilePaneData;
    fn target(data: &FilePaneData) -> Target {
        Target::Project(data.file.project.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileClosedData {
    pub project: ProjectId,
    pub file: FileId,
}

pub struct FileClosed;

impl Event for FileClosed {
    const TOPIC: &'static str = "files.closed";
    const DOC: &'static str = "A file's pane closed.";
    const CAPABILITY: Capability = Capability::ProjectRead;
    type Data = FileClosedData;
    fn target(data: &FileClosedData) -> Target {
        Target::Project(data.project.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileChangedData {
    pub project: ProjectId,
    pub file: FileId,
    /// The pane's when it changed.
    pub generation: u32,
    /// The `files.save` that wrote it, so a window knows its own. Absent: somebody else did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub save: Option<u32>,
}

/// It says only that the file is worth another `files.read`: what it is by then may be newer still, or the same.
pub struct FileChanged;

impl Event for FileChanged {
    const TOPIC: &'static str = "files.changed";
    const DOC: &'static str = "An open file changed on disk, went away or came back: at most twice a second a file, and \
                               once for each save that changed it. Only for a file a window has read since the daemon started.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Data = FileChangedData;
    fn target(data: &FileChangedData) -> Target {
        Target::File(data.file)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum DownloadState {
    Running,
    /// All of it was taken.
    Done,
    /// The person ended it, here or in the browser, or the browser lost it.
    Cancelled,
    /// `error` says why.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DownloadData {
    pub download: u32,
    pub state: DownloadState,
    /// Bytes of the files sent so far, and of all of them: a folder's as they are on the disk, not in the .zip.
    pub sent: f64,
    pub total: f64,
    /// What a folder's .zip is without, so far: links, and what could not be read.
    pub left_out: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct CopyData {
    pub upload: u32,
    /// Bytes copied so far, and of all of them.
    pub sent: f64,
    pub total: f64,
    /// It is over, and `failed` and `error` say how.
    pub done: bool,
    /// The files that were not copied, with why.
    pub failed: Vec<RefusedFile>,
    /// What ended all of it before its end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

/// To the one connection that began the copy.
pub struct CopyProgress;

impl Event for CopyProgress {
    const TOPIC: &'static str = "files.copy.progress";
    const DOC: &'static str = "How a copy of this connection goes: twice a second, and how it ended.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Data = CopyData;
    fn target(_: &CopyData) -> Target {
        Target::None
    }
}

/// To the one connection that asked for the download.
pub struct DownloadProgress;

impl Event for DownloadProgress {
    const TOPIC: &'static str = "files.download.progress";
    const DOC: &'static str =
        "How a download of this connection goes: when it starts, twice a second, and how it ended.";
    const CAPABILITY: Capability = Capability::FileUse;
    type Data = DownloadData;
    fn target(_: &DownloadData) -> Target {
        Target::None
    }
}
