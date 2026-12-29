//! A rename or a move through agentloft takes the open files along (design 020, section 2): their panes keep their id and
//! their generation, so what is typed there, and a page that shows the file, stay with it. For anybody else's rename the
//! file is gone, and its pane says so.

use std::cell::OnceCell;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use agentloft_protocol::{FileId, FileInfo};

use super::allowed::{self, Allowed};
use super::own::Own;
use crate::plugins::fence::{Refusal, RelPath, Root, fold};
use crate::plugins::files::{self, Moving};
use crate::state::State;

/// An open file, where its project's folder really is, and the folders outside it that are allowed there.
struct Open {
    file: FileInfo,
    folder: PathBuf,
    allowed: Vec<Allowed>,
}

/// Every open file, of every project: one folder can be in two of them.
fn open(s: &State) -> Vec<Open> {
    let mut all: Vec<Open> = Vec::new();
    // What a plugin keeps itself is in no folder.
    for file in s.file_panes.every_file().into_iter().filter(|f| Own::of(&f.path).is_none()) {
        let known = all.iter().find(|o| o.file.project == file.project).map(|o| (o.folder.clone(), o.allowed.clone()));
        let folder = known.or_else(|| {
            let folder = s.model.project(&file.project)?.folder.canonicalize().ok()?;
            Some((folder, s.folders.folders_of(&file.project)))
        });
        all.extend(folder.map(|(folder, allowed)| Open { file, folder, allowed }));
    }
    all
}

impl Open {
    /// Its path once `moving` is done; `None`: it stays, or leaves its project's folder. One outside the project follows
    /// within the folders allowed there.
    fn after(&self, moving: &Moving) -> Option<String> {
        let beneath = self.folder.join(&self.file.path).strip_prefix(&moving.from).ok()?.to_path_buf();
        let to = if beneath.as_os_str().is_empty() { moving.to.clone() } else { moving.to.join(beneath) };
        if Path::new(&self.file.path).is_absolute() {
            let to = to.to_str()?;
            return allowed::spot(&self.folder, &self.allowed, to).map(|_| to.to_string());
        }
        to.strip_prefix(&self.folder).ok().filter(|p| *p != Path::new(""))?.to_str().map(str::to_string)
    }
}

/// Whether the disk that has `path` takes both cases of a letter for one: it finds what is there under the other one too.
fn ignores_case(path: &Path) -> bool {
    let id = |p: &Path| std::fs::symlink_metadata(p).ok().map(|m| (m.dev(), m.ino()));
    let swapped = path.ancestors().find_map(|p| {
        let name = p.file_name()?.to_str()?;
        let other = [name.to_uppercase(), name.to_lowercase()].into_iter().find(|other| other != name)?;
        Some((p, p.with_file_name(other)))
    });
    swapped.is_some_and(|(p, other)| id(p).is_some() && id(p) == id(&other))
}

/// The way from `folder` down to `path`, empty when they are the same. `one_case`: whether the disk takes both cases of a
/// letter for one, asked only when it matters.
fn beneath(path: &Path, folder: &Path, one_case: impl Fn() -> bool) -> Option<PathBuf> {
    let mut rest = path.components();
    let mut exact = true;
    for name in folder.components() {
        let own = rest.next()?;
        if own != name {
            if fold(own.as_os_str()) != fold(name.as_os_str()) {
                return None;
            }
            exact = false;
        }
    }
    (exact || one_case()).then(|| rest.as_path().to_path_buf())
}

/// [`files::rename`], with the panes of what moves. Refused when a tab has a file of the new name open: that one is gone
/// from the disk, and may have text nobody saved. Blocking, on the daemon's runtime.
pub fn rename(s: &State, root: &Root, from: &RelPath, to: &RelPath) -> Result<(), Refusal> {
    let mut held = Vec::new();
    let moved = files::rename(root, from, to, |moving| {
        let open = open(s);
        let one_case = OnceCell::new();
        let goes: Vec<(&Open, String)> = open.iter().filter_map(|o| Some((o, o.after(moving)?))).collect();
        let stays = |o: &&Open| !goes.iter().any(|(g, _)| g.file.id == o.file.id);
        let taken = |project, path: &str| {
            // `b.md` and `B.md` are one file on a disk that takes both cases for one.
            let same = |other: &str| {
                other == path
                    || (fold(other.as_ref()) == fold(path.as_ref())
                        && *one_case.get_or_init(|| ignores_case(&moving.from)))
            };
            open.iter().filter(stays).any(|o| &o.file.project == project && same(&o.file.path))
        };
        // What is not open itself goes to a name as well: a pane of a file that is gone would show it from then on.
        let shown = |o: &Open| {
            let at = o.folder.join(&o.file.path);
            let one_case = || *one_case.get_or_init(|| ignores_case(&moving.from));
            beneath(&at, &moving.to, one_case).is_some_and(|rest| {
                rest.as_os_str().is_empty() || std::fs::symlink_metadata(moving.from.join(rest)).is_ok()
            })
        };
        if goes.iter().any(|(o, path)| taken(&o.file.project, path)) || open.iter().filter(stays).any(shown) {
            return Err(Refusal::TabOpen);
        }
        // Nothing is told of them until their panes know the new names.
        held.extend(goes.iter().map(|(o, _)| s.transfers.watching.saving(&o.file)));
        Ok(())
    })?;
    if let Some(moving) = moved {
        let now: Vec<(FileId, u32, String)> =
            open(s).iter().filter_map(|o| Some((o.file.id, o.file.generation, o.after(&moving)?))).collect();
        // The disk has it already. A pane that cannot follow says that its file is gone.
        if let Ok(files) = s.file_panes.move_files(&now) {
            for file in &files {
                if let Some(project) = s.model.project(&file.project)
                    && let Some(spot) = allowed::spot(&project.folder, &s.folders.folders_of(&project.id), &file.path)
                {
                    s.transfers.watching.moved(file, spot);
                }
            }
        }
    }
    Ok(())
}
