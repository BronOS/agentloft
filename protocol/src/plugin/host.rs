//! A plugin's backend calls the daemon (`host.*`), over its own link, as the plugin principal. A project-scoped
//! backend's project comes from its identity: a `project` it names must be its own. An app-scoped backend names the
//! project per call. Every call may name the call it acts for (`for`, in the envelope).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{
    AgentloftError, BlobRef, CallId, ChildId, GrantId, HoldId, NoticeLevel, PluginId, RootPath, StreamId, SubId,
    SubResult, project_target,
};
use crate::capability::Target;
use crate::methods::{Empty, FilePlace, ProjectId};

// ---- the link: ready, reply, cancel, holds, watches ---------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostReadyParams {
    /// The SDK version the backend's library speaks.
    pub sdk: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostPlugin {
    pub id: PluginId,
    pub version: String,
    pub data_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostProject {
    pub id: ProjectId,
    pub name: String,
    pub folder: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostReadyResult {
    pub plugin: HostPlugin,
    /// A project-scoped backend's project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<HostProject>,
    /// The manifest's command names: a call for another is refused before it leaves.
    pub commands: Vec<String>,
}

method!(HostReady, "host.ready", "The backend's first call: who it is and where.", PluginSelf, HostReadyParams => HostReadyResult, |_p| {
    Target::None
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostReplyParams {
    pub call: CallId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub result: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<AgentloftError>,
}

method!(HostReply, "host.reply", "Answer a call the daemon made (`plugin.call`).", PluginSelf, HostReplyParams => Empty, |_p| {
    Target::None
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostCancelParams {
    /// The id of one of this backend's own requests still waiting.
    pub request: u32,
}

method!(HostCancel, "host.cancel", "Give up one of the backend's own waiting requests (it answers `cancelled`).", PluginSelf, HostCancelParams => Empty, |_p| {
    Target::None
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostHoldParams {
    /// Shown on the plugin's page and in `aloft plugin status`.
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostHoldResult {
    pub hold: HoldId,
}

method!(HostHold, "host.hold", "Keep the backend running until released (8 a plugin).", PluginSelf, HostHoldParams => HostHoldResult, |_p| {
    Target::None
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostReleaseParams {
    pub hold: HoldId,
}

method!(HostRelease, "host.release", "Release a hold.", PluginSelf, HostReleaseParams => Empty, |_p| Target::None);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostUnwatchParams {
    pub sub: SubId,
}

method!(HostUnwatch, "host.unwatch", "End a watch.", PluginSelf, HostUnwatchParams => Empty, |_p| Target::None);

// ---- timers, projects ------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostTimersEveryParams {
    pub name: String,
    /// At least 60.
    pub seconds: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

method!(HostTimersEvery, "host.timers.every", "Keep a timer: the daemon starts the backend when it is due (16 a plugin).", PluginSelf, HostTimersEveryParams => Empty, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostTimersCancelParams {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

method!(HostTimersCancel, "host.timers.cancel", "Drop a kept timer.", PluginSelf, HostTimersCancelParams => Empty, |p| {
    project_target(&p.project)
});

/// A project as a plugin sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProjectSummary {
    pub id: ProjectId,
    pub name: String,
    /// Only to a plugin on in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub folder: Option<String>,
    pub open: bool,
    /// An owner client shows it now.
    pub shown: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostProjectsListResult {
    pub projects: Vec<ProjectSummary>,
}

method!(HostProjectsList, "host.projects.list", "The projects the plugin is on in.", PluginSelf, Empty => HostProjectsListResult, |_p| {
    Target::None
});

method!(HostProjectsWatch, "host.projects.watch", "Watch the projects the plugin is on in; the first signal is the snapshot.", PluginSelf, Empty => SubResult, |_p| {
    Target::None
});

// ---- services ----------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostServicesCallParams {
    pub name: String,
    pub method: String,
    pub args: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    /// Only this provider: for a service the manifest `collects`, any that is on in the project; for one it only `uses`,
    /// the project's pick.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub to: Option<PluginId>,
    /// Hands on the owner's click behind this call: it is used up here, and good for one act there (`From.handed`).
    /// Without a good click the call is refused, reason `noClick`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub hand: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostServicesCallResult {
    pub result: serde_json::Value,
}

method!(HostServicesCall, "host.services.call", "Call the project's provider of a service the plugin uses.", PluginSelf, HostServicesCallParams => HostServicesCallResult, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostServiceParams {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ServiceProvider {
    pub plugin: PluginId,
    /// The plugin's name, as the owner approved it.
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostServicesAvailableResult {
    /// `null`: no provider.
    pub provider: Option<ServiceProvider>,
}

method!(HostServicesAvailable, "host.services.available", "Which plugin provides a service in the project, if any.", PluginSelf, HostServiceParams => HostServicesAvailableResult, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostServicesCollectResult {
    pub providers: Vec<ServiceProvider>,
}

method!(HostServicesCollect, "host.services.collect", "Every provider of a service the plugin collects, in the project.", PluginSelf, HostServiceParams => HostServicesCollectResult, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostServicesEmitParams {
    pub name: String,
    pub event: String,
    pub data: serde_json::Value,
    /// Only this plugin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub to: Option<PluginId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

method!(HostServicesEmit, "host.services.emit", "A provider's event to the running users of its service (50 a second).", PluginSelf, HostServicesEmitParams => Empty, |p| {
    project_target(&p.project)
});

method!(HostServicesWatch, "host.services.watch", "Watch a service's availability and pick; the first signal is the snapshot.", PluginSelf, HostServiceParams => SubResult, |p| {
    project_target(&p.project)
});

// ---- processes ---------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostProcessesSpawnParams {
    pub argv: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<RootPath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub env: Option<BTreeMap<String, String>>,
    /// A stream the backend opened and writes; absent: no input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stdin: Option<StreamId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostProcessesSpawnResult {
    pub child: ChildId,
    pub stdout: StreamId,
    pub stderr: StreamId,
    /// Its exit arrives on this.
    pub sub: SubId,
}

method!(HostProcessesSpawn, "host.processes.spawn", "Start a program from the plugin's run list, with byte streams.", ProcessSpawn, HostProcessesSpawnParams => HostProcessesSpawnResult, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostProcessesExecParams {
    pub argv: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<RootPath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub env: Option<BTreeMap<String, String>>,
    /// Base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub input: Option<String>,
    /// Per stream; default and most 1 MiB.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_output_bytes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostProcessesExecResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub signal: Option<String>,
    /// Base64.
    pub stdout: String,
    /// Base64.
    pub stderr: String,
    /// Output stopped at `maxOutputBytes`.
    pub truncated: bool,
}

method!(HostProcessesExec, "host.processes.exec", "Run a program from the plugin's run list to its end, output capped.", ProcessSpawn, HostProcessesExecParams => HostProcessesExecResult, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum KillSignal {
    #[serde(rename = "TERM")]
    Term,
    #[serde(rename = "KILL")]
    Kill,
    #[serde(rename = "INT")]
    Int,
    #[serde(rename = "HUP")]
    Hup,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostProcessesKillParams {
    pub child: ChildId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub signal: Option<KillSignal>,
}

method!(HostProcessesKill, "host.processes.kill", "Signal one of the plugin's programs (its group).", PluginSelf, HostProcessesKillParams => Empty, |_p| {
    Target::None
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostProcessesWhichParams {
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostProcessesWhichResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
}

method!(HostProcessesWhich, "host.processes.which", "Where a program of the plugin's run list is found, if anywhere.", PluginSelf, HostProcessesWhichParams => HostProcessesWhichResult, |_p| {
    Target::None
});

// ---- storage, secrets, settings, notify, transfers ------------------------------------------------------------------

/// Which store: the plugin's app store, or a project's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "scope", rename_all = "camelCase")]
pub enum Store {
    App,
    Project {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project: Option<ProjectId>,
    },
}

fn store_target(store: &Store) -> Target {
    match store {
        Store::App => Target::None,
        Store::Project { project } => project_target(project),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostStorageKeyParams {
    pub store: Store,
    pub key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostStorageGetResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub value: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub revision: Option<String>,
}

method!(HostStorageGet, "host.storage.get", "Read a stored value.", PluginSelf, HostStorageKeyParams => HostStorageGetResult, |p| {
    store_target(&p.store)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostStorageSetParams {
    pub store: Store,
    pub key: String,
    pub value: serde_json::Value,
    /// Only if the stored revision is this one (`null`: only if absent).
    #[serde(default, skip_serializing_if = "Option::is_none", with = "double_option")]
    #[ts(optional, as = "Option<Option<String>>")]
    pub if_revision: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RevisionResult {
    pub revision: String,
}

method!(HostStorageSet, "host.storage.set", "Store a value (1 MiB a value, 1,000 keys a store).", PluginSelf, HostStorageSetParams => RevisionResult, |p| {
    store_target(&p.store)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostStorageDeleteParams {
    pub store: Store,
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub if_revision: Option<String>,
}

method!(HostStorageDelete, "host.storage.delete", "Delete a stored value.", PluginSelf, HostStorageDeleteParams => Empty, |p| {
    store_target(&p.store)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostStorageListParams {
    pub store: Store,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct StorageKey {
    pub key: String,
    pub revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostStorageListResult {
    pub keys: Vec<StorageKey>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next: Option<String>,
}

method!(HostStorageList, "host.storage.list", "List stored keys, a page at a time.", PluginSelf, HostStorageListParams => HostStorageListResult, |p| {
    store_target(&p.store)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostStorageWatchParams {
    pub store: Store,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prefix: Option<String>,
}

method!(HostStorageWatch, "host.storage.watch", "Watch stored keys (keys and revisions, never values); the first signal is the snapshot.", PluginSelf, HostStorageWatchParams => SubResult, |p| {
    store_target(&p.store)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostSecretKeyParams {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostSecretValueResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub value: Option<String>,
}

method!(HostSecretsGet, "host.secrets.get", "Read one of the plugin's secrets.", PluginSelf, HostSecretKeyParams => HostSecretValueResult, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostSecretsSetParams {
    pub key: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

method!(HostSecretsSet, "host.secrets.set", "Keep one of the plugin's secrets.", PluginSelf, HostSecretsSetParams => Empty, |p| {
    project_target(&p.project)
});

method!(HostSecretsDelete, "host.secrets.delete", "Forget one of the plugin's secrets.", PluginSelf, HostSecretKeyParams => Empty, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostProjectParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostSettingsGetResult {
    /// Key → value, merged (the project's own over the all-projects value); secrets are never here.
    pub values: serde_json::Value,
}

method!(HostSettingsGet, "host.settings.get", "The plugin's settings, merged for a project.", PluginSelf, HostProjectParams => HostSettingsGetResult, |p| {
    project_target(&p.project)
});

method!(HostSettingsSecret, "host.settings.secret", "One secret setting's value.", PluginSelf, HostSecretKeyParams => HostSecretValueResult, |p| {
    project_target(&p.project)
});

method!(HostSettingsWatch, "host.settings.watch", "Watch the plugin's settings; the first signal is the snapshot.", PluginSelf, HostProjectParams => SubResult, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostNotifyParams {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub level: Option<NoticeLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client: Option<u32>,
}

method!(HostNotify, "host.notify", "Show a notice in the owner's clients (6 a minute).", Notify, HostNotifyParams => Empty, |p| {
    project_target(&p.project)
});

// ---- files, net, oauth, blobs --------------------------------------------------------------------------------------

/// A folder the plugin was granted: its project's, or a `folder` setting's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FileRoot {
    Project {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project: Option<ProjectId>,
    },
    Setting {
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project: Option<ProjectId>,
    },
}

impl FileRoot {
    pub fn project(&self) -> &Option<ProjectId> {
        match self {
            FileRoot::Project { project } | FileRoot::Setting { project, .. } => project,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostFilesReadParams {
    pub root: FileRoot,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u32>,
}

/// A read's answer: up to 1 MiB inline, more as a stream on the link.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesReadResult {
    pub revision: String,
    pub size: f64,
    /// Base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bytes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stream: Option<StreamId>,
}

method!(HostFilesRead, "host.files.read", "Read a file under a granted folder.", FilesRead, HostFilesReadParams => HostFilesReadResult, |p| {
    project_target(p.root.project())
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostFilesWriteParams {
    pub root: FileRoot,
    pub path: String,
    /// Base64, at most 1 MiB; more as a stream.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bytes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stream: Option<StreamId>,
    /// Only if the file's revision is this one; `null`: only if it does not exist.
    #[serde(default, skip_serializing_if = "Option::is_none", with = "double_option")]
    #[ts(optional, as = "Option<Option<String>>")]
    pub if_revision: Option<Option<String>>,
    /// Mode 0600.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub private: Option<bool>,
}

method!(HostFilesWrite, "host.files.write", "Write a file under a granted folder (its parents made).", FilesWrite, HostFilesWriteParams => RevisionResult, |p| {
    project_target(p.root.project())
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesListParams {
    pub root: FileRoot,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<u32>,
    /// Say of each entry whether git ignores it.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub ignored: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FileKind {
    File,
    Dir,
    /// A link that leaves the grant or dangles.
    Link,
    Other,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FileEntry {
    pub name: String,
    pub kind: FileKind,
    pub size: f64,
    /// RFC 3339.
    pub mtime: String,
    /// It is a link that stays inside the grant (`kind` is its target's).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub link: Option<bool>,
    /// Git's ignore files leave it out, when that was asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ignored: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesListResult {
    pub entries: Vec<FileEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next: Option<String>,
    /// Names that are not UTF-8, left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub skipped: Option<u32>,
}

method!(HostFilesList, "host.files.list", "List a folder under a granted folder, a page at a time.", FilesRead, HostFilesListParams => HostFilesListResult, |p| {
    project_target(p.root.project())
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesSearchParams {
    pub root: FileRoot,
    /// Split at white space; a file is found when its path has every word, in any case.
    pub words: String,
    /// At most 200, which it is without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub limit: Option<u32>,
    /// Look in what git ignores too.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub ignored: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FoundFile {
    pub path: String,
    /// `link`: any link; none is followed.
    pub kind: FileKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ignored: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesSearchResult {
    /// The best ones first: a name that has the words before a folder that has them, then the shorter path.
    pub files: Vec<FoundFile>,
    /// There are more than these, or not everything was looked at.
    pub more: bool,
}

method!(HostFilesSearch, "host.files.search", "Find files under a granted folder by the words in their paths; `.git` never.", FilesRead, HostFilesSearchParams => HostFilesSearchResult, |p| {
    project_target(p.root.project())
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesPathParams {
    pub root: FileRoot,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FileStat {
    pub kind: FileKind,
    pub size: f64,
    pub mtime: String,
    pub revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub link: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesStatResult {
    /// `null`: it does not exist.
    pub stat: Option<FileStat>,
}

method!(HostFilesStat, "host.files.stat", "A file's kind, size, time and revision.", FilesRead, HostFilesPathParams => HostFilesStatResult, |p| {
    project_target(p.root.project())
});

method!(HostFilesWatch, "host.files.watch", "Watch one folder (not its subfolders); the first signal is `ready`.", FilesRead, HostFilesPathParams => SubResult, |p| {
    project_target(p.root.project())
});

method!(HostFilesRemove, "host.files.remove", "Remove a file or an empty folder.", FilesWrite, HostFilesPathParams => Empty, |p| {
    project_target(p.root.project())
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesRenameParams {
    pub root: FileRoot,
    pub from: String,
    pub to: String,
}

method!(HostFilesRename, "host.files.rename", "Rename within one granted folder; never overwrites.", FilesWrite, HostFilesRenameParams => Empty, |p| {
    project_target(p.root.project())
});

method!(HostFilesMakeFolder, "host.files.makeFolder", "Make a folder (its parents too); never one that is there.", FilesWrite, HostFilesPathParams => Empty, |p| {
    project_target(p.root.project())
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesTrashParams {
    pub root: FileRoot,
    pub path: String,
    /// The window of the owner's click behind the call: it asks the person.
    pub client: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesTrashResult {
    /// False: the person said no.
    pub trashed: bool,
}

method!(HostFilesTrash, "host.files.trash", "Move a file or a folder to the Trash, once the person said yes in agentloft's own dialog.", FilesWrite, HostFilesTrashParams => HostFilesTrashResult, |p| {
    project_target(p.root.project())
});

/// A file of a project, for one window: the one of the owner's click behind the call.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesShowParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    /// Relative to the project.
    pub path: String,
    pub client: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesOpenParams {
    #[serde(flatten)]
    #[ts(flatten)]
    pub file: HostFilesShowParams,
    /// From 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<FilePlace>,
    /// It stays when the next file is looked at.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub keep: bool,
}

method!(HostFilesOpen, "host.files.open", "Open a file by the person's rules, in one window: one file for one click there.", HostFilesOpen, HostFilesOpenParams => Empty, |p| {
    project_target(&p.file.project)
});

method!(HostFilesOpenWith, "host.files.openWith", "Ask the person what opens a file, in one window, after a click there.", HostFilesOpen, HostFilesShowParams => Empty, |p| {
    project_target(&p.project)
});

/// A file the plugin itself keeps, by its own key for it: 1 to 100 letters, digits, `.`, `_` or `-`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesOpenOwnParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    pub key: String,
    pub client: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<FilePlace>,
    /// It stays when the next file is looked at.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub keep: bool,
}

method!(HostFilesOpenOwn, "host.files.openOwn", "Open a file the plugin itself keeps, by the person's rules, in one window: one file for one click there.", PluginSelf, HostFilesOpenOwnParams => Empty, |p| {
    project_target(&p.project)
});

/// One of the plugin's own files, for one window.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesSaveOwnParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    pub key: String,
    pub client: u32,
}

method!(HostFilesSaveOwn, "host.files.saveOwn", "Give the person a copy of a file the plugin itself keeps, as a download, in one window, after a click there.", PluginSelf, HostFilesSaveOwnParams => Empty, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesOwnChangedParams {
    pub key: String,
}

method!(HostFilesOwnChanged, "host.files.ownChanged", "Say that a file the plugin itself keeps has other content now, or is gone: windows that show it read it again.", PluginSelf, HostFilesOwnChangedParams => Empty, |_p| {
    Target::None
});

/// One window: the one of the owner's click behind the call.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostFilesShowTypesParams {
    pub client: u32,
}

method!(HostFilesShowTypes, "host.files.showTypes", "Show Settings › Files in one window, after a click there: what opens which file is the person's to choose.", HostFilesOpen, HostFilesShowTypesParams => Empty, |_p| {
    Target::None
});

method!(HostTransfersOffer, "host.transfers.offer", "Give one window a file as a download, or a folder as a .zip: at once after a click there, else the person is asked.", TransfersOffer, HostFilesShowParams => Empty, |p| {
    project_target(&p.project)
});

method!(HostFilesReveal, "host.files.reveal", "Show a file or a folder in Finder or the file manager, after a click in a window of the desktop app here.", HostFilesOpen, HostFilesShowParams => Empty, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostFilesReadOutsideParams {
    /// Absolute.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u32>,
}

method!(HostFilesReadOutside, "host.files.readOutside", "Read a file outside the plugin's folders, under core's outside-file rule (16 MiB).", FilesOutside, HostFilesReadOutsideParams => HostFilesReadResult, |_p| {
    Target::None
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostNetFetchPublicParams {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostNetFetchPublicResult {
    pub status: u16,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "type")]
    #[ts(optional, rename = "type")]
    pub kind: Option<String>,
    /// Base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bytes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stream: Option<StreamId>,
}

method!(HostNetFetchPublic, "host.net.fetchPublic", "GET a public address through the daemon (16 MiB, 30 s).", NetPublic, HostNetFetchPublicParams => HostNetFetchPublicResult, |_p| {
    Target::None
});

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum ServerMethod {
    #[serde(rename = "GET")]
    Get,
    #[serde(rename = "POST")]
    Post,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostNetServerParams {
    /// The `server` setting that holds the address.
    pub setting: String,
    pub method: ServerMethod,
    /// Under the saved address, without a leading slash (`chat/completions`).
    pub path: String,
    /// JSON, as text; with `POST` only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub body: Option<String>,
    /// A `secret` setting whose value goes as `Authorization: Bearer`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bearer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

method!(HostNetServer, "host.net.server", "Ask the server whose address the person saved in a setting, through the daemon (16 MiB, 2 min).", NetServer, HostNetServerParams => HostNetFetchPublicResult, |p| {
    project_target(&p.project)
});

/// An OAuth provider, as the plugin declares it per call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OAuthProvider {
    pub auth_url: String,
    pub token_url: String,
    pub client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client_secret: Option<String>,
    pub scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub params: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostOAuthAuthorizeParams {
    pub provider: OAuthProvider,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OAuthToken {
    pub grant: GrantId,
    pub access_token: String,
    /// RFC 3339.
    pub expires_at: String,
    pub granted_scopes: Vec<String>,
}

method!(HostOAuthAuthorize, "host.oauth.authorize", "Sign the person in at a provider (in their browser, 5 min); the daemon keeps the refresh token.", OAuthSignIn, HostOAuthAuthorizeParams => OAuthToken, |p| {
    project_target(&p.project)
});

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostOAuthGrantParams {
    pub grant: GrantId,
}

method!(HostOAuthRefresh, "host.oauth.refresh", "A fresh access token for a grant.", PluginSelf, HostOAuthGrantParams => OAuthToken, |_p| {
    Target::None
});

method!(HostOAuthForget, "host.oauth.forget", "Forget a grant here.", PluginSelf, HostOAuthGrantParams => Empty, |_p| Target::None);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostBlobsPutParams {
    #[serde(rename = "type")]
    #[ts(rename = "type")]
    pub kind: String,
    pub size: u32,
    pub stream: StreamId,
}

method!(HostBlobsPut, "host.blobs.put", "Keep bytes as a blob (64 MiB, 1 h).", PluginSelf, HostBlobsPutParams => BlobRef, |_p| Target::None);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostBlobsGetParams {
    #[serde(rename = "ref")]
    #[ts(rename = "ref")]
    pub blob: BlobRef,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostBlobsGetResult {
    #[serde(rename = "type")]
    #[ts(rename = "type")]
    pub kind: String,
    pub size: u32,
    pub stream: StreamId,
}

method!(HostBlobsGet, "host.blobs.get", "Read a blob the plugin may read, as a stream.", PluginSelf, HostBlobsGetParams => HostBlobsGetResult, |_p| {
    Target::None
});

/// Serde for a field whose absence and `null` mean different things.
pub(crate) mod double_option {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S: Serializer, T: Serialize>(value: &Option<Option<T>>, s: S) -> Result<S::Ok, S::Error> {
        match value {
            Some(inner) => inner.serialize(s),
            None => s.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<Option<T>>, D::Error> {
        Option::<T>::deserialize(d).map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Absent, `null` and a revision are three different conditions on a write.
    #[test]
    fn if_revision_keeps_absent_and_null_apart() {
        let parse = |s: &str| serde_json::from_str::<HostStorageSetParams>(s).unwrap().if_revision;
        let base = r#""store":{"scope":"app"},"key":"k","value":1"#;
        assert_eq!(parse(&format!("{{{base}}}")), None);
        assert_eq!(parse(&format!("{{{base},\"ifRevision\":null}}")), Some(None));
        assert_eq!(parse(&format!("{{{base},\"ifRevision\":\"r1\"}}")), Some(Some("r1".into())));
        for v in [None, Some(None), Some(Some("r1".to_string()))] {
            let p =
                HostStorageSetParams { store: Store::App, key: "k".into(), value: 1.into(), if_revision: v.clone() };
            let back: HostStorageSetParams = serde_json::from_value(serde_json::to_value(&p).unwrap()).unwrap();
            assert_eq!(back.if_revision, v);
        }
    }
}
