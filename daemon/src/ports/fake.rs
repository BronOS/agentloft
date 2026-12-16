//! Fakes for the ports: [`MemModel`], the whole domain in memory (also what `--principals` is read into until real
//! sign-in arrives), [`RecordingFanout`], and stubs for the ports not built yet. [`contract!`] holds the behaviour
//! every model must have; it runs here against `MemModel`, and the store runs it against its own.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use agentloft_protocol::{
    AccessChanged, AccessInfo, DeviceId, DeviceInfo, GuestId, GuestInfo, InviteId, InviteInfo, MenuEntry, MenuScope,
    PrincipalKind, ProjectChanged, ProjectColor, ProjectId, ProjectRemoved, ProjectRemovedData, ScopeKind,
    SettingChange, Settings, SettingsChanged, StateSnapshot, TabInfo, TabKind, TabsChanged, TabsChangedData, Target,
    TerminalChanged, TerminalId, Theme,
};

use super::*;
use crate::access::Visible;

/// The longest name (project, guest, tab title, menu label), in characters.
pub const MAX_NAME: usize = 200;
/// The most recent folders kept.
pub const RECENT: usize = 10;

fn name_ok(name: &str) -> Result<String, DomainError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME {
        return Err(DomainError::Invalid(format!("a name is 1 to {MAX_NAME} characters")));
    }
    Ok(name.to_string())
}

pub fn default_settings() -> Settings {
    Settings {
        theme: Theme::Hearth,
        scheme: agentloft_protocol::Scheme::System,
        term_font: "monospace".into(),
        term_size: 13,
        cursor_blink: true,
        new_tab_menu: vec![MenuEntry {
            id: "shell".into(),
            label: "Shell".into(),
            launch: Launch::Shell,
            scope: MenuScope::All,
        }],
        new_tab_default: "shell".into(),
        switch_to_opened: true,
    }
}

/// A tab's title: the person's, else the program's, else what it runs.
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
    }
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
    settings: Option<Settings>,
    recent: Vec<String>,
    devices: BTreeMap<DeviceId, DeviceRecord>,
    device_hashes: HashMap<[u8; 32], DeviceId>,
    guests: BTreeMap<GuestId, GuestRecord>,
    guest_hashes: HashMap<[u8; 32], GuestId>,
    invites: BTreeMap<InviteId, (InviteRecord, [u8; 32])>,
    online: BTreeSet<Identity>,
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
}

impl Default for MemModel {
    fn default() -> Self {
        MemModel::new(Time(0))
    }
}

impl MemModel {
    /// A model with the trusted `local` device ("This Mac"), as the store's first migration seeds it.
    pub fn new(now: Time) -> MemModel {
        let mut mem = Mem::default();
        let local = DeviceRecord {
            id: DeviceId::local(),
            name: "This Mac".into(),
            trusted: true,
            created: now,
            last_seen: None,
        };
        mem.devices.insert(local.id.clone(), local);
        MemModel { mem: RwLock::new(mem), emit: Mutex::new(()), wired: OnceLock::new() }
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

    fn send_tabs(&self, project: &ProjectId) {
        let (records, titles) = {
            let m = self.read();
            let records: Vec<_> = m.terminals.iter().filter(|t| &t.project == project).cloned().collect();
            (records, m.program_titles.clone())
        };
        let tabs = records.iter().map(|r| tab_info(r, titles.get(&r.id), self.status(r.id))).collect();
        self.send::<TabsChanged>(&TabsChangedData { project: project.clone(), tabs });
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

    // ---- seeding (the `--principals` file and tests) ---------------------------------------------------------

    /// Adds a project with a fixed id, as the old principals file names them.
    pub fn seed_project(&self, id: &str, name: &str, folder: PathBuf) {
        let mut m = self.write();
        let color = next_color(&m.projects);
        m.projects.push(ProjectRecord { id: ProjectId(id.into()), name: name.into(), folder, color, open: true });
    }

    /// Adds a guest of `project` and the hash its credential is found by.
    pub fn seed_guest(&self, project: &ProjectId, name: &str, scope: Scope, hash: [u8; 32]) -> GuestId {
        let mut m = self.write();
        let n = next(&mut m.last_guest).expect("guest ids");
        let id = GuestId(format!("g{n}"));
        m.guests.insert(
            id.clone(),
            GuestRecord { id: id.clone(), project: project.clone(), name: name.into(), scope, since: Time(0) },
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

impl Model for MemModel {
    fn grant(&self, who: &Identity) -> Option<Grant> {
        let m = self.read();
        match who {
            Identity::Owner { device } => m.devices.get(device).map(|d| Grant::Owner { trusted: d.trusted }),
            Identity::LocalShell => Some(Grant::LocalShell),
            Identity::Guest { id } => m
                .guests
                .get(id)
                .filter(|g| m.project(&g.project).is_some())
                .map(|g| Grant::Guest { project: g.project.clone(), scope: g.scope.clone() }),
            Identity::Agent { terminal } => {
                m.terminal(*terminal).map(|t| Grant::Agent { terminal: *terminal, project: t.project.clone() })
            }
        }
    }

    fn resolve(&self, target: &Target) -> Option<Resolved> {
        let m = self.read();
        match target {
            Target::None => Some(Resolved::None),
            Target::Project(id) => m.project(id).map(|p| Resolved::Project(p.id.clone())),
            Target::Terminal(id) => m
                .terminal(*id)
                .filter(|t| m.project(&t.project).is_some())
                .map(|t| Resolved::Terminal { id: t.id, project: t.project.clone() }),
        }
    }

    fn snapshot(&self, status: &dyn LiveStatus, seq: &mut dyn FnMut() -> u32) -> StateSnapshot {
        let _emit = self.emitting();
        let (projects, records, titles, settings, access, recent) = {
            let m = self.read();
            let projects: Vec<_> = m.projects.iter().filter(|p| !m.retired.contains(&p.id)).map(|p| p.info()).collect();
            let records: Vec<_> = m.terminals.iter().filter(|t| m.project(&t.project).is_some()).cloned().collect();
            (projects, records, m.program_titles.clone(), m.settings(), m.access(), m.recent.clone())
        };
        let seq = seq();
        let tabs = records.iter().map(|r| tab_info(r, titles.get(&r.id), status.status(r.id))).collect();
        StateSnapshot {
            seq,
            me: PrincipalKind::LocalShell,
            projects,
            tabs,
            settings: Some(settings),
            access: Some(access),
            recent: Some(recent),
        }
    }

    fn project(&self, id: &ProjectId) -> Option<ProjectRecord> {
        self.read().project(id).cloned()
    }

    fn terminal_records(&self) -> Vec<TerminalRecord> {
        self.read().terminals.clone()
    }
}

impl Records for MemModel {
    fn create_terminal(
        &self,
        project: &ProjectId,
        launch: Launch,
        title: Option<String>,
        by: &Identity,
    ) -> Result<TerminalRecord, DomainError> {
        if let Launch::Command { argv } = &launch
            && argv.first().is_none_or(|p| p.is_empty())
        {
            return Err(DomainError::Invalid("a command needs a program".into()));
        }
        let title = match title {
            Some(t) if !t.trim().is_empty() => Some(name_ok(&t)?),
            _ => None,
        };
        let _emit = self.emitting();
        let mut m = self.write();
        if m.project(project).is_none() {
            return Err(DomainError::NotFound);
        }
        let id = TerminalId(next(&mut m.last_terminal)?);
        let record = TerminalRecord { id, project: project.clone(), launch, title, opened_by: by.clone() };
        m.terminals.push(record.clone());
        Ok(record)
    }

    fn opened(&self, id: TerminalId) {
        let _emit = self.emitting();
        let project = self.read().terminal(id).map(|t| t.project.clone());
        if let Some(project) = project {
            self.send_tabs(&project);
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
        let _emit = self.emitting();
        let project = {
            let mut m = self.write();
            let at = m.terminals.iter().position(|t| t.id == id).ok_or(DomainError::NotFound)?;
            m.program_titles.remove(&id);
            m.terminals.remove(at).project
        };
        self.send_tabs(&project);
        Ok(())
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
}

impl Projects for MemModel {
    fn add(&self, folder: PathBuf) -> Result<ProjectRecord, DomainError> {
        if !folder.is_absolute() {
            return Err(DomainError::Invalid("the folder is not an absolute path".into()));
        }
        let _emit = self.emitting();
        let record = {
            let mut m = self.write();
            let shown = folder.to_string_lossy().into_owned();
            m.recent.retain(|f| f != &shown);
            m.recent.insert(0, shown);
            m.recent.truncate(RECENT);
            let retired = m.retired.clone();
            if let Some(p) = m.projects.iter_mut().find(|p| p.folder == folder && !retired.contains(&p.id)) {
                p.open = true;
                p.clone()
            } else {
                let n = next(&mut m.last_project)?;
                let name = folder.file_name().map_or("/".into(), |n| n.to_string_lossy().into_owned());
                let color = next_color(&m.projects);
                let record = ProjectRecord { id: ProjectId(format!("p{n}")), name, folder, color, open: true };
                m.projects.push(record.clone());
                record
            }
        };
        self.send::<ProjectChanged>(&record.info());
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
            p.clone()
        };
        self.send::<ProjectChanged>(&record.info());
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
        {
            let mut m = self.write();
            let at = m.projects.iter().position(|p| &p.id == id).ok_or(DomainError::NotFound)?;
            m.projects.remove(at);
            m.retired.remove(id);
            let gone: Vec<_> = m.terminals.iter().filter(|t| &t.project == id).map(|t| t.id).collect();
            m.terminals.retain(|t| &t.project != id);
            for t in gone {
                m.program_titles.remove(&t);
            }
            let mut settings = m.settings();
            settings.new_tab_menu.retain(|e| e.scope != MenuScope::Project(id.clone()));
            m.settings = Some(settings);
        }
        self.send::<ProjectRemoved>(&ProjectRemovedData { project: id.clone() });
        Ok(())
    }
}

impl SettingsStore for MemModel {
    fn set(&self, change: SettingChange) -> Result<Settings, DomainError> {
        let _emit = self.emitting();
        let settings = {
            let mut m = self.write();
            let mut s = m.settings();
            match change {
                SettingChange::Theme(v) => s.theme = v,
                SettingChange::Scheme(v) => s.scheme = v,
                SettingChange::TermFont(v) => s.term_font = name_ok(&v)?,
                SettingChange::TermSize(v) if (8..=40).contains(&v) => s.term_size = v,
                SettingChange::TermSize(_) => return Err(DomainError::Invalid("termSize is 8 to 40".into())),
                SettingChange::CursorBlink(v) => s.cursor_blink = v,
                SettingChange::NewTabMenu(entries) => {
                    let mut ids = BTreeSet::new();
                    for e in &entries {
                        name_ok(&e.label)?;
                        if !ids.insert(e.id.clone()) {
                            return Err(DomainError::Invalid(format!("two menu entries are {}", e.id)));
                        }
                        if let MenuScope::Project(p) = &e.scope
                            && m.project(p).is_none()
                        {
                            return Err(DomainError::NotFound);
                        }
                        if matches!(&e.launch, Launch::Command { argv } if argv.first().is_none_or(|p| p.is_empty())) {
                            return Err(DomainError::Invalid("a command needs a program".into()));
                        }
                    }
                    if !ids.contains(&s.new_tab_default) {
                        return Err(DomainError::Invalid("the default entry must stay in the menu".into()));
                    }
                    s.new_tab_menu = entries;
                }
                SettingChange::NewTabDefault(id) => {
                    if !s.new_tab_menu.iter().any(|e| e.id == id) {
                        return Err(DomainError::NotFound);
                    }
                    s.new_tab_default = id;
                }
                SettingChange::SwitchToOpened(v) => s.switch_to_opened = v,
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
            };
            m.invites.insert(record.id.clone(), (record.clone(), invite.hash));
            record
        };
        self.send_access();
        Ok(record)
    }

    fn redeem_invite(&self, hash: &[u8; 32], now: Time, guest_hash: [u8; 32]) -> Result<GuestRecord, Redeem> {
        let _emit = self.emitting();
        let guest = {
            let mut m = self.write();
            let id = m.invites.iter().find(|(_, (_, h))| h == hash).map(|(id, _)| id.clone()).ok_or(Redeem::Unknown)?;
            let (invite, _) = m.invites.remove(&id).ok_or(Redeem::Unknown)?;
            if invite.expires <= now || m.project(&invite.project).is_none() {
                return Err(Redeem::Unknown);
            }
            let n = next(&mut m.last_guest).map_err(|_| Redeem::Unknown)?;
            let guest = GuestRecord {
                id: GuestId(format!("g{n}")),
                project: invite.project,
                name: invite.name,
                scope: invite.scope,
                since: now,
            };
            m.guests.insert(guest.id.clone(), guest.clone());
            m.guest_hashes.insert(guest_hash, guest.id.clone());
            guest
        };
        self.send_access();
        Ok(guest)
    }

    fn end(&self, what: &Ending, close_first: &mut dyn FnMut(&[Identity])) -> Result<Vec<Identity>, DomainError> {
        let _emit = self.emitting();
        let ended = {
            let mut m = self.write();
            let ids: Vec<Identity> = match what {
                Ending::Guest(id) => {
                    m.guests.get(id).ok_or(DomainError::NotFound)?;
                    vec![Identity::Guest { id: id.clone() }]
                }
                Ending::Device(id) => {
                    let d = m.devices.get(id).ok_or(DomainError::NotFound)?;
                    if d.trusted {
                        return Err(DomainError::Invalid("this Mac cannot be removed".into()));
                    }
                    vec![Identity::Owner { device: id.clone() }]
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
            match what {
                Ending::Invite(id) => {
                    m.invites.remove(id);
                }
                Ending::ProjectGuests(p) => m.invites.retain(|_, (i, _)| &i.project != p),
                Ending::Guest(_) | Ending::Device(_) => {}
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
                    Identity::LocalShell | Identity::Agent { .. } => {}
                }
                m.online.remove(who);
            }
            ids
        };
        self.send_access();
        Ok(ended)
    }

    fn presence(&self, who: &Identity, online: bool, now: Time) {
        let _emit = self.emitting();
        let flipped = {
            let mut m = self.write();
            if let Identity::Owner { device } = who
                && let Some(d) = m.devices.get_mut(device)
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
}

impl RecordingFanout {
    pub fn add(&self, who: Identity, outbox: Outbox) {
        self.outboxes.lock().expect("fanout lock").push((who, outbox));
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
}

/// The ports not built yet: revoking answers `failed`, closing a project's terminals does nothing, agent tokens are
/// empty.
pub struct NotBuilt;

impl Revoke for NotBuilt {
    fn end(&self, _: Ending) -> Result<(), DomainError> {
        Err(DomainError::Store("not built yet".into()))
    }
}

impl Terminals for NotBuilt {
    fn close_project(&self, _: &ProjectId) {}
}

impl AgentTokens for NotBuilt {
    fn mint(&self, _: TerminalId) -> String {
        String::new()
    }

    fn forget(&self, _: TerminalId) {}
}

/// A fixed time, for tests.
pub struct FixedClock(pub Mutex<Time>);

impl Clock for FixedClock {
    fn now(&self) -> Time {
        *self.0.lock().expect("clock lock")
    }
}

/// The behaviour every model must have. `$make` is an expression that builds a fresh model of a type implementing
/// [`Model`], [`Records`], [`Projects`] and [`AccessStore`] and with a `wire(fanout, live)` like
/// [`MemModel::wire`], with nothing in it but the `local` device; it may be evaluated several times. Expands to a test module named `$name`.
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
                AccessStore, Ending, Launch, LiveStatus, Model, NewInvite, Projects, Records, Redeem, TabState, Time,
            };

            struct Running;
            impl LiveStatus for Running {
                fn status(&self, _: TerminalId) -> (u32, TabState) {
                    (1, TabState::Running)
                }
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
                let one = m.create_terminal(&p.id, Launch::Shell, None, &by).unwrap();
                let two = m.create_terminal(&p.id, Launch::Shell, None, &by).unwrap();
                m.remove_terminal(one.id).unwrap();
                let three = m.create_terminal(&p.id, Launch::Shell, None, &by).unwrap();
                assert!(one.id < two.id && two.id < three.id, "ids count up and a removed one is not reused");
                let order: Vec<_> = m.terminal_records().iter().map(|t| t.id).collect();
                assert_eq!(order, vec![two.id, three.id]);
                let again = m.add(folder(&root, "a")).unwrap();
                assert_eq!(again.id, p.id, "a folder already added is its project");
                let q = m.add(folder(&root, "b")).unwrap();
                assert_ne!(q.id, p.id);
            }

            #[test]
            fn an_unknown_target_does_not_resolve() {
                let root = tempfile::tempdir().unwrap();
                let m = $make;
                assert_eq!(m.resolve(&Target::Project(ProjectId("nope".into()))), None);
                assert_eq!(m.resolve(&Target::Terminal(TerminalId(999))), None);
                assert_eq!(m.resolve(&Target::None), Some(Resolved::None));
                let p = m.add(folder(&root, "a")).unwrap();
                let t = m.create_terminal(&p.id, Launch::Shell, None, &Identity::LocalShell).unwrap();
                assert_eq!(
                    m.resolve(&Target::Terminal(t.id)),
                    Some(Resolved::Terminal { id: t.id, project: p.id.clone() })
                );
                m.retire(&p.id).unwrap();
                assert_eq!(m.resolve(&Target::Project(p.id.clone())), None, "a retired project resolves to nothing");
                assert_eq!(m.resolve(&Target::Terminal(t.id)), None);
                assert!(m.create_terminal(&p.id, Launch::Shell, None, &Identity::LocalShell).is_err());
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
                };
                m.create_invite(invite).unwrap();
                assert_eq!(m.redeem_invite(&[1; 32], Time(20_000), [2; 32]).unwrap_err(), Redeem::Unknown, "expired");
                let invite = NewInvite {
                    project: p.id.clone(),
                    name: "Ann".into(),
                    scope: Scope::Only(BTreeSet::new()),
                    hash: [3; 32],
                    expires: Time(10_000),
                };
                m.create_invite(invite).unwrap();
                let g = m.redeem_invite(&[3; 32], Time(5_000), [4; 32]).unwrap();
                assert_eq!(m.redeem_invite(&[3; 32], Time(5_000), [5; 32]).unwrap_err(), Redeem::Unknown, "used");
                let who = Identity::Guest { id: g.id.clone() };
                assert!(matches!(m.grant(&who), Some(Grant::Guest { .. })));
                assert_eq!(m.guest_by_hash(&[4; 32]).map(|r| r.id), Some(g.id.clone()));
                let mut seen = Vec::new();
                let ended = m.end(&Ending::Guest(g.id.clone()), &mut |ids| seen.extend_from_slice(ids)).unwrap();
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
                };
                m.create_invite(invite.clone()).unwrap();
                let g = m.redeem_invite(&[1; 32], Time(1), [2; 32]).unwrap();
                m.create_invite(NewInvite { hash: [3; 32], ..invite }).unwrap();
                let ended = m.end(&Ending::ProjectGuests(p.id.clone()), &mut |_| {}).unwrap();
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
                let events = events();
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
        }
    };
}

#[cfg(test)]
/// An outbox for `lookup` as the local shell, and a reader of the `project.changed` events it queued, as
/// `(seq, project)`.
pub fn recording_outbox(lookup: Arc<impl Model + 'static>) -> (Outbox, impl Fn() -> Vec<(u32, ProjectId)>) {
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
                if v["topic"] != "project.changed" {
                    return None;
                }
                Some((v["seq"].as_u64()? as u32, ProjectId(v["data"]["id"].as_str()?.to_string())))
            })
            .collect()
    };
    (outbox, read)
}

crate::contract!(tests, super::MemModel::default());
