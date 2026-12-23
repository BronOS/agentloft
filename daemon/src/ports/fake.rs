//! Fakes for the ports: [`MemModel`], the whole domain in memory, for tests; [`RecordingFanout`]; and stubs for the
//! ports not built yet. [`contract!`] holds the behaviour every model must have; it runs here against `MemModel`,
//! and the store runs it against its own.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use agentloft_protocol::{
    AccessChanged, AccessInfo, DeviceId, DeviceInfo, GuestId, GuestInfo, InviteId, InviteInfo, MenuEntry, MenuScope,
    PrincipalKind, ProjectChanged, ProjectColor, ProjectId, ProjectRemoved, ProjectRemovedData, ScopeKind,
    SettingChange, Settings, SettingsChanged, StateSnapshot, Target, TerminalChanged, TerminalId,
};

use super::*;
use crate::access::Visible;
use crate::domain::layouts::{self, Kept};
use agentloft_protocol::{Layout, LayoutChanged, LayoutChangedData, LayoutItem, ProjectLayout};

/// The longest name (project, guest, tab title, menu label), in characters.
pub const MAX_NAME: usize = 200;
/// The most recent folders kept.
pub const RECENT: usize = 10;

fn name_ok(name: &str) -> Result<String, DomainError> {
    let name = crate::label::clean(name);
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME {
        return Err(DomainError::Invalid(format!("a name is 1 to {MAX_NAME} characters")));
    }
    Ok(name.to_string())
}

/// The id of the menu entry that starts the login shell; `newTabDefault` may always name it.
pub const SHELL: &str = "shell";
/// The terminal font sizes accepted, in CSS pixels.
const TERM_SIZES: std::ops::RangeInclusive<u16> = 8..=32;
/// `last_seen` is written at most this often.
const LAST_SEEN_EVERY_MS: i64 = 60_000;

/// A new install's settings, as the store has them.
pub fn default_settings() -> Settings {
    crate::domain::settings::defaults()
}

#[derive(Default)]
struct Mem {
    /// In order: the rail's.
    projects: Vec<ProjectRecord>,
    /// Being removed: resolves to nothing.
    retired: BTreeSet<ProjectId>,
    /// In tab order.
    terminals: Vec<TerminalRecord>,
    program_titles: HashMap<TerminalId, String>,
    /// Each project's layout, with its revision from 0.
    layouts: HashMap<ProjectId, Kept>,
    settings: Option<Settings>,
    recent: Vec<String>,
    devices: BTreeMap<DeviceId, DeviceRecord>,
    device_hashes: HashMap<[u8; 32], DeviceId>,
    guests: BTreeMap<GuestId, GuestRecord>,
    guest_hashes: HashMap<[u8; 32], GuestId>,
    invites: BTreeMap<InviteId, (InviteRecord, [u8; 32])>,
    online: BTreeSet<Identity>,
    /// The plugin records, as the domain keeps them.
    plugins: BTreeMap<agentloft_protocol::PluginId, Arc<crate::plugins::record::PluginRecord>>,
    /// The last id of each kind handed out; never reused.
    last_project: u32,
    last_terminal: u32,
    last_device: u32,
    last_guest: u32,
    last_invite: u32,
}

impl Mem {
    fn project(&self, id: &ProjectId) -> Option<&ProjectRecord> {
        self.projects.iter().find(|p| &p.id == id && !self.retired.contains(id))
    }

    fn terminal(&self, id: TerminalId) -> Option<&TerminalRecord> {
        self.terminals.iter().find(|t| t.id == id)
    }

    fn settings(&self) -> Settings {
        self.settings.clone().unwrap_or_else(default_settings)
    }

    fn bump(&mut self, project: &ProjectId) -> u32 {
        let kept = self.layouts.entry(project.clone()).or_default();
        kept.rev = kept.rev.wrapping_add(1);
        kept.rev
    }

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
                .map(|(i, _)| {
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

fn scope_wire(scope: &Scope) -> (ScopeKind, Vec<TerminalId>) {
    match scope {
        Scope::All => (ScopeKind::All, Vec::new()),
        Scope::Only(ids) => (ScopeKind::Only, ids.iter().copied().collect()),
    }
}

fn next(n: &mut u32) -> Result<u32, DomainError> {
    *n = n.checked_add(1).ok_or(DomainError::Store("no ids left".into()))?;
    Ok(*n)
}

struct Wired {
    fanout: Arc<dyn Fanout>,
    live: Arc<dyn LiveStatus>,
}

/// The whole domain in memory: every store port, behind one `RwLock` and one emit mutex, as the store has them.
pub struct MemModel {
    mem: RwLock<Mem>,
    emit: Mutex<()>,
    wired: OnceLock<Wired>,
    /// Ticks after each project event.
    project_seq: tokio::sync::watch::Sender<u64>,
}

impl Default for MemModel {
    fn default() -> Self {
        MemModel::new(Time(0))
    }
}

impl MemModel {
    /// A model with the trusted `local` device ("This computer"), as the store's migrations seed it.
    pub fn new(now: Time) -> MemModel {
        let mut mem = Mem::default();
        let local = DeviceRecord {
            id: DeviceId::local(),
            name: "This computer".into(),
            trusted: true,
            created: now,
            last_seen: None,
        };
        mem.devices.insert(local.id.clone(), local);
        MemModel {
            mem: RwLock::new(mem),
            emit: Mutex::new(()),
            wired: OnceLock::new(),
            project_seq: tokio::sync::watch::channel(0).0,
        }
    }

    /// Where events go and where tab states come from. Set once; before it, writes emit nothing.
    pub fn wire(&self, fanout: Arc<dyn Fanout>, live: Arc<dyn LiveStatus>) {
        let _ = self.wired.set(Wired { fanout, live });
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, Mem> {
        self.mem.read().expect("model lock")
    }

    fn write(&self) -> std::sync::RwLockWriteGuard<'_, Mem> {
        self.mem.write().expect("model lock")
    }

    fn emitting(&self) -> std::sync::MutexGuard<'_, ()> {
        self.emit.lock().expect("emit lock")
    }

    fn status(&self, id: TerminalId) -> (u32, TabState) {
        self.wired.get().map_or((1, TabState::Running), |w| w.live.status(id))
    }

    /// Sends an event to every connection; nothing before `wire`. Call under the emit mutex, never the model lock.
    fn send<E: Visible>(&self, data: &E::Data) {
        if let Some(w) = self.wired.get() {
            broadcast::<E>(w.fanout.as_ref(), data);
        }
    }

    fn send_layout(&self, project: &ProjectId) {
        let (records, titles, layout) = {
            let m = self.read();
            (m.tabs_of(project), m.program_titles.clone(), m.layout(project))
        };
        let tabs = records.iter().map(|r| tab_info(r, titles.get(&r.id), self.status(r.id))).collect();
        let data = LayoutChangedData { project: project.clone(), rev: layout.rev, layout: layout.layout, tabs };
        self.send::<LayoutChanged>(&data);
    }

    fn send_tab(&self, id: TerminalId) {
        let found = {
            let m = self.read();
            m.terminal(id).cloned().map(|r| (r, m.program_titles.get(&id).cloned()))
        };
        if let Some((record, title)) = found {
            let info = tab_info(&record, title.as_ref(), self.status(id));
            self.send::<TerminalChanged>(&info);
        }
    }

    fn send_access(&self) {
        let info = self.read().access();
        self.send::<AccessChanged>(&info);
    }

    // ---- seeding, for tests ---------------------------------------------------------------------------------

    /// Adds a project with a fixed id.
    pub fn seed_project(&self, id: &str, name: &str, folder: PathBuf) {
        let mut m = self.write();
        let color = next_color(&m.projects);
        m.projects.push(ProjectRecord {
            id: ProjectId(id.into()),
            name: name.into(),
            folder,
            color,
            open: true,
            ask_before_close: None,
        });
    }

    /// Adds a guest of `project` and the hash its credential is found by.
    pub fn seed_guest(&self, project: &ProjectId, name: &str, scope: Scope, hash: [u8; 32]) -> GuestId {
        let mut m = self.write();
        let n = next(&mut m.last_guest).expect("guest ids");
        let id = GuestId(format!("g{n}"));
        m.guests.insert(
            id.clone(),
            GuestRecord {
                id: id.clone(),
                project: project.clone(),
                name: name.into(),
                scope,
                since: Time(0),
                by: None,
            },
        );
        m.guest_hashes.insert(hash, id.clone());
        id
    }
}

fn next_color(projects: &[ProjectRecord]) -> ProjectColor {
    let used: Vec<_> = projects.iter().map(|p| p.color).collect();
    ProjectColor::ALL
        .into_iter()
        .find(|c| !used.contains(c))
        .unwrap_or(ProjectColor::ALL[projects.len() % ProjectColor::ALL.len()])
}

impl crate::plugins::ports::PluginRecords for MemModel {
    fn set_plugin(&self, record: Arc<crate::plugins::record::PluginRecord>) {
        self.write().plugins.insert(record.id.clone(), record);
    }

    fn remove_plugin(&self, id: &agentloft_protocol::PluginId) {
        self.write().plugins.remove(id);
    }

    fn plugin(&self, id: &agentloft_protocol::PluginId) -> Option<Arc<crate::plugins::record::PluginRecord>> {
        self.read().plugins.get(id).cloned()
    }

    fn plugins(&self) -> Vec<Arc<crate::plugins::record::PluginRecord>> {
        self.read().plugins.values().cloned().collect()
    }
}

impl Model for MemModel {
    fn grant(&self, who: &Identity) -> Option<Grant> {
        let m = self.read();
        match who {
            Identity::Owner { device } => m.devices.get(device).map(|d| Grant::Owner { trusted: d.trusted }),
            Identity::LocalShell => Some(Grant::LocalShell),
            Identity::Guest { id } => {
                m.guests.get(id).filter(|g| m.project(&g.project).is_some()).map(|g| Grant::Guest {
                    project: g.project.clone(),
                    scope: g.scope.clone(),
                    plugins: crate::plugins::record::guest_plugins(m.plugins.values().map(|r| &**r), &g.project),
                    // The test model keeps no placements.
                    views: Default::default(),
                })
            }
            Identity::Agent { terminal } => m
                .terminal(*terminal)
                .filter(|t| m.project(&t.project).is_some())
                .map(|t| Grant::agent(*terminal, t.project.clone(), t.agent.is_some(), &t.opened_by)),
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
                })
            }
            Target::Layout { project, items } => {
                let p = m.project(project)?;
                let here = |item: &LayoutItem| match item {
                    LayoutItem::Terminal { terminal } => m.terminal(*terminal).is_some_and(|t| &t.project == project),
                    LayoutItem::Node { node } => {
                        m.layouts.get(project).is_some_and(|k| layouts::has_node(&k.layout, node))
                    }
                    LayoutItem::View { .. } | LayoutItem::Page { .. } | LayoutItem::Room { .. } => false,
                };
                items.iter().all(here).then(|| Resolved::Project(p.id.clone()))
            }
            Target::Plugin(id) => m.plugins.contains_key(id).then(|| Resolved::Plugin(id.clone())),
            Target::View(_) | Target::Page(_) | Target::Room(_) => None,
        }
    }

    fn snapshot(&self, status: &dyn LiveStatus, seq: &mut dyn FnMut() -> u32) -> StateSnapshot {
        let _emit = self.emitting();
        let (projects, records, titles, settings, access, recent, layouts) = {
            let m = self.read();
            let projects: Vec<_> = m.projects.iter().filter(|p| !m.retired.contains(&p.id)).map(|p| p.info()).collect();
            let records: Vec<_> =
                projects.iter().flat_map(|p: &agentloft_protocol::ProjectInfo| m.tabs_of(&p.id)).collect();
            let layouts: Vec<_> = projects.iter().map(|p: &agentloft_protocol::ProjectInfo| m.layout(&p.id)).collect();
            (projects, records, m.program_titles.clone(), m.settings(), m.access(), m.recent.clone(), layouts)
        };
        let seq = seq();
        let tabs = records.iter().map(|r| tab_info(r, titles.get(&r.id), status.status(r.id))).collect();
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
            pages: Vec::new(),
            rooms: Vec::new(),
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
}

impl Records for MemModel {
    fn create_terminal(&self, new: NewTerminal) -> Result<Created, LayoutError> {
        let frame = new.frame();
        let NewTerminal { project, launch, title, by, at, entry, agent, cwd, .. } = new;
        let project = &project;
        if let Launch::Command { argv } = &launch
            && argv.first().is_none_or(|p| p.is_empty())
        {
            return Err(DomainError::Invalid("a command needs a program".into()).into());
        }
        if let Launch::Agent { .. } = &launch {
            return Err(DomainError::Invalid("an agent's launch is resolved to its command first".into()).into());
        }
        let title = match title {
            Some(t) if !t.trim().is_empty() => Some(name_ok(&t)?),
            _ => None,
        };
        let _emit = self.emitting();
        let mut m = self.write();
        if m.project(project).is_none() {
            return Err(DomainError::NotFound.into());
        }
        let before = m.layouts.get(project).map(|k| k.layout.clone()).unwrap_or_default();
        if let Some(running) = entry.as_ref().and_then(|e| crate::layout::running_entry(&before, e)) {
            return Ok(Created::Running(running));
        }
        let mut last = m.last_terminal;
        let id = TerminalId(next(&mut last)?);
        let layout = layouts::place(&before, &at, id, entry).map_err(LayoutError::Refused)?;
        m.last_terminal = last;
        m.layouts.entry(project.clone()).or_default().layout = layout;
        let record = TerminalRecord { id, project: project.clone(), launch, title, opened_by: by, agent, frame, cwd };
        // After the project's last tab and before the next project's first, as the store reads them back.
        let rank = |p: &ProjectId| m.projects.iter().position(|q| &q.id == p);
        let mine = rank(project);
        let at = m.terminals.iter().position(|t| rank(&t.project) > mine).unwrap_or(m.terminals.len());
        m.terminals.insert(at, record.clone());
        m.bump(project);
        Ok(Created::New(record))
    }

    fn set_frame(&self, id: TerminalId, change: FrameChange) -> Result<(), DomainError> {
        let _emit = self.emitting();
        {
            let mut m = self.write();
            let record = m.terminals.iter_mut().find(|t| t.id == id).ok_or(DomainError::NotFound)?;
            let mut frame = record.frame.clone().unwrap_or(agentloft_protocol::Frame {
                title: None,
                buttons: Vec::new(),
                by: change.by.clone(),
            });
            if let Some(title) = change.title {
                frame.title = Some(title).filter(|t| !t.trim().is_empty());
            }
            if let Some(buttons) = change.buttons {
                frame.buttons = buttons;
            }
            frame.by = change.by;
            record.frame = Some(frame);
        }
        self.send_tab(id);
        Ok(())
    }

    fn clear_buttons(&self, ids: &[TerminalId]) {
        let _emit = self.emitting();
        let cleared: Vec<TerminalId> = {
            let mut m = self.write();
            m.terminals
                .iter_mut()
                .filter(|t| ids.contains(&t.id))
                .filter_map(|t| {
                    let frame = t.frame.as_mut().filter(|f| !f.buttons.is_empty())?;
                    frame.buttons.clear();
                    Some(t.id)
                })
                .collect()
        };
        for id in cleared {
            self.send_tab(id);
        }
    }

    fn opened(&self, id: TerminalId) {
        let _emit = self.emitting();
        let project = self.read().terminal(id).map(|t| t.project.clone());
        if let Some(project) = project {
            self.send_layout(&project);
            self.send_tab(id);
        }
    }

    fn update_terminal(&self, id: TerminalId, change: TerminalChange) -> Result<TerminalRecord, DomainError> {
        let title = match change.title {
            Some(t) if t.trim().is_empty() => Some(None),
            Some(t) => Some(Some(name_ok(&t)?)),
            None => None,
        };
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            let record = m.terminals.iter_mut().find(|t| t.id == id).ok_or(DomainError::NotFound)?;
            if let Some(title) = title {
                record.title = title;
            }
            record.clone()
        };
        self.send_tab(id);
        Ok(record)
    }

    fn remove_terminal(&self, id: TerminalId) -> Result<(), DomainError> {
        self.delete_terminal(id)?;
        self.forget_terminal(id);
        Ok(())
    }

    fn delete_terminal(&self, id: TerminalId) -> Result<(), DomainError> {
        self.read().terminal(id).map(drop).ok_or(DomainError::NotFound)
    }

    fn forget_terminal(&self, id: TerminalId) {
        let _emit = self.emitting();
        let (project, scopes_changed) = {
            let mut m = self.write();
            let Some(at) = m.terminals.iter().position(|t| t.id == id) else { return };
            m.program_titles.remove(&id);
            let mut scopes_changed = false;
            for g in m.guests.values_mut() {
                if let Scope::Only(ids) = &mut g.scope {
                    scopes_changed |= ids.remove(&id);
                }
            }
            for (i, _) in m.invites.values_mut() {
                if let Scope::Only(ids) = &mut i.scope {
                    scopes_changed |= ids.remove(&id);
                }
            }
            let project = m.terminals.remove(at).project;
            if let Some(kept) = m.layouts.get_mut(&project) {
                kept.layout = crate::layout::remove(&kept.layout, id);
                kept.repaired.retain(|t| *t != id);
            }
            m.bump(&project);
            (project, scopes_changed)
        };
        self.send_layout(&project);
        if scopes_changed {
            self.send_access();
        }
    }

    fn changed(&self, id: TerminalId) {
        let _emit = self.emitting();
        self.send_tab(id);
    }

    fn set_program_title(&self, id: TerminalId, title: String) {
        let _emit = self.emitting();
        {
            let mut m = self.write();
            if m.terminal(id).is_none() {
                return;
            }
            m.program_titles.insert(id, title);
        }
        self.send_tab(id);
    }

    fn clear_program_title(&self, id: TerminalId) {
        self.write().program_titles.remove(&id);
    }
}

impl Projects for MemModel {
    fn add(&self, folder: PathBuf) -> Result<ProjectRecord, DomainError> {
        if !folder.is_absolute() {
            return Err(DomainError::Invalid("the folder is not an absolute path".into()));
        }
        let folder = std::fs::canonicalize(&folder)
            .map_err(|e| DomainError::Invalid(format!("cannot open {}: {e}", folder.display())))?;
        if !folder.is_dir() {
            return Err(DomainError::Invalid(format!("{} is not a folder", folder.display())));
        }
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            if m.projects.iter().any(|p| p.folder == folder && m.retired.contains(&p.id)) {
                return Err(DomainError::Invalid("this folder's project is being removed; try again".into()));
            }
            let shown = folder.to_string_lossy().into_owned();
            m.recent.retain(|f| f != &shown);
            m.recent.insert(0, shown);
            m.recent.truncate(RECENT);
            if let Some(p) = m.projects.iter_mut().find(|p| p.folder == folder) {
                p.open = true;
                p.clone()
            } else {
                let n = next(&mut m.last_project)?;
                let name = folder.file_name().map_or("/".into(), |n| n.to_string_lossy().into_owned());
                let color = next_color(&m.projects);
                let record = ProjectRecord {
                    id: ProjectId(format!("p{n}")),
                    name,
                    folder,
                    color,
                    open: true,
                    ask_before_close: None,
                };
                m.projects.push(record.clone());
                record
            }
        };
        self.send::<ProjectChanged>(&record.info());
        self.project_seq.send_modify(|n| *n += 1);
        Ok(record)
    }

    fn update(&self, id: &ProjectId, change: ProjectChange) -> Result<ProjectRecord, DomainError> {
        let name = change.name.as_deref().map(name_ok).transpose()?;
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            if m.project(id).is_none() {
                return Err(DomainError::NotFound);
            }
            let p = m.projects.iter_mut().find(|p| &p.id == id).ok_or(DomainError::NotFound)?;
            if let Some(name) = name {
                p.name = name;
            }
            if let Some(color) = change.color {
                p.color = color;
            }
            if let Some(open) = change.open {
                p.open = open;
            }
            if let Some(ask) = change.ask_before_close {
                p.ask_before_close = ask.own();
            }
            p.clone()
        };
        self.send::<ProjectChanged>(&record.info());
        self.project_seq.send_modify(|n| *n += 1);
        Ok(record)
    }

    fn retire(&self, id: &ProjectId) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let mut m = self.write();
        if m.project(id).is_none() {
            return Err(DomainError::NotFound);
        }
        m.retired.insert(id.clone());
        Ok(())
    }

    fn remove(&self, id: &ProjectId) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let menu_changed = {
            let mut m = self.write();
            let at = m.projects.iter().position(|p| &p.id == id).ok_or(DomainError::NotFound)?;
            m.projects.remove(at);
            m.retired.remove(id);
            let gone: Vec<_> = m.terminals.iter().filter(|t| &t.project == id).map(|t| t.id).collect();
            m.terminals.retain(|t| &t.project != id);
            m.layouts.remove(id);
            for t in gone {
                m.program_titles.remove(&t);
            }
            // Its guests and invites go with it.
            let guests: Vec<_> = m.guests.values().filter(|g| &g.project == id).map(|g| g.id.clone()).collect();
            for g in guests {
                m.guests.remove(&g);
                m.guest_hashes.retain(|_, x| x != &g);
                m.online.remove(&Identity::Guest { id: g });
            }
            m.invites.retain(|_, (i, _)| &i.project != id);
            let mut settings = m.settings();
            let before = settings.new_tab_menu.len();
            settings.new_tab_menu.retain(|e| e.scope != MenuScope::Project(id.clone()));
            let menu_changed = settings.new_tab_menu.len() != before;
            if settings.new_tab_default != SHELL
                && !settings.new_tab_menu.iter().any(|e| e.id == settings.new_tab_default)
            {
                settings.new_tab_default = SHELL.into();
            }
            m.settings = Some(settings);
            menu_changed
        };
        self.send::<ProjectRemoved>(&ProjectRemovedData { project: id.clone() });
        self.project_seq.send_modify(|n| *n += 1);
        self.send_access();
        if menu_changed {
            let settings = self.read().settings();
            self.send::<SettingsChanged>(&settings);
        }
        Ok(())
    }
}

impl Layouts for MemModel {
    fn change(&self, project: &ProjectId, change: LayoutChange) -> Result<u32, LayoutError> {
        let _emit = self.emitting();
        let (rev, before) = {
            let m = self.read();
            m.project(project).ok_or(DomainError::NotFound)?;
            let kept = m.layouts.get(project).cloned().unwrap_or_default();
            (kept.rev, kept.layout)
        };
        // The test model keeps no placements: a view has no hosts.
        let after = layouts::apply(&before, &change, &|_| None).map_err(LayoutError::Refused)?;
        if after == before {
            return Ok(rev);
        }
        let rev = {
            let mut m = self.write();
            m.layouts.entry(project.clone()).or_default().layout = after.clone();
            m.bump(project)
        };
        if let Some(w) = self.wired.get() {
            for id in layouts::left_main(&before, &after) {
                w.live.cut_guests(id);
            }
        }
        self.send_layout(project);
        Ok(rev)
    }

    fn layout(&self, project: &ProjectId) -> Option<(u32, Layout)> {
        let m = self.read();
        m.project(project)?;
        let l = m.layout(project);
        Some((l.rev, l.layout))
    }
}

impl SettingsStore for MemModel {
    fn set(&self, change: SettingChange) -> Result<Settings, DomainError> {
        let invalid = |why: String| Err(DomainError::Invalid(why));
        let _emit = self.emitting();
        let settings = {
            let mut m = self.write();
            let mut s = m.settings();
            match change {
                SettingChange::Theme(v) => s.theme = v,
                SettingChange::Scheme(v) => s.scheme = v,
                SettingChange::TermFont(v) => s.term_font = name_ok(&v)?,
                SettingChange::TermSize(v) if TERM_SIZES.contains(&v) => s.term_size = v,
                SettingChange::TermSize(_) => {
                    return invalid(format!("termSize is {} to {}", TERM_SIZES.start(), TERM_SIZES.end()));
                }
                SettingChange::CursorBlink(v) => s.cursor_blink = v,
                SettingChange::NewTabMenu(entries) => {
                    crate::domain::settings::menu_ok(&entries, &|p| m.project(p).is_some())?;
                    s.new_tab_menu = entries
                        .into_iter()
                        .map(|e| MenuEntry { label: crate::label::clean(&e.label).trim().to_string(), ..e })
                        .collect();
                }
                SettingChange::NewTabDefault(id) => {
                    if id != SHELL && !s.new_tab_menu.iter().any(|e| e.id == id) {
                        return invalid(format!("no menu entry {id}"));
                    }
                    s.new_tab_default = id;
                }
                SettingChange::SwitchToOpened(v) => s.switch_to_opened = v,
                SettingChange::CloseOnExit(v) => s.close_on_exit = v,
                SettingChange::AskBeforeClose(v) => s.ask_before_close = v,
                SettingChange::CloseButton(v) => s.close_button = v,
                SettingChange::BrowserPlace(v) => s.browser_place = v,
                SettingChange::BrowserHome(v) => s.browser_home = v,
                SettingChange::RoomMemberPlace(v) => s.room_member_place = v,
                SettingChange::RoomPauseAfter(v) => s.room_pause_after = v,
                SettingChange::OverlaySize(v) if [100, 90, 80, 70, 60].contains(&v) => s.overlay_size = v,
                SettingChange::OverlaySize(_) => return invalid("overlaySize is 100, 90, 80, 70 or 60".into()),
                SettingChange::KeyPreset(v) => s.key_preset = v,
                SettingChange::WhenAppQuits(v) => s.when_app_quits = v,
                SettingChange::PluginIndex(v) => {
                    crate::domain::settings::plugin_index_ok(&v)?;
                    s.plugin_index = v;
                }
                SettingChange::PluginKeys(v) => {
                    crate::domain::settings::plugin_keys_ok(&v)?;
                    s.plugin_keys = v;
                }
                SettingChange::NewTabDismissed(v) => s.new_tab_dismissed = v,
            }
            // The default names the shell or an entry in the menu; if its entry went, the shell.
            if s.new_tab_default != SHELL && !s.new_tab_menu.iter().any(|e| e.id == s.new_tab_default) {
                s.new_tab_default = SHELL.into();
            }
            m.settings = Some(s.clone());
            s
        };
        self.send::<SettingsChanged>(&settings);
        Ok(settings)
    }
}

impl AccessStore for MemModel {
    fn device_by_hash(&self, hash: &[u8; 32]) -> Option<DeviceRecord> {
        let m = self.read();
        m.device_hashes.get(hash).and_then(|id| m.devices.get(id)).cloned()
    }

    fn guest_by_hash(&self, hash: &[u8; 32]) -> Option<GuestRecord> {
        let m = self.read();
        m.guest_hashes.get(hash).and_then(|id| m.guests.get(id)).cloned()
    }

    fn add_device(&self, name: &str, hash: [u8; 32], trusted: bool) -> Result<DeviceRecord, DomainError> {
        let name = name_ok(name)?;
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            let n = next(&mut m.last_device)?;
            let record =
                DeviceRecord { id: DeviceId(format!("d{n}")), name, trusted, created: Time(0), last_seen: None };
            m.devices.insert(record.id.clone(), record.clone());
            m.device_hashes.insert(hash, record.id.clone());
            record
        };
        self.send_access();
        Ok(record)
    }

    fn create_invite(&self, invite: NewInvite) -> Result<InviteRecord, DomainError> {
        let name = name_ok(&invite.name)?;
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            if m.project(&invite.project).is_none() {
                return Err(DomainError::NotFound);
            }
            // Checked under the write lock its removal takes: an invite never outlives the device that made it.
            if let Identity::Owner { device } = &invite.by
                && !m.devices.contains_key(device)
            {
                return Err(DomainError::Invalid("the device making this invite was removed".into()));
            }
            if let Scope::Only(ids) = &invite.scope
                && ids.iter().any(|id| m.terminal(*id).is_none_or(|t| t.project != invite.project))
            {
                return Err(DomainError::Invalid("a tab is not in the project".into()));
            }
            let n = next(&mut m.last_invite)?;
            let record = InviteRecord {
                id: InviteId(format!("i{n}")),
                project: invite.project,
                name,
                scope: invite.scope,
                expires: invite.expires,
                by: Some(invite.by),
            };
            m.invites.insert(record.id.clone(), (record.clone(), invite.hash));
            record
        };
        self.send_access();
        Ok(record)
    }

    fn invite_open(&self, hash: &[u8; 32], now: Time) -> bool {
        self.read().invites.values().any(|(i, h)| h == hash && i.expires > now)
    }

    fn redeem_invite(&self, hash: &[u8; 32], now: Time, guest_hash: [u8; 32]) -> Result<GuestRecord, Redeem> {
        let _emit = self.emitting();
        let guest = {
            let mut m = self.write();
            if m.guest_hashes.contains_key(&guest_hash) {
                return Err(Redeem::Unknown);
            }
            let id = m.invites.iter().find(|(_, (_, h))| h == hash).map(|(id, _)| id.clone()).ok_or(Redeem::Unknown)?;
            // Expired, or its project being removed: refused, and the invite stays (to be revoked or to expire).
            let (invite, _) = m.invites.get(&id).ok_or(Redeem::Unknown)?;
            if invite.expires <= now || m.project(&invite.project).is_none() {
                return Err(Redeem::Unknown);
            }
            let (invite, _) = m.invites.remove(&id).ok_or(Redeem::Unknown)?;
            let n = next(&mut m.last_guest).map_err(|_| Redeem::Unknown)?;
            let guest = GuestRecord {
                id: GuestId(format!("g{n}")),
                project: invite.project,
                name: invite.name,
                scope: invite.scope,
                since: now,
                by: invite.by,
            };
            m.guests.insert(guest.id.clone(), guest.clone());
            m.guest_hashes.insert(guest_hash, guest.id.clone());
            guest
        };
        self.send_access();
        Ok(guest)
    }

    fn end(&self, what: &Ending, close_first: &mut dyn FnMut(&[Identity])) -> Result<Ended, DomainError> {
        let _emit = self.emitting();
        let ended = {
            let mut m = self.write();
            let ids: Vec<Identity> = match what {
                Ending::Guest(id) => {
                    m.guests.get(id).ok_or(DomainError::NotFound)?;
                    vec![Identity::Guest { id: id.clone() }]
                }
                Ending::Device(id) => {
                    m.devices.get(id).ok_or(DomainError::NotFound)?;
                    if id == &DeviceId::local() {
                        return Err(DomainError::Invalid("this Mac cannot be removed".into()));
                    }
                    let device = Identity::Owner { device: id.clone() };
                    let mut ids = vec![device.clone()];
                    if GUESTS_END_WITH_THEIR_DEVICE {
                        let made = m.guests.values().filter(|g| g.by.as_ref() == Some(&device));
                        ids.extend(made.map(|g| Identity::Guest { id: g.id.clone() }));
                    }
                    ids
                }
                Ending::Invite(id) => {
                    m.invites.get(id).ok_or(DomainError::NotFound)?;
                    Vec::new()
                }
                Ending::ProjectGuests(p) => m
                    .guests
                    .values()
                    .filter(|g| &g.project == p)
                    .map(|g| Identity::Guest { id: g.id.clone() })
                    .collect(),
            };
            close_first(&ids);
            let mut revoked = Vec::new();
            match what {
                Ending::Invite(id) => {
                    m.invites.remove(id);
                }
                Ending::ProjectGuests(p) => m.invites.retain(|_, (i, _)| &i.project != p),
                // A removed device's pending invites are revoked with it.
                Ending::Device(id) => {
                    let device = Some(Identity::Owner { device: id.clone() });
                    revoked = m.invites.values().filter(|(i, _)| i.by == device).map(|(i, _)| i.id.clone()).collect();
                    m.invites.retain(|_, (i, _)| i.by != device);
                }
                Ending::Guest(_) => {}
            }
            for who in &ids {
                match who {
                    Identity::Guest { id } => {
                        m.guests.remove(id);
                        m.guest_hashes.retain(|_, g| g != id);
                    }
                    Identity::Owner { device } => {
                        m.devices.remove(device);
                        m.device_hashes.retain(|_, d| d != device);
                    }
                    Identity::LocalShell
                    | Identity::Agent { .. }
                    | Identity::Plugin { .. }
                    | Identity::PluginChild { .. } => {}
                }
                m.online.remove(who);
            }
            Ended { identities: ids, invites: revoked }
        };
        self.send_access();
        Ok(ended)
    }

    fn presence(&self, who: &Identity, online: bool, now: Time) {
        let _emit = self.emitting();
        let flipped = {
            let mut m = self.write();
            // Only devices and guests have a presence; anyone else, or an unknown record, is ignored.
            let known = match who {
                Identity::Owner { device } => m.devices.contains_key(device),
                Identity::Guest { id } => m.guests.contains_key(id),
                Identity::LocalShell
                | Identity::Agent { .. }
                | Identity::Plugin { .. }
                | Identity::PluginChild { .. } => false,
            };
            if !known {
                return;
            }
            if let Identity::Owner { device } = who
                && let Some(d) = m.devices.get_mut(device)
                && d.last_seen.is_none_or(|t| now.0 - t.0 >= LAST_SEEN_EVERY_MS)
            {
                d.last_seen = Some(now);
            }
            if online { m.online.insert(who.clone()) } else { m.online.remove(who) }
        };
        if flipped {
            self.send_access();
        }
    }
}

// ---- other fakes ----------------------------------------------------------------------------------------------

/// Connections registered by hand, for tests: every event offered goes to the outboxes, and is recorded by topic.
#[derive(Default)]
pub struct RecordingFanout {
    outboxes: Mutex<Vec<(Identity, Outbox)>>,
    /// Connections added with their ids, for `to`.
    connections: Mutex<Vec<(crate::router::ConnectionId, Identity, Outbox)>>,
}

impl RecordingFanout {
    pub fn add(&self, who: Identity, outbox: Outbox) {
        self.outboxes.lock().expect("fanout lock").push((who, outbox));
    }

    /// [`RecordingFanout::add`], reachable by its id too.
    pub fn add_connection(&self, id: crate::router::ConnectionId, who: Identity, outbox: Outbox) {
        self.connections.lock().expect("fanout lock").push((id, who.clone(), outbox.clone()));
        self.add(who, outbox);
    }

    pub fn clear(&self) {
        self.outboxes.lock().expect("fanout lock").clear();
    }

    fn list(&self) -> Vec<(Identity, Outbox)> {
        self.outboxes.lock().expect("fanout lock").clone()
    }
}

impl Fanout for RecordingFanout {
    fn each(&self, f: &mut dyn FnMut(&Outbox)) {
        for (_, o) in self.list() {
            f(&o);
        }
    }

    fn of(&self, who: &Identity, f: &mut dyn FnMut(&Outbox)) {
        for (w, o) in self.list() {
            if &w == who {
                f(&o);
            }
        }
    }

    fn to(&self, connection: crate::router::ConnectionId, f: &mut dyn FnMut(&Identity, &Outbox)) -> bool {
        let one = self.connections.lock().expect("fanout lock").iter().find(|(id, _, _)| *id == connection).cloned();
        one.map(|(_, who, outbox)| f(&who, &outbox)).is_some()
    }
}

/// The ports not built yet: revoking answers `failed`, closing a project's terminals does nothing, agent tokens are
/// empty.
pub struct NotBuilt;

impl crate::ports::Rooms for NotBuilt {}

impl crate::ports::Pages for NotBuilt {
    fn open_page(&self, _: crate::ports::NewPage) -> Result<agentloft_protocol::PageInfo, LayoutError> {
        Err(DomainError::NotFound.into())
    }
    fn place_page(
        &self,
        _: agentloft_protocol::PageId,
        _: agentloft_protocol::PagePlace,
        _: agentloft_protocol::Opener,
    ) -> Result<(), LayoutError> {
        Err(DomainError::NotFound.into())
    }
    fn change_page(
        &self,
        _: agentloft_protocol::PageId,
        _: crate::ports::PageChange,
    ) -> Result<agentloft_protocol::PageInfo, DomainError> {
        Err(DomainError::NotFound)
    }
    fn close_page(&self, _: agentloft_protocol::PageId) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    fn page(&self, _: agentloft_protocol::PageId) -> Option<agentloft_protocol::PageInfo> {
        None
    }
    fn pages_of(&self, _: &ProjectId) -> Vec<agentloft_protocol::PageInfo> {
        Vec::new()
    }
    fn allow_folder(&self, _: &ProjectId, _: &std::path::Path) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    fn forget_folder(&self, _: &ProjectId, _: &std::path::Path) -> Result<(), DomainError> {
        Err(DomainError::NotFound)
    }
    fn folders_of(&self, _: &ProjectId) -> Vec<PathBuf> {
        Vec::new()
    }
    fn showing(&self, _: &std::path::Path) -> Vec<ProjectId> {
        Vec::new()
    }
    fn new_page_settings(&self) -> (agentloft_protocol::PagePlace, String) {
        (agentloft_protocol::PagePlace::Panel, String::new())
    }
    fn page_port(&self, _: &std::path::Path) -> Option<u16> {
        None
    }
    fn keep_page_port(&self, _: &std::path::Path, _: u16) {}
}

impl Revoke for NotBuilt {
    fn end(&self, _: Ending) -> Result<Ended, DomainError> {
        Err(DomainError::Store("not built yet".into()))
    }
}

impl Terminals for NotBuilt {
    fn close_project(&self, _: &ProjectId) {}
}

impl AgentTokens for NotBuilt {
    fn mint(&self, _: TerminalId, _: u32) -> Result<String, String> {
        Ok(String::new())
    }

    fn forget(&self, _: TerminalId, _: u32) {}
}

/// A fixed time, for tests.
pub struct FixedClock(pub Mutex<Time>);

impl Clock for FixedClock {
    fn now(&self) -> Time {
        *self.0.lock().expect("clock lock")
    }
}

/// The behaviour every model must have. `$make` is an expression that builds a fresh model of a type implementing
/// [`Model`], [`Records`], [`Projects`], [`SettingsStore`] and [`AccessStore`] and with a `wire(fanout, live)` like
/// [`MemModel::wire`], with nothing in it but the `local` device; it may be evaluated several times. Expands to a
/// test module named `$name`.
#[macro_export]
macro_rules! contract {
    ($name:ident, $make:expr) => {
        #[cfg(test)]
        mod $name {
            #[allow(unused_imports)]
            use super::*;
            use agentloft_protocol::{DeviceId, ProjectId, Target, TerminalId};
            use std::collections::BTreeSet;
            use std::sync::Arc;
            use $crate::access::{Grant, Identity, Resolved, Scope};
            use $crate::ports::fake::RecordingFanout;
            use $crate::ports::{
                AccessStore, CreateTab, DomainError, Ending, Launch, LiveStatus, Model, NewInvite, Projects, Records,
                Redeem, SettingsStore, TabState, Time,
            };

            struct Running;
            impl LiveStatus for Running {
                fn status(&self, _: TerminalId) -> (u32, TabState) {
                    (1, TabState::Running)
                }

                fn cut_guests(&self, _: TerminalId) {}
            }

            /// A real folder under `root`: a store that canonicalizes finds it.
            fn folder(root: &tempfile::TempDir, name: &str) -> std::path::PathBuf {
                let path = root.path().join(name);
                std::fs::create_dir_all(&path).unwrap();
                path
            }

            #[test]
            fn the_local_device_exists_and_is_trusted() {
                let m = $make;
                let local = Identity::Owner { device: DeviceId::local() };
                assert_eq!(m.grant(&local), Some(Grant::Owner { trusted: true }));
                assert_eq!(m.grant(&Identity::Owner { device: DeviceId("d-unknown".into()) }), None);
                let mut closed = 0;
                let err = m.end(&Ending::Device(DeviceId::local()), &mut |_| closed += 1);
                assert!(err.is_err(), "this Mac cannot be removed");
                assert_eq!(closed, 0, "nothing was closed for a refused removal");
                assert_eq!(m.grant(&local), Some(Grant::Owner { trusted: true }));
            }

            #[test]
            fn ids_are_never_reused_and_tabs_keep_one_order() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let by = Identity::LocalShell;
                let one = m.create_tab(&p.id, Launch::Shell, None, &by).unwrap();
                let two = m.create_tab(&p.id, Launch::Shell, None, &by).unwrap();
                m.remove_terminal(one.id).unwrap();
                let three = m.create_tab(&p.id, Launch::Shell, None, &by).unwrap();
                assert!(one.id < two.id && two.id < three.id, "ids count up and a removed one is not reused");
                let order: Vec<_> = m.terminal_records().iter().map(|t| t.id).collect();
                assert_eq!(order, vec![two.id, three.id]);
                let again = m.add(folder(&root, "a")).unwrap();
                assert_eq!(again.id, p.id, "a folder already added is its project");
                let q = m.add(folder(&root, "b")).unwrap();
                assert_ne!(q.id, p.id);
            }

            #[test]
            fn a_cleared_program_title_gives_the_tab_its_own_back() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let make = Launch::Command { argv: vec!["make".into()] };
                let t = m.create_tab(&p.id, make, None, &Identity::LocalShell).unwrap().id;
                m.set_program_title(t, "vim notes.md".into());
                assert_eq!(m.snapshot(&Running, &mut || 0).tabs[0].title, "vim notes.md");
                m.clear_program_title(t);
                assert_eq!(m.snapshot(&Running, &mut || 0).tabs[0].title, "make");
            }

            #[test]
            fn a_deleted_tab_resolves_until_it_is_forgotten() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let t = m.create_tab(&p.id, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
                let opener = Identity::LocalShell;
                let tab = Some(Resolved::Terminal {
                    id: t,
                    project: p.id.clone(),
                    opener,
                    place: $crate::access::Place::Main,
                });
                m.delete_terminal(t).unwrap();
                assert_eq!(m.resolve(&Target::Terminal(t)), tab, "its viewers can still be told its exit");
                m.forget_terminal(t);
                assert_eq!(m.resolve(&Target::Terminal(t)), None);
                assert!(m.terminal_records().is_empty());
                m.forget_terminal(t); // an unknown id is ignored
                assert_eq!(m.delete_terminal(t), Err(DomainError::NotFound));
            }

            #[test]
            fn an_unknown_target_does_not_resolve() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                assert_eq!(m.resolve(&Target::Project(ProjectId("nope".into()))), None);
                assert_eq!(m.resolve(&Target::Terminal(TerminalId(999))), None);
                assert_eq!(m.resolve(&Target::None), Some(Resolved::None));
                let p = m.add(folder(&root, "a")).unwrap();
                let t = m.create_tab(&p.id, Launch::Shell, None, &Identity::LocalShell).unwrap();
                assert_eq!(
                    m.resolve(&Target::Terminal(t.id)),
                    Some(Resolved::Terminal {
                        id: t.id,
                        project: p.id.clone(),
                        opener: Identity::LocalShell,
                        place: $crate::access::Place::Main
                    })
                );
                m.retire(&p.id).unwrap();
                assert_eq!(m.resolve(&Target::Project(p.id.clone())), None, "a retired project resolves to nothing");
                assert_eq!(m.resolve(&Target::Terminal(t.id)), None);
                assert!(m.create_tab(&p.id, Launch::Shell, None, &Identity::LocalShell).is_err());
            }

            #[test]
            fn ended_means_no_grant() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let invite = NewInvite {
                    project: p.id.clone(),
                    name: "Ann".into(),
                    scope: Scope::All,
                    hash: [1; 32],
                    expires: Time(10_000),
                    by: Identity::LocalShell,
                };
                m.create_invite(invite).unwrap();
                assert_eq!(m.redeem_invite(&[1; 32], Time(20_000), [2; 32]).unwrap_err(), Redeem::Unknown, "expired");
                let invite = NewInvite {
                    project: p.id.clone(),
                    name: "Ann".into(),
                    scope: Scope::Only(BTreeSet::new()),
                    hash: [3; 32],
                    expires: Time(10_000),
                    by: Identity::LocalShell,
                };
                m.create_invite(invite).unwrap();
                let g = m.redeem_invite(&[3; 32], Time(5_000), [4; 32]).unwrap();
                assert_eq!(m.redeem_invite(&[3; 32], Time(5_000), [5; 32]).unwrap_err(), Redeem::Unknown, "used");
                let who = Identity::Guest { id: g.id.clone() };
                assert!(matches!(m.grant(&who), Some(Grant::Guest { .. })));
                assert_eq!(m.guest_by_hash(&[4; 32]).map(|r| r.id), Some(g.id.clone()));
                let mut seen = Vec::new();
                let ended =
                    m.end(&Ending::Guest(g.id.clone()), &mut |ids| seen.extend_from_slice(ids)).unwrap().identities;
                assert_eq!((ended, seen), (vec![who.clone()], vec![who.clone()]));
                assert_eq!(m.grant(&who), None);
                assert_eq!(m.guest_by_hash(&[4; 32]), None);
                let d = m.add_device("Phone", [6; 32], false).unwrap();
                let phone = Identity::Owner { device: d.id.clone() };
                assert_eq!(m.grant(&phone), Some(Grant::Owner { trusted: false }));
                m.end(&Ending::Device(d.id.clone()), &mut |_| {}).unwrap();
                assert_eq!(m.grant(&phone), None);
                assert_eq!(m.device_by_hash(&[6; 32]), None);
            }

            #[test]
            fn a_project_s_guests_end_with_it() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let invite = NewInvite {
                    project: p.id.clone(),
                    name: "Ann".into(),
                    scope: Scope::All,
                    hash: [1; 32],
                    expires: Time(10),
                    by: Identity::LocalShell,
                };
                m.create_invite(invite.clone()).unwrap();
                let g = m.redeem_invite(&[1; 32], Time(1), [2; 32]).unwrap();
                m.create_invite(NewInvite { hash: [3; 32], ..invite }).unwrap();
                let ended = m.end(&Ending::ProjectGuests(p.id.clone()), &mut |_| {}).unwrap().identities;
                assert_eq!(ended, vec![Identity::Guest { id: g.id }]);
                assert_eq!(
                    m.redeem_invite(&[3; 32], Time(1), [4; 32]).unwrap_err(),
                    Redeem::Unknown,
                    "invites revoked"
                );
            }

            /// An event at or below a snapshot's seq is already in the snapshot; one after it is not. Writes and
            /// snapshots run at once; every write's event must land on one side of the seq only.
            #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
            async fn no_event_is_both_in_the_snapshot_and_after_its_seq() {
                let root = Arc::new(tempfile::tempdir().unwrap());
                let m = Arc::new($make);
                let fanout = Arc::new(RecordingFanout::default());
                let (outbox, events) = $crate::ports::fake::recording_outbox(m.clone());
                fanout.add(Identity::LocalShell, outbox.clone());
                m.wire(fanout, Arc::new(Running));
                let writer = {
                    let (m, root) = (m.clone(), root.clone());
                    std::thread::spawn(move || {
                        for i in 0..200 {
                            m.add(folder(&root, &format!("f{i}"))).unwrap();
                        }
                    })
                };
                let syncs = {
                    let m = m.clone();
                    tokio::task::spawn_blocking(move || {
                        let mut snapshots = Vec::new();
                        for _ in 0..200 {
                            snapshots.push(m.snapshot(&Running, &mut || outbox.seq()));
                        }
                        writer.join().unwrap();
                        snapshots
                    })
                };
                let snapshots = tokio::time::timeout(std::time::Duration::from_secs(10), syncs)
                    .await
                    .expect("writes and syncs finish within 10 s")
                    .unwrap();
                let events: Vec<(u32, ProjectId)> = events()
                    .into_iter()
                    .filter(|(_, topic, _)| topic == "project.changed")
                    .map(|(seq, _, data)| (seq, ProjectId(data["id"].as_str().unwrap().to_string())))
                    .collect();
                for s in snapshots {
                    let names: BTreeSet<_> = s.projects.iter().map(|p| p.id.clone()).collect();
                    for (seq, id) in &events {
                        if *seq <= s.seq {
                            assert!(names.contains(id), "event {seq} at or below the snapshot's {} is in it", s.seq);
                        } else {
                            assert!(!names.contains(id), "event {seq} after the snapshot's {} is not in it", s.seq);
                        }
                    }
                }
            }

            fn settings_of(m: &impl Model) -> agentloft_protocol::Settings {
                m.snapshot(&Running, &mut || 0).settings.expect("the owner's snapshot has settings")
            }

            fn entry(id: &str, launch: Launch) -> agentloft_protocol::MenuEntry {
                agentloft_protocol::MenuEntry {
                    id: id.into(),
                    label: id.into(),
                    launch,
                    scope: agentloft_protocol::MenuScope::All,
                    place: agentloft_protocol::EntryPlace::Tab,
                    size: None,
                    shortcut: None,
                }
            }

            #[test]
            fn a_new_install_has_the_default_settings() {
                let s = settings_of(&$make);
                assert_eq!((s.term_font.as_str(), s.term_size, s.cursor_blink), ("JetBrains Mono", 13, false));
                let ids: Vec<_> = s.new_tab_menu.iter().map(|e| e.id.as_str()).collect();
                assert_eq!(ids, ["shell", "claude", "codex", "quick"]);
                assert_eq!(s.new_tab_default, "shell");
                assert!(s.switch_to_opened);
                assert_eq!(
                    s.close_on_exit,
                    agentloft_protocol::CloseOnExit::Success,
                    "a failed program stays to be read"
                );
            }

            #[test]
            fn close_on_exit_takes_each_of_its_choices() {
                use agentloft_protocol::CloseOnExit::{Always, Never, Success};
                let m = $make;
                for choice in [Always, Never, Success] {
                    assert_eq!(
                        m.set(agentloft_protocol::SettingChange::CloseOnExit(choice)).unwrap().close_on_exit,
                        choice
                    );
                    assert_eq!(settings_of(&m).close_on_exit, choice);
                }
            }

            #[test]
            fn the_terminal_font_size_is_8_to_32() {
                use agentloft_protocol::SettingChange::TermSize;
                let m = $make;
                for ok in [8, 32] {
                    assert_eq!(m.set(TermSize(ok)).unwrap().term_size, ok);
                }
                for bad in [7, 33] {
                    assert!(matches!(m.set(TermSize(bad)), Err(DomainError::Invalid(_))), "{bad}");
                }
            }

            #[test]
            fn a_menu_without_the_default_s_entry_falls_back_to_the_shell() {
                use agentloft_protocol::SettingChange::{NewTabDefault, NewTabMenu};
                let m = $make;
                assert_eq!(m.set(NewTabDefault("claude".into())).unwrap().new_tab_default, "claude");
                let menu = vec![
                    entry("shell", Launch::Shell),
                    entry("codex", Launch::Command { argv: vec!["codex".into()] }),
                    $crate::domain::settings::quick_entry(),
                ];
                let s = m.set(NewTabMenu(menu)).expect("dropping the default's entry is accepted");
                assert_eq!(s.new_tab_default, "shell");
            }

            #[test]
            fn the_shell_is_always_a_valid_default() {
                use agentloft_protocol::SettingChange::{NewTabDefault, NewTabMenu};
                let m = $make;
                let menu = vec![
                    entry("claude", Launch::Command { argv: vec!["claude".into()] }),
                    $crate::domain::settings::quick_entry(),
                ];
                assert_eq!(m.set(NewTabMenu(menu)).unwrap().new_tab_default, "shell");
                assert_eq!(
                    m.set(NewTabDefault("shell".into())).unwrap().new_tab_default,
                    "shell",
                    "no shell entry needed"
                );
                assert!(matches!(m.set(NewTabDefault("nope".into())), Err(DomainError::Invalid(_))));
                assert!(m.set(NewTabDefault("claude".into())).is_ok());
            }

            #[test]
            fn only_the_local_device_cannot_be_removed() {
                let m = $make;
                let d = m.add_device("Laptop", [9; 32], true).unwrap();
                let laptop = Identity::Owner { device: d.id.clone() };
                assert_eq!(m.grant(&laptop), Some(Grant::Owner { trusted: true }));
                assert_eq!(m.end(&Ending::Device(d.id.clone()), &mut |_| {}).unwrap().identities, vec![laptop.clone()]);
                assert_eq!(m.grant(&laptop), None, "a trusted device other than this Mac is removed");
                assert!(matches!(m.end(&Ending::Device(DeviceId::local()), &mut |_| {}), Err(DomainError::Invalid(_))));
            }

            #[test]
            fn presence_is_kept_for_devices_and_guests_only() {
                let m = Arc::new($make);
                let fanout = Arc::new(RecordingFanout::default());
                let (outbox, events) = $crate::ports::fake::recording_outbox(m.clone());
                fanout.add(Identity::LocalShell, outbox);
                m.wire(fanout, Arc::new(Running));
                let access_events = || events().into_iter().filter(|(_, t, _)| t == "access.changed").count();
                for who in [
                    Identity::LocalShell,
                    Identity::Agent { terminal: TerminalId(1) },
                    Identity::Guest { id: agentloft_protocol::GuestId("g-unknown".into()) },
                    Identity::Owner { device: DeviceId("d-unknown".into()) },
                ] {
                    m.presence(&who, true, Time(1_000));
                }
                assert_eq!(access_events(), 0, "no presence for anyone without a device or guest record");
                let local = Identity::Owner { device: DeviceId::local() };
                m.presence(&local, true, Time(1_000));
                m.presence(&local, true, Time(2_000));
                assert_eq!(access_events(), 1, "one flip, one event");
                let access = m.snapshot(&Running, &mut || 0).access.unwrap();
                let this_mac = access.devices.iter().find(|d| d.id == DeviceId::local()).unwrap();
                assert!(this_mac.online);
                assert_eq!(
                    this_mac.last_seen.as_deref(),
                    Some(Time(1_000).rfc3339().as_str()),
                    "written at most once a minute"
                );
            }

            /// A model wired to a recording fanout, and a reader of the topics it sent.
            fn recorded<M: Model + 'static>(
                m: Arc<M>,
                wire: impl FnOnce(Arc<RecordingFanout>),
            ) -> impl Fn() -> Vec<String> {
                let fanout = Arc::new(RecordingFanout::default());
                let (outbox, events) = $crate::ports::fake::recording_outbox(m);
                fanout.add(Identity::LocalShell, outbox);
                wire(fanout);
                move || events().into_iter().map(|(_, topic, _)| topic).collect()
            }

            /// An overlay of the entry `e` in project `p`, opened by the shell.
            fn overlay_of(p: &ProjectId, e: &str) -> $crate::ports::NewTerminal {
                $crate::ports::NewTerminal {
                    at: $crate::ports::At::Overlay { size: None, opener: agentloft_protocol::Opener::Shell },
                    entry: Some(agentloft_protocol::EntryId(e.into())),
                    ..$crate::ports::NewTerminal::tab(p, Launch::Shell, None, &Identity::LocalShell)
                }
            }

            fn rev_of(m: &impl $crate::ports::Layouts, p: &ProjectId) -> u32 {
                m.layout(p).expect("a live project").0
            }

            #[test]
            fn an_entry_runs_once() {
                use $crate::ports::Created;
                let root = tempfile::tempdir().unwrap();
                let m = Arc::new($make);
                let p = m.add(folder(&root, "a")).unwrap().id;
                let opened: Vec<Created> = std::thread::scope(|s| {
                    let both = [
                        s.spawn(|| m.create_terminal(overlay_of(&p, "quick"))),
                        s.spawn(|| m.create_terminal(overlay_of(&p, "quick"))),
                    ];
                    both.map(|h| h.join().unwrap().expect("opened")).into_iter().collect()
                });
                let new: Vec<_> = opened
                    .iter()
                    .filter_map(|c| match c {
                        Created::New(r) => Some(r.id),
                        Created::Running(_) => None,
                    })
                    .collect();
                let running: Vec<_> = opened
                    .iter()
                    .filter_map(|c| match c {
                        Created::Running(id) => Some(*id),
                        Created::New(_) => None,
                    })
                    .collect();
                assert_eq!(new.len(), 1, "one program: {opened:?}");
                assert_eq!(running, new, "the other caller is answered the one running");
                assert_eq!(m.terminal_records().len(), 1);
                // A tab is not where an entry lives: each open of it is a new tab.
                let tab = |e: &str| $crate::ports::NewTerminal {
                    entry: Some(agentloft_protocol::EntryId(e.into())),
                    ..$crate::ports::NewTerminal::tab(&p, Launch::Shell, None, &Identity::LocalShell)
                };
                assert!(matches!(m.create_terminal(tab("htop")), Ok(Created::New(_))));
                assert!(matches!(m.create_terminal(tab("htop")), Ok(Created::New(_))));
            }

            #[test]
            fn rev_counts_changes_only() {
                use agentloft_protocol::{LayoutItem, LayoutRefusal, MoveTo};
                use $crate::ports::{LayoutChange, LayoutError, Layouts};
                let root = tempfile::tempdir().unwrap();
                let m = Arc::new($make);
                let p = m.add(folder(&root, "a")).unwrap().id;
                let one = m.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
                let two = m.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
                assert_eq!(rev_of(&*m, &p), 2, "one per new terminal");
                let topics = recorded(m.clone(), |f| m.wire(f, Arc::new(Running)));
                let first = LayoutChange::Move {
                    item: LayoutItem::Terminal { terminal: two },
                    to: MoveTo::Tab { before: Some(LayoutItem::Terminal { terminal: one }) },
                };
                assert_eq!(m.change(&p, first.clone()), Ok(3));
                assert_eq!(m.layout(&p).unwrap().1, $crate::layout::flat(&[two, one]));
                assert_eq!(topics(), vec!["layout.changed"]);
                assert_eq!(m.change(&p, first), Ok(3), "already so: the current rev");
                let gone = LayoutChange::Move {
                    item: LayoutItem::Terminal { terminal: TerminalId(999) },
                    to: MoveTo::Tab { before: None },
                };
                assert_eq!(m.change(&p, gone), Err(LayoutError::Refused(LayoutRefusal::Gone)));
                assert_eq!(rev_of(&*m, &p), 3, "neither a no-op nor a refusal counts");
                assert_eq!(topics(), vec!["layout.changed"], "and neither says anything");
            }

            #[test]
            fn no_place_without_its_terminal() {
                use agentloft_protocol::{LayoutItem, MoveTo, Side};
                use $crate::ports::{LayoutChange, Layouts};
                let root = tempfile::tempdir().unwrap();
                let m = Arc::new($make);
                let p = m.add(folder(&root, "a")).unwrap().id;
                let one = m.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
                let two = m.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
                let three = m.create_tab(&p, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
                let beside = MoveTo::Beside { pane: one.into(), side: Side::Right };
                m.change(&p, LayoutChange::Move { item: LayoutItem::Terminal { terminal: two }, to: beside }).unwrap();
                let fanout = Arc::new(RecordingFanout::default());
                let (outbox, events) = $crate::ports::fake::recording_outbox(m.clone());
                fanout.add(Identity::LocalShell, outbox);
                m.wire(fanout, Arc::new(Running));
                m.remove_terminal(two).unwrap();
                let layout = m.layout(&p).unwrap().1;
                assert_eq!(layout, $crate::layout::flat(&[one, three]), "the split of one is no split");
                let sent: Vec<_> = events().into_iter().filter(|(_, topic, _)| topic == "layout.changed").collect();
                assert_eq!(sent.len(), 1, "one event");
                assert_eq!(sent[0].2["layout"], serde_json::to_value(&layout).unwrap(), "the event has it without");
                assert_eq!(sent[0].2["tabs"].as_array().map(Vec::len), Some(2), "and its tabs");
            }

            fn invite(project: &ProjectId, scope: Scope, hash: u8, expires: i64) -> NewInvite {
                NewInvite {
                    project: project.clone(),
                    name: "Ann".into(),
                    scope,
                    hash: [hash; 32],
                    expires: Time(expires),
                    by: Identity::LocalShell,
                }
            }

            #[test]
            fn an_agent_of_a_retired_project_has_no_grant() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let t = m.create_tab(&p.id, Launch::Shell, None, &Identity::LocalShell).unwrap();
                let agent = Identity::Agent { terminal: t.id };
                assert_eq!(m.grant(&agent), Some(Grant::agent(t.id, p.id.clone(), false, &Identity::LocalShell)));
                m.retire(&p.id).unwrap();
                assert_eq!(m.grant(&agent), None);
            }

            #[test]
            fn removing_a_project_takes_its_menu_entries_guests_and_invites_and_says_so() {
                use agentloft_protocol::SettingChange::{NewTabDefault, NewTabMenu};
                let root = tempfile::tempdir().unwrap();
                let m = Arc::new($make);
                let p = m.add(folder(&root, "a")).unwrap();
                let mut here = entry("here", Launch::Shell);
                here.scope = agentloft_protocol::MenuScope::Project(p.id.clone());
                m.set(NewTabMenu(vec![entry("shell", Launch::Shell), here, $crate::domain::settings::quick_entry()]))
                    .unwrap();
                m.set(NewTabDefault("here".into())).unwrap();
                m.create_invite(invite(&p.id, Scope::All, 1, 10_000)).unwrap();
                m.redeem_invite(&[1; 32], Time(1), [2; 32]).unwrap();
                m.create_invite(invite(&p.id, Scope::All, 3, 10_000)).unwrap();
                let topics = recorded(m.clone(), |f| m.wire(f, Arc::new(Running)));

                m.remove(&p.id).unwrap();
                let s = settings_of(m.as_ref());
                assert_eq!(s.new_tab_menu.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), ["shell", "quick"]);
                assert_eq!(s.new_tab_default, "shell", "the default's entry went with the project");
                let access = m.snapshot(&Running, &mut || 0).access.unwrap();
                assert!(access.guests.is_empty() && access.invites.is_empty(), "{access:?}");
                assert_eq!(m.guest_by_hash(&[2; 32]), None);
                let topics = topics();
                for topic in ["project.removed", "access.changed", "settings.changed"] {
                    assert!(topics.iter().any(|t| t == topic), "{topic} in {topics:?}");
                }
            }

            #[test]
            fn a_failed_redeem_keeps_the_invite() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let i = m.create_invite(invite(&p.id, Scope::All, 1, 10_000)).unwrap();
                assert_eq!(m.redeem_invite(&[1; 32], Time(20_000), [2; 32]).unwrap_err(), Redeem::Unknown, "expired");
                let invites = m.snapshot(&Running, &mut || 0).access.unwrap().invites;
                assert_eq!(invites.iter().map(|i| i.id.clone()).collect::<Vec<_>>(), vec![i.id.clone()]);
                assert_eq!(
                    m.end(&Ending::Invite(i.id), &mut |_| {}).unwrap(),
                    $crate::ports::Ended::default(),
                    "it can still be revoked"
                );
            }

            #[test]
            fn removing_a_tab_takes_it_out_of_every_only_scope_and_says_so() {
                let root = tempfile::tempdir().unwrap();
                let m = Arc::new($make);
                let p = m.add(folder(&root, "a")).unwrap();
                let one = m.create_tab(&p.id, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
                let two = m.create_tab(&p.id, Launch::Shell, None, &Identity::LocalShell).unwrap().id;
                let both = Scope::Only([one, two].into_iter().collect());
                m.create_invite(invite(&p.id, both.clone(), 1, 10_000)).unwrap();
                m.redeem_invite(&[1; 32], Time(1), [2; 32]).unwrap();
                m.create_invite(invite(&p.id, both, 3, 10_000)).unwrap();
                let topics = recorded(m.clone(), |f| m.wire(f, Arc::new(Running)));

                m.remove_terminal(one).unwrap();
                let access = m.snapshot(&Running, &mut || 0).access.unwrap();
                assert_eq!(access.guests[0].tabs, vec![two]);
                assert_eq!(access.invites[0].tabs, vec![two]);
                assert!(topics().iter().any(|t| t == "access.changed"), "{:?}", topics());
                let guest = m.guest_by_hash(&[2; 32]).unwrap();
                assert_eq!(guest.scope, Scope::Only([two].into_iter().collect()));
            }

            #[test]
            fn a_project_s_folder_is_a_real_folder_by_its_canonical_path() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let a = folder(&root, "a");
                let p = m.add(a.join("..").join("a")).unwrap();
                assert_eq!(p.folder, std::fs::canonicalize(&a).unwrap());
                assert_eq!(m.add(a.clone()).unwrap().id, p.id, "the same folder, named another way");
                let file = root.path().join("file");
                std::fs::write(&file, b"").unwrap();
                assert!(matches!(m.add(file), Err(DomainError::Invalid(_))), "a file is not a folder");
                assert!(matches!(m.add(root.path().join("missing")), Err(DomainError::Invalid(_))));
                m.retire(&p.id).unwrap();
                assert!(matches!(m.add(a), Err(DomainError::Invalid(_))), "its project is being removed");
            }

            #[test]
            fn a_new_tab_goes_after_its_project_s_last_tab() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let q = m.add(folder(&root, "b")).unwrap();
                let by = Identity::LocalShell;
                let one = m.create_tab(&p.id, Launch::Shell, None, &by).unwrap().id;
                let two = m.create_tab(&q.id, Launch::Shell, None, &by).unwrap().id;
                let three = m.create_tab(&p.id, Launch::Shell, None, &by).unwrap().id;
                let order: Vec<_> = m.terminal_records().iter().map(|t| t.id).collect();
                assert_eq!(order, vec![one, three, two]);
            }

            /// A removed device's pending invites go with it; the guests who redeemed its invites end with it only
            /// if the owner decided so.
            /// The redeem's read-only look: an open, unexpired invite's hash only; used, revoked, expired or
            /// unknown never.
            #[test]
            fn invite_open_names_only_a_redeemable_invite() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let invite = |hash: u8| NewInvite {
                    project: p.id.clone(),
                    name: "Guest".into(),
                    scope: Scope::All,
                    expires: Time(10_000),
                    hash: [hash; 32],
                    by: Identity::LocalShell,
                };
                m.create_invite(invite(1)).unwrap();
                let revoked = m.create_invite(invite(2)).unwrap();
                assert!(m.invite_open(&[1; 32], Time(5_000)));
                assert!(!m.invite_open(&[1; 32], Time(10_000)), "expired");
                assert!(!m.invite_open(&[9; 32], Time(5_000)), "unknown");
                m.end(&Ending::Invite(revoked.id), &mut |_| {}).unwrap();
                assert!(!m.invite_open(&[2; 32], Time(5_000)), "revoked");
                m.redeem_invite(&[1; 32], Time(5_000), [7; 32]).unwrap();
                assert!(!m.invite_open(&[1; 32], Time(5_000)), "used");
                m.create_invite(invite(3)).unwrap();
                assert!(m.invite_open(&[3; 32], Time(5_000)), "one made after");
            }

            /// An invite made by a device already removed (its call raced the removal) is refused, so no pending
            /// invite is left by a device that is gone.
            #[test]
            fn a_removed_device_cannot_leave_an_invite_behind() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let d = m.add_device("Phone", [9; 32], false).unwrap();
                m.end(&Ending::Device(d.id.clone()), &mut |_| {}).unwrap();
                let invite = NewInvite {
                    project: p.id,
                    name: "Late".into(),
                    scope: Scope::All,
                    expires: Time(10_000),
                    hash: [1; 32],
                    by: Identity::Owner { device: d.id },
                };
                assert!(matches!(m.create_invite(invite), Err(DomainError::Invalid(_))));
                assert!(m.snapshot(&Running, &mut || 0).access.unwrap().invites.is_empty());
            }

            #[test]
            fn removing_a_device_revokes_the_invites_it_left_pending() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let d = m.add_device("Phone", [9; 32], false).unwrap();
                let phone = Identity::Owner { device: d.id.clone() };
                let by =
                    |who: &Identity, hash: u8| NewInvite { by: who.clone(), ..invite(&p.id, Scope::All, hash, 10_000) };
                m.create_invite(by(&phone, 1)).unwrap();
                let g = m.redeem_invite(&[1; 32], Time(1), [2; 32]).unwrap();
                assert_eq!(g.by, Some(phone.clone()), "a guest was made by whoever made its invite");
                let pending = m.create_invite(by(&phone, 3)).unwrap();
                let others = m.create_invite(by(&Identity::LocalShell, 5)).unwrap();

                let ended = m.end(&Ending::Device(d.id.clone()), &mut |_| {}).unwrap();
                assert_eq!(ended.invites, vec![pending.id.clone()], "the revoked invite is named, for the access log");
                let ended = ended.identities;
                let invites: Vec<_> =
                    m.snapshot(&Running, &mut || 0).access.unwrap().invites.into_iter().map(|i| i.id).collect();
                assert_eq!(invites, vec![others.id], "{:?} went with its device", pending.id);
                assert_eq!(m.redeem_invite(&[3; 32], Time(1), [4; 32]).unwrap_err(), Redeem::Unknown);
                let guest = Identity::Guest { id: g.id.clone() };
                assert_eq!(m.grant(&guest).is_none(), $crate::ports::GUESTS_END_WITH_THEIR_DEVICE);
                assert_eq!(ended.contains(&guest), $crate::ports::GUESTS_END_WITH_THEIR_DEVICE);
                assert!(m.redeem_invite(&[5; 32], Time(1), [6; 32]).is_ok(), "another's invite stays");
            }

            #[test]
            fn a_revoked_invite_is_gone_and_cannot_be_redeemed() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                let p = m.add(folder(&root, "a")).unwrap();
                let invite = NewInvite {
                    project: p.id.clone(),
                    name: "Ann".into(),
                    scope: Scope::All,
                    hash: [1; 32],
                    expires: Time(10_000),
                    by: Identity::LocalShell,
                };
                let i = m.create_invite(invite).unwrap();
                assert_eq!(m.snapshot(&Running, &mut || 0).access.unwrap().invites.len(), 1);
                assert_eq!(m.end(&Ending::Invite(i.id.clone()), &mut |_| {}).unwrap(), $crate::ports::Ended::default());
                assert!(m.snapshot(&Running, &mut || 0).access.unwrap().invites.is_empty());
                assert_eq!(m.redeem_invite(&[1; 32], Time(1), [2; 32]).unwrap_err(), Redeem::Unknown);
                assert!(m.end(&Ending::Invite(i.id), &mut |_| {}).is_err(), "revoking twice: not found");
            }
        }
    };
}

#[cfg(test)]
/// An outbox for `lookup` as the local shell, and a reader of the events it queued, as `(seq, topic, data)`.
pub fn recording_outbox(
    lookup: Arc<impl Model + 'static>,
) -> (Outbox, impl Fn() -> Vec<(u32, String, serde_json::Value)>) {
    struct AsLookup<M>(Arc<M>);
    impl<M: Model> crate::access::Resolve for AsLookup<M> {
        fn resolve(&self, target: &Target) -> Option<Resolved> {
            self.0.resolve(target)
        }
    }
    impl<M: Model> crate::access::Lookup for AsLookup<M> {
        fn grant(&self, who: &Identity) -> Option<Grant> {
            self.0.grant(who)
        }
    }
    let limits = crate::outbox::Limits { cap: 64 * 1024 * 1024, ..Default::default() };
    let outbox = Outbox::new(Identity::LocalShell, Arc::new(AsLookup(lookup)), limits);
    let reader = outbox.clone();
    let read = move || {
        reader
            .queued_text()
            .into_iter()
            .filter_map(|t| {
                let v: serde_json::Value = serde_json::from_str(&t).ok()?;
                Some((v["seq"].as_u64()? as u32, v["topic"].as_str()?.to_string(), v["data"].clone()))
            })
            .collect()
    };
    (outbox, read)
}

crate::contract!(tests, super::MemModel::default());
