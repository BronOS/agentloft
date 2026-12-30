//! The installed plugins: the [`Registry`] port over the domain's records, and the plugin manager the handlers use
//! to install, turn on, show to guests, pick, uninstall and revoke. The store's rows (`domain::plugins`) are the
//! truth; at start they become records in the domain's memory, and every change is written to the store first, then
//! to memory.
//!
//! A record holds the approved manifest only. A linked plugin's edited manifest that asks for more waits in
//! [`Plugins::pending`] and the old one stays in force; one that asks for the same or less replaces it at once.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};

use agentloft_protocol::paths::{PluginDirs, plugin_dirs};
use agentloft_protocol::{
    Access, ErrorCode, GuestsHeldBy, Manifest, PluginId, PluginSource, ProjectId, Staged, ValidateOptions, WireError,
};
use tokio::sync::watch;

use super::git::Git;
use super::hub::Deps;
use super::index::{SDK_RELEASES, Verdict, sdk_verdict};
use super::install::Stages;
use super::ports::{Granted, PluginRecords, Registry, Reloaded};
use super::record::PluginRecord;
use super::secret_store::Secrets;
use super::settings::{GrantKind, Settings};
use super::storage::Storage;
use crate::access::{Identity, Rights};
use crate::domain::files::{change_rules, load_rules};
use crate::domain::plugins::{self as rows, Pick, PluginRow, RowState};
use crate::files::openers::Offer;
use crate::files::rules::{self, Rules};
use crate::ports::{Clock, Model};
use crate::store::Store;

fn refused(message: impl Into<String>) -> WireError {
    WireError::new(ErrorCode::Refused, message)
}

fn agent_clash((agent, by): (String, PluginId)) -> WireError {
    refused(format!("the agent {agent} is {}'s, which is on: turn that one off first", by.0))
}

fn failed(message: impl std::fmt::Display) -> WireError {
    WireError::new(ErrorCode::Failed, message.to_string())
}

/// What the approved manifest allows beyond the plugin's own things.
pub fn rights(m: &Manifest) -> Rights {
    let c = &m.capabilities;
    Rights {
        protocol: c.protocol.iter().copied().collect(),
        run: !c.run.is_empty(),
        files_read: !c.files.is_empty(),
        files_write: c.files.iter().any(|f| f.access == Access::Write),
        net_public: c.net.iter().any(|n| n == "public"),
        net_server: super::server::settings_of(m).next().is_some(),
        oauth: !c.oauth.is_empty(),
    }
}

/// A package's manifest, read and checked: no link out of the folder, at most 256 KiB, every rule of the manifest,
/// and an `sdk` range this daemon serves. Answers the manifest and the sha256 of its bytes.
pub fn read_manifest(dir: &Path, bundled: bool) -> Result<(Manifest, String), WireError> {
    super::package::no_link_out(dir).map_err(|e| refused(format!("the package has a link out of it: {e:?}")))?;
    let path = dir.join(super::install::MANIFEST);
    let meta = std::fs::symlink_metadata(&path).map_err(|_| refused("the package has no plugin.json"))?;
    if !meta.is_file() || meta.len() > super::install::MAX_MANIFEST {
        return Err(refused("plugin.json is not a file of at most 256 KiB"));
    }
    let bytes = std::fs::read(&path).map_err(failed)?;
    manifest_of(&bytes, bundled)
}

/// A manifest error as it leaves the daemon: it quotes the folder's own keys and values, so it is cleaned (no control,
/// bidi or zero-width characters) and cut at 300 characters.
fn quoted(text: &str) -> String {
    const MAX: usize = 300;
    let clean = crate::label::clean(text);
    if clean.chars().count() <= MAX {
        return clean;
    }
    let mut cut: String = clean.chars().take(MAX - 1).collect();
    cut.push('…');
    cut
}

/// The manifest in `bytes`, checked as [`read_manifest`] does.
pub fn manifest_of(bytes: &[u8], bundled: bool) -> Result<(Manifest, String), WireError> {
    let text = std::str::from_utf8(bytes).map_err(|_| refused("plugin.json is not UTF-8"))?;
    let manifest = Manifest::parse(text).map_err(|e| refused(quoted(&e.to_string())))?;
    manifest.validate(&ValidateOptions { bundled }).map_err(|e| refused(quoted(&format!("plugin.json: {e}"))))?;
    let releases: Vec<_> = SDK_RELEASES.iter().filter_map(|v| super::index::Version::parse(v)).collect();
    match sdk_verdict(&manifest.sdk, &releases) {
        Verdict::Serves(_) => {}
        Verdict::Needs(v) => {
            return Err(refused(format!("this plugin needs agentloft with SDK {}.{} or newer", v.major, v.minor)));
        }
        Verdict::Bad => return Err(refused("plugin.json: sdk is not a range like ^1.0")),
    }
    Ok((manifest, super::install::hash(bytes)))
}

/// An approved install, ready to be written.
pub struct Install {
    pub manifest: Manifest,
    pub hash: String,
    pub source: PluginSource,
    /// The fetched package to keep; `None` for a linked folder.
    pub package: Option<super::install::FetchedPackage>,
    pub enable_in: Option<ProjectId>,
    /// Data kept from an earlier install from another source: delete it first.
    pub delete_old_data: bool,
    /// Of a new install: its kinds of file open with it from now on. An update takes none, whatever this says.
    pub open_types: bool,
}

/// A stage's judgment of what it would install: compared again when it is approved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Judgment {
    pub downgrade: bool,
    /// The source of data kept from another origin, the person is asked about.
    pub old_data: Option<PluginSource>,
    /// The installed manifest's hash the words were judged against.
    installed: Option<String>,
}

pub struct Plugins {
    /// Itself, for [`Registry::manager`].
    me: Weak<Plugins>,
    store: Arc<Store>,
    records: Arc<dyn PluginRecords>,
    model: Arc<dyn Model>,
    clock: Arc<dyn Clock>,
    data: PathBuf,
    dirs: PluginDirs,
    pub settings: Settings,
    pub storage: Storage,
    pub secrets: Arc<Secrets>,
    pub pictures: super::pictures::Pictures,
    rows: Mutex<BTreeMap<PluginId, PluginRow>>,
    /// Held by each change of a row from its read to its write and publish, so two changes never write back each
    /// other's stale copy (a restart's re-read and an owner's "guests off").
    edits: Mutex<()>,
    /// Folders moved into `plugins/trash` under `edits`, deleted once it is let go (`empty_trash`).
    doomed: Mutex<Vec<PathBuf>>,
    /// For each emptying of the trash with something in it: whether `edits` was free then.
    #[cfg(test)]
    pub(crate) emptied_unlocked: Mutex<Vec<bool>>,
    /// A linked plugin's edited manifest that widens, waiting for approval.
    pending: Mutex<HashMap<PluginId, (Arc<Manifest>, String)>>,
    picks: Mutex<Vec<Pick>>,
    commands: Mutex<BTreeMap<String, PluginId>>,
    ticks: watch::Sender<u64>,
    /// The stages waiting for the person, each its maker's.
    pub stages: Mutex<Stages<Staging, Identity>>,
    /// The plugin index as last fetched.
    pub index: Mutex<Option<IndexCache>>,
    /// Fetches running for a stage: each holds a stage's place until it is staged or fails.
    fetching: Arc<std::sync::atomic::AtomicUsize>,
    /// The git installs and the index run; none when this machine has none.
    /// The machine's git, or why there is none to use.
    git: Result<Arc<dyn Git>, String>,
    /// Where bundled plugins are looked for ([`super::install::roots`]).
    roots: Vec<PathBuf>,
    /// The bundled plugins found there at start, approved or not.
    bundled: Vec<BundledPlugin>,
    /// Those this start installed ([`Plugins::take_fresh`]).
    fresh: Mutex<Vec<PluginId>>,
}

/// The bundled plugins that come approved with agentloft itself and are on in every project, present and new, until the
/// person turns them off (ADR 0059). Here in the code, never in a manifest; every other bundled plugin waits to be
/// approved.
pub const FROM_THE_START: &[&str] = &["agentloft.editor", "agentloft.files"];

/// In the store's `meta`, followed by the plugin's id: what the last update of agentloft let one of
/// [`FROM_THE_START`] do that it could not before, as the permissions' keys.
const WIDENED: &str = "widened:";

/// A plugin shipped with agentloft, found in a bundled root: its manifest is read as a bundled one.
#[derive(Debug, Clone)]
pub struct BundledPlugin {
    pub id: PluginId,
    pub manifest: Arc<Manifest>,
    pub hash: String,
    /// Its folder, by real path.
    pub path: PathBuf,
}

/// A fetch's place among the stages ([`Plugins::reserve_stage`]); given back when dropped.
pub struct StageSlot(Arc<std::sync::atomic::AtomicUsize>);

impl Drop for StageSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// A stage: the words the person is shown, and what approving them does.
pub struct Staging {
    pub staged: Staged,
    pub approving: Approving,
    /// What the stage judged: an install is refused when the judgment at approval differs (stage it again).
    pub judged: Option<Judgment>,
}

pub enum Approving {
    /// A new install or an update from a folder or a fetched package.
    Install(Box<Install>),
    /// A linked plugin's edited manifest that widens: the one waiting, by its hash.
    Pending { plugin: PluginId, hash: String },
}

/// The index as fetched: its entries and revocations, the commit read, and when (ms since the epoch).
pub struct IndexCache {
    pub index: super::index::Index,
    pub commit: String,
    pub url: String,
    pub at: i64,
}

impl std::fmt::Debug for Plugins {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Plugins").field("data", &self.data).finish_non_exhaustive()
    }
}

/// Where a source is, in words.
pub fn describe(s: &PluginSource) -> String {
    match s {
        PluginSource::Linked { path } | PluginSource::Bundled { path } => path.clone(),
        PluginSource::Git { url, .. } | PluginSource::Index { url, .. } => url.clone(),
    }
}

/// The machine's git, with an empty home of its own under `staging/`; `file://` sources only in a debug build. One
/// older than [`super::git::MIN_GIT`] is not used: the words say to update it.
fn system_git(dirs: &PluginDirs) -> Result<Arc<dyn Git>, String> {
    let path: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    let git = super::git::find_git(&path).ok_or_else(|| "git is not installed on this machine".to_string())?;
    let home = dirs.staging.join("home");
    let git = super::git::git_at(git, home, cfg!(debug_assertions))?;
    Ok(Arc::new(git))
}

/// The plugins in the bundled roots: each folder whose manifest reads as a bundled one, the first of an id kept. A
/// folder that does not read is left out (said on stderr: it ships with the daemon, so it is the build's fault).
fn scan_bundled(roots: &[PathBuf]) -> Vec<BundledPlugin> {
    let mut found: Vec<BundledPlugin> = Vec::new();
    for root in roots {
        let Ok(entries) = std::fs::read_dir(root) else { continue };
        let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        dirs.sort();
        for dir in dirs {
            if !dir.join(super::install::MANIFEST).is_file() || !super::install::is_bundled(&dir, roots) {
                continue;
            }
            let Ok(real) = dir.canonicalize() else { continue };
            match read_manifest(&real, true) {
                Ok((m, hash)) if m.id.0.starts_with("agentloft.") => {
                    if !found.iter().any(|b| b.id == m.id) {
                        found.push(BundledPlugin { id: m.id.clone(), manifest: Arc::new(m), hash, path: real });
                    }
                }
                Ok((m, _)) => {
                    eprintln!(
                        "agentloft-daemon: bundled {}: its id {} is not agentloft.*; left out",
                        dir.display(),
                        m.id.0
                    )
                }
                Err(e) => eprintln!("agentloft-daemon: bundled {}: {}; left out", dir.display(), e.message),
            }
        }
    }
    found
}

/// The hub's registry: the plugin manager of the daemon's data folder.
pub fn build(deps: &Deps) -> Arc<dyn Registry> {
    match Plugins::open(deps) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("agentloft-daemon: plugins: {e}; no plugin runs");
            Arc::new(super::fake::NotBuilt)
        }
    }
}

impl Plugins {
    pub fn open(deps: &Deps) -> Result<Arc<Plugins>, String> {
        let (mut loaded, picks) = deps
            .store
            .read(|c| Ok((rows::load(c)?, rows::load_picks(c)?)))
            .map_err(|e| format!("the plugin rows: {e}"))?;
        let dirs = plugin_dirs(&deps.data);
        let roots = super::install::roots(&deps.knobs, std::env::current_exe().ok().as_deref());
        let bundled = scan_bundled(&roots);
        // A bundled plugin runs from this daemon's own folder: an update moved it, and the row still names the old one.
        for row in &mut loaded {
            if let PluginSource::Bundled { path } = &mut row.source
                && let Some(now) = bundled.iter().find(|b| b.id == row.id).and_then(|b| b.path.to_str())
            {
                *path = now.to_string();
            }
        }
        let p = Arc::new_cyclic(|me| Plugins {
            me: me.clone(),
            store: deps.store.clone(),
            records: deps.records.clone(),
            model: deps.model.clone(),
            clock: deps.clock.clone(),
            data: deps.data.clone(),
            settings: Settings::new(deps.store.clone()),
            storage: Storage::new(deps.store.clone()),
            secrets: super::secret_store::shared(&deps.data, &deps.knobs),
            pictures: super::pictures::Pictures::over(&deps.data, &roots, deps.clock.clone()),
            rows: Mutex::new(loaded.into_iter().map(|r| (r.id.clone(), r)).collect()),
            edits: Mutex::new(()),
            doomed: Mutex::new(Vec::new()),
            #[cfg(test)]
            emptied_unlocked: Mutex::new(Vec::new()),
            pending: Mutex::new(HashMap::new()),
            picks: Mutex::new(picks),
            commands: Mutex::new(BTreeMap::new()),
            ticks: watch::channel(0).0,
            stages: Mutex::new(Stages::default()),
            index: Mutex::new(None),
            fetching: Arc::default(),
            git: system_git(&dirs),
            dirs,
            roots,
            bundled,
            fresh: Mutex::new(Vec::new()),
        });
        let ids: Vec<PluginId> = p.rows.lock().expect("rows").keys().cloned().collect();
        for id in ids {
            p.publish(&id);
        }
        p.turn_on_from_the_start();
        // What a daemon that stopped mid-delete left in the trash goes, off the start's path.
        let left: Vec<PathBuf> =
            std::fs::read_dir(p.trash()).into_iter().flatten().flatten().map(|entry| entry.path()).collect();
        if !left.is_empty() {
            std::thread::spawn(move || {
                for path in left {
                    let _ = remove_sealed(&path);
                }
            });
        }
        Ok(p)
    }

    /// Installs each of [`FROM_THE_START`] that is not installed, on in every project, and takes the manifest this
    /// daemon ships for one that is: it is approved with agentloft itself, so an update never waits for the person. Where
    /// it is on stays as they left it. A linked folder of the same id is a developer's and is left alone.
    fn turn_on_from_the_start(&self) {
        let shipped = self.bundled.iter().filter(|b| FROM_THE_START.contains(&b.id.0.as_str()));
        for b in shipped {
            let done = match self.row(&b.id).filter(|r| r.state != RowState::Removed) {
                None => self
                    .bundled_install(&b.id)
                    .and_then(|i| self.install(i))
                    .map(|_| self.fresh.lock().expect("fresh").push(b.id.clone())),
                Some(mut row)
                    if matches!(row.source, PluginSource::Bundled { .. })
                        && row.state != RowState::Revoked
                        && row.manifest.as_ref().is_none_or(|(_, hash)| *hash != b.hash) =>
                {
                    let _edit = self.edits.lock().expect("edits");
                    let was = row.manifest.replace((b.manifest.clone(), b.hash.clone()));
                    row.version = b.manifest.version.clone();
                    row.state = RowState::Ok;
                    row.approved_at = Some(self.clock.now().0);
                    let wider = was.as_ref().map(|(m, _)| super::words::widening(m, &b.manifest)).unwrap_or_default();
                    let keys: Vec<String> = wider.into_iter().map(|p| p.key).collect();
                    self.put_update(row, was.as_ref().map(|(m, _)| &**m)).and_then(|()| self.keep_widened(&b.id, &keys))
                }
                Some(_) => Ok(()),
            };
            if let Err(e) = done {
                eprintln!("agentloft-daemon: bundled {}: {}; not turned on", b.id.0, e.message);
            }
        }
    }

    /// The plugins this start installed, once: their panels are not placed yet.
    pub fn take_fresh(&self) -> Vec<PluginId> {
        std::mem::take(&mut *self.fresh.lock().expect("fresh"))
    }

    fn keep_widened(&self, id: &PluginId, keys: &[String]) -> Result<(), WireError> {
        let (at, value) = (format!("{WIDENED}{}", id.0), serde_json::to_string(keys).unwrap_or_default());
        self.store
            .write(|tx| {
                tx.execute(
                    "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2",
                    [at, value],
                )?;
                Ok(())
            })
            .map_err(failed)
    }

    /// What its last update let a plugin that is on from the start do besides, as its permissions' keys: nobody was
    /// asked, so its page says so. Empty for every other plugin.
    pub fn widened(&self, row: &PluginRow) -> Vec<String> {
        if self.on_in_new_projects(row).is_none() {
            return Vec::new();
        }
        let at = format!("{WIDENED}{}", row.id.0);
        let kept = self.store.read(|c| {
            c.prepare("SELECT value FROM meta WHERE key = ?1")?
                .query_map([at], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()
        });
        kept.ok().and_then(|v| serde_json::from_str(v.first()?).ok()).unwrap_or_default()
    }

    /// Whether a project added later gets this plugin; `None` for one that is not on from the start.
    pub fn on_in_new_projects(&self, row: &PluginRow) -> Option<bool> {
        let from_the_start =
            FROM_THE_START.contains(&row.id.0.as_str()) && matches!(row.source, PluginSource::Bundled { .. });
        from_the_start.then_some(!row.off_for_new)
    }

    /// A project was added: the plugins on from the start come on in it, unless turned off everywhere. Answers those.
    pub fn project_added(&self, project: &ProjectId) -> Vec<PluginId> {
        let mut on = Vec::new();
        for row in self.installed() {
            // Judged and turned on under one lock: a "Turn off everywhere" of that moment is before or after both.
            let _edit = self.edits.lock().expect("edits");
            let wanted = self
                .row(&row.id)
                .is_some_and(|now| self.on_in_new_projects(&now) == Some(true) && now.state == RowState::Ok);
            if !wanted {
                continue;
            }
            match self.enable_held(&row.id, Some(project), true) {
                Ok(changed) if !changed.is_empty() => on.push(row.id),
                Ok(_) => {}
                Err(e) => eprintln!("agentloft-daemon: {} in a new project: {}", row.id.0, e.message),
            }
        }
        on
    }

    /// The projects there are now.
    pub fn projects_now(&self) -> Vec<ProjectId> {
        self.live_projects().unwrap_or_default()
    }

    /// The git to fetch with, or `unavailable` when this machine has none.
    pub fn git(&self) -> Result<Arc<dyn Git>, WireError> {
        self.git.clone().map_err(|why| WireError::new(ErrorCode::Unavailable, why))
    }

    /// Judges a manifest about to be staged from `source`: an id stays bound to its first origin, and no command it
    /// adds may be taken. Answers whether it is a downgrade, and the source of data kept from another origin.
    pub fn judge_stage(&self, m: &Manifest, source: &PluginSource) -> Result<(bool, Option<PluginSource>), WireError> {
        use super::install::{Judged, judge};
        self.not_revoked(&m.id, source)?;
        let (downgrade, old_data) = match judge(&self.before(&m.id), &m.version, source) {
            Judged::OtherOrigin { first } => {
                return Err(refused(format!("{} is installed from {}: uninstall it first", m.id.0, describe(&first))));
            }
            Judged::Ok { downgrade, old_data } => (downgrade, old_data),
        };
        let commands = m.contributes.commands.iter().map(|c| c.name.as_str());
        if let Some(clash) = super::install::command_clash(&m.id.0, commands, &self.other_commands(&m.id)) {
            return Err(refused(match clash.by {
                None => format!("the command {} is aloft's own", clash.command),
                Some(by) => format!("the command {} is taken by {by}", clash.command),
            }));
        }
        Ok((downgrade, old_data))
    }

    /// [`Self::judge_stage`], with the installed manifest it was judged against.
    pub fn judgment(&self, m: &Manifest, source: &PluginSource) -> Result<Judgment, WireError> {
        let (downgrade, old_data) = self.judge_stage(m, source)?;
        let installed =
            self.row(&m.id).filter(|r| r.state != RowState::Removed).and_then(|r| r.manifest.map(|(_, h)| h));
        Ok(Judgment { downgrade, old_data, installed })
    }

    /// Drops every stage of `id`'s but the one being approved (it was taken): installed, updated or uninstalled,
    /// what they judged is past.
    fn drop_stages(&self, id: &PluginId) {
        self.stages.lock().expect("stages").drop_where(|_, st| st.staged.plugin.id == *id);
    }

    /// Takes a stage's place for a fetch about to start, or refuses (`limited`) when the open stages and the running
    /// fetches fill every place: no fetch starts that could not be staged. The place is given back when the slot drops.
    pub fn reserve_stage(&self) -> Result<StageSlot, super::install::StageError> {
        use std::sync::atomic::Ordering;
        let mut stages = self.stages.lock().expect("stages");
        stages.expire(std::time::Instant::now());
        if stages.len() + self.fetching.load(Ordering::SeqCst) >= super::install::MAX_STAGES {
            return Err(super::install::StageError::Limited);
        }
        self.fetching.fetch_add(1, Ordering::SeqCst);
        Ok(StageSlot(self.fetching.clone()))
    }

    /// The bundled plugins this daemon ships, approved or not: what the + menu offers before the first use.
    pub fn bundled(&self) -> Vec<BundledPlugin> {
        self.bundled.clone()
    }

    /// The other plugin, installed and on somewhere, whose adapter answers to `m`'s agent id: two adapters on at once
    /// never share one, so a tab's claim and the + menu's entry name one plugin.
    fn agent_taken(&self, id: &PluginId, m: &Manifest) -> Option<(String, PluginId)> {
        let agent = &m.contributes.agent.as_ref()?.id;
        let rows = self.rows.lock().expect("rows");
        let holder = rows.values().find(|r| {
            r.id != *id
                && r.state != RowState::Removed
                && !r.on.is_empty()
                && r.manifest.as_ref().and_then(|(m, _)| m.contributes.agent.as_ref()).is_some_and(|a| a.id == *agent)
        })?;
        Some((agent.clone(), holder.id.clone()))
    }

    /// What approving a bundled plugin's first use installs: its folder, as found at start. It is turned on in every
    /// project when approved (it ships with agentloft; the person turns it off where they do not want it).
    pub fn bundled_install(&self, id: &PluginId) -> Result<Install, WireError> {
        let found = self.bundled.iter().find(|b| b.id == *id);
        let found = found.ok_or_else(|| WireError::new(ErrorCode::BadParams, "agentloft ships no such plugin"))?;
        if self.row(id).is_some_and(|r| r.state != RowState::Removed) {
            return Err(refused("it is installed already"));
        }
        let path = found.path.to_str().ok_or_else(|| failed("the bundled folder's path is not UTF-8"))?;
        Ok(Install {
            manifest: (*found.manifest).clone(),
            hash: found.hash.clone(),
            source: PluginSource::Bundled { path: path.to_string() },
            package: None,
            enable_in: None,
            delete_old_data: false,
            open_types: true,
        })
    }

    /// Where bundled plugins are looked for.
    /// The bundled plugins not approved yet: none installed with that id.
    pub fn bundled_waiting(&self) -> Vec<BundledPlugin> {
        self.bundled.iter().filter(|b| self.row(&b.id).is_none_or(|r| r.state == RowState::Removed)).cloned().collect()
    }

    pub fn bundled_roots(&self) -> &[PathBuf] {
        &self.roots
    }

    /// The daemon's data folder.
    pub fn daemon_data(&self) -> &Path {
        &self.data
    }

    pub fn dirs(&self) -> &PluginDirs {
        &self.dirs
    }

    /// The row of an installed or removed plugin.
    pub fn row(&self, id: &PluginId) -> Option<PluginRow> {
        self.rows.lock().expect("rows").get(id).cloned()
    }

    /// The records in force, of every plugin installed.
    pub fn records(&self) -> Vec<Arc<PluginRecord>> {
        self.records.plugins()
    }

    /// Every installed plugin (not removed), by id.
    pub fn installed(&self) -> Vec<PluginRow> {
        self.rows.lock().expect("rows").values().filter(|r| r.state != RowState::Removed).cloned().collect()
    }

    /// A linked plugin's manifest waiting for approval.
    pub fn pending(&self, id: &PluginId) -> Option<(Arc<Manifest>, String)> {
        self.pending.lock().expect("pending").get(id).cloned()
    }

    /// The row as the grant check reads it: none for a removed or revoked plugin (nobody).
    fn record_of(row: &PluginRow) -> Option<PluginRecord> {
        let (manifest, _) = row.manifest.as_ref()?;
        if matches!(row.state, RowState::Removed | RowState::Revoked) {
            return None;
        }
        Some(PluginRecord {
            id: row.id.clone(),
            manifest: manifest.clone(),
            linked: matches!(row.source, PluginSource::Linked { .. }),
            on: row.on.clone(),
            guests: row.guests.clone(),
            rights: rights(manifest),
        })
    }

    /// Makes memory follow the row: the record, the commands, a tick.
    fn publish(&self, id: &PluginId) {
        let row = self.row(id);
        match row.as_ref().and_then(Self::record_of) {
            Some(record) => self.records.set_plugin(Arc::new(record)),
            None => self.records.remove_plugin(id),
        }
        let mut commands = self.commands.lock().expect("commands");
        commands.retain(|_, owner| owner != id);
        if let Some(record) = row.as_ref().and_then(Self::record_of) {
            for c in &record.manifest.contributes.commands {
                commands.entry(c.name.clone()).or_insert_with(|| id.clone());
            }
        }
        drop(commands);
        self.ticks.send_modify(|t| *t = t.wrapping_add(1));
    }

    /// Writes `row` to the store, then memory.
    fn put(&self, row: PluginRow) -> Result<(), WireError> {
        self.put_and(row, |_| {})
    }

    /// [`Self::put`] with what the change means for who opens which kind of file.
    fn put_and(&self, row: PluginRow, change: impl FnOnce(&mut Rules)) -> Result<(), WireError> {
        self.store
            .write(|tx| {
                rows::save(tx, &row)?;
                change_rules(tx, change)
            })
            .map_err(failed)?;
        let id = row.id.clone();
        self.rows.lock().expect("rows").insert(id.clone(), row);
        self.publish(&id);
        Ok(())
    }

    /// `row` with another manifest than `was` in force: an update of the plugin, which takes no kind of file from anybody.
    fn put_update(&self, row: PluginRow, was: Option<&Manifest>) -> Result<(), WireError> {
        let (id, now) = (row.id.clone(), row.manifest.clone());
        let was = was.map(|m| m.contributes.openers.clone()).unwrap_or_default();
        let now = now.map(|(m, _)| m.contributes.openers.clone()).unwrap_or_default();
        self.put_and(row, |rules| rules.update(&id, &was, &now))
    }

    /// What a new install of `m` takes over, in words; none for an update.
    pub fn takes(&self, m: &Manifest) -> Result<Vec<String>, WireError> {
        if self.row(&m.id).is_some_and(|r| r.state != RowState::Removed) {
            return Ok(Vec::new());
        }
        let rules = self.store.read(load_rules).map_err(failed)?;
        let mut records = self.records.plugins();
        records.sort_by(|a, b| a.id.cmp(&b.id));
        let on_in = |p: &ProjectId| records.iter().filter(|r| r.on.contains(p)).flat_map(|r| Offer::all(r)).collect();
        let projects: Vec<Vec<Offer>> = self.live_projects()?.iter().map(on_in).collect();
        let all: Vec<Offer> = records.iter().flat_map(|r| Offer::all(r)).collect();
        Ok(rules::takes(&rules, &projects, &all, &m.contributes.openers))
    }

    /// The kinds of file updates brought to an installed plugin: they open with it only where nobody else names them.
    pub fn brought(&self, id: &PluginId, m: &Manifest) -> Vec<String> {
        let openers = &m.contributes.openers;
        if openers.is_empty() {
            return Vec::new();
        }
        self.store.read(load_rules).map(|rules| rules.brought(id, openers)).unwrap_or_default()
    }

    fn installed_row(&self, id: &PluginId) -> Result<PluginRow, WireError> {
        self.row(id).filter(|r| r.state != RowState::Removed).ok_or_else(|| refused("no such plugin"))
    }

    /// What the store holds before a stage of `id` (for [`super::install::judge`]).
    pub fn before(&self, id: &PluginId) -> super::install::Before {
        use super::install::Before;
        match self.row(id) {
            None => Before::Nothing,
            Some(r) if r.state == RowState::Removed => Before::Removed { first: r.first_source },
            Some(r) => Before::Installed { version: r.version, first: r.first_source },
        }
    }

    /// Every other installed plugin's commands, for the clash check.
    pub fn other_commands(&self, id: &PluginId) -> Vec<(String, Vec<String>)> {
        self.installed()
            .into_iter()
            .filter(|r| &r.id != id)
            .filter_map(|r| {
                let (m, _) = r.manifest?;
                Some((r.id.0, m.contributes.commands.iter().map(|c| c.name.clone()).collect()))
            })
            .collect()
    }

    /// Refuses a commit the last index read revokes: staging and approving it would clear the revocation and run it
    /// until the next fetch. A linked folder has no commit; only a revocation of the whole id reaches it, and the
    /// index speaks of its repositories, not of folders, so it is not checked.
    fn not_revoked(&self, id: &PluginId, source: &PluginSource) -> Result<(), WireError> {
        let cache = self.index.lock().expect("index");
        match cache.as_ref().and_then(|c| c.index.revokes(&id.0, source)) {
            Some(reason) => Err(refused(format!("its index revoked this version: {}", crate::label::clean(reason)))),
            None => Ok(()),
        }
    }

    /// Installs or updates. The caller has checked the approval, the stage, the downgrade and old-data choices; a
    /// revoked commit is refused here too (the index may have been read between stage and approval).
    pub fn install(&self, i: Install) -> Result<PluginRow, WireError> {
        self.install_judged(i, None).map(|(row, _)| row)
    }

    /// [`Self::install`] of a stage: refused when what it judged (`judged`) is no longer so. Answers too the projects that
    /// this install turned the plugin on in: not one where the person switched it on just before.
    pub fn install_judged(
        &self,
        i: Install,
        judged: Option<&Judgment>,
    ) -> Result<(PluginRow, Vec<ProjectId>), WireError> {
        let done = self.install_locked(i, judged);
        self.empty_trash();
        done
    }

    fn install_locked(&self, i: Install, judged: Option<&Judgment>) -> Result<(PluginRow, Vec<ProjectId>), WireError> {
        let id = i.manifest.id.clone();
        self.not_revoked(&id, &i.source)?;
        let _edit = self.edits.lock().expect("edits");
        // Judged again under the lock: another origin, a command or a version installed since the stage refuses it.
        let now = self.judgment(&i.manifest, &i.source)?;
        if judged.is_some_and(|e| *e != now) {
            return Err(refused("what is installed changed since this was staged: stage it again"));
        }
        let before = self.row(&id);
        if i.delete_old_data && before.as_ref().is_some_and(|r| r.state == RowState::Removed) {
            self.delete_data(&id)?;
        }
        let before = self.row(&id);
        let commit = match &i.source {
            PluginSource::Linked { .. } | PluginSource::Bundled { .. } => None,
            PluginSource::Git { commit, .. } | PluginSource::Index { commit, .. } => Some(commit.clone()),
        };
        if let Some(fetched) = i.package {
            let commit = commit.as_deref().unwrap_or_default();
            let target = self.dirs.packages.join(&id.0).join(format!("{}-{commit}", i.manifest.version));
            super::install::place_package(&fetched, &target).map_err(failed)?;
            self.bury(&fetched.stage);
        }
        let mut on = before.as_ref().filter(|r| r.state != RowState::Removed).map(|r| r.on.clone()).unwrap_or_default();
        let guests =
            before.as_ref().filter(|r| r.state != RowState::Removed).map(|r| r.guests.clone()).unwrap_or_default();
        if let Some(p) = &i.enable_in {
            if self.model.project(p).is_none() {
                return Err(refused("no such project"));
            }
            on.insert(p.clone());
        }
        // A bundled plugin's first use turns it on everywhere: it ships with agentloft, approved once.
        if matches!(i.source, PluginSource::Bundled { .. }) && on.is_empty() {
            on.extend(self.live_projects()?);
        }
        if !on.is_empty()
            && let Some(taken) = self.agent_taken(&id, &i.manifest)
        {
            return Err(agent_clash(taken));
        }
        // Revoked, it was on nowhere: its views closed then.
        let was_on =
            before.as_ref().filter(|r| !matches!(r.state, RowState::Removed | RowState::Revoked)).map(|r| &r.on);
        let came_on = on.iter().filter(|p| !was_on.is_some_and(|was| was.contains(*p))).cloned().collect();
        let row = PluginRow {
            id: id.clone(),
            version: i.manifest.version.clone(),
            commit,
            // A kept row from another source hands its data on (the person chose to keep it): the new source is the
            // origin from now on, so its next update is not refused as another origin's.
            first_source: before
                .as_ref()
                .filter(|r| r.state != RowState::Removed)
                .map_or_else(|| i.source.clone(), |r| r.first_source.clone()),
            source: i.source,
            manifest: Some((Arc::new(i.manifest), i.hash)),
            state: RowState::Ok,
            revoked_reason: None,
            tag_moved: None,
            approved_at: Some(self.clock.now().0),
            on,
            guests,
            off_for_new: before.as_ref().is_some_and(|r| r.state != RowState::Removed && r.off_for_new),
        };
        self.pending.lock().expect("pending").remove(&id);
        match before.filter(|r| r.state != RowState::Removed) {
            Some(was) => self.put_update(row.clone(), was.manifest.as_ref().map(|(m, _)| &**m))?,
            None => self.put_and(row.clone(), |rules| {
                let openers = row.manifest.as_ref().map(|(m, _)| m.contributes.openers.as_slice());
                rules.install(&id, openers.unwrap_or_default(), i.open_types);
            })?,
        }
        self.drop_stages(&id);
        Ok((row, came_on))
    }

    /// Accepts a linked plugin's waiting manifest (the person approved it).
    pub fn approve_pending(&self, id: &PluginId, hash: &str) -> Result<PluginRow, WireError> {
        let _edit = self.edits.lock().expect("edits");
        let (manifest, h) = self.pending(id).ok_or_else(|| refused("nothing waits for approval"))?;
        if h != hash {
            return Err(refused("the manifest changed since it was staged: stage it again"));
        }
        // Another plugin may have taken one of its commands while the change waited.
        if let Some(clash) = super::install::command_clash(
            &id.0,
            manifest.contributes.commands.iter().map(|c| c.name.as_str()),
            &self.other_commands(id),
        ) {
            return Err(refused(format!("the command {} is taken", clash.command)));
        }
        let mut row = self.installed_row(id)?;
        if !row.on.is_empty()
            && let Some(taken) = self.agent_taken(id, &manifest)
        {
            return Err(agent_clash(taken));
        }
        row.version = manifest.version.clone();
        let was = row.manifest.replace((manifest, h));
        row.state = RowState::Ok;
        row.approved_at = Some(self.clock.now().0);
        self.pending.lock().expect("pending").remove(id);
        self.put_update(row.clone(), was.as_ref().map(|(m, _)| &**m))?;
        self.drop_stages(id);
        Ok(row)
    }

    /// Turns a plugin on or off in a project, or in every live project (`None`). Answers the projects it changed.
    pub fn enable(&self, id: &PluginId, project: Option<&ProjectId>, on: bool) -> Result<Vec<ProjectId>, WireError> {
        let _edit = self.edits.lock().expect("edits");
        self.enable_held(id, project, on)
    }

    /// [`Plugins::enable`], under the `edits` lock its caller holds.
    fn enable_held(&self, id: &PluginId, project: Option<&ProjectId>, on: bool) -> Result<Vec<ProjectId>, WireError> {
        let mut row = self.installed_row(id)?;
        if row.state == RowState::Revoked && on {
            return Err(refused(format!("its index revoked it: {}", row.revoked_reason.clone().unwrap_or_default())));
        }
        let targets: Vec<ProjectId> = match project {
            Some(p) => {
                if self.model.project(p).is_none() {
                    return Err(refused("no such project"));
                }
                vec![p.clone()]
            }
            None => self.live_projects()?,
        };
        if on
            && let Some((m, _)) = &row.manifest
            && let Some(taken) = self.agent_taken(id, m)
        {
            return Err(agent_clash(taken));
        }
        let mut changed = Vec::new();
        for p in targets {
            let did = if on { row.on.insert(p.clone()) } else { row.on.remove(&p) };
            if !on {
                row.guests.remove(&p);
            }
            if did {
                changed.push(p);
            }
        }
        // Off everywhere keeps it off in projects added later, until it is on everywhere again: one project's switch says
        // nothing of those.
        let off_for_new = if project.is_none() { !on } else { row.off_for_new };
        if !changed.is_empty() || off_for_new != row.off_for_new {
            row.off_for_new = off_for_new;
            self.put(row)?;
        }
        Ok(changed)
    }

    fn live_projects(&self) -> Result<Vec<ProjectId>, WireError> {
        let ids: Vec<String> = self
            .store
            .read(|c| c.prepare("SELECT id FROM projects")?.query_map([], |r| r.get(0))?.collect())
            .map_err(failed)?;
        Ok(ids.into_iter().map(ProjectId).filter(|p| self.model.project(p).is_some()).collect())
    }

    /// A project is being removed: no plugin is on in it or shown to its guests any more, and its picks go. Answers
    /// the plugins that were on there, each with whether it is still on anywhere.
    pub fn project_removed(&self, project: &ProjectId) -> Result<Vec<(PluginId, bool)>, WireError> {
        let _edit = self.edits.lock().expect("edits");
        let mut was_on = Vec::new();
        for mut row in self.installed() {
            let on = row.on.remove(project);
            if on || row.guests.remove(project) {
                let still = !row.on.is_empty();
                let id = row.id.clone();
                self.put(row)?;
                if on {
                    was_on.push((id, still));
                }
            }
        }
        let services: Vec<String> = {
            let picks = self.picks.lock().expect("picks");
            picks.iter().filter(|(p, _, _)| p == project).map(|(_, s, _)| s.clone()).collect()
        };
        for service in services {
            self.store.write(|tx| rows::set_pick(tx, project, &service, None)).map_err(failed)?;
        }
        self.picks.lock().expect("picks").retain(|(p, _, _)| p != project);
        self.ticks.send_modify(|t| *t = t.wrapping_add(1));
        Ok(was_on)
    }

    /// Lets a project's guests see a guest-aware plugin that is on there, or stops them.
    pub fn visibility(&self, id: &PluginId, project: &ProjectId, guests: bool) -> Result<(), WireError> {
        let _edit = self.edits.lock().expect("edits");
        let mut row = self.installed_row(id)?;
        if guests {
            let aware = row.manifest.as_ref().is_some_and(|(m, _)| m.guests.as_ref().is_some_and(|g| g.aware));
            if !aware {
                return Err(refused("this plugin was not written for guests"));
            }
            if !row.on.contains(project) {
                return Err(refused("the plugin is off in this project"));
            }
        }
        let changed = if guests { row.guests.insert(project.clone()) } else { row.guests.remove(project) };
        if changed {
            self.put(row)?;
        }
        Ok(())
    }

    /// The projects it is marked visible in whose guests the closure still keeps it from, with what holds it back.
    pub fn guests_held_by(&self, id: &PluginId) -> Vec<GuestsHeldBy> {
        let records = self.records.plugins();
        let Some(me) = records.iter().find(|r| &r.id == id) else { return Vec::new() };
        me.guests
            .iter()
            .filter_map(|project| {
                let by = super::closure::held_by(records.iter().map(|r| r.as_ref()), project, id);
                (!by.is_empty()).then(|| GuestsHeldBy { project: project.clone(), by: by.into_iter().collect() })
            })
            .collect()
    }

    /// Picks the provider of a service in a project (`None`: the default rule).
    pub fn pick(&self, project: &ProjectId, service: &str, provider: Option<&PluginId>) -> Result<(), WireError> {
        if self.model.project(project).is_none() {
            return Err(refused("no such project"));
        }
        if let Some(p) = provider {
            let provides =
                self.records.plugin(p).is_some_and(|r| r.on.contains(project) && provides(&r.manifest, service));
            if !provides {
                return Err(refused("that plugin does not provide this service in the project"));
            }
        }
        self.store.write(|tx| rows::set_pick(tx, project, service, provider)).map_err(failed)?;
        let mut picks = self.picks.lock().expect("picks");
        picks.retain(|(p, s, _)| !(p == project && s == service));
        if let Some(prov) = provider {
            picks.push((project.clone(), service.to_string(), prov.clone()));
        }
        drop(picks);
        self.ticks.send_modify(|t| *t = t.wrapping_add(1));
        Ok(())
    }

    /// Uninstalls: the package (not a linked folder), where it is on, guests, picks, settings and their grants go;
    /// its storage, data folder and secrets stay unless `delete_data`.
    pub fn uninstall(&self, id: &PluginId, delete_data: bool) -> Result<(), WireError> {
        let done = {
            let _edit = self.edits.lock().expect("edits");
            let row = self.installed_row(id)?;
            if matches!(row.source, PluginSource::Bundled { .. }) {
                return Err(refused("a bundled plugin ships with agentloft: turn it off instead"));
            }
            // Whatever changed before a failure is told: nobody keeps a picture of a plugin that is half gone.
            let done = self.uninstall_row(id, &row, delete_data);
            self.publish(id);
            self.drop_stages(id);
            done
        };
        // Its folders were moved out of the way under the lock; they are deleted with it let go.
        self.empty_trash();
        done
    }

    fn uninstall_row(&self, id: &PluginId, row: &PluginRow, delete_data: bool) -> Result<(), WireError> {
        if delete_data {
            // The data first: when it cannot go (the secret store cannot be written), the plugin stays installed and
            // the uninstall can be tried again, and no later install of the id finds what this one left.
            self.drop_data_files(id)?;
            self.delete_row(id)?;
        } else {
            let gone = |tx: &rusqlite::Transaction<'_>| {
                rows::remove_keeping_data(tx, id)?;
                change_rules(tx, |rules| rules.uninstall(id, false))
            };
            self.store.write(gone).map_err(failed)?;
            // Its log is kept with its data, and says how it ended (a log only: none is made for this).
            let log = self.dirs.logs.join(format!("{}.log", id.0));
            if log.exists()
                && let Ok(mut log) = super::log::PluginLog::open(&self.dirs.logs, id)
            {
                log.write(self.clock.now(), None, super::log::Source::Agentloft, "uninstalled");
            }
            let mut removed = row.clone();
            removed.manifest = None;
            removed.state = RowState::Removed;
            removed.revoked_reason = None;
            removed.tag_moved = None;
            removed.on.clear();
            removed.guests.clear();
            self.rows.lock().expect("rows").insert(id.clone(), removed);
        }
        // Its settings and grants went in the row's own transaction: only the cache is left, and nothing after the
        // row is written can fail and skip the rest (the views, the notices, the audit line).
        self.settings.forget_loaded(&id.0);
        self.picks.lock().expect("picks").retain(|(_, _, p)| p != id);
        self.pending.lock().expect("pending").remove(id);
        if !matches!(row.source, PluginSource::Linked { .. }) {
            self.bury(&self.dirs.packages.join(&id.0));
        }
        Ok(())
    }

    /// Deletes what a removed plugin kept (before another source installs the id, when the person said so): the
    /// data first, the row after, so a failure keeps the row and its choice.
    fn delete_data(&self, id: &PluginId) -> Result<(), WireError> {
        self.drop_data_files(id)?;
        self.delete_row(id)
    }

    /// Its row goes with everything the store has of it, what the person chose to open with it included.
    fn delete_row(&self, id: &PluginId) -> Result<(), WireError> {
        let gone = |tx: &rusqlite::Transaction<'_>| {
            rows::delete(tx, id)?;
            change_rules(tx, |rules| rules.uninstall(id, true))
        };
        self.store.write(gone).map_err(failed)?;
        self.rows.lock().expect("rows").remove(id);
        self.storage.forget(&id.0);
        Ok(())
    }

    /// The secrets first, the one part that can refuse (a locked or unwritable store); then the data folder. Its
    /// storage goes with its rows, and the cache of it after them.
    fn drop_data_files(&self, id: &PluginId) -> Result<(), WireError> {
        self.secrets.delete_plugin(&id.0).map_err(super::secret_store::wire)?;
        self.bury(&self.dirs.data.join(&id.0));
        // Its backends' own folders hold what Deno keeps for it (its localStorage): the app's and every project's.
        let host = |name: &str| name == id.0 || name.strip_prefix(&id.0).is_some_and(|rest| rest.starts_with('@'));
        for entry in std::fs::read_dir(&self.dirs.hosts).into_iter().flatten().flatten() {
            if entry.file_name().to_str().is_some_and(host) {
                self.bury(&entry.path());
            }
        }
        // Its log is its data too: the file and the one rotated before it.
        for name in [format!("{}.log", id.0), format!("{}.log.1", id.0)] {
            let _ = std::fs::remove_file(self.dirs.logs.join(name));
        }
        Ok(())
    }

    /// Its index revoked it: nothing of it runs from now on, and the reason is kept.
    pub fn revoke(&self, id: &PluginId, reason: &str) -> Result<(), WireError> {
        let _edit = self.edits.lock().expect("edits");
        let mut row = self.installed_row(id)?;
        row.state = RowState::Revoked;
        row.revoked_reason = Some(crate::label::clean(reason).chars().take(300).collect());
        self.put(row)
    }

    /// A refetch of the pinned tag found another commit.
    pub fn tag_moved(&self, id: &PluginId, commit: &str) -> Result<(), WireError> {
        let _edit = self.edits.lock().expect("edits");
        let mut row = self.installed_row(id)?;
        row.tag_moved = Some(commit.to_string());
        self.put(row)
    }
}

fn provides(m: &Manifest, service: &str) -> bool {
    m.contributes.services.as_ref().is_some_and(|s| s.provides.contains_key(service))
}

/// Removes a folder the daemon made read only (a backend's own folder): each folder gets its write bit back first, links
/// never followed.
impl Plugins {
    /// `plugins/trash`: folders on their way out, beside the ones they came from (one file system, so a move is a
    /// rename).
    fn trash(&self) -> PathBuf {
        self.dirs.staging.with_file_name("trash")
    }

    /// Takes `path` out of the way under the edit lock, a rename into the trash, so the delete itself runs once the
    /// lock is let go ([`Self::empty_trash`]). One that cannot be moved is deleted here, as before.
    fn bury(&self, path: &Path) {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        static BURIED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let Ok(meta) = std::fs::symlink_metadata(path) else { return };
        if meta.is_dir() {
            // A folder moved to another parent has its `..` rewritten: it must be writable itself (a backend's is
            // sealed).
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
        }
        let trash = self.trash();
        let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&trash);
        let n = BURIED.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let when = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let to = trash.join(format!("{when}-{n}-{name}"));
        let gone = match std::fs::rename(path, &to) {
            Ok(()) => {
                self.doomed.lock().expect("doomed").push(to);
                return;
            }
            Err(_) if meta.is_dir() => remove_sealed(path),
            Err(_) => std::fs::remove_file(path),
        };
        if let Err(e) = gone {
            eprintln!("plugins: {} stays: {e}", path.display());
        }
    }

    /// Deletes what was moved into the trash; called with the edit lock let go.
    fn empty_trash(&self) {
        let doomed = std::mem::take(&mut *self.doomed.lock().expect("doomed"));
        #[cfg(test)]
        if !doomed.is_empty() {
            let free = self.edits.try_lock().is_ok();
            self.emptied_unlocked.lock().expect("emptied").push(free);
        }
        for path in doomed {
            if let Err(e) = remove_sealed(&path) {
                eprintln!("plugins: a removed folder stays in {}: {e}", path.display());
            }
        }
    }
}

fn remove_sealed(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    /// How deep its folders are opened: what a backend writes there is its own, so a tree deeper than this (a plugin
    /// making one to make the walk run out of stack) stops being opened and its sealed part stays, said in the log.
    const OPEN_DEPTH: usize = 128;
    fn open_up(dir: &Path, depth: usize) {
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        if depth == 0 {
            return;
        }
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                open_up(&entry.path(), depth - 1);
            }
        }
    }
    if !std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) {
        return Ok(());
    }
    open_up(dir, OPEN_DEPTH);
    std::fs::remove_dir_all(dir)
}

/// A folder never linked, as the person's words: one that is the home folder, holds it, holds the data folder, or is
/// the data folder or inside it (a backend reads its package folder). `real` is a real path; the others are made real here.
pub fn too_wide(real: &Path, home: Option<&Path>, data: &Path) -> Result<(), WireError> {
    let holds = |inner: Option<&Path>| inner.and_then(|p| p.canonicalize().ok()).is_some_and(|p| p.starts_with(real));
    if holds(home) || holds(Some(data)) {
        return Err(refused(
            "agentloft does not link your home folder or a folder that holds it; link the plugin's own folder.",
        ));
    }
    // Nor the data folder or anything in it (another plugin's data, a package, the store's own folder).
    if data.canonicalize().is_ok_and(|data| real.starts_with(data)) {
        return Err(refused(
            "agentloft does not link its own data folder or a folder inside it; link the plugin's own folder.",
        ));
    }
    Ok(())
}

fn canonical(path: &Path) -> Option<PathBuf> {
    path.canonicalize().ok()
}

impl Registry for Plugins {
    fn record(&self, id: &PluginId) -> Option<Arc<PluginRecord>> {
        self.records.plugin(id)
    }

    fn on_in(&self, project: &ProjectId) -> Vec<PluginId> {
        self.records.plugins().iter().filter(|r| r.on.contains(project)).map(|r| r.id.clone()).collect()
    }

    fn kept(&self) -> Vec<PluginId> {
        self.records.plugins().iter().filter(|r| r.keeps_running()).map(|r| r.id.clone()).collect()
    }

    fn package_dir(&self, id: &PluginId) -> Option<PathBuf> {
        let row = self.row(id).filter(|r| r.state != RowState::Removed)?;
        match &row.source {
            // A linked or bundled plugin runs from its own folder: nothing of it is copied into `packages/`.
            PluginSource::Linked { path } | PluginSource::Bundled { path } => Some(PathBuf::from(path)),
            _ => Some(self.dirs.packages.join(&id.0).join(format!("{}-{}", row.version, row.commit?))),
        }
    }

    fn data_dir(&self, id: &PluginId, project: Option<&ProjectId>) -> Option<PathBuf> {
        self.row(id).filter(|r| r.state != RowState::Removed)?;
        let root = self.dirs.data.join(&id.0);
        Some(match project {
            None => root,
            Some(p) => root.join("projects").join(&p.0),
        })
    }

    fn setting_root(&self, id: &PluginId, project: Option<&ProjectId>, key: &str) -> Option<Granted> {
        let record = self.records.plugin(id)?;
        let root = format!("$setting:{key}");
        let declared = record.manifest.capabilities.files.iter().find(|f| f.root == root)?;
        let granted = self.settings.granted(&id.0, project.map(|p| p.0.as_str())).ok()?;
        let (_, grant) = granted
            .into_iter()
            .find(|(k, g)| k == key && matches!(g.kind, GrantKind::FolderRead | GrantKind::FolderWrite))?;
        Some(Granted {
            path: canonical(Path::new(&grant.value))?,
            write: grant.kind == GrantKind::FolderWrite && declared.access == Access::Write,
            also: declared.also.clone(),
        })
    }

    fn net_hosts(&self, id: &PluginId, project: Option<&ProjectId>) -> Vec<String> {
        let Some(record) = self.records.plugin(id) else { return Vec::new() };
        let net = &record.manifest.capabilities.net;
        let mut hosts = super::ports::literal_hosts(net);
        // A field that is a server's address now is the daemon's to ask, whatever it held as a host.
        let servers: Vec<&str> = super::server::settings_of(&record.manifest).collect();
        let keys: Vec<&str> =
            net.iter().filter_map(|h| h.strip_prefix("$setting:")).filter(|k| !servers.contains(k)).collect();
        if !keys.is_empty() {
            let granted = self.settings.granted(&id.0, project.map(|p| p.0.as_str())).unwrap_or_default();
            for (key, grant) in granted {
                if grant.kind == GrantKind::Host && keys.contains(&key.as_str()) && !hosts.contains(&grant.value) {
                    hosts.push(grant.value);
                }
            }
        }
        hosts
    }

    fn project_root(&self, id: &PluginId, project: &ProjectId) -> Option<Granted> {
        let record = self.records.plugin(id)?;
        if !record.on.contains(project) {
            return None;
        }
        let declared = record.manifest.capabilities.files.iter().find(|f| f.root == "$project")?;
        let folder = self.model.project(project)?.folder;
        Some(Granted {
            path: canonical(&folder)?,
            write: declared.access == Access::Write,
            also: declared.also.clone(),
        })
    }

    fn provider(&self, project: &ProjectId, service: &str) -> Option<PluginId> {
        let offering: BTreeSet<PluginId> = self
            .records
            .plugins()
            .iter()
            .filter(|r| r.on.contains(project) && provides(&r.manifest, service))
            .map(|r| r.id.clone())
            .collect();
        let picked = self
            .picks
            .lock()
            .expect("picks")
            .iter()
            .find(|(p, s, _)| p == project && s == service)
            .map(|(_, _, prov)| prov.clone());
        match picked {
            Some(p) if offering.contains(&p) => Some(p),
            _ => offering.into_iter().next(),
        }
    }

    fn command(&self, name: &str) -> Option<PluginId> {
        self.commands.lock().expect("commands").get(name).cloned()
    }

    fn reload_linked(&self, id: &PluginId) -> Result<Reloaded, WireError> {
        // The folder is read first, with no lock (its walk can take a while); the row is read again after, under
        // the edit lock, so a change made meanwhile is the one this builds on.
        let path = match self.installed_row(id)?.source {
            PluginSource::Linked { path } | PluginSource::Bundled { path } => path,
            PluginSource::Git { .. } | PluginSource::Index { .. } => return Ok(Reloaded::Current),
        };
        // Linked before the link refused such folders: refused at each start until its own folder is linked.
        let real = Path::new(&path).canonicalize().unwrap_or_else(|_| PathBuf::from(&path));
        // One in a bundled root is agentloft's own: an installed daemon and its plugins are inside the data folder.
        let bundled = super::install::is_bundled(&real, &self.roots);
        if !bundled {
            too_wide(&real, super::home::home().as_deref(), &self.data)?;
        }
        // Read as it was linked: a folder in a bundled root keeps its reserved id at each start.
        let (manifest, hash) = read_manifest(Path::new(&path), bundled)?;
        if manifest.id != *id {
            return Err(refused("the folder's plugin.json names another id"));
        }
        let _edit = self.edits.lock().expect("edits");
        let row = self.installed_row(id)?;
        if !matches!(&row.source, PluginSource::Linked { path: now } | PluginSource::Bundled { path: now } if *now == path)
        {
            return Ok(Reloaded::Current);
        }
        let (current, current_hash) = row.manifest.clone().ok_or_else(|| refused("no such plugin"))?;
        if hash == current_hash {
            self.pending.lock().expect("pending").remove(id);
            // Put back to what was approved: nothing waits any more.
            if row.state == RowState::NeedsApproval {
                let mut row = row;
                row.state = RowState::Ok;
                self.put(row)?;
            }
            return Ok(Reloaded::Current);
        }
        if let Some(clash) = super::install::command_clash(
            &id.0,
            manifest.contributes.commands.iter().map(|c| c.name.as_str()),
            &self.other_commands(id),
        ) {
            return Err(refused(format!("the command {} is taken", clash.command)));
        }
        if !row.on.is_empty()
            && let Some(taken) = self.agent_taken(id, &manifest)
        {
            return Err(agent_clash(taken));
        }
        if super::words::widening(&current, &manifest).is_empty() {
            let mut row = row;
            row.version = manifest.version.clone();
            row.manifest = Some((Arc::new(manifest), hash));
            row.state = RowState::Ok;
            self.pending.lock().expect("pending").remove(id);
            self.put_update(row, Some(&current))?;
            return Ok(Reloaded::Current);
        }
        self.pending.lock().expect("pending").insert(id.clone(), (Arc::new(manifest), hash));
        if row.state != RowState::NeedsApproval {
            let mut row = row;
            row.state = RowState::NeedsApproval;
            self.put(row)?;
        }
        Ok(Reloaded::NeedsApproval)
    }

    fn changes(&self) -> watch::Receiver<u64> {
        self.ticks.subscribe()
    }

    fn manager(&self) -> Option<Arc<Plugins>> {
        self.me.upgrade()
    }
}

#[cfg(test)]
mod tests;
