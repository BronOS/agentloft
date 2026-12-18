//! Installs: the stages waiting for approval, and the folders a plugin lives in.
//!
//! A stage is in memory only: it lasts ten minutes, at most eight are open, and only the identity that made it may
//! read, approve or discard it. Approval takes the stage out, so it is approved once. `staging/` is emptied at start,
//! since no stage outlives the daemon.
//!
//! Folders under `<data>/plugins/`: `packages/<id>/<version>-<commit>/` (written once, never changed),
//! `data/<id>/`, `logs/`, `staging/`. Plugins with an `agentloft.` id come only from the bundled root beside the
//! daemon, checked by real path.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::git::{EntryKind, Git, GitError, INSTALL_LIMITS, Ref, SourceUrl, check_tree, tag_ok};
use super::package::{LinkOut, no_link_out};

/// How long a stage waits for approval.
pub const STAGE_TTL: Duration = Duration::from_secs(10 * 60);
/// How many stages may be open at once.
pub const MAX_STAGES: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StageError {
    /// Eight are open.
    Limited,
    /// No such stage: never made, expired, approved or discarded, or made by someone else (one answer for all, so a
    /// stage id says nothing to another identity).
    Unknown,
}

struct Open<T, O> {
    owner: O,
    until: Instant,
    item: T,
}

/// The open stages; `O` is who made one, `T` what it holds. The clock is passed in, so tests need no sleeping.
pub struct Stages<T, O> {
    open: HashMap<String, Open<T, O>>,
}

impl<T, O> Default for Stages<T, O> {
    fn default() -> Self {
        Stages { open: HashMap::new() }
    }
}

impl<T, O: PartialEq> Stages<T, O> {
    fn sweep(&mut self, now: Instant) {
        self.open.retain(|_, s| now < s.until);
    }

    /// Keeps `item` and answers its new id (128 random bits, hex).
    pub fn add(&mut self, owner: O, item: T, now: Instant) -> Result<String, StageError> {
        self.sweep(now);
        if self.open.len() >= MAX_STAGES {
            return Err(StageError::Limited);
        }
        let id = format!("{:032x}", rand::random::<u128>());
        self.open.insert(id.clone(), Open { owner, until: now + STAGE_TTL, item });
        Ok(id)
    }

    pub fn get(&mut self, owner: &O, id: &str, now: Instant) -> Result<&T, StageError> {
        self.sweep(now);
        match self.open.get(id) {
            Some(s) if s.owner == *owner => Ok(&s.item),
            _ => Err(StageError::Unknown),
        }
    }

    /// Takes the stage out (to approve or discard it).
    pub fn take(&mut self, owner: &O, id: &str, now: Instant) -> Result<T, StageError> {
        self.get(owner, id, now)?;
        Ok(self.open.remove(id).expect("checked").item)
    }

    /// Drops every stage `gone` matches (an identity signed out, a plugin uninstalled).
    pub fn drop_where(&mut self, gone: impl Fn(&O, &T) -> bool) {
        self.open.retain(|_, s| !gone(&s.owner, &s.item));
    }

    pub fn len(&self) -> usize {
        self.open.len()
    }

    pub fn is_empty(&self) -> bool {
        self.open.is_empty()
    }
}

/// The plugin folders under `<data>/plugins`.
#[derive(Debug, Clone)]
pub struct Folders {
    pub root: PathBuf,
}

impl Folders {
    pub fn new(data: &Path) -> Folders {
        Folders { root: data.join("plugins") }
    }

    pub fn packages(&self) -> PathBuf {
        self.root.join("packages")
    }

    /// One installed version's package: `packages/<id>/<version>-<commit>`. The id and version were checked by the
    /// manifest's rules and the commit is hex, so neither can leave the folder.
    pub fn package(&self, id: &str, version: &str, commit: &str) -> PathBuf {
        self.packages().join(id).join(format!("{version}-{commit}"))
    }

    pub fn data(&self, id: &str) -> PathBuf {
        self.root.join("data").join(id)
    }

    pub fn logs(&self) -> PathBuf {
        self.root.join("logs")
    }

    pub fn staging(&self) -> PathBuf {
        self.root.join("staging")
    }

    /// Makes the folders (0700) and empties `staging/`. Called once at start.
    pub fn prepare(&self) -> std::io::Result<()> {
        use std::os::unix::fs::DirBuilderExt;
        let staging = self.staging();
        if staging.exists() {
            std::fs::remove_dir_all(&staging)?;
        }
        for dir in [self.root.clone(), self.packages(), self.root.join("data"), self.logs(), staging] {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
        }
        Ok(())
    }
}

/// Where bundled plugins may be, for the daemon at `exe`: `<exe dir>/plugins` (a development build),
/// `<exe dir>/../lib/agentloft/plugins` (a Linux package) and `<exe dir>/../Resources/plugins` (the macOS app).
pub fn bundled_roots(exe: &Path) -> Vec<PathBuf> {
    let Some(dir) = exe.parent() else { return Vec::new() };
    vec![dir.join("plugins"), dir.join("../lib/agentloft/plugins"), dir.join("../Resources/plugins")]
}

/// Whether `folder` is inside one of `roots`, by real path (a link into a bundled root does not count as one).
pub fn is_bundled(folder: &Path, roots: &[PathBuf]) -> bool {
    let Ok(real) = folder.canonicalize() else { return false };
    if folder.is_symlink() {
        return false;
    }
    roots.iter().filter_map(|r| r.canonicalize().ok()).any(|root| real.starts_with(&root) && real != root)
}

pub use super::index::reserved;

/// The manifest's file in a package.
pub const MANIFEST: &str = "plugin.json";
/// The largest manifest.
pub const MAX_MANIFEST: u64 = 256 * 1024;

/// A git tag fetched, checked and checked out into `staging/`, not yet approved.
#[derive(Debug)]
pub struct FetchedPackage {
    pub commit: String,
    /// The checked-out files: `<stage>/package`.
    pub dir: PathBuf,
    /// This fetch's own folder under `staging/`; removed on discard.
    pub stage: PathBuf,
    pub manifest: Vec<u8>,
    /// sha256 of the manifest's bytes, hex: what an approval binds to.
    pub manifest_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FetchError {
    Git(GitError),
    /// The tag names another commit than the pin.
    TagMoved {
        commit: String,
    },
    NoManifest,
    LinkOut(String),
    Io(String),
}

impl std::fmt::Display for FetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FetchError::Git(e) => e.fmt(f),
            FetchError::TagMoved { commit } => write!(f, "the tag moved: it now names commit {commit}"),
            FetchError::NoManifest => write!(f, "the package has no {MANIFEST}"),
            FetchError::LinkOut(what) => write!(f, "the package has a link out of it: {what}"),
            FetchError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl From<GitError> for FetchError {
    fn from(e: GitError) -> Self {
        FetchError::Git(e)
    }
}

/// sha256, hex.
pub fn hash(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn io(e: std::io::Error) -> FetchError {
    FetchError::Io(e.to_string())
}

fn link_out(e: LinkOut) -> FetchError {
    FetchError::LinkOut(match e {
        LinkOut::Leaves { path } | LinkOut::Dangling { path } | LinkOut::Special { path } => path.display().to_string(),
        LinkOut::Unreadable { path, error } => format!("{}: {error}", path.display()),
    })
}

/// Fetches `tag` of `url` into a new folder under `staging`, refuses it unless it passes every check (the pin when
/// given, the tree's caps and paths, a manifest, no link out after checkout), and answers it. Blocking: run it off
/// the async threads. On any refusal the folder is removed.
pub fn fetch_package(
    git: &dyn Git,
    url: &SourceUrl,
    tag: &str,
    pin: Option<&str>,
    staging: &Path,
    deadline: Instant,
) -> Result<FetchedPackage, FetchError> {
    tag_ok(tag)?;
    let stage = staging.join(format!("{:032x}", rand::random::<u128>()));
    std::fs::create_dir_all(&stage).map_err(io)?;
    let out = fetch_into(git, url, tag, pin, &stage, deadline);
    if out.is_err() {
        let _ = std::fs::remove_dir_all(&stage);
    }
    out
}

fn fetch_into(
    git: &dyn Git,
    url: &SourceUrl,
    tag: &str,
    pin: Option<&str>,
    stage: &Path,
    deadline: Instant,
) -> Result<FetchedPackage, FetchError> {
    let repo = stage.join("repo");
    std::fs::create_dir(&repo).map_err(io)?;
    let fetched = git.fetch(url, &Ref::Tag(tag.to_string()), &repo, deadline, INSTALL_LIMITS.bytes)?;
    if let Some(pin) = pin
        && pin != fetched.commit
    {
        return Err(FetchError::TagMoved { commit: fetched.commit });
    }
    check_tree(&fetched.entries, INSTALL_LIMITS)?;
    if !fetched.entries.iter().any(|e| e.path == MANIFEST && matches!(e.kind, EntryKind::File { .. })) {
        return Err(FetchError::NoManifest);
    }
    let manifest = git.read(&repo, &fetched.commit, MANIFEST, MAX_MANIFEST, deadline)?;
    let dir = stage.join("package");
    std::fs::create_dir(&dir).map_err(io)?;
    git.checkout(&repo, &fetched.commit, &dir, deadline)?;
    no_link_out(&dir).map_err(link_out)?;
    // What was checked out must be what was read: the manifest is read once more from the files.
    if std::fs::read(dir.join(MANIFEST)).map_err(io)? != manifest {
        return Err(FetchError::NoManifest);
    }
    let manifest_hash = hash(&manifest);
    Ok(FetchedPackage { commit: fetched.commit, dir, stage: stage.to_path_buf(), manifest, manifest_hash })
}

/// Moves an approved package to its place under `packages/`, which is never changed after; the staging folder goes.
/// A package already there (the same version and commit) is kept as it is.
pub fn keep_package(fetched: FetchedPackage, target: &Path) -> std::io::Result<PathBuf> {
    if !target.exists() {
        if let Some(parent) = target.parent() {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(parent)?;
        }
        std::fs::rename(&fetched.dir, target)?;
    }
    std::fs::remove_dir_all(&fetched.stage)?;
    Ok(target.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stage_expires_after_ten_minutes() {
        let mut stages = Stages::default();
        let t0 = Instant::now();
        let id = stages.add("owner", 1, t0).unwrap();
        assert_eq!(stages.get(&"owner", &id, t0 + STAGE_TTL - Duration::from_secs(1)), Ok(&1));
        assert_eq!(stages.get(&"owner", &id, t0 + STAGE_TTL), Err(StageError::Unknown));
        assert!(stages.is_empty());
    }

    #[test]
    fn a_ninth_stage_is_limited() {
        let mut stages = Stages::default();
        let t0 = Instant::now();
        let ids: Vec<_> = (0..MAX_STAGES).map(|i| stages.add("owner", i, t0).unwrap()).collect();
        assert_eq!(stages.add("owner", 9, t0), Err(StageError::Limited));
        stages.take(&"owner", &ids[0], t0).unwrap();
        stages.add("owner", 9, t0).unwrap();
        stages.add("owner", 10, t0 + STAGE_TTL).unwrap();
        assert_eq!(stages.len(), 1, "expired ones make room");
    }

    #[test]
    fn a_stage_is_approved_once_and_only_by_its_maker() {
        let mut stages = Stages::default();
        let t0 = Instant::now();
        let id = stages.add("device-a", "staged", t0).unwrap();
        assert_eq!(id.len(), 32);
        assert_eq!(stages.get(&"device-b", &id, t0), Err(StageError::Unknown), "bound to who made it");
        assert_eq!(stages.take(&"device-b", &id, t0), Err(StageError::Unknown));
        assert_eq!(stages.take(&"device-a", &id, t0), Ok("staged"));
        assert_eq!(stages.take(&"device-a", &id, t0), Err(StageError::Unknown), "approved once");
    }

    #[test]
    fn staging_is_emptied_at_start() {
        let dir = tempfile::tempdir().unwrap();
        let folders = Folders::new(dir.path());
        folders.prepare().unwrap();
        std::fs::write(folders.staging().join("left-over"), b"x").unwrap();
        std::fs::create_dir(folders.data("dev.a.b")).unwrap();
        folders.prepare().unwrap();
        assert_eq!(std::fs::read_dir(folders.staging()).unwrap().count(), 0);
        assert!(folders.data("dev.a.b").exists(), "data stays");
        assert_eq!(folders.package("dev.a.b", "1.2.0", "abc"), dir.path().join("plugins/packages/dev.a.b/1.2.0-abc"));
    }

    #[test]
    fn a_reserved_id_outside_the_bundled_root_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        let bundled = bin.join("plugins/agentloft.git");
        std::fs::create_dir_all(&bundled).unwrap();
        let elsewhere = dir.path().join("elsewhere/agentloft.git");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let roots = bundled_roots(&bin.join("agentloft-daemon"));
        assert!(is_bundled(&bundled, &roots));
        assert!(!is_bundled(&elsewhere, &roots));
        assert!(!is_bundled(&bin.join("plugins"), &roots), "the root itself is not a plugin");
        // A link from inside the root out, or to the root from outside, is judged by where it really goes.
        std::os::unix::fs::symlink(&elsewhere, bin.join("plugins/agentloft.out")).unwrap();
        assert!(!is_bundled(&bin.join("plugins/agentloft.out"), &roots));
        std::os::unix::fs::symlink(&bundled, dir.path().join("in")).unwrap();
        assert!(!is_bundled(&dir.path().join("in"), &roots), "a link is never the bundled folder itself");
        assert!(reserved("agentloft.git") && !reserved("agentloftx.git") && !reserved("dev.agentloft.git"));
    }

    fn soon() -> Instant {
        Instant::now() + Duration::from_secs(30)
    }

    fn plugin_repo() -> (crate::plugins::git::tests::Repo, String) {
        let repo = crate::plugins::git::tests::Repo::new();
        repo.write(MANIFEST, r#"{"api":2,"id":"dev.a.b"}"#);
        repo.write("main.ts", "export default {}");
        let commit = repo.commit();
        repo.git(&["tag", "-a", "v1", "-m", "v1"]);
        (repo, commit)
    }

    #[test]
    fn a_tag_is_staged_with_its_manifest_hash() {
        let (repo, commit) = plugin_repo();
        let (git, _home) = crate::plugins::git::tests::real();
        let data = tempfile::tempdir().unwrap();
        let folders = Folders::new(data.path());
        folders.prepare().unwrap();
        let got = fetch_package(&git, &repo.url(), "v1", None, &folders.staging(), soon()).unwrap();
        assert_eq!(got.commit, commit);
        assert_eq!(got.manifest, br#"{"api":2,"id":"dev.a.b"}"#);
        assert_eq!(got.manifest_hash, hash(&got.manifest));
        assert_eq!(got.manifest_hash.len(), 64);
        assert!(got.dir.join("main.ts").exists());
        let target = folders.package("dev.a.b", "1.0.0", &commit);
        keep_package(got, &target).unwrap();
        assert!(target.join("main.ts").exists());
        assert_eq!(std::fs::read_dir(folders.staging()).unwrap().count(), 0, "the stage is gone");
    }

    #[test]
    fn a_moved_tag_is_refused() {
        let (repo, first) = plugin_repo();
        repo.write("main.ts", "export default { changed: true }");
        let second = repo.commit();
        repo.git(&["tag", "-f", "-a", "v1", "-m", "moved"]);
        let (git, _home) = crate::plugins::git::tests::real();
        let staging = tempfile::tempdir().unwrap();
        let err = fetch_package(&git, &repo.url(), "v1", Some(&first), staging.path(), soon()).unwrap_err();
        assert_eq!(err, FetchError::TagMoved { commit: second });
        assert_eq!(std::fs::read_dir(staging.path()).unwrap().count(), 0, "nothing of it stays");
    }

    #[test]
    fn a_package_without_a_manifest_or_with_a_bad_tag_is_refused() {
        let repo = crate::plugins::git::tests::Repo::new();
        repo.write("main.ts", "x");
        repo.commit();
        repo.git(&["tag", "v1"]);
        let (git, _home) = crate::plugins::git::tests::real();
        let staging = tempfile::tempdir().unwrap();
        assert_eq!(
            fetch_package(&git, &repo.url(), "v1", None, staging.path(), soon()).unwrap_err(),
            FetchError::NoManifest
        );
        assert!(matches!(
            fetch_package(&git, &repo.url(), "--upload-pack=x", None, staging.path(), soon()),
            Err(FetchError::Git(GitError::BadTag))
        ));
        assert_eq!(std::fs::read_dir(staging.path()).unwrap().count(), 0);
    }
}
