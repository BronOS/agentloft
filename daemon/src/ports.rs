//! The seams between the daemon's parts: every trait one part calls on another, the records they pass, and the one
//! lock order. Each trait has a fake in [`fake`] (`MemModel`, `RecordingFanout`), so a part is tested without the
//! others; `fake::contract!` holds the behaviour every model must have.
//!
//! # Lock order
//!
//! Outer to inner; a lock is taken only while holding locks above it in this list:
//! 0. the presence mutex: a connection count changes and `AccessStore::presence` is called under it, so presence
//!    reaches the model in count order;
//! 1. the frames mutex (`State`'s): a frame's buttons and who hears them change under it, and a press reads both
//!    under it;
//! 2. the emit mutex (the model's): every write commits, updates memory and emits under it, so a snapshot taken
//!    under it and the events after it never overlap;
//! 3. a terminal's `Live` lock;
//! 4. the model `RwLock`;
//! 5. the open connections map: nothing under it calls the model; `hello` asks for the grant before taking it;
//! 6. an outbox's queue lock.
//!
//! What each may call:
//! - **The model lock is a leaf for calls.** Under it, code calls nothing outside the model, except `Outbox::close`
//!   (which takes only the queue lock). No `send_event`, `broadcast`, `LiveStatus` or `Connections::disconnected`
//!   under it: `send_event` reads the model, and `Live::detach` sends `terminal.size`.
//! - **Under a `Live` lock**, `send_event` may run (it takes the model read lock only briefly); `Records::changed` and
//!   the emit mutex may not.
//! - **A snapshot** ([`Model::snapshot`]) runs under the emit mutex: it copies the records under the read lock,
//!   releases it, reads the connection's `seq`, then asks [`LiveStatus`]. `terminal.size` goes out outside the emit
//!   mutex, so the terminal side calls [`Records::changed`] after every state change, a program's end included.
//! - **[`LiveStatus::cut_guests`]** is called by the domain under the emit mutex, after the commit and the swap, never
//!   under the model lock: it takes a terminal's `Live` lock (level 3).
//! - **Revoking** ([`Revoke::end`]): under the model write lock the closer only closes outboxes (4403); the ended
//!   record is committed; after the lock is released each closed connection is disconnected (which detaches it, and
//!   so may send `terminal.size`). A closed outbox sends nothing, and a request in flight blocks on the write lock,
//!   then finds no grant.

pub mod fake;

use std::path::{Path, PathBuf};

use agentloft_protocol::{
    AgentId, AskBeforeClose, Button, DeviceId, EntryId, Frame, FrameBy, GuestId, InviteId, Layout, LayoutItem,
    LayoutRefusal, MoveTo, NodeId, Opener, PlacementId, PluginId, ProjectAskBeforeClose, ProjectColor, ProjectId,
    ProjectInfo, SettingChange, Settings, StateSnapshot, TabFile, TabInfo, TabKind, Target, TerminalId, ViewHost,
    WireError,
};
use agentloft_protocol::{
    FileChoice, FileId, FileInfo, FileOpener, FilePlace, PagePlace, RoomDoc, RoomId, RoomInfo, RoomMessage, RoomParty,
};

pub use agentloft_protocol::{Launch, TabState};

use crate::access::{Grant, Identity, Resolved, Scope, Visible};
use crate::files::allowed::Allowed;
use crate::files::rules::Rules;
use crate::outbox::Outbox;
use crate::rooms::book::{Do, Member};

/// A wall-clock time: milliseconds since the Unix epoch. Daemon-internal (the wire carries RFC 3339 strings).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Time(pub i64);

impl Time {
    /// `YYYY-MM-DDTHH:MM:SS.mmmZ`, in UTC.
    pub fn rfc3339(self) -> String {
        let ms = self.0.rem_euclid(1000);
        let secs = self.0.div_euclid(1000);
        let days = secs.div_euclid(86_400);
        let rest = secs.rem_euclid(86_400);
        let (y, m, d) = civil_from_days(days);
        format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{ms:03}Z", rest / 3600, rest % 3600 / 60, rest % 60)
    }

    pub fn plus_ms(self, ms: i64) -> Time {
        Time(self.0.saturating_add(ms))
    }

    /// `YYYY-MM-DDTHH:MM:SS`, any fraction of a second, then `Z` or `±HH:MM`; none for anything else.
    pub fn parse_rfc3339(s: &str) -> Option<Time> {
        let b = s.as_bytes();
        let num = |r: std::ops::Range<usize>| -> Option<i64> {
            let part = s.get(r)?;
            part.bytes().all(|c| c.is_ascii_digit()).then(|| part.parse().ok())?
        };
        if b.len() < 20
            || b[4] != b'-'
            || b[7] != b'-'
            || !matches!(b[10], b'T' | b't')
            || b[13] != b':'
            || b[16] != b':'
        {
            return None;
        }
        let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
        let (h, mi, sec) = (num(11..13)?, num(14..16)?, num(17..19)?);
        if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || sec > 60 {
            return None;
        }
        let mut i = 19;
        let mut ms = 0;
        if b[i] == b'.' {
            let start = i + 1;
            i = start;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            if i == start {
                return None;
            }
            let digits = &s[start..i.min(start + 3)];
            ms = digits.parse::<i64>().ok()? * 10_i64.pow(3 - digits.len() as u32);
        }
        let offset = match s.get(i..)? {
            "Z" | "z" => 0,
            rest if rest.len() == 6 && matches!(rest.as_bytes()[0], b'+' | b'-') && rest.as_bytes()[3] == b':' => {
                let (oh, om) = (num(i + 1..i + 3)?, num(i + 4..i + 6)?);
                let sign = if rest.as_bytes()[0] == b'-' { -1 } else { 1 };
                sign * (oh * 3600 + om * 60)
            }
            _ => return None,
        };
        let days = days_from_civil(y, mo as u32, d as u32);
        let secs = days * 86_400 + h * 3600 + mi * 60 + sec - offset;
        Some(Time(secs * 1000 + ms))
    }
}

/// A proleptic Gregorian date to days since 1970-01-01 (Howard Hinnant's `days_from_civil`).
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = i64::from(if m > 2 { m - 3 } else { m + 9 });
    let doy = (153 * mp + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Days since 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's `civil_from_days`).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

// ---- records ------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectRecord {
    pub id: ProjectId,
    pub name: String,
    pub folder: PathBuf,
    pub color: ProjectColor,
    pub open: bool,
    /// Its own value for the `askBeforeClose` setting; `None` follows the setting.
    pub ask_before_close: Option<AskBeforeClose>,
}

impl ProjectRecord {
    /// The owner's view; a guest's is projected from it (`access::Visible`).
    pub fn info(&self) -> ProjectInfo {
        ProjectInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            color: self.color,
            open: self.open,
            folder: Some(self.folder.to_string_lossy().into_owned()),
            ask_before_close: self.ask_before_close,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectChange {
    pub name: Option<String>,
    pub color: Option<ProjectColor>,
    pub open: Option<bool>,
    pub ask_before_close: Option<ProjectAskBeforeClose>,
}

/// A tab's record. The list's order is the tab order. No state is stored: after a restart every command is stopped
/// and every shell reopens fresh, so the state is the terminal side's ([`LiveStatus`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalRecord {
    pub id: TerminalId,
    pub project: ProjectId,
    /// `Command`'s argv is never empty.
    pub launch: Launch,
    /// A person's title; a program's title is kept in memory only ([`Records::set_program_title`]).
    pub title: Option<String>,
    pub opened_by: Identity,
    /// The agent it runs, when it was opened as one; its command is `launch`.
    pub agent: Option<AgentId>,
    /// The header its opener set; its buttons are memory only.
    pub frame: Option<Frame>,
    /// The folder it runs in, when its opener named one inside a grant; none: its project's folder.
    pub cwd: Option<std::path::PathBuf>,
    /// The file it runs the person's command for. Its path is stored; the rest only tells the windows that are open.
    pub file: Option<TabFile>,
    /// The agent whose installer it runs (ADR 0082); its command is `launch`.
    pub install: Option<AgentId>,
    /// What its agent's run showed may be a sign-in: from its start until a check made for that very run says that it is
    /// signed in, and for good when the person signed in on its screen. Kept across a restart of the daemon.
    pub sign_in: bool,
}

impl TerminalRecord {
    /// The owner's alone, whatever a guest's scope ([`TabInfo::private`]).
    pub fn private(&self) -> bool {
        self.file.is_some() || self.install.is_some() || self.sign_in
    }
}

/// An agent tab's record beside its terminal: the claim, whose work started it and its last run. Never the adapter's
/// argv or env: each start asks the adapter again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentRow {
    /// The adapter plugin that claims the tab; none for a tab no adapter claimed yet (one opened as an agent before
    /// agents were plugins): it never resumes, and a fresh start finds the adapter by its agent id.
    pub adapter: Option<PluginId>,
    pub agent: AgentId,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub origin: crate::access::AgentOrigin,
    /// Sticky for the tab's life and across restarts.
    pub isolated: bool,
    /// The latest session its agent reported.
    pub session: Option<agentloft_protocol::SessionId>,
    /// Its latest run's number: a run number is never used twice for one tab, across restarts too.
    pub run: u32,
    /// Its latest run's session leader, to end an earlier run still alive before a resume.
    pub leader: Option<Leader>,
    /// The agent's name and mark as its adapter last declared them: shown while that adapter is gone.
    pub label: Option<String>,
    pub mark: Option<String>,
    /// The name its opener gave the agent (a plugin's, at open): never the person's title.
    pub name: Option<String>,
    /// The person typed in this tab once, or sent its agent a text. Sticky for the tab's life.
    pub typed: bool,
    /// The adapter's named mode it was opened with.
    pub mode: Option<String>,
}

/// A run's session leader: its pid and that process's start time, so a pid used again is never taken for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Leader {
    pub pid: u32,
    /// Microseconds since the Unix epoch, as the system reports the process's start.
    pub started_at: i64,
}

impl AgentRow {
    /// The row as it is kept: an origin that may not reach outside its terminal (a guest's, or one not known) is
    /// isolated, whatever the row said.
    pub fn fail_closed(mut self) -> AgentRow {
        use crate::access::AgentOrigin;
        self.isolated |= !matches!(self.origin, AgentOrigin::Owner | AgentOrigin::Plugin(_) | AgentOrigin::Agent(_));
        self
    }

    /// The claim, when an adapter made one.
    pub fn claim(&self) -> Option<crate::agents::AgentClaim> {
        Some(crate::agents::AgentClaim {
            adapter: self.adapter.clone()?,
            agent: self.agent.clone(),
            model: self.model.clone(),
            effort: self.effort.clone(),
            origin: self.origin.clone(),
            isolated: self.isolated,
            session: self.session.clone(),
            run: self.run,
        })
    }
}

/// A tab's title: the person's, else its opener's (the frame's), else its file's name, else the program's (`program`),
/// else what it runs.
pub fn tab_title(record: &TerminalRecord, program: Option<&String>) -> String {
    if let Some(t) = record.title.as_ref().filter(|t| !t.is_empty()) {
        return t.clone();
    }
    if let Some(t) = record.frame.as_ref().and_then(|f| f.title.as_ref()).filter(|t| !t.is_empty()) {
        return t.clone();
    }
    if let Some(file) = &record.file {
        return file.path.rsplit('/').next().unwrap_or(&file.path).to_string();
    }
    if let Some(t) = program.filter(|t| !t.is_empty() && record.install.is_none()) {
        return t.clone();
    }
    default_title(record)
}

/// What a tab is called when nobody named it: its agent, else what it runs. Never a title a program or an opener set,
/// so a guest may see it.
fn default_title(record: &TerminalRecord) -> String {
    if let Some(agent) = &record.agent {
        return agent.0.clone();
    }
    if let Some(agent) = &record.install {
        return format!("Install {}", crate::agents::install::known(agent).map_or(agent.0.as_str(), |k| k.label));
    }
    match &record.launch {
        Launch::Shell => "Shell".into(),
        Launch::Command { argv } => {
            if let Some(line) = crate::shell_line::line_of(argv) {
                return crate::shell_line::name(line).to_string();
            }
            let first = argv.first().map(String::as_str).unwrap_or("command");
            first.rsplit('/').next().unwrap_or(first).to_string()
        }
        Launch::Line { line } => crate::shell_line::name(line).to_string(),
        Launch::Agent { agent, .. } => agent.0.clone(),
    }
}

/// A tab as the owner sees it, from its record, the program's title and the terminal side's `(run, state)`; a
/// guest's is projected from it (`access::Visible`).
pub fn tab_info(record: &TerminalRecord, program: Option<&String>, (run, state): (u32, TabState)) -> TabInfo {
    let (kind, argv) = match &record.launch {
        Launch::Shell => (TabKind::Shell, None),
        Launch::Command { argv } => (TabKind::Command, Some(argv.clone())),
        Launch::Line { line } => (TabKind::Command, Some(vec![line.clone()])),
        // The adapter's command line is never kept or shown.
        Launch::Agent { .. } => (TabKind::Agent, None),
    };
    let guest_title = record.title.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| default_title(record));
    TabInfo {
        terminal: record.id,
        project: record.project.clone(),
        title: tab_title(record, program),
        kind,
        argv,
        run,
        state,
        frame: record.frame.clone(),
        agent: record.agent.as_ref().map(crate::agents::unclaimed),
        file: record.file.clone(),
        install: record.install.clone(),
        sign_in: record.sign_in,
        guest_title,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TerminalChange {
    pub title: Option<String>,
}

/// A terminal to create, and where it goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewTerminal {
    pub project: ProjectId,
    /// `Shell` or `Command`, never `Agent`: the opener resolves an agent to its command first.
    pub launch: Launch,
    /// A person's title.
    pub title: Option<String>,
    /// The opener's title for its frame.
    pub frame_title: Option<String>,
    pub by: Identity,
    pub at: At,
    /// The New tab menu entry it opens, for a panel or an overlay: one already running there is answered instead.
    pub entry: Option<EntryId>,
    pub agent: Option<AgentId>,
    /// A folder inside a grant, already through the fence; none: the project's folder.
    pub cwd: Option<std::path::PathBuf>,
    /// The file its command runs for: a terminal that runs the same command for it already is answered instead.
    pub file: Option<TabFile>,
    /// The agent whose installer it runs.
    pub install: Option<AgentId>,
}

impl NewTerminal {
    /// A plain tab, last in the main area: `terminal.open` without a place.
    pub fn tab(project: &ProjectId, launch: Launch, title: Option<String>, by: &Identity) -> NewTerminal {
        NewTerminal {
            project: project.clone(),
            launch,
            title,
            frame_title: None,
            by: by.clone(),
            at: At::Main(MoveTo::Tab { before: None }),
            entry: None,
            agent: None,
            cwd: None,
            file: None,
            install: None,
        }
    }

    /// The frame its opener gave it: a title only, for now (buttons come from a connection, memory only).
    pub fn frame(&self) -> Option<Frame> {
        let title = self.frame_title.clone().filter(|t| !t.trim().is_empty())?;
        Some(Frame { title: Some(title), buttons: Vec::new(), by: frame_by(&self.by) })
    }
}

/// The terminal of `project` that has this very command for `file` already.
pub fn runs_for(all: &[TerminalRecord], project: &ProjectId, launch: &Launch, file: &TabFile) -> Option<TerminalId> {
    let mine = |t: &&TerminalRecord| {
        &t.project == project && &t.launch == launch && t.file.as_ref().is_some_and(|f| f.path == file.path)
    };
    all.iter().find(mine).map(|t| t.id)
}

/// Who sets a frame, as the wire names them.
pub fn frame_by(who: &Identity) -> FrameBy {
    match who {
        Identity::Agent { terminal } => FrameBy::Agent { terminal: *terminal },
        Identity::LocalShell => FrameBy::Shell,
        // A plugin never reaches the frame methods (the router's rule); a terminal it opens is framed as a person's.
        Identity::Owner { .. } | Identity::Guest { .. } | Identity::Plugin { .. } | Identity::PluginChild { .. } => {
            FrameBy::Person
        }
    }
}

impl Created {
    /// The new record; `None` when an entry already running was answered.
    pub fn record(self) -> Option<TerminalRecord> {
        match self {
            Created::New(record) => Some(record),
            Created::Running(_) => None,
        }
    }
}

/// [`Records::create_terminal`] for a plain tab, answering its record: for tests and callers that never name an entry.
pub trait CreateTab {
    fn create_tab(
        &self,
        project: &ProjectId,
        launch: Launch,
        title: Option<String>,
        by: &Identity,
    ) -> Result<TerminalRecord, LayoutError>;
}

impl<T: Records + ?Sized> CreateTab for T {
    fn create_tab(
        &self,
        project: &ProjectId,
        launch: Launch,
        title: Option<String>,
        by: &Identity,
    ) -> Result<TerminalRecord, LayoutError> {
        let created = self.create_terminal(NewTerminal::tab(project, launch, title, by))?;
        created.record().ok_or(LayoutError::Domain(DomainError::Invalid("not a new tab".into())))
    }
}

/// A project's layout while every terminal is a tab in the main area, in order.
pub fn flat_layout(terminals: &[TerminalRecord], project: &ProjectId) -> Layout {
    let ids: Vec<TerminalId> = terminals.iter().filter(|t| &t.project == project).map(|t| t.id).collect();
    crate::layout::flat(&ids)
}

/// Where a new terminal goes: the main area or a panel (`MoveTo`), or the stack of overlays.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum At {
    Main(MoveTo),
    Overlay { size: Option<u8>, opener: Opener },
}

/// What `create_terminal` did.
#[derive(Debug, Clone, PartialEq, Eq)]
// One per open, moved once: boxing the record would cost more than its size.
#[allow(clippy::large_enum_variant)]
pub enum Created {
    New(TerminalRecord),
    /// A panel or overlay entry already running: that terminal, nothing created.
    Running(TerminalId),
}

/// A layout change that changed nothing: refused by the layout's rules, or a store failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LayoutError {
    Refused(LayoutRefusal),
    Domain(DomainError),
}

impl From<DomainError> for LayoutError {
    fn from(e: DomainError) -> Self {
        LayoutError::Domain(e)
    }
}

impl From<LayoutError> for crate::router::HandlerError {
    fn from(e: LayoutError) -> Self {
        match e {
            LayoutError::Refused(refusal) => {
                let why = match &refusal {
                    LayoutRefusal::Gone => "it is gone".to_string(),
                    LayoutRefusal::Full { cap } => format!("at most {cap}"),
                    LayoutRefusal::Nested => "a group cannot go inside a split or a group".to_string(),
                    LayoutRefusal::NoHost => "nothing can show it there yet".to_string(),
                };
                crate::router::HandlerError(WireError::refused_layout(refusal, why))
            }
            LayoutError::Domain(e) => e.into(),
        }
    }
}

/// One intent on a project's layout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LayoutChange {
    Move {
        item: LayoutItem,
        to: MoveTo,
    },
    /// An empty name clears it.
    Rename {
        node: NodeId,
        name: String,
    },
    Dissolve {
        node: NodeId,
    },
    /// An overlay to the top of the stack.
    Raise {
        terminal: TerminalId,
    },
}

/// A frame's new title or buttons (`None`: unchanged), and who sets them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameChange {
    pub title: Option<String>,
    pub buttons: Option<Vec<Button>>,
    pub by: FrameBy,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceRecord {
    pub id: DeviceId,
    pub name: String,
    pub trusted: bool,
    pub created: Time,
    pub last_seen: Option<Time>,
    /// Let in from elsewhere, and no other client of the owner's has said it was seen.
    pub announced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuestRecord {
    pub id: GuestId,
    pub project: ProjectId,
    pub name: String,
    pub scope: Scope,
    pub since: Time,
    /// Who made the invite this guest redeemed; `None` for a guest from before this was kept.
    pub by: Option<Identity>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewInvite {
    pub project: ProjectId,
    pub name: String,
    pub scope: Scope,
    pub hash: [u8; 32],
    pub expires: Time,
    /// Who makes it: removing that device revokes it while it is pending.
    pub by: Identity,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteRecord {
    pub id: InviteId,
    pub project: ProjectId,
    pub name: String,
    pub scope: Scope,
    pub expires: Time,
    /// Who made it; `None` for an invite from before this was kept.
    pub by: Option<Identity>,
}

/// Whether removing a device also ends the guests who redeemed its invites (its pending invites are always revoked).
/// The owner's decision: yes, since a device is removed when it is lost.
pub const GUESTS_END_WITH_THEIR_DEVICE: bool = true;

/// Why an invite was not redeemed. Unknown, used, expired and revoked are one answer: the caller learns nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Redeem {
    Unknown,
}

/// What a revoke ends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ending {
    Guest(GuestId),
    Device(DeviceId),
    Invite(InviteId),
    /// Every guest of a project, and its open invites, in one transaction (the first step of removing a project).
    ProjectGuests(ProjectId),
}

/// A domain write's failure: `NotFound` and `Invalid` answer `badParams`, `Store` answers `failed`. Never a refusal:
/// whether the caller may act was decided before.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DomainError {
    NotFound,
    Invalid(String),
    Store(String),
}

impl From<DomainError> for crate::router::HandlerError {
    fn from(e: DomainError) -> Self {
        match e {
            DomainError::NotFound => crate::router::HandlerError::bad_params("not found"),
            DomainError::Invalid(why) => crate::router::HandlerError::bad_params(why),
            DomainError::Store(why) => crate::router::HandlerError::failed(why),
        }
    }
}

// ---- ports --------------------------------------------------------------------------------------------------

/// The domain model, in memory (never the disk on this path): who may do what, what exists, and the snapshot.
pub trait Model: Send + Sync {
    /// The identity's grant now; `None` for a missing or ended record (nobody).
    fn grant(&self, who: &Identity) -> Option<Grant>;
    /// `None`: the target does not exist (refused).
    fn resolve(&self, target: &Target) -> Option<Resolved>;
    /// The owner's full view; `access::view_snapshot` projects it for a grant. Under the emit mutex: copy the
    /// records under the read lock and release it, call `seq()`, then ask `status`. `me` is the caller's to fill.
    fn snapshot(&self, status: &dyn LiveStatus, seq: &mut dyn FnMut() -> u32) -> StateSnapshot;
    fn project(&self, id: &ProjectId) -> Option<ProjectRecord>;
    /// Every tab, in tab order.
    fn terminal_records(&self) -> Vec<TerminalRecord>;
    /// Ticks after every project change the model announces (added, renamed, recoloured, opened, closed, removed).
    fn project_changes(&self) -> tokio::sync::watch::Receiver<u64>;
    /// Ticks after every `layout.changed` (a terminal or a view placed, moved or gone). A model without one never ticks.
    fn layout_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        tokio::sync::watch::channel(0).1
    }
    /// Ticks after every `layout.changed` and `terminal.changed` (a tab's title or state). A model without one never
    /// ticks.
    fn terminal_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        tokio::sync::watch::channel(0).1
    }
    /// Each move of a project's guest closure, with that project's placements of the plugins it gained (ADR 0031) and
    /// lost. A model without one never sends.
    fn closure_moves(&self) -> tokio::sync::broadcast::Receiver<ClosureMove> {
        tokio::sync::broadcast::channel(1).1
    }
}

/// A project's guests may now see the placements `gained` (their plugins joined the closure), and no longer `lost`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClosureMove {
    pub project: ProjectId,
    pub gained: Vec<agentloft_protocol::PlacementId>,
    pub lost: Vec<agentloft_protocol::PlacementId>,
}

/// Terminal records. Each write commits, updates memory, then emits, under the emit mutex.
pub trait Records: Send + Sync {
    /// Commits the record and its place in one step, and updates memory; emits nothing (the terminal is announced by
    /// [`Records::opened`]). Refused for a project being removed. A panel or overlay entry already running answers
    /// `Running` and creates nothing.
    fn create_terminal(&self, new: NewTerminal) -> Result<Created, LayoutError>;
    /// A frame's title (committed) or buttons (memory only); emits `terminal.changed`.
    fn set_frame(&self, id: TerminalId, change: FrameChange) -> Result<(), DomainError>;
    /// The buttons of these frames go (their setter's connection closed); titles stay. Emits `terminal.changed`.
    fn clear_buttons(&self, ids: &[TerminalId]);
    /// After the spawn and the registration: emits `layout.changed`, then `terminal.changed`.
    fn opened(&self, id: TerminalId);
    fn update_terminal(&self, id: TerminalId, change: TerminalChange) -> Result<TerminalRecord, DomainError>;
    /// [`Records::delete_terminal`], then [`Records::forget_terminal`].
    fn remove_terminal(&self, id: TerminalId) -> Result<(), DomainError>;
    /// The first half of a removal: commits it, and emits nothing. Memory keeps the tab, so it still resolves (its
    /// viewers can be told its program's exit) until [`Records::forget_terminal`].
    fn delete_terminal(&self, id: TerminalId) -> Result<(), DomainError>;
    /// The second half: drops the tab from memory and its layout, and emits `layout.changed`. An unknown id is ignored.
    fn forget_terminal(&self, id: TerminalId);
    /// After an exit, a "Run again" or any state change: emits `terminal.changed`.
    fn changed(&self, id: TerminalId);
    /// The program's own title: memory and `terminal.changed`, never committed. An unknown id is ignored.
    fn set_program_title(&self, id: TerminalId, title: String);
    /// The program's title goes, for a new run (Run again) that has set none yet: memory only, no event (the run's
    /// own `terminal.changed` follows).
    fn clear_program_title(&self, id: TerminalId);
    /// The file of a command's terminal was opened again from another terminal; `typed` as [`NewFile::typed`]: what the
    /// windows mark as new, or bring up. Memory and `terminal.changed`.
    fn file_opened_again(&self, _id: TerminalId, _from: TerminalId, _typed: bool) {}
    /// The agent claim of a tab; none until claims are stored.
    fn claim(&self, _id: TerminalId) -> Option<crate::agents::AgentClaim> {
        None
    }
    /// The session an agent's run reported; kept nowhere until claims are stored.
    fn set_session(&self, _id: TerminalId, _run: u32, _session: agentloft_protocol::SessionId) {}
    /// Run `run` of an agent's tab exited: its leader is no longer kept (while it is the tab's current run).
    fn run_exited(&self, _id: TerminalId, _run: u32) {}
    /// An agent tab's record; none where agents are not kept.
    fn agent_row(&self, _id: TerminalId) -> Option<AgentRow> {
        None
    }
    /// [`Records::create_terminal`] for an agent's tab: its record and its agent row in one step.
    fn create_agent_terminal(&self, _new: NewTerminal, _row: AgentRow) -> Result<Created, LayoutError> {
        Err(DomainError::Invalid("agents are not kept here".into()).into())
    }
    /// An installer's tab becomes its agent's: the same terminal, its launch and its agent row in one commit. Refused
    /// for any other tab.
    fn become_agent(&self, _id: TerminalId, _launch: Launch, _title: &str, _row: AgentRow) -> Result<(), DomainError> {
        Err(DomainError::Invalid("agents are not kept here".into()))
    }
    /// A new run of an agent's tab, before its program starts: its row, and that no guest sees the tab until
    /// [`Records::show_run`], in one commit. Guests who watch are cut, and the change is told when `tell` (never of a tab
    /// not announced yet). An error: nothing has changed, and nothing may start.
    fn begin_run(&self, _id: TerminalId, _row: AgentRow, _tell: bool) -> Result<(), DomainError> {
        Err(DomainError::Invalid("agents are not kept here".into()))
    }
    /// Guests may see run `run` of an agent's tab: it shows no sign-in. Nothing when the tab has another run by now.
    fn show_run(&self, _id: TerminalId, _run: u32, _tell: bool) {}
    /// The program of `agent` that did not answer after its install, as [`Records::set_broken`] kept it.
    fn broken(&self, _agent: &str) -> Option<String> {
        None
    }
    /// Keeps which program that is, or that none is.
    fn set_broken(&self, _agent: &str, _stamp: Option<&str>) -> Result<(), DomainError> {
        Ok(())
    }
    /// "Not now" to the question which agents the person wants, kept for this computer.
    fn not_now(&self) -> bool {
        false
    }
    fn set_not_now(&self, _on: bool) -> Result<(), DomainError> {
        Ok(())
    }
    /// Keeps that the person typed in an agent's tab; nothing for another tab, or a second time.
    fn agent_typed(&self, _id: TerminalId) -> Result<(), DomainError> {
        Ok(())
    }
    /// Replaces an agent tab's row (its isolation stays once set).
    fn put_agent(&self, _id: TerminalId, _row: AgentRow) -> Result<(), DomainError> {
        Err(DomainError::Invalid("agents are not kept here".into()))
    }
    /// An adapter's last `detect` answer and when it came (milliseconds since the Unix epoch); none until one is kept.
    fn detected(&self, _adapter: &PluginId) -> Option<(agentloft_protocol::Detected, i64)> {
        None
    }
    /// Keeps an adapter's `detect` answer.
    fn set_detected(
        &self,
        _adapter: &PluginId,
        _detected: &agentloft_protocol::Detected,
        _at: i64,
    ) -> Result<(), DomainError> {
        Err(DomainError::Invalid("agents are not kept here".into()))
    }
}

/// The projects' layouts. Each change commits, updates memory, then emits `layout.changed`, under the emit mutex.
pub trait Layouts: Send + Sync {
    /// Applies one intent; answers the `rev` that holds it (the current one when it changed nothing).
    fn change(&self, project: &ProjectId, change: LayoutChange) -> Result<u32, LayoutError>;
    /// A live project's `rev` and layout.
    fn layout(&self, project: &ProjectId) -> Option<(u32, Layout)>;
}

/// A view placement as the domain keeps it: its row (the leaf is in its project's layout). The badge is memory only.
#[derive(Debug, Clone, PartialEq)]
pub struct PlacementRecord {
    pub id: PlacementId,
    /// `None` for a plugin's settings view (no row, no leaf).
    pub project: Option<ProjectId>,
    pub plugin: PluginId,
    /// The view's id in the manifest.
    pub view: String,
    pub key: Option<String>,
    /// The opener's params: owner instances only.
    pub params: Option<serde_json::Value>,
    pub title: Option<String>,
    pub meta: Option<String>,
    pub badge: Option<String>,
    /// A plugin's standing settings placement (S77): memory only, no row and no leaf, owner-only.
    pub settings: bool,
    /// The file's pane it is in: memory only as well, owner-only, and nobody's once that pane shows another file.
    pub file: Option<InFile>,
    /// A typed overlay's type and data, as the daemon checked them when it opened (never what a page says).
    pub overlay: Option<agentloft_protocol::OverlayData>,
    /// Where the view's notes go by default, as its backend set it (checked then); the owner's only.
    pub send_to: Option<agentloft_protocol::SendTo>,
}

impl PlacementRecord {
    /// Whether it has a row in the store and a leaf of its own in the layout.
    pub fn kept(&self) -> bool {
        !self.settings && self.file.is_none()
    }
}

/// A file's pane at one generation, and the plugin's opener that shows it there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InFile {
    pub file: FileId,
    pub generation: u32,
    /// The opener's id in the manifest.
    pub opener: String,
}

/// A new placement in a project's layout.
#[derive(Debug, Clone)]
pub struct NewPlacement {
    pub project: ProjectId,
    pub plugin: PluginId,
    pub view: String,
    pub key: Option<String>,
    pub params: Option<serde_json::Value>,
    pub title: Option<String>,
    /// The hosts the view's manifest lists.
    pub hosts: Vec<ViewHost>,
    pub spot: crate::plugins::views::Spot,
    /// A typed overlay's type and data, already checked.
    pub overlay: Option<agentloft_protocol::OverlayData>,
    /// Its send default, already checked.
    pub send_to: Option<agentloft_protocol::SendTo>,
}

/// What opening a placement did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Opened {
    New(PlacementId),
    /// One with the same key was open: nothing changed.
    Existing(PlacementId),
}

/// A placement's backend-set words: each `Some` replaces, `Some("")` clears. Its send default: `Some(None)` clears.
#[derive(Debug, Clone, Default)]
pub struct PlacementChange {
    pub title: Option<String>,
    pub badge: Option<String>,
    pub meta: Option<String>,
    pub send_to: Option<Option<agentloft_protocol::SendTo>>,
}

/// The view placements. Each change commits the row and its leaf in one transaction, updates memory, then emits
/// `layout.changed`, under the emit mutex.
pub trait Placements: Send + Sync {
    /// Places a view; a key already open in the project for that plugin and view answers that placement.
    fn open_placement(&self, new: NewPlacement) -> Result<Opened, LayoutError>;
    /// Closes one: its row and its leaf.
    fn close_placement(&self, id: PlacementId) -> Result<PlacementRecord, DomainError>;
    /// Closes the plugin's placements but those `keep` names (it is asked under the domain's lock: plain data only). An
    /// app plugin's settings placement stays while the plugin is installed.
    fn close_plugin(&self, plugin: &PluginId, keep: &dyn Fn(&PlacementRecord) -> bool) -> Vec<PlacementRecord>;
    /// The plugin's standing settings placement of `view` (in `project` for a project plugin), minted once.
    fn settings_placement(
        &self,
        plugin: &PluginId,
        project: Option<&ProjectId>,
        view: &str,
    ) -> Result<PlacementId, DomainError>;
    /// The placement of a file's view in its pane, minted once for each generation, and whether it is new. Refused when
    /// the pane is no longer at that generation.
    fn file_placement(&self, plugin: &PluginId, view: &str, at: InFile) -> Result<(PlacementId, bool), DomainError>;
    /// Takes away the placements of files whose pane is closed or shows another file by now, and those whose plugin no
    /// longer has their opener with that view.
    fn take_stale_files(&self) -> Vec<PlacementRecord>;
    /// The plugin is gone: its settings placements go.
    fn forget_settings(&self, plugin: &PluginId) -> Vec<PlacementRecord>;
    fn set_placement(&self, id: PlacementId, change: PlacementChange) -> Result<PlacementRecord, DomainError>;
    /// Brings an overlay placement to the top of its stack; answers the layout's `rev`.
    fn raise_placement(&self, id: PlacementId) -> Result<u32, LayoutError>;
    fn placement(&self, id: PlacementId) -> Option<PlacementRecord>;
    /// The plugin's placements, by id.
    fn placements_of(&self, plugin: &PluginId) -> Vec<PlacementRecord>;
}

/// A page to open.
pub struct NewPage {
    pub project: ProjectId,
    /// As kept ([`crate::browser::address`]).
    pub address: String,
    pub place: agentloft_protocol::PagePlace,
    pub opened_by: Option<TerminalId>,
    pub opener: agentloft_protocol::Opener,
}

/// What changes a page.
pub enum PageChange {
    /// Another address.
    Go(String),
    Reload,
    /// How load number `loads` went in a window; ignored when a newer one was asked for.
    Went {
        loads: u32,
        address: Option<String>,
        title: Option<String>,
        state: agentloft_protocol::PageState,
    },
}

/// The Browser's pages, and the ports their folders are served on. Each change commits, updates memory, then emits, under
/// the emit mutex.
pub trait Pages: Send + Sync {
    fn open_page(&self, new: NewPage) -> Result<agentloft_protocol::PageInfo, LayoutError>;
    /// Moves a page to `place`, unless it is there; an overlay comes to the top.
    fn place_page(
        &self,
        id: agentloft_protocol::PageId,
        place: agentloft_protocol::PagePlace,
        opener: agentloft_protocol::Opener,
    ) -> Result<(), LayoutError>;
    fn change_page(
        &self,
        id: agentloft_protocol::PageId,
        change: PageChange,
    ) -> Result<agentloft_protocol::PageInfo, DomainError>;
    fn close_page(&self, id: agentloft_protocol::PageId) -> Result<(), DomainError>;
    fn page(&self, id: agentloft_protocol::PageId) -> Option<agentloft_protocol::PageInfo>;
    fn pages_of(&self, project: &ProjectId) -> Vec<agentloft_protocol::PageInfo>;
    /// The settings a new page opens by: where, and what an empty one shows.
    fn new_page_settings(&self) -> (agentloft_protocol::PagePlace, String);
    fn page_port(&self, folder: &Path) -> Option<u16>;
    fn keep_page_port(&self, folder: &Path, port: u16);
}

/// The folders outside a project the person allowed, for showing files or also for changing them (ADR 0060). The defaults
/// are a daemon with none.
pub trait Folders: Send + Sync {
    /// `folder` is canonical. One allowed for changing stays so.
    fn allow_folder(&self, _: &ProjectId, _folder: &Path, _change: bool) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    fn forget_folder(&self, _: &ProjectId, _folder: &Path) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    fn folders_of(&self, _: &ProjectId) -> Vec<Allowed> {
        Vec::new()
    }
    /// The projects that may show `folder`: it is allowed there, or their own.
    fn showing(&self, _folder: &Path) -> Vec<ProjectId> {
        Vec::new()
    }
}

/// A file to open.
pub struct NewFile {
    pub project: ProjectId,
    /// As kept: relative to the project when the file is in it, else absolute, and the same text for the same file.
    pub path: String,
    pub opener: FileOpener,
    pub line: Option<u32>,
    /// For a new pane. A file already open stays where it is.
    pub place: FilePlace,
    /// Only looked at: it takes the place of the project's preview. Kept all the same when it is an agent's or an
    /// overlay.
    pub preview: bool,
    /// The terminal it is opened from, an agent's or the person's shell.
    pub opened_by: Option<TerminalId>,
    /// `opened_by` is the person's shell, and they typed it there.
    pub typed: bool,
    pub by: Opener,
    /// The folder the person has to allow before it is shown.
    pub asks: Option<String>,
    /// A new pane in a tab goes beside this file's, in a split, and is kept; where that cannot be, it is a tab like any
    /// other.
    pub beside: Option<FileId>,
}

/// How the person wants an open file shown.
pub struct OpenWith {
    pub opener: FileOpener,
    /// `Tab` leaves a file that is not in an overlay where it is.
    pub place: FilePlace,
    /// The kind of file that opens so from now on.
    pub always: Option<String>,
    pub by: Opener,
}

/// The open files' panes (ADR 0055). Each change commits, updates memory, then emits, under the emit mutex. The defaults
/// are a daemon without files: nothing is there.
pub trait FilePanes: Send + Sync {
    /// Opens a file. One open already comes to the top, unless an agent asks, at the new line if there is one,
    /// with the opener it has. A preview replaces the project's preview in place, under its id and a new generation.
    fn open_file(&self, _: NewFile) -> Result<FileInfo, LayoutError> {
        Err(DomainError::NotFound.into())
    }
    /// Moves a file to `place`, unless it is there, and keeps it; an overlay comes to the top. Refused as `keep_file`.
    fn place_file(&self, _: FileId, _generation: u32, _place: FilePlace, _by: Opener) -> Result<(), LayoutError> {
        Err(DomainError::NotFound.into())
    }
    /// It is no longer the preview. Refused when the pane is no longer at `generation`: it shows another file now.
    fn keep_file(&self, _: FileId, _generation: u32) -> Result<FileInfo, DomainError> {
        Err(DomainError::NotFound)
    }
    /// Shows the same file with another opener, under a new generation, and keeps it: all of it or nothing. Refused as
    /// `keep_file`.
    fn open_with(&self, _: FileId, _generation: u32, _: OpenWith) -> Result<FileInfo, LayoutError> {
        Err(DomainError::NotFound.into())
    }
    /// The person allowed the folder an open file is in, or took it back: `asks` is what its pane asks from now on, and
    /// `opener` what shows it. A new generation, so nothing meant for the pane before does anything. Refused as
    /// `keep_file`.
    fn ask_folder(
        &self,
        _: FileId,
        _generation: u32,
        _asks: Option<String>,
        _: FileOpener,
    ) -> Result<FileInfo, DomainError> {
        Err(DomainError::NotFound)
    }
    /// Who opens which kind of file, in every project.
    fn rules(&self) -> Result<Rules, DomainError> {
        Ok(Rules::default())
    }
    /// The person's choice for a kind of file from now on; `None` takes it back.
    fn choose(&self, _kind: &str, _: Option<FileChoice>) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    /// Refused as `keep_file`.
    fn close_file(&self, _: FileId, _generation: u32, _opens: Option<u32>) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    /// The files have other names on the disk: each of these panes, if it is still at its generation, gets the new path
    /// and nothing else, all in one step. One whose new path is open in another pane stays as it is. Answers those moved.
    fn move_files(&self, _: &[(FileId, u32, String)]) -> Result<Vec<FileInfo>, DomainError> {
        Err(DomainError::NotFound)
    }
    fn file(&self, _: FileId) -> Option<FileInfo> {
        None
    }
    fn every_file(&self) -> Vec<FileInfo> {
        Vec::new()
    }
    fn files_of(&self, _: &ProjectId) -> Vec<FileInfo> {
        Vec::new()
    }
}

/// The temporary file of a save under way, as the store knows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaveTemp {
    /// The project's folder, the folder in it, and the file's own name.
    pub root: PathBuf,
    pub folder: String,
    pub name: String,
    /// The digests it may be deleted with (an upload's: `crate::files::save::as_seen`); `None` while it is written, when it is
    /// nobody's but the save's.
    pub known: Option<Vec<String>>,
}

/// The temporary files of saves, recorded so that a crash leaves none (`crate::files::save`). What `add_temp` and
/// `temp_ready` wrote is on the disk when they answer.
pub trait SaveTemps: Send + Sync {
    /// Before the file is made.
    fn add_temp(&self, _: &SaveTemp) -> Result<i64, DomainError> {
        Err(DomainError::NotFound)
    }
    /// The new text is whole on the disk, and is about to change places with the file.
    fn temp_ready(&self, _id: i64, _known: &[String]) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    /// The file is gone.
    fn temp_done(&self, _id: i64) {}
    fn temps_left(&self) -> Vec<(i64, SaveTemp)> {
        Vec::new()
    }
}

/// Where a terminal sits in its room.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomSeat {
    pub room: RoomId,
    pub name: String,
    pub coordinator: bool,
}

/// What changes a room's delivery.
#[derive(Debug, Clone)]
pub enum RoomChange {
    /// The gate typed a member's line. `person`: their latest Enter in any member's tab.
    Typed {
        terminal: TerminalId,
        person: Option<std::time::Instant>,
    },
    /// The gate dropped a member's line, not on the room's word.
    Dropped {
        terminal: TerminalId,
    },
    Read {
        terminal: TerminalId,
        seqs: Vec<u32>,
    },
    Pause,
    Resume,
    Deliver {
        terminal: TerminalId,
    },
    Auto {
        terminal: TerminalId,
        on: bool,
    },
    End,
}

/// A message sent: what became of it for each member, and what the gate does.
#[derive(Debug)]
pub struct RoomDone {
    pub sent: Vec<agentloft_protocol::RoomSentTo>,
    pub does: Vec<crate::rooms::book::Do>,
}

/// Rooms. Each change commits, updates memory, then emits, under the emit mutex; what it asks of the send gate is
/// answered for the caller to do after. The defaults are a daemon without rooms: nothing is there.
pub trait Rooms: Send + Sync {
    fn make_room(&self, _project: &ProjectId, _plugin: &PluginId, _title: &str) -> Result<RoomId, DomainError> {
        Err(DomainError::NotFound)
    }
    fn room(&self, _id: RoomId) -> Option<RoomInfo> {
        None
    }
    fn all_rooms(&self) -> Vec<RoomInfo> {
        Vec::new()
    }
    fn seat(&self, _terminal: TerminalId) -> Option<RoomSeat> {
        None
    }
    /// How many messages the member's waiting line speaks of; none: no line of its should be in the gate.
    fn line_waits(&self, _terminal: TerminalId) -> Option<usize> {
        None
    }
    fn join_room(&self, _: RoomId, _: TerminalId, _: Member) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    /// A member leaves; `tell` says why to the coordinators. The last one out ends the room.
    fn leave_room(
        &self,
        _: TerminalId,
        _tell: Option<&str>,
        _by: Option<TerminalId>,
        _now: i64,
    ) -> Result<Vec<Do>, DomainError> {
        Err(DomainError::NotFound)
    }
    /// `to`: a member's name, or none for everyone but the sender.
    fn send_room_message(
        &self,
        _: RoomId,
        _from: RoomParty,
        _to: Option<&str>,
        _text: &str,
        _now: i64,
    ) -> Result<RoomDone, DomainError> {
        Err(DomainError::NotFound)
    }
    fn change_room(&self, _: RoomId, _: RoomChange) -> Result<Vec<Do>, DomainError> {
        Err(DomainError::NotFound)
    }
    fn delete_room(&self, _: RoomId) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    /// Shows a room at `place`; none: where it is, or the right panel. `by`: whose act it is.
    fn place_room(&self, _: RoomId, _place: Option<PagePlace>, _by: Opener) -> Result<(), LayoutError> {
        Err(DomainError::NotFound.into())
    }
    fn hide_room(&self, _: RoomId) -> Result<(), LayoutError> {
        Err(DomainError::NotFound.into())
    }
    fn room_messages(
        &self,
        _: RoomId,
        _after: Option<u32>,
        _before: Option<u32>,
    ) -> Result<(Vec<RoomMessage>, bool), DomainError> {
        Err(DomainError::NotFound)
    }
    fn unread_messages(&self, _: TerminalId) -> Result<Vec<RoomMessage>, DomainError> {
        Err(DomainError::NotFound)
    }
    fn room_docs(&self, _: RoomId) -> Result<Vec<RoomDoc>, DomainError> {
        Err(DomainError::NotFound)
    }
    fn room_doc(&self, _: RoomId, _path: &str) -> Result<String, DomainError> {
        Err(DomainError::NotFound)
    }
    fn put_room_doc(&self, _: RoomId, _path: &str, _text: &str, _append: bool) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
}

pub trait Projects: Send + Sync {
    /// The folder, canonical: name from its last part, the next unused colour, appended, and noted in the recent
    /// folders. A folder already added is answered with its project, opened.
    fn add(&self, folder: PathBuf) -> Result<ProjectRecord, DomainError>;
    fn update(&self, id: &ProjectId, change: ProjectChange) -> Result<ProjectRecord, DomainError>;
    /// The first step of removing: from now on the project resolves to nothing, and no terminal or guest can be
    /// added to it.
    fn retire(&self, id: &ProjectId) -> Result<(), DomainError>;
    /// Deletes the project's rows, its menu entries, then emits `project.removed`.
    fn remove(&self, id: &ProjectId) -> Result<(), DomainError>;
}

pub trait SettingsStore: Send + Sync {
    fn set(&self, change: SettingChange) -> Result<Settings, DomainError>;
}

/// The network settings; `None` until they are first changed.
pub trait NetworkStore: Send + Sync {
    /// Names this installation; made with its store.
    fn install_id(&self) -> String;
    fn network(&self) -> Option<agentloft_protocol::NetworkSettings>;
    fn keep_network(&self, settings: &agentloft_protocol::NetworkSettings) -> Result<(), DomainError>;
}

pub trait AccessStore: Send + Sync {
    fn device_by_hash(&self, hash: &[u8; 32]) -> Option<DeviceRecord>;
    fn guest_by_hash(&self, hash: &[u8; 32]) -> Option<GuestRecord>;
    fn add_device(
        &self,
        name: &str,
        hash: [u8; 32],
        trusted: bool,
        announced: bool,
    ) -> Result<DeviceRecord, DomainError>;
    /// The announcement of `device` was seen: it is new no more.
    fn seen_device(&self, device: &DeviceId) -> Result<(), DomainError>;
    fn create_invite(&self, invite: NewInvite) -> Result<InviteRecord, DomainError>;
    /// Whether `hash` may be an open, unexpired invite's: a read-only look that takes no write or emit lock, so a
    /// secret that matches nothing never waits on them. `true` is a hint `redeem_invite` settles; `false` is final.
    fn invite_open(&self, hash: &[u8; 32], now: Time) -> bool;
    fn redeem_invite(&self, hash: &[u8; 32], now: Time, guest_hash: [u8; 32]) -> Result<GuestRecord, Redeem>;
    /// Under the model write lock: `close_first(ids)` (outbox closes only), mark the records ended, commit. Returns
    /// what ended. `ProjectGuests` also revokes the project's open invites in the same transaction, and `Device`
    /// the invites the device left pending.
    fn end(&self, what: &Ending, close_first: &mut dyn FnMut(&[Identity])) -> Result<Ended, DomainError>;
    /// An identity's first connection opened (`online`) or its last closed. Emits `access.changed` on a flip.
    fn presence(&self, who: &Identity, online: bool, now: Time);
}

/// The one revoke path: [`AccessStore::end`] with a closer that closes the identities' connections (4403), then,
/// with the lock released, each connection is disconnected.
pub trait Revoke: Send + Sync {
    /// Ends `what`; answers what ended with it (a removed device's guests and pending invites), for the access log.
    fn end(&self, what: Ending) -> Result<Ended, DomainError>;
}

/// What an [`AccessStore::end`] ended: the identities whose access ended, and the invites revoked along with a
/// removed device.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ended {
    pub identities: Vec<Identity>,
    pub invites: Vec<InviteId>,
}

/// What a terminal is doing, from the terminal side.
pub trait LiveStatus: Send + Sync {
    /// `(run, state)`. An id not registered yet (created, not yet spawned) answers `(1, Running)`.
    fn status(&self, id: TerminalId) -> (u32, TabState);
    /// What an agent's tab shows while its run is watched (status, queue, model): none, built from its record.
    fn agent(&self, _id: TerminalId) -> Option<agentloft_protocol::TabAgent> {
        None
    }
    /// Why an agent's tab has no live run, as core last found (a resume that failed, a start that did not happen).
    fn agent_note(&self, _id: TerminalId) -> Option<agentloft_protocol::AgentNote> {
        None
    }
    /// The terminal left the main area: every guest watching it stops at once. Called under the emit mutex, never
    /// under the model lock.
    fn cut_guests(&self, id: TerminalId);
}

pub trait Terminals: Send + Sync {
    /// Kills a project's terminals, removes them from the registry and forgets their agent tokens; does not wait,
    /// and never touches the records. Called outside the model lock.
    fn close_project(&self, project: &ProjectId);
}

/// The open connections, for events.
pub trait Fanout: Send + Sync {
    fn each(&self, f: &mut dyn FnMut(&Outbox));
    fn of(&self, who: &Identity, f: &mut dyn FnMut(&Outbox));
    /// One connection, with who it is; false when it is not open.
    fn to(&self, _connection: crate::router::ConnectionId, _f: &mut dyn FnMut(&Identity, &Outbox)) -> bool {
        false
    }
}

/// Offers an event to every connection; each outbox checks its own grant and projects the data for it.
pub fn broadcast<E: Visible>(fanout: &dyn Fanout, data: &E::Data) {
    fanout.each(&mut |outbox| {
        outbox.send_event::<E>(data);
    });
}

/// Wall time, for expiry and "since". Timers use `tokio::time` (monotonic, paused in tests), never this.
pub trait Clock: Send + Sync {
    fn now(&self) -> Time;
}

pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Time {
        let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        Time(i64::try_from(since.as_millis()).unwrap_or(i64::MAX))
    }
}

/// The tokens `aloft` uses from inside a terminal the daemon started. Memory only.
pub trait AgentTokens: Send + Sync {
    /// `AGENTLOFT_TOKEN` for the child's environment: run `run` of tab `terminal` (empty: this build hands out none),
    /// or why none could be made, which refuses the spawn: a child without its token would reach the socket as the
    /// local shell.
    fn mint(&self, terminal: TerminalId, run: u32) -> Result<String, String>;
    /// Forgets that run's token only: a later run of the tab keeps its own.
    fn forget(&self, terminal: TerminalId, run: u32);
    /// Where a run's program is, once spawned (its session leader and its pty), for finding a token-less `aloft`
    /// inside it; nothing is kept until that is built.
    fn placed(&self, _terminal: TerminalId, _run: u32, _session_pid: u32, _tty: Option<std::path::PathBuf>) {}
}

#[cfg(test)]
mod tests;
