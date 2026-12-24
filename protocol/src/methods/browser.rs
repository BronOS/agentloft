//! `browser.*`: the pages a project shows (ADRs 0041 to 0043): a web site, a server on this machine, or a local file.
//! A page is a leaf of the layout, moved with `layout.move`. The daemon keeps its address; each window draws it and
//! keeps its own history.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Empty, ProjectId, TerminalId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;
use crate::plugin::PageId;

/// Where a new page opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PagePlace {
    /// The right panel.
    Panel,
    Tab,
    Overlay,
}

/// How a page's load went in the window that last showed it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PageState {
    /// No window has shown it since it was opened or reloaded.
    Waiting,
    Loaded,
    /// Its folder is outside the project, and the person has not said yes yet.
    AsksFolder {
        folder: String,
    },
    /// Not shown, and why, in plain words.
    Failed {
        reason: String,
    },
}

/// A page as the owner's windows and the agent that opened it see it. A guest gets no address, title or state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PageInfo {
    pub id: PageId,
    pub project: ProjectId,
    /// A URL, or a file's path: relative to the project when it is in it, else absolute. Empty: nothing opened yet.
    pub address: String,
    pub title: String,
    pub state: PageState,
    /// The agent's terminal that opened it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub opened_by: Option<TerminalId>,
    /// Counts the opens and reloads asked for: a window loads the page again when it grows.
    pub loads: u32,
}

/// What a window loads for a page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PageLoad {
    /// Nothing opened yet.
    Blank,
    /// This address. A file's holds this device's key: never shown, never kept.
    Url {
        url: String,
        /// The site refuses to be shown inside another page: only a `<webview>` can.
        #[serde(rename = "refusesFraming")]
        #[ts(rename = "refusesFraming")]
        refuses_framing: bool,
    },
    /// Ask the person whether the project may show files from this folder.
    AskFolder {
        folder: String,
    },
    Refused {
        reason: String,
    },
    /// A file or a server of the daemon's own computer, asked for by a window on another one: its address would mean
    /// that other computer there, so it is not sent.
    NotFromElsewhere,
}

// ---- open, go, load, report, reload, close, list -----------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BrowserOpenParams {
    pub project: ProjectId,
    /// A URL, `localhost:5173`, or a file's path (relative to `cwd`, else to the project). Empty: a blank page.
    pub address: String,
    /// The folder a relative path starts from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cwd: Option<String>,
    /// Absent: where the page already is, or the `browserPlace` setting for a new one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<PagePlace>,
    /// A new page, even when this agent has one open.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub new: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PageResult {
    pub page: PageInfo,
}

pub struct BrowserOpen;

impl Method for BrowserOpen {
    const NAME: &'static str = "browser.open";
    const DOC: &'static str =
        "Show a web page or a local file in a project. An agent's next open replaces its last page, unless `new`.";
    const CAPABILITY: Capability = Capability::BrowserOpen;
    type Params = BrowserOpenParams;
    type Result = PageResult;
    fn target(params: &BrowserOpenParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PageParams {
    pub page: PageId,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BrowserGoParams {
    pub page: PageId,
    /// As in `browser.open`, relative to the project.
    pub address: String,
}

pub struct BrowserGo;

impl Method for BrowserGo {
    const NAME: &'static str = "browser.go";
    const DOC: &'static str = "The person typed another address in a page's address field.";
    const CAPABILITY: Capability = Capability::BrowserUse;
    type Params = BrowserGoParams;
    type Result = PageResult;
    fn target(params: &BrowserGoParams) -> Target {
        Target::Page(params.page)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BrowserLoadResult {
    pub load: PageLoad,
    /// The page's `loads` this answers.
    pub loads: u32,
}

pub struct BrowserLoad;

impl Method for BrowserLoad {
    const NAME: &'static str = "browser.load";
    const DOC: &'static str = "What this window loads to show a page now.";
    const CAPABILITY: Capability = Capability::BrowserUse;
    type Params = PageParams;
    type Result = BrowserLoadResult;
    fn target(params: &PageParams) -> Target {
        Target::Page(params.page)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BrowserReportParams {
    pub page: PageId,
    /// The `loads` it is about; an older one is ignored.
    pub loads: u32,
    /// The page's title, when the window can read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    /// The URL the page moved to by itself, when the window can read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub url: Option<String>,
    /// Why it did not load; absent, it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub failed: Option<String>,
}

pub struct BrowserReport;

impl Method for BrowserReport {
    const NAME: &'static str = "browser.report";
    const DOC: &'static str = "How a page's load went in this window: its title, where it moved, or why it failed.";
    const CAPABILITY: Capability = Capability::BrowserUse;
    type Params = BrowserReportParams;
    type Result = Empty;
    fn target(params: &BrowserReportParams) -> Target {
        Target::Page(params.page)
    }
}

pub struct BrowserReload;

impl Method for BrowserReload {
    const NAME: &'static str = "browser.reload";
    const DOC: &'static str = "Load a page again in every window that shows it.";
    const CAPABILITY: Capability = Capability::BrowserEdit;
    type Params = PageParams;
    type Result = PageResult;
    fn target(params: &PageParams) -> Target {
        Target::Page(params.page)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BrowserPlaceParams {
    pub page: PageId,
    pub place: PagePlace,
}

pub struct BrowserPlace;

impl Method for BrowserPlace {
    const NAME: &'static str = "browser.place";
    const DOC: &'static str =
        "Move a page to the right panel, a tab of its own or an overlay; one already there stays.";
    const CAPABILITY: Capability = Capability::BrowserUse;
    type Params = BrowserPlaceParams;
    type Result = Empty;
    fn target(params: &BrowserPlaceParams) -> Target {
        Target::Page(params.page)
    }
}

pub struct BrowserClose;

impl Method for BrowserClose {
    const NAME: &'static str = "browser.close";
    const DOC: &'static str = "Close a page.";
    const CAPABILITY: Capability = Capability::BrowserEdit;
    type Params = PageParams;
    type Result = Empty;
    fn target(params: &PageParams) -> Target {
        Target::Page(params.page)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BrowserProjectParams {
    pub project: ProjectId,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BrowserListResult {
    /// In the order they opened.
    pub pages: Vec<PageInfo>,
}

pub struct BrowserList;

impl Method for BrowserList {
    const NAME: &'static str = "browser.list";
    const DOC: &'static str = "A project's pages; an agent gets the ones it opened.";
    const CAPABILITY: Capability = Capability::BrowserOpen;
    type Params = BrowserProjectParams;
    type Result = BrowserListResult;
    fn target(params: &BrowserProjectParams) -> Target {
        Target::Project(params.project.clone())
    }
}

// ---- folders outside the project ---------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BrowserAllowFolderParams {
    pub project: ProjectId,
    /// The folder `browser.load` asked about.
    pub folder: String,
    /// From `access.approve`: what a desktop window sends after the system's dialog.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approval: Option<String>,
}

pub struct BrowserAllowFolder;

impl Method for BrowserAllowFolder {
    const NAME: &'static str = "browser.allowFolder";
    const DOC: &'static str = "The person lets a project's pages show files from a folder outside it.";
    const CAPABILITY: Capability = Capability::BrowserFolders;
    type Params = BrowserAllowFolderParams;
    type Result = Empty;
    fn target(params: &BrowserAllowFolderParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BrowserForgetFolderParams {
    pub project: ProjectId,
    pub folder: String,
}

pub struct BrowserForgetFolder;

impl Method for BrowserForgetFolder {
    const NAME: &'static str = "browser.forgetFolder";
    const DOC: &'static str = "Take back a folder a project's pages may show.";
    const CAPABILITY: Capability = Capability::BrowserFolders;
    type Params = BrowserForgetFolderParams;
    type Result = Empty;
    fn target(params: &BrowserForgetFolderParams) -> Target {
        Target::Project(params.project.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BrowserFoldersResult {
    pub folders: Vec<String>,
}

pub struct BrowserFolders;

impl Method for BrowserFolders {
    const NAME: &'static str = "browser.folders";
    const DOC: &'static str = "The folders outside a project its pages may show.";
    const CAPABILITY: Capability = Capability::BrowserFolders;
    type Params = BrowserProjectParams;
    type Result = BrowserFoldersResult;
    fn target(params: &BrowserProjectParams) -> Target {
        Target::Project(params.project.clone())
    }
}

// ---- events ------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PageChangedData {
    pub page: PageInfo,
}

pub struct PageChanged;

impl Event for PageChanged {
    const TOPIC: &'static str = "browser.changed";
    const DOC: &'static str = "A page opened, went to another address, or loads again.";
    const CAPABILITY: Capability = Capability::ProjectRead;
    type Data = PageChangedData;
    fn target(data: &PageChangedData) -> Target {
        Target::Project(data.page.project.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PageClosedData {
    pub project: ProjectId,
    pub page: PageId,
}

pub struct PageClosed;

impl Event for PageClosed {
    const TOPIC: &'static str = "browser.closed";
    const DOC: &'static str = "A page closed.";
    const CAPABILITY: Capability = Capability::ProjectRead;
    type Data = PageClosedData;
    fn target(data: &PageClosedData) -> Target {
        Target::Project(data.project.clone())
    }
}
