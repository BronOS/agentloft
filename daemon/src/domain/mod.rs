//! The domain model: the store's rows read into memory at open, and every write committed to the store first, then
//! applied to memory, then emitted, under one emit mutex (see `crate::ports` for the lock order). Reads (`grant`,
//! `resolve`, the snapshot, the outbox's projections) see memory only: SQLite is never on a hot path.
//!
//! [`SqlDomains`] implements every store port: `Model`, `Records` (terminals.rs), `Projects` (projects.rs),
//! `SettingsStore` (settings.rs) and `AccessStore` (access.rs). Its behaviour is `ports::fake::MemModel`'s, held
//! by the same `contract!` tests.

mod access;
pub(crate) mod agents;
pub mod files;
mod folders;
pub(crate) mod layouts;
mod network;
pub mod pages;
pub mod plugins;
mod projects;
mod rooms;
pub(crate) mod settings;
mod terminals;
mod views;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard};

use agentloft_protocol::{
    AccessChanged, AccessInfo, ChildId, DeviceId, DeviceInfo, GuestId, GuestInfo, InviteId, InviteInfo, LayoutChanged,
    LayoutChangedData, LayoutItem, PluginId, PrincipalKind, ProjectColor, ProjectId, ProjectInfo, ProjectLayout,
    ScopeKind, Settings, StateSnapshot, Target, TerminalChanged, TerminalId,
};

use crate::access::{Grant, Identity, Place, Resolved, Scope, Visible};
use crate::ports::tab_info;
use crate::ports::{
    Clock, DeviceRecord, DomainError, Fanout, GuestRecord, InviteRecord, Launch, LiveStatus, Model, ProjectRecord,
    TabState, TerminalRecord, Time, broadcast,
};
use crate::store::{Store, StoreError};
use layouts::Kept;

/// The longest name (project, guest, device, tab title, font), in characters.
pub const MAX_NAME: usize = 200;
/// The most recent folders kept.
pub const RECENT: usize = 10;
/// Used, expired and revoked invites are deleted at open once this old.
const INVITE_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;

impl From<rusqlite::Error> for DomainError {
    fn from(e: rusqlite::Error) -> Self {
        DomainError::Store(e.to_string())
    }
}

impl From<StoreError> for DomainError {
    fn from(e: StoreError) -> Self {
        DomainError::Store(e.to_string())
    }
}

/// A name cleaned as a label (`crate::label::clean`), then trimmed: 1 to [`MAX_NAME`] characters.
pub(crate) fn name_ok(name: &str) -> Result<String, DomainError> {
    let name = crate::label::clean(name);
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME {
        return Err(DomainError::Invalid(format!("a name is 1 to {MAX_NAME} characters")));
    }
    Ok(name.to_string())
}

/// A new id: `prefix`, then 12 base32 characters (60 random bits). Ids name rows; they are not secrets.
fn new_id(prefix: &str) -> String {
    const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut bits = rand::random::<u64>();
    let mut id = String::with_capacity(prefix.len() + 12);
    id.push_str(prefix);
    for _ in 0..12 {
        id.push(ALPHABET[(bits & 31) as usize] as char);
        bits >>= 5;
    }
    id
}

/// A colour's name in the store (its wire name).
fn color_name(color: ProjectColor) -> String {
    serde_json::to_value(color).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()
}

fn color_from(name: &str) -> Option<ProjectColor> {
    serde_json::from_value(serde_json::Value::String(name.to_string())).ok()
}

fn scope_name(scope: &Scope) -> &'static str {
    match scope {
        Scope::All => "all",
        Scope::Only(_) => "only",
    }
}

fn scope_wire(scope: &Scope) -> (ScopeKind, Vec<TerminalId>) {
    match scope {
        Scope::All => (ScopeKind::All, Vec::new()),
        Scope::Only(ids) => (ScopeKind::Only, ids.iter().copied().collect()),
    }
}

/// How `opened_by` is stored: the identity as JSON. It holds no secret.
fn identity_json(who: &Identity) -> String {
    let v = match who {
        Identity::Owner { device } => serde_json::json!({ "kind": "owner", "device": device.0 }),
        Identity::LocalShell => serde_json::json!({ "kind": "localShell" }),
        Identity::Guest { id } => serde_json::json!({ "kind": "guest", "guest": id.0 }),
        Identity::Agent { terminal } => serde_json::json!({ "kind": "agent", "terminal": terminal.0 }),
        Identity::Plugin { id, project } => {
            serde_json::json!({ "kind": "plugin", "plugin": id.0, "project": project.as_ref().map(|p| &p.0) })
        }
        Identity::PluginChild { id, project, child } => serde_json::json!({
            "kind": "pluginChild", "plugin": id.0, "project": project.as_ref().map(|p| &p.0), "child": child.0
        }),
    };
    v.to_string()
}

fn identity_from(text: &str) -> Option<Identity> {
    let v: serde_json::Value = serde_json::from_str(text).ok()?;
    let s = |k: &str| v[k].as_str().map(str::to_string);
    Some(match v["kind"].as_str()? {
        "owner" => Identity::Owner { device: DeviceId(s("device")?) },
        "localShell" => Identity::LocalShell,
        "guest" => Identity::Guest { id: GuestId(s("guest")?) },
        "agent" => Identity::Agent { terminal: TerminalId(u32::try_from(v["terminal"].as_u64()?).ok()?) },
        "plugin" => Identity::Plugin { id: PluginId(s("plugin")?), project: s("project").map(ProjectId) },
        "pluginChild" => Identity::PluginChild {
            id: PluginId(s("plugin")?),
            project: s("project").map(ProjectId),
            child: ChildId(u32::try_from(v["child"].as_u64()?).ok()?),
        },
        _ => return None,
    })
}

/// Who opened a stored terminal. The opener is part of a grant (an agent edits the frames of what it opened), so an
/// unreadable one fails closed: an identity no grant rule names as an opener, never the owner.
fn opener_from(terminal: u32, text: &str) -> Identity {
    identity_from(text).unwrap_or_else(|| {
        eprintln!("store: terminal {terminal} has an unreadable opener; it grants nothing");
        Identity::Guest { id: GuestId(String::new()) }
    })
}

#[cfg(test)]
#[test]
fn an_unreadable_opener_grants_nothing() {
    use crate::access::{Grant, Place, Resolved, allows};
    use agentloft_protocol::{Capability, ProjectId};
    for bad in ["", "not json", r#"{"kind":"agent"}"#, r#"{"kind":"owner"}"#, r#"{"kind":"someone"}"#] {
        let opener = opener_from(1, bad);
        assert_ne!(opener, Identity::LocalShell, "{bad}");
        let target = Resolved::Terminal {
            id: TerminalId(1),
            project: ProjectId("p".into()),
            opener,
            place: Place::Overlay,
            private: false,
        };
        for terminal in [0, 2, u32::MAX] {
            let agent = Grant::agent(TerminalId(terminal), ProjectId("p".into()), false, &Identity::LocalShell);
            assert!(!allows(&agent, Capability::FrameEdit, &target), "{bad}");
        }
    }
    assert_eq!(opener_from(1, r#"{"kind":"localShell"}"#), Identity::LocalShell);
}

/// A 32-byte hash from a blob column.
fn hash_from(blob: Vec<u8>) -> Option<[u8; 32]> {
    blob.try_into().ok()
}

/// The domain in memory: what the store holds, minus ended records and used or revoked invites.
pub(crate) struct Mem {
    /// In the rail's order.
    projects: Vec<ProjectRecord>,
    /// Being removed: resolves to nothing, takes no new terminal or guest.
    retired: BTreeSet<ProjectId>,
    /// Every tab, each project's in its order.
    terminals: Vec<TerminalRecord>,
    /// The next terminal id (the store's `next_terminal_id`); past `u32::MAX` there are none left.
    next_terminal: u64,
    /// Programs' own titles: memory only.
    program_titles: HashMap<TerminalId, String>,
    /// Each live project's layout, with its revision.
    layouts: HashMap<ProjectId, Kept>,
    settings: Settings,
    /// Newest first.
    recent: Vec<String>,
    devices: BTreeMap<DeviceId, DeviceRecord>,
    device_hashes: HashMap<[u8; 32], DeviceId>,
    guests: BTreeMap<GuestId, GuestRecord>,
    guest_hashes: HashMap<[u8; 32], GuestId>,
    /// Open invites (not used, not revoked; expired ones included).
    invites: BTreeMap<InviteId, InviteRecord>,
    /// Each open invite by its secret's hash, for the redeem's read-only check. It may still name invites closed
    /// since (dropped at the next invite made): a hit is only a hint, which `redeem_invite` settles.
    invite_hashes: HashMap<[u8; 32], InviteId>,
    /// Identities with at least one open connection.
    online: BTreeSet<Identity>,
    /// The plugin records (memory only, written by the registry).
    plugins: BTreeMap<agentloft_protocol::PluginId, Arc<crate::plugins::record::PluginRecord>>,
    /// The plugins each project's guests may see, recomputed when a record changes, never inside `grant`.
    guest_plugins: HashMap<ProjectId, BTreeSet<agentloft_protocol::PluginId>>,
    /// The view placements, by id.
    views: BTreeMap<agentloft_protocol::PlacementId, crate::ports::PlacementRecord>,
    /// The Browser's pages, by id, and the next page id.
    pages: BTreeMap<agentloft_protocol::PageId, agentloft_protocol::PageInfo>,
    next_page: u64,
    /// The open files, by id, and the next file id.
    files: BTreeMap<agentloft_protocol::FileId, agentloft_protocol::FileInfo>,
    next_file: u64,
    /// Rooms, by id, and the next room id.
    rooms: BTreeMap<agentloft_protocol::RoomId, rooms::Room>,
    next_room: u64,
    /// The folders outside a project the person allowed.
    allowed_folders: folders::Known,
    /// The next placement id (the store's `next_placement_id`); past `u32::MAX` there are none left.
    next_placement: u64,
    /// Agent tabs' rows, by terminal (`agents`).
    agents: HashMap<TerminalId, crate::ports::AgentRow>,
    /// Each adapter's last `detect` answer and when it came (`agent_detect`).
    detected: HashMap<agentloft_protocol::PluginId, (agentloft_protocol::Detected, i64)>,
}

impl Mem {
    /// Recomputes what each project's guests may see, after a plugin record changed.
    fn plugins_changed(&mut self) {
        let projects: BTreeSet<ProjectId> = self.plugins.values().flat_map(|r| r.guests.iter().cloned()).collect();
        self.guest_plugins = projects
            .into_iter()
            .map(|p| {
                let seen = crate::plugins::record::guest_plugins(self.plugins.values().map(|r| &**r), &p);
                (p, seen)
            })
            .filter(|(_, seen)| !seen.is_empty())
            .collect();
    }

    /// The projects whose guests' closure changed since `before`, each with its placements of the plugins it lost and
    /// of those it gained.
    fn closure_moved(&self, before: &HashMap<ProjectId, BTreeSet<agentloft_protocol::PluginId>>) -> Vec<Moved> {
        let none = BTreeSet::new();
        let projects: BTreeSet<&ProjectId> = before.keys().chain(self.guest_plugins.keys()).collect();
        projects
            .into_iter()
            .filter_map(|p| {
                let (was, now) = (before.get(p).unwrap_or(&none), self.guest_plugins.get(p).unwrap_or(&none));
                if was == now {
                    return None;
                }
                let of = |gone: &BTreeSet<agentloft_protocol::PluginId>,
                          kept: &BTreeSet<agentloft_protocol::PluginId>| {
                    self.views
                        .values()
                        .filter(|r| {
                            r.project.as_ref() == Some(p) && gone.contains(&r.plugin) && !kept.contains(&r.plugin)
                        })
                        .map(|r| r.id)
                        .collect()
                };
                Some(Moved { project: p.clone(), lost: of(was, now), gained: of(now, was) })
            })
            .collect()
    }

    /// A live project: not retired.
    fn project(&self, id: &ProjectId) -> Option<&ProjectRecord> {
        self.projects.iter().find(|p| &p.id == id && !self.retired.contains(id))
    }

    fn terminal(&self, id: TerminalId) -> Option<&TerminalRecord> {
        self.terminals.iter().find(|t| t.id == id)
    }

    /// A project's layout changed: one more revision.
    fn bump(&mut self, project: &ProjectId) -> u32 {
        let kept = self.layouts.entry(project.clone()).or_default();
        kept.rev = kept.rev.wrapping_add(1);
        kept.rev
    }

    /// A live project's layout as the wire has it.
    fn layout(&self, project: &ProjectId) -> ProjectLayout {
        let kept = self.layouts.get(project).cloned().unwrap_or_default();
        ProjectLayout { project: project.clone(), rev: kept.rev, layout: kept.layout, repaired: kept.repaired }
    }

    /// A project's terminals in its layout's order.
    fn tabs_of(&self, project: &ProjectId) -> Vec<TerminalRecord> {
        let records = self.terminals.iter().filter(|t| &t.project == project).cloned().collect();
        layouts::in_order(records, self.layouts.get(project).map(|k| &k.layout))
    }

    fn access(&self) -> AccessInfo {
        AccessInfo {
            devices: self
                .devices
                .values()
                .map(|d| DeviceInfo {
                    id: d.id.clone(),
                    name: d.name.clone(),
                    trusted: d.trusted,
                    online: self.online.contains(&Identity::Owner { device: d.id.clone() }),
                    last_seen: d.last_seen.map(Time::rfc3339),
                    paired_at: Some(d.created.rfc3339()),
                    announced: d.announced,
                })
                .collect(),
            guests: self
                .guests
                .values()
                .map(|g| {
                    let (scope, tabs) = scope_wire(&g.scope);
                    GuestInfo {
                        id: g.id.clone(),
                        name: g.name.clone(),
                        project: g.project.clone(),
                        scope,
                        tabs,
                        online: self.online.contains(&Identity::Guest { id: g.id.clone() }),
                        since: g.since.rfc3339(),
                    }
                })
                .collect(),
            invites: self
                .invites
                .values()
                .map(|i| {
                    let (scope, tabs) = scope_wire(&i.scope);
                    InviteInfo {
                        id: i.id.clone(),
                        project: i.project.clone(),
                        name: i.name.clone(),
                        scope,
                        tabs,
                        expires_at: i.expires.rfc3339(),
                    }
                })
                .collect(),
        }
    }
}

struct Wired {
    fanout: Arc<dyn Fanout>,
    live: Arc<dyn LiveStatus>,
}

/// The domain over the store. One per daemon: `open` holds the data folder's lock.
pub struct SqlDomains {
    store: Arc<Store>,
    mem: RwLock<Mem>,
    emit: Mutex<()>,
    wired: OnceLock<Wired>,
    clock: Arc<dyn Clock>,
    /// Ticks after each project event (the plugins' projects watch follows it).
    project_seq: tokio::sync::watch::Sender<u64>,
    /// Ticks after every `layout.changed`.
    layout_seq: tokio::sync::watch::Sender<u64>,
    /// Ticks with every layout and every tab announced.
    terminal_seq: tokio::sync::watch::Sender<u64>,
    /// Each growth of a project's guest closure (ADR 0031).
    gains: tokio::sync::broadcast::Sender<crate::ports::ClosureMove>,
}

impl SqlDomains {
    /// Opens the store in the data folder `dir` and reads it into memory.
    pub fn open(dir: &Path, clock: Arc<dyn Clock>) -> Result<SqlDomains, StoreError> {
        SqlDomains::over(Store::open(dir)?, clock)
    }

    /// An empty domain over a store in memory: for tests.
    pub fn memory(clock: Arc<dyn Clock>) -> Result<SqlDomains, StoreError> {
        SqlDomains::over(Store::memory()?, clock)
    }

    fn over(store: Store, clock: Arc<dyn Clock>) -> Result<SqlDomains, StoreError> {
        let now = clock.now();
        store.write(|tx| {
            tx.execute(
                "DELETE FROM invites WHERE used_at < ?1 OR revoked_at < ?1 OR expires_at < ?1",
                [now.0 - INVITE_RETENTION_MS],
            )?;
            rooms::sweep(tx)
        })?;
        let (mem, repaired, orphans, lost_pages, lost_files) = store.read(load)?;
        // Written back at once: the next start reads a valid document, and does not tell the repair again.
        if !repaired.is_empty() || !orphans.is_empty() || !lost_pages.is_empty() || !lost_files.is_empty() {
            store.write(|tx| {
                views::delete(tx, &orphans)?;
                pages::delete(tx, &lost_pages)?;
                files::delete(tx, &lost_files)?;
                repaired
                    .iter()
                    .try_for_each(|p| layouts::save(tx, p, &mem.layouts.get(p).cloned().unwrap_or_default().layout))
            })?;
        }
        Ok(SqlDomains {
            store: Arc::new(store),
            mem: RwLock::new(mem),
            emit: Mutex::new(()),
            wired: OnceLock::new(),
            clock,
            project_seq: tokio::sync::watch::channel(0).0,
            layout_seq: tokio::sync::watch::channel(0).0,
            terminal_seq: tokio::sync::watch::channel(0).0,
            gains: tokio::sync::broadcast::channel(64).0,
        })
    }

    /// Where events go and where tab states come from. Set once, before the daemon listens (a second call panics);
    /// before it, writes commit and update memory but emit nothing.
    pub fn wire(&self, fanout: Arc<dyn Fanout>, live: Arc<dyn LiveStatus>) {
        if self.wired.set(Wired { fanout, live }).is_err() {
            panic!("SqlDomains::wire called twice");
        }
    }

    /// The store underneath: tests count its uses and inject faults.
    #[cfg(test)]
    pub(crate) fn store(&self) -> &Store {
        &self.store
    }

    fn read(&self) -> RwLockReadGuard<'_, Mem> {
        self.mem.read().expect("model lock")
    }

    fn write(&self) -> RwLockWriteGuard<'_, Mem> {
        self.mem.write().expect("model lock")
    }

    fn emitting(&self) -> MutexGuard<'_, ()> {
        self.emit.lock().expect("emit lock")
    }

    fn now(&self) -> Time {
        self.clock.now()
    }

    fn status(&self, id: TerminalId) -> (u32, TabState) {
        self.wired.get().map_or((1, TabState::Running), |w| w.live.status(id))
    }

    /// Offers an event to every connection; nothing before `wire`. Under the emit mutex, never the model lock.
    fn send<E: Visible>(&self, data: &E::Data) {
        if let Some(w) = self.wired.get() {
            broadcast::<E>(w.fanout.as_ref(), data);
        }
    }

    /// The guests' closure changed in these projects: their connected guests get their layout as it now shows, and
    /// the removal of each view they can no longer see (an owner's window keeps those).
    /// The views runtime hears both ways: it describes each view gained and ends the guests' instances of those
    /// lost.
    fn tell_guests(&self, moved: Vec<Moved>) {
        for Moved { project, lost, gained } in moved {
            for placement in &lost {
                let data = agentloft_protocol::ViewRemovedData { project: project.clone(), placement: *placement };
                self.send::<crate::access::GuestViewRemoved>(&data);
            }
            if !gained.is_empty() || !lost.is_empty() {
                let _ = self.gains.send(crate::ports::ClosureMove { project: project.clone(), gained, lost });
            }
            self.send_layout(&project);
        }
    }

    /// `layout.changed` with a project's layout and its terminals in order.
    fn send_layout(&self, project: &ProjectId) {
        let (records, titles, layout, parts) = {
            let m = self.read();
            let records = m.tabs_of(project);
            let titles: HashMap<_, _> =
                records.iter().filter_map(|r| Some((r.id, m.program_titles.get(&r.id)?.clone()))).collect();
            let parts = agents::parts(&m, &records);
            (records, titles, m.layout(project), parts)
        };
        let live = self.wired.get().map(|w| w.live.as_ref());
        let tabs = records
            .iter()
            .map(|r| agents::with_agent(tab_info(r, titles.get(&r.id), self.status(r.id)), &parts, live))
            .collect();
        let data = LayoutChangedData { project: project.clone(), rev: layout.rev, layout: layout.layout, tabs };
        self.send::<LayoutChanged>(&data);
        self.layout_seq.send_modify(|n| *n += 1);
        self.terminal_seq.send_modify(|n| *n += 1);
    }

    /// `terminal.changed` for one tab; nothing for an id that is gone.
    fn send_tab(&self, id: TerminalId) -> bool {
        let found = {
            let m = self.read();
            m.terminal(id).cloned().map(|r| {
                let parts = agents::parts(&m, std::iter::once(&r));
                (r, m.program_titles.get(&id).cloned(), parts)
            })
        };
        let Some((record, title, parts)) = found else { return false };
        let live = self.wired.get().map(|w| w.live.as_ref());
        let info = agents::with_agent(tab_info(&record, title.as_ref(), self.status(id)), &parts, live);
        self.send::<TerminalChanged>(&info);
        self.terminal_seq.send_modify(|n| *n += 1);
        true
    }

    fn send_access(&self) {
        let info = self.read().access();
        self.send::<AccessChanged>(&info);
    }
}

/// Reads every live row into memory, each project's layout repaired against its terminals. Also answers the projects
/// whose stored document is not the one loaded, to be written back.
type Loaded = (
    Mem,
    Vec<ProjectId>,
    Vec<agentloft_protocol::PlacementId>,
    Vec<agentloft_protocol::PageId>,
    Vec<agentloft_protocol::FileId>,
);

fn load(c: &rusqlite::Connection) -> rusqlite::Result<Loaded> {
    let next_room = c
        .query_row("SELECT value FROM meta WHERE key = 'next_room_id'", [], |r| r.get::<_, String>(0))?
        .parse()
        .unwrap_or(u64::from(u32::MAX) + 1);
    let next_file = c
        .query_row("SELECT value FROM meta WHERE key = 'next_file_id'", [], |r| r.get::<_, String>(0))?
        .parse()
        .unwrap_or(u64::from(u32::MAX) + 1);
    let next_page = c
        .query_row("SELECT value FROM meta WHERE key = 'next_page_id'", [], |r| r.get::<_, String>(0))?
        .parse()
        .unwrap_or(u64::from(u32::MAX) + 1);
    let next_placement = c
        .query_row("SELECT value FROM meta WHERE key = 'next_placement_id'", [], |r| r.get::<_, String>(0))?
        .parse()
        .unwrap_or(u64::from(u32::MAX) + 1);
    let next_terminal = c
        .query_row("SELECT value FROM meta WHERE key = 'next_terminal_id'", [], |r| r.get::<_, String>(0))?
        .parse()
        .unwrap_or(u64::from(u32::MAX) + 1);
    let allowed_folders = folders::load(c)?;
    let files = files::load(c, &allowed_folders)?;
    let mut m = Mem {
        agents: agents::load(c)?,
        detected: agents::load_detected(c)?,
        projects: Vec::new(),
        retired: BTreeSet::new(),
        terminals: Vec::new(),
        next_terminal,
        program_titles: HashMap::new(),
        layouts: HashMap::new(),
        settings: settings::load(c)?,
        recent: Vec::new(),
        devices: BTreeMap::new(),
        device_hashes: HashMap::new(),
        guests: BTreeMap::new(),
        guest_hashes: HashMap::new(),
        invite_hashes: HashMap::new(),
        invites: BTreeMap::new(),
        online: BTreeSet::new(),
        plugins: BTreeMap::new(),
        guest_plugins: HashMap::new(),
        views: views::load(c)?,
        pages: pages::load(c)?,
        next_page,
        files,
        next_file,
        rooms: BTreeMap::new(),
        next_room,
        allowed_folders,
        next_placement,
    };

    let mut stmt = c.prepare(
        "SELECT id, name, folder, color, open, ask_before_close FROM projects ORDER BY position, created_at",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get(4)?,
            r.get::<_, Option<String>>(5)?,
        ))
    })?;
    for row in rows {
        let (id, name, folder, color, open, ask) = row?;
        let color = color_from(&color).unwrap_or(ProjectColor::Grey);
        let ask_before_close = ask.as_deref().and_then(projects::ask_from);
        m.projects.push(ProjectRecord {
            id: ProjectId(id),
            name,
            folder: folder.into(),
            color,
            open,
            ask_before_close,
        });
    }

    let mut stmt = c.prepare(
        "SELECT t.id, t.project_id, t.kind, t.argv_json, t.title, t.opened_by, t.frame_title, t.frame_by, t.agent, t.cwd,
                t.file, t.install, t.sign_in
         FROM terminals t JOIN projects p ON p.id = t.project_id
         ORDER BY p.position, p.created_at, t.id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            (r.get::<_, u32>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?),
            (r.get::<_, Option<String>>(4)?, r.get::<_, String>(5)?),
            (r.get::<_, Option<String>>(6)?, r.get::<_, Option<String>>(7)?, r.get::<_, Option<String>>(8)?),
            (r.get::<_, Option<String>>(9)?, r.get::<_, Option<String>>(10)?, r.get::<_, Option<String>>(11)?),
            r.get::<_, bool>(12)?,
        ))
    })?;
    for row in rows {
        let (
            (id, project, kind, argv),
            (title, opened_by),
            (frame_title, frame_by, agent),
            (cwd, file, install),
            sign_in,
        ) = row?;
        let launch = match (kind.as_str(), argv) {
            // Its record is beside it; without one it is left out (an agent never starts without its origin).
            ("agent", _) => match m.agents.get(&TerminalId(id)) {
                Some(row) => {
                    Launch::Agent { agent: row.agent.clone(), model: row.model.clone(), effort: row.effort.clone() }
                }
                None => {
                    eprintln!("store: agent terminal {id} has no agent record; left out");
                    continue;
                }
            },
            ("command", Some(argv)) => match serde_json::from_str::<Vec<String>>(&argv) {
                Ok(argv) if !argv.is_empty() => Launch::Command { argv },
                _ => {
                    eprintln!("store: terminal {id} has an unreadable argv; left out");
                    continue;
                }
            },
            _ => Launch::Shell,
        };
        let opened_by = opener_from(id, &opened_by);
        m.terminals.push(TerminalRecord {
            id: TerminalId(id),
            project: ProjectId(project),
            launch,
            title,
            opened_by,
            agent: agent.map(agentloft_protocol::AgentId),
            // Only the title is kept: buttons go with the connection that set them.
            frame: frame_by.and_then(|by| serde_json::from_str(&by).ok()).map(|by| agentloft_protocol::Frame {
                title: frame_title,
                buttons: Vec::new(),
                by,
            }),
            cwd: cwd.map(std::path::PathBuf::from),
            file: file.map(|path| agentloft_protocol::TabFile { path, agent_opens: 0, typed_in: None }),
            install: install.map(agentloft_protocol::AgentId),
            sign_in,
        });
    }

    m.rooms = rooms::load(c, &m.terminals.iter().map(|t| t.id).collect())?;

    // Each project's layout, repaired against the terminals it has; one that changed is written back.
    let docs: HashMap<String, String> = c
        .prepare("SELECT project_id, doc_json FROM layouts")?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut rewrite = Vec::new();
    for p in &m.projects {
        let live: Vec<TerminalId> = m.terminals.iter().filter(|t| t.project == p.id).map(|t| t.id).collect();
        let stored = docs.get(&p.id.0).map(String::as_str);
        // A view leaf stays only for a placement with a row in this project.
        let placed = views::of_project(&m.views, &p.id);
        let (layout, repaired) = crate::layout::repair(
            stored.unwrap_or(""),
            &live,
            &placed,
            &pages::of_project(&m.pages, &p.id),
            &rooms::of_project(&m.rooms, &p.id),
            &files::of_project(&m.files, &p.id),
            &mut layouts::new_node,
        );
        if !repaired.is_empty() {
            eprintln!("store: project {}: {} terminal(s) placed in the bottom panel", p.id.0, repaired.len());
        }
        if stored != Some(crate::layout::doc(&layout).as_str()) && (stored.is_some() || !live.is_empty()) {
            rewrite.push(p.id.clone());
        }
        m.layouts.insert(p.id.clone(), Kept { rev: 0, layout, repaired });
    }
    // Memory keeps each project's terminals in its layout's order.
    let projects: Vec<ProjectId> = m.projects.iter().map(|p| p.id.clone()).collect();
    m.terminals = projects.iter().flat_map(|p| m.tabs_of(p)).collect();

    let mut stmt = c.prepare("SELECT folder FROM recent_folders ORDER BY used_at DESC LIMIT ?1")?;
    m.recent = stmt.query_map([RECENT as i64], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;

    let mut stmt = c.prepare(
        "SELECT id, name, token_hash, trusted, created_at, last_seen, announced FROM devices
         WHERE ended_at IS NULL ORDER BY created_at",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<Vec<u8>>>(2)?,
            r.get::<_, bool>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, Option<i64>>(5)?,
            r.get::<_, bool>(6)?,
        ))
    })?;
    for row in rows {
        let (id, name, hash, trusted, created, last_seen, announced) = row?;
        let id = DeviceId(id);
        if let Some(hash) = hash.and_then(hash_from) {
            m.device_hashes.insert(hash, id.clone());
        }
        let record = DeviceRecord {
            id: id.clone(),
            name,
            trusted,
            created: Time(created),
            last_seen: last_seen.map(Time),
            announced,
        };
        m.devices.insert(id, record);
    }

    let mut tabs_of: HashMap<String, BTreeSet<TerminalId>> = HashMap::new();
    let mut stmt = c.prepare("SELECT guest_id, terminal_id FROM guest_tabs")?;
    for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)))? {
        let (guest, terminal) = row?;
        tabs_of.entry(guest).or_default().insert(TerminalId(terminal));
    }
    let mut stmt = c.prepare(
        "SELECT id, project_id, name, scope, token_hash, created_at, created_by FROM guests WHERE ended_at IS NULL
         ORDER BY created_at",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, Vec<u8>>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, Option<String>>(6)?,
        ))
    })?;
    for row in rows {
        let (id, project, name, scope, hash, since, by) = row?;
        let scope = if scope == "all" { Scope::All } else { Scope::Only(tabs_of.remove(&id).unwrap_or_default()) };
        let id = GuestId(id);
        if let Some(hash) = hash_from(hash) {
            m.guest_hashes.insert(hash, id.clone());
        }
        let by = by.as_deref().and_then(identity_from);
        m.guests
            .insert(id.clone(), GuestRecord { id, project: ProjectId(project), name, scope, since: Time(since), by });
    }

    let mut stmt = c.prepare(
        "SELECT id, project_id, name, scope, tabs_json, expires_at, created_by, token_hash FROM invites
         WHERE used_at IS NULL AND revoked_at IS NULL ORDER BY expires_at",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, Option<String>>(6)?,
            r.get::<_, Vec<u8>>(7)?,
        ))
    })?;
    for row in rows {
        let (id, project, name, scope, tabs, expires, by, hash) = row?;
        let scope = if scope == "all" {
            Scope::All
        } else {
            Scope::Only(serde_json::from_str::<BTreeSet<TerminalId>>(&tabs).unwrap_or_default())
        };
        let id = InviteId(id);
        if let Some(hash) = hash_from(hash) {
            m.invite_hashes.insert(hash, id.clone());
        }
        let by = by.as_deref().and_then(identity_from);
        let invite =
            InviteRecord { id: id.clone(), project: ProjectId(project), name, scope, expires: Time(expires), by };
        m.invites.insert(id, invite);
    }
    let orphans = views::orphans(&m);
    for id in &orphans {
        m.views.remove(id);
    }
    let lost_pages = pages::orphans(&m);
    for id in &lost_pages {
        m.pages.remove(id);
    }
    let lost_files = files::orphans(&m);
    for id in &lost_files {
        m.files.remove(id);
    }
    Ok((m, rewrite, orphans, lost_pages, lost_files))
}

impl crate::plugins::ports::PluginRecords for SqlDomains {
    fn set_plugin(&self, record: Arc<crate::plugins::record::PluginRecord>) {
        let _emit = self.emitting();
        let moved = {
            let mut m = self.write();
            let before = m.guest_plugins.clone();
            m.plugins.insert(record.id.clone(), record);
            m.plugins_changed();
            m.closure_moved(&before)
        };
        self.tell_guests(moved);
    }

    fn remove_plugin(&self, id: &agentloft_protocol::PluginId) {
        let _emit = self.emitting();
        let moved = {
            let mut m = self.write();
            let before = m.guest_plugins.clone();
            m.plugins.remove(id);
            m.plugins_changed();
            m.closure_moved(&before)
        };
        self.tell_guests(moved);
    }

    fn plugin(&self, id: &agentloft_protocol::PluginId) -> Option<Arc<crate::plugins::record::PluginRecord>> {
        self.read().plugins.get(id).cloned()
    }

    fn plugins(&self) -> Vec<Arc<crate::plugins::record::PluginRecord>> {
        self.read().plugins.values().cloned().collect()
    }
}

/// A project whose guests' closure moved: its placements they lost and gained.
struct Moved {
    project: ProjectId,
    lost: Vec<agentloft_protocol::PlacementId>,
    gained: Vec<agentloft_protocol::PlacementId>,
}

impl Model for SqlDomains {
    fn grant(&self, who: &Identity) -> Option<Grant> {
        let m = self.read();
        match who {
            // `trusted` is the record's, never the identity's.
            Identity::Owner { device } => m.devices.get(device).map(|d| Grant::Owner { trusted: d.trusted }),
            Identity::LocalShell => Some(Grant::LocalShell),
            Identity::Guest { id } => {
                m.guests.get(id).filter(|g| m.project(&g.project).is_some()).map(|g| {
                    let plugins = m.guest_plugins.get(&g.project).cloned().unwrap_or_default();
                    // Its project's placements of a plugin it may see: the projections decide where they show.
                    let views = m
                        .views
                        .values()
                        .filter(|r| r.project.as_ref() == Some(&g.project) && plugins.contains(&r.plugin))
                        .map(|r| r.id)
                        .collect();
                    Grant::Guest { project: g.project.clone(), scope: g.scope.clone(), plugins, views }
                })
            }
            Identity::Agent { terminal } => {
                let t = m.terminal(*terminal).filter(|t| m.project(&t.project).is_some())?;
                Some(match m.agents.get(terminal) {
                    // An agent tab: whose work started it, as its record keeps it.
                    Some(row) => Grant::Agent {
                        terminal: *terminal,
                        project: t.project.clone(),
                        isolated: row.isolated,
                        origin: row.origin.clone(),
                    },
                    None => Grant::agent(*terminal, t.project.clone(), t.agent.is_some(), &t.opened_by),
                })
            }
            // No record, or on in no live project: nobody (fail closed).
            Identity::Plugin { id, .. } | Identity::PluginChild { id, .. } => {
                m.plugins.get(id)?.grant(who, |p| m.project(p).is_some())
            }
        }
    }

    fn resolve(&self, target: &Target) -> Option<Resolved> {
        let m = self.read();
        match target {
            Target::None => Some(Resolved::None),
            Target::Project(id) => m.project(id).map(|p| Resolved::Project(p.id.clone())),
            Target::Terminal(id) => {
                m.terminal(*id).filter(|t| m.project(&t.project).is_some()).map(|t| Resolved::Terminal {
                    id: t.id,
                    project: t.project.clone(),
                    opener: t.opened_by.clone(),
                    place: layouts::place_in(m.layouts.get(&t.project).map(|k| &k.layout), t.id),
                    private: t.private(),
                })
            }
            Target::Layout { project, items } => {
                let p = m.project(project)?;
                let here = |item: &LayoutItem| match item {
                    LayoutItem::Terminal { terminal } => m.terminal(*terminal).is_some_and(|t| &t.project == project),
                    LayoutItem::Node { node } => {
                        m.layouts.get(project).is_some_and(|k| layouts::has_node(&k.layout, node))
                    }
                    LayoutItem::View { placement } => {
                        m.views.get(placement).is_some_and(|r| r.project.as_ref() == Some(project))
                    }
                    LayoutItem::Page { page } => m.pages.get(page).is_some_and(|p| &p.project == project),
                    LayoutItem::Room { room } => rooms::owner_of(&m, *room).is_some_and(|(p, _)| p == project),
                    LayoutItem::File { file } => m.files.get(file).is_some_and(|f| &f.project == project),
                };
                items.iter().all(here).then(|| Resolved::Project(p.id.clone()))
            }
            Target::Plugin(id) => m.plugins.contains_key(id).then(|| Resolved::Plugin(id.clone())),
            Target::Room(id) => {
                let (project, plugin) = rooms::owner_of(&m, *id)?;
                m.project(project)?;
                Some(Resolved::Room { room: *id, project: project.clone(), plugin: plugin.clone() })
            }
            Target::File(id) => {
                let project = m.files.get(id)?.project.clone();
                m.project(&project)?;
                Some(Resolved::File { file: *id, project })
            }
            Target::Page(id) => {
                let p = m.pages.get(id)?;
                m.project(&p.project)?;
                // Opened by no agent: the owner's.
                let opener = p.opened_by.map_or(Identity::LocalShell, |terminal| Identity::Agent { terminal });
                Some(Resolved::Page { page: *id, project: p.project.clone(), opener })
            }
            // A placement resolves while its plugin is installed and its project (if any) is live.
            Target::View(id) => {
                let r = m.views.get(id).filter(|r| m.plugins.contains_key(&r.plugin))?;
                // A file's view is gone the moment its pane shows another file.
                if r.file.as_ref().is_some_and(|f| !m.shows(f)) {
                    return None;
                }
                let place = match &r.project {
                    Some(p) => {
                        m.project(p)?;
                        m.layouts.get(p).and_then(|k| crate::layout::place_of(&k.layout, *id)).unwrap_or(Place::Nowhere)
                    }
                    None => Place::Nowhere,
                };
                Some(Resolved::View { placement: *id, plugin: r.plugin.clone(), project: r.project.clone(), place })
            }
        }
    }

    fn snapshot(&self, status: &dyn LiveStatus, seq: &mut dyn FnMut() -> u32) -> StateSnapshot {
        let _emit = self.emitting();
        let (projects, records, titles, settings, access, recent, layouts, parts, pages, rooms, files) = {
            let m = self.read();
            let projects: Vec<_> = m.projects.iter().filter(|p| !m.retired.contains(&p.id)).map(|p| p.info()).collect();
            let records: Vec<_> = projects.iter().flat_map(|p: &ProjectInfo| m.tabs_of(&p.id)).collect();
            let layouts: Vec<_> = projects.iter().map(|p: &ProjectInfo| m.layout(&p.id)).collect();
            let parts = agents::parts(&m, &records);
            let pages = m.pages.values().filter(|p| m.project(&p.project).is_some()).cloned().collect();
            (
                projects,
                records,
                m.program_titles.clone(),
                m.settings.clone(),
                m.access(),
                m.recent.clone(),
                layouts,
                parts,
                pages,
                rooms::infos(&m),
                m.files.values().filter(|f| m.project(&f.project).is_some()).cloned().collect(),
            )
        };
        let seq = seq();
        let tabs = records
            .iter()
            .map(|r| agents::with_agent(tab_info(r, titles.get(&r.id), status.status(r.id)), &parts, Some(status)))
            .collect();
        StateSnapshot {
            seq,
            me: PrincipalKind::LocalShell,
            projects,
            tabs,
            layouts,
            settings: Some(settings),
            access: Some(access),
            recent: Some(recent),
            plugins: Some(Vec::new()),
            views: Vec::new(),
            pages,
            rooms,
            files,
            actions: Some(Vec::new()),
        }
    }

    fn project(&self, id: &ProjectId) -> Option<ProjectRecord> {
        self.read().project(id).cloned()
    }

    fn terminal_records(&self) -> Vec<TerminalRecord> {
        self.read().terminals.clone()
    }

    fn project_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        self.project_seq.subscribe()
    }

    fn layout_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        self.layout_seq.subscribe()
    }

    fn terminal_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        self.terminal_seq.subscribe()
    }

    fn closure_moves(&self) -> tokio::sync::broadcast::Receiver<crate::ports::ClosureMove> {
        self.gains.subscribe()
    }
}

/// Every terminal running, first run: the terminal side, for tests.
#[cfg(test)]
pub(crate) struct AllRunning;

#[cfg(test)]
impl LiveStatus for AllRunning {
    fn status(&self, _: TerminalId) -> (u32, TabState) {
        (1, TabState::Running)
    }

    fn cut_guests(&self, _: TerminalId) {}
}

#[cfg(test)]
pub(crate) mod tests;

/// A state whose every store port is `d`, for handler tests.
#[cfg(test)]
pub(crate) fn test_state(d: &Arc<SqlDomains>) -> crate::state::State {
    tests::state(d)
}

crate::contract!(contract, super::SqlDomains::memory(std::sync::Arc::new(crate::ports::SystemClock)).unwrap());
