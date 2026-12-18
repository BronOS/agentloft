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

/// Whether an id is reserved for bundled plugins.
pub fn reserved(id: &str) -> bool {
    id.starts_with("agentloft.")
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
}
