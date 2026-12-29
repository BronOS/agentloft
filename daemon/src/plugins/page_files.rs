//! A view's page files and blobs, under its ticket (`/v/<ticket>/…`). The ticket is checked live at every request:
//! its holder must still be someone (a revoked device or a removed guest is nobody), and may still see the plugin (an
//! owner while it is on somewhere, a guest while it is in the guest's plugins). A page file comes only from a folder a
//! view of the manifest declares (its page's folder), by its real path, never a hidden name. A miss of any kind looks
//! the same: `None`, which the route answers 404.
//!
//! These calls block (they read files): callers run them off the async workers.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use agentloft_protocol::{BlobRef, ErrorCode, WireError};

use crate::access::{Grant, Identity};
use crate::auth::front_door::PagePaths;
use agentloft_protocol::PluginId;

use crate::plugins::ports::Blobs;
use crate::plugins::record::PluginRecord;

/// The grant an identity holds now (the daemon's one lookup).
pub type GrantOf = Arc<dyn Fn(&Identity) -> Option<Grant> + Send + Sync>;

/// What a `GET /v/<ticket>/…` serves.
#[derive(Debug)]
pub enum Got {
    /// A page file, opened beneath its package: streamed to the page, never read whole into memory.
    Page { file: std::fs::File, path: String, paths: PagePaths },
    /// A blob, opened: streamed to the page, never read whole into memory.
    Blob { file: std::fs::File, size: u64, kind: String },
}

/// Why a page's blob upload was not kept.
#[derive(Debug)]
pub enum PutRefused {
    /// An unknown or dead ticket: 404, like any miss.
    Unknown,
    Refused(WireError),
}

/// Who holds a ticket, for which plugin (`Views::holder`).
pub type HolderOf = Arc<dyn Fn(&str) -> Option<(Identity, PluginId)> + Send + Sync>;
/// An installed plugin's record and package folder (the registry's).
pub type PackageOf = Arc<dyn Fn(&PluginId) -> Option<(Arc<PluginRecord>, PathBuf)> + Send + Sync>;

pub struct PageFiles {
    pub holder: HolderOf,
    pub grant: GrantOf,
    pub package: PackageOf,
    pub blobs: Arc<dyn Blobs>,
    /// The data folder, held open since the start: refused beneath every linked package, as beneath every fenced
    /// root (n3, r3-1). None: no rule (tests only; `over` always sets it).
    pub never: Option<Arc<DataFolder>>,
}

/// agentloft's data folder for the page files: its spellings, and the folder itself held open once, so it is compared
/// by identity, never by whatever its path names on a later request (r3-1).
pub struct DataFolder {
    spellings: Vec<PathBuf>,
    held: Arc<crate::plugins::fence::Held>,
    /// Where agentloft's own plugins are: an installed daemon and its plugins are inside the data folder (ADR 0051).
    bundled: Vec<PathBuf>,
}

impl DataFolder {
    /// Opens it now (the daemon does so once, at its start). `bundled`: the bundled roots.
    pub fn open(data: &Path, bundled: Vec<PathBuf>) -> DataFolder {
        let spellings = crate::plugins::fence::OutsideRoots::new(None, data.to_path_buf()).data_spellings();
        let held = Arc::new(crate::plugins::fence::Held::open(&spellings));
        DataFolder { spellings, held, bundled }
    }
}

/// Whether a grant may load a plugin's pages now: an owner while it is on in some project, a guest while it is one of
/// the plugins its project's guests see. Nobody else.
pub fn may_see(grant: &Grant, record: &PluginRecord) -> bool {
    match grant {
        Grant::Owner { .. } | Grant::LocalShell => !record.on.is_empty(),
        Grant::Guest { project, plugins, .. } => plugins.contains(&record.id) && record.on.contains(project),
        Grant::Agent { .. } | Grant::Plugin(_) => false,
    }
}

/// Plain names only: no empty, hidden (`.`, `..`, dotfiles) or escaped segment.
fn plain(path: &str) -> bool {
    !path.is_empty()
        && path.split('/').all(|seg| !seg.is_empty() && !seg.starts_with('.') && !seg.contains(['\\', '%', '\0']))
}

fn hex128(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The package folder at `package`, opened for looking up its files through the fence. `linked`: by the plugin's recorded
/// source, whatever its path leads to by now.
pub(crate) fn package_root(
    package: &Path,
    linked: bool,
    never: Option<&DataFolder>,
) -> Option<crate::plugins::fence::Root> {
    let real = package.canonicalize().ok()?;
    let package = crate::plugins::fence::Root::open(&real, false, Vec::new()).ok()?;
    // An installed package is a copy agentloft keeps in its own data folder, under its packages, and a bundled one comes
    // with the daemon, which may be installed there too; any other package folder (a linked one) holds no part of the
    // data folder, nor sits in it (n3).
    let Some(data) = never else { return Some(package) };
    let installed = !linked
        && data.spellings.iter().any(|spelled| {
            let packages = agentloft_protocol::paths::plugin_dirs(spelled).packages;
            real.starts_with(packages.canonicalize().unwrap_or(packages))
        });
    if installed || crate::plugins::install::is_bundled(&real, &data.bundled) {
        return Some(package);
    }
    // No data folder held (it did not open at the start, or it is gone): nothing to compare against, so nothing served
    // (fails closed, as the fence port).
    data.held.check().ok()?;
    package.never_held(data.spellings.clone(), data.held.clone()).ok()
}

/// The file `rest` (`<plugin>@<version>/<path>`) names in `record`'s package at `package`, opened: the plugin and
/// version in force, a plain path inside a folder some view's page is in, whose real path (links followed) stays inside
/// that folder and inside the package (ADR 0028), and is a file. Opened beneath the package through the fence, so a
/// link swapped in after the check leads nowhere (S22).
pub fn page_file(
    record: &PluginRecord,
    package: &Path,
    rest: &str,
    never: Option<&DataFolder>,
) -> Option<(std::fs::File, String)> {
    use crate::plugins::fence::RelPath;
    let (at, path) = rest.split_once('/')?;
    if at != format!("{}@{}", record.id.0, record.manifest.version) || !plain(path) {
        return None;
    }
    let package = package_root(package, record.linked, never)?;
    let opened = package.open_at(&RelPath::parse(path).ok()?, libc::O_RDONLY).ok()?;
    let declared = record.manifest.contributes.views.iter().any(|v| {
        let folder = v.page.rsplit_once('/').map_or("", |(dir, _)| dir);
        let inside = folder.is_empty() || path.starts_with(&format!("{folder}/"));
        let root =
            RelPath::parse(folder).ok().and_then(|f| package.open_at(&f, libc::O_RDONLY | libc::O_DIRECTORY).ok());
        inside && root.is_some_and(|root| opened.real.names().starts_with(root.real.names()))
    });
    let file = std::fs::File::from(opened.fd);
    (declared && file.metadata().is_ok_and(|m| m.is_file())).then(|| (file, path.to_string()))
}

impl PageFiles {
    /// Over the daemon's hub; `grant` is the daemon's lookup.
    pub fn over(hub: &crate::plugins::Hub, grant: GrantOf, data: &Path) -> PageFiles {
        let (views, registry) = (hub.views.clone(), hub.registry.clone());
        let bundled = registry.manager().map(|m| m.bundled_roots().to_vec()).unwrap_or_default();
        PageFiles {
            holder: Arc::new(move |ticket| views.holder(ticket)),
            grant,
            package: Arc::new(move |id| Some((registry.record(id)?, registry.package_dir(id)?))),
            blobs: hub.blobs.clone(),
            never: Some(Arc::new(DataFolder::open(data, bundled))),
        }
    }

    /// The ticket's grant, plugin record and package folder, while the holder may see the plugin.
    fn live(&self, ticket: &str) -> Option<(Grant, Arc<PluginRecord>, PathBuf)> {
        if !hex128(ticket) {
            return None;
        }
        let (who, plugin) = (self.holder)(ticket)?;
        let grant = (self.grant)(&who)?;
        let (record, package) = (self.package)(&plugin)?;
        may_see(&grant, &record).then_some((grant, record, package))
    }

    /// `GET /v/<ticket>/<rest>`: a page file, or `blob/<id>`.
    /// Whether `ticket` is a guest's, or nobody's: its reads come from the guests' pool (r3-2).
    pub fn guest(&self, ticket: &str) -> bool {
        (self.holder)(ticket).is_none_or(|(who, _)| matches!(who, Identity::Guest { .. }))
    }

    pub fn get(&self, ticket: &str, rest: &str) -> Option<Got> {
        let (_, record, package) = self.live(ticket)?;
        if let Some(id) = rest.strip_prefix("blob/") {
            if !hex128(id) {
                return None;
            }
            let asked = BlobRef { id: id.to_string(), size: 0, kind: String::new() };
            let (file, blob) = self.blobs.open(&record.id, &asked)?;
            return Some(Got::Blob { file, size: u64::from(blob.size), kind: blob.kind });
        }
        let (file, path) = page_file(&record, &package, rest, self.never.as_deref())?;
        let paths = PagePaths {
            package: format!("/v/{ticket}/{}@{}/", record.id.0, record.manifest.version),
            blobs: format!("/v/{ticket}/blob"),
        };
        Some(Got::Page { file, path, paths })
    }

    /// `POST /v/<ticket>/blob?type=<kind>`: a page's upload, kept for its plugin. A guest's ticket reads only.
    pub fn put(&self, ticket: &str, kind: &str, bytes: &[u8]) -> Result<BlobRef, PutRefused> {
        self.put_from(ticket, kind, bytes.len() as u64, &mut &bytes[..])
    }

    /// `put` of `size` bytes read from `src` as they come, none held in memory (it blocks: off the async workers).
    pub fn put_from(
        &self,
        ticket: &str,
        kind: &str,
        size: u64,
        src: &mut dyn std::io::Read,
    ) -> Result<BlobRef, PutRefused> {
        let record = self.putter(ticket)?;
        self.blobs.put_from(&record.id, kind, size, src).map_err(PutRefused::Refused)
    }

    /// Whether `ticket`'s page may put a blob now: what the upload route asks before it reads a byte of the body.
    pub fn may_put(&self, ticket: &str) -> Result<(), PutRefused> {
        self.putter(ticket).map(|_| ())
    }

    fn putter(&self, ticket: &str) -> Result<Arc<PluginRecord>, PutRefused> {
        let (grant, record, _) = self.live(ticket).ok_or(PutRefused::Unknown)?;
        if matches!(grant, Grant::Guest { .. }) {
            return Err(PutRefused::Refused(WireError::new(ErrorCode::Refused, "a guest's page cannot put blobs")));
        }
        Ok(record)
    }
}

#[cfg(test)]
#[path = "page_files_tests.rs"]
pub(crate) mod tests;
