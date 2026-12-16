//! The seams between the daemon's parts: every trait one part calls on another, the records they pass, and the one
//! lock order. Each trait has a fake in [`fake`] (`MemModel`, `RecordingFanout`), so a part is tested without the
//! others; `fake::contract!` holds the behaviour every model must have.
//!
//! # Lock order
//!
//! Outer to inner; a lock is taken only while holding locks above it in this list:
//! 0. the presence mutex: a connection count changes and `AccessStore::presence` is called under it, so presence
//!    reaches the model in count order;
//! 1. the emit mutex (the model's): every write commits, updates memory and emits under it, so a snapshot taken
//!    under it and the events after it never overlap;
//! 2. a terminal's `Live` lock;
//! 3. the model `RwLock`;
//! 4. the open connections map: nothing under it calls the model; `hello` asks for the grant before taking it;
//! 5. an outbox's queue lock.
//!
//! What each may call:
//! - **The model lock is a leaf for calls.** Under it, code calls nothing outside the model, except `Outbox::close`
//!   (which takes only the queue lock). No `send_event`, `broadcast`, `LiveStatus` or `Connections::disconnected`
//!   under it: `send_event` reads the model, and `Live::detach` sends `terminal.size`.
//! - **Under a `Live` lock**, `send_event` may run (it takes the model read lock only briefly); `Records::changed` and
//!   the emit mutex may not.
//! - **A snapshot** ([`Model::snapshot`]) runs under the emit mutex: it copies the records under the read lock,
//!   releases it, reads the connection's `seq`, then asks [`LiveStatus`]. `terminal.exit` and `terminal.size` go out
//!   outside the emit mutex, so the terminal side calls [`Records::changed`] after every state change.
//! - **Revoking** ([`Revoke::end`]): under the model write lock the closer only closes outboxes (4403); the ended
//!   record is committed; after the lock is released each closed connection is disconnected (which detaches it, and
//!   so may send `terminal.size`). A closed outbox sends nothing, and a request in flight blocks on the write lock,
//!   then finds no grant.

pub mod fake;

use std::path::PathBuf;

use agentloft_protocol::{
    DeviceId, GuestId, InviteId, ProjectColor, ProjectId, ProjectInfo, SettingChange, Settings, StateSnapshot, TabInfo,
    TabKind, Target, TerminalId,
};

pub use agentloft_protocol::{Launch, TabState};

use crate::access::{Grant, Identity, Resolved, Scope, Visible};
use crate::outbox::Outbox;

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
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectChange {
    pub name: Option<String>,
    pub color: Option<ProjectColor>,
    pub open: Option<bool>,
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
}

/// A person's rename. An empty title clears it.
/// A tab's title: the person's, else the program's (`program`), else what it runs.
pub fn tab_title(record: &TerminalRecord, program: Option<&String>) -> String {
    if let Some(t) = record.title.as_ref().filter(|t| !t.is_empty()) {
        return t.clone();
    }
    if let Some(t) = program.filter(|t| !t.is_empty()) {
        return t.clone();
    }
    match &record.launch {
        Launch::Shell => "Shell".into(),
        Launch::Command { argv } => {
            let first = argv.first().map(String::as_str).unwrap_or("command");
            first.rsplit('/').next().unwrap_or(first).to_string()
        }
    }
}

/// A tab as the owner sees it, from its record, the program's title and the terminal side's `(run, state)`; a
/// guest's is projected from it (`access::Visible`).
pub fn tab_info(record: &TerminalRecord, program: Option<&String>, (run, state): (u32, TabState)) -> TabInfo {
    let (kind, argv) = match &record.launch {
        Launch::Shell => (TabKind::Shell, None),
        Launch::Command { argv } => (TabKind::Command, Some(argv.clone())),
    };
    TabInfo {
        terminal: record.id,
        project: record.project.clone(),
        title: tab_title(record, program),
        kind,
        argv,
        run,
        state,
        guest_title: tab_title(record, None),
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TerminalChange {
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceRecord {
    pub id: DeviceId,
    pub name: String,
    pub trusted: bool,
    pub created: Time,
    pub last_seen: Option<Time>,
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
}

/// Terminal records. Each write commits, updates memory, then emits, under the emit mutex.
pub trait Records: Send + Sync {
    /// Commits and updates memory; emits nothing (the tab is announced by [`Records::opened`]). Refused for a
    /// project being removed.
    fn create_terminal(
        &self,
        project: &ProjectId,
        launch: Launch,
        title: Option<String>,
        by: &Identity,
    ) -> Result<TerminalRecord, DomainError>;
    /// After the spawn and the registration: emits `tabs.changed`, then `terminal.changed`.
    fn opened(&self, id: TerminalId);
    fn update_terminal(&self, id: TerminalId, change: TerminalChange) -> Result<TerminalRecord, DomainError>;
    /// [`Records::delete_terminal`], then [`Records::forget_terminal`].
    fn remove_terminal(&self, id: TerminalId) -> Result<(), DomainError>;
    /// The first half of a removal: commits it, and emits nothing. Memory keeps the tab, so it still resolves (its
    /// viewers can be told its program's exit) until [`Records::forget_terminal`].
    fn delete_terminal(&self, id: TerminalId) -> Result<(), DomainError>;
    /// The second half: drops the tab from memory and emits `tabs.changed`. An unknown id is ignored.
    fn forget_terminal(&self, id: TerminalId);
    /// After an exit, a "Run again" or any state change: emits `terminal.changed`.
    fn changed(&self, id: TerminalId);
    /// The program's own title: memory and `terminal.changed`, never committed. An unknown id is ignored.
    fn set_program_title(&self, id: TerminalId, title: String);
    /// The program's title goes, for a new run (Run again) that has set none yet: memory only, no event (the run's
    /// own `terminal.changed` follows).
    fn clear_program_title(&self, id: TerminalId);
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

pub trait AccessStore: Send + Sync {
    fn device_by_hash(&self, hash: &[u8; 32]) -> Option<DeviceRecord>;
    fn guest_by_hash(&self, hash: &[u8; 32]) -> Option<GuestRecord>;
    fn add_device(&self, name: &str, hash: [u8; 32], trusted: bool) -> Result<DeviceRecord, DomainError>;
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
}

#[cfg(test)]
mod tests;
