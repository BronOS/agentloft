//! `folders.list`: the folders under a path as the person types it, so the New project dialog can complete the
//! folder field. The owner's alone (the grant rule); this module only reads.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use agentloft_protocol::{FoldersList, FoldersListResult};
use futures_util::FutureExt;

use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// The most folders one answer lists.
pub const MOST: usize = 50;

/// The most listings read at once. A listing stuck on a hung mount keeps its thread past the call's deadline; past
/// this many the answer is empty at once, so stuck ones cannot use up the threads the daemon's other blocking work
/// shares.
pub const READING_MOST: usize = 4;

static READING: Readers = Readers::new(READING_MOST);

pub fn register(r: &mut Router<State>) {
    // Answered later, off the runtime and within the call's deadline (the router answers `timeout` past it): a folder
    // on a slow disk or a hung mount must not hold the connection or the runtime.
    r.add_later::<FoldersList>(Limit::DEFAULT, |_, _, p| {
        async move {
            let Some(slot) = READING.enter() else {
                return Ok(FoldersListResult { folders: Vec::new(), more: false });
            };
            let home = crate::projects::home();
            tokio::task::spawn_blocking(move || {
                let _slot = slot;
                list(&p.path, home.as_deref())
            })
            .await
            .map_err(|_| HandlerError::failed("listing folders stopped"))
        }
        .boxed()
    });
}

/// How many listings are being read, up to a most.
pub struct Readers {
    now: AtomicUsize,
    most: usize,
}

/// One listing's place among the [`Readers`], given back when it is dropped.
pub struct Reading<'a>(&'a Readers);

impl Readers {
    pub const fn new(most: usize) -> Readers {
        Readers { now: AtomicUsize::new(0), most }
    }

    /// A place, or none while `most` are being read.
    pub fn enter(&self) -> Option<Reading<'_>> {
        self.now.try_update(Ordering::AcqRel, Ordering::Acquire, |n| (n < self.most).then_some(n + 1)).ok()?;
        Some(Reading(self))
    }
}

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        self.0.now.fetch_sub(1, Ordering::AcqRel);
    }
}

/// The longest typed path read, in bytes: past it the answer is empty.
pub const MOST_TYPED: usize = 4096;

/// The most entries one folder is read for: past it the rest is not read and `more` is set, so a huge folder is
/// not read whole to be sorted.
pub const READ_MOST: usize = 10_000;

/// The folders matching `typed`, `~` meaning `home`. Never an error: what cannot be listed answers none.
pub fn list(typed: &str, home: Option<&Path>) -> FoldersListResult {
    list_reading(typed, home, READ_MOST)
}

/// [`list`], reading at most `read_most` entries of the folder.
pub fn list_reading(typed: &str, home: Option<&Path>, read_most: usize) -> FoldersListResult {
    let none = FoldersListResult { folders: Vec::new(), more: false };
    if typed.len() > MOST_TYPED {
        return none;
    }
    let typed = match typed.trim_start() {
        "~" => "~/",
        t => t,
    };
    // `shown` is the typed folder up to its last `/` (kept as typed, `~/` included), `start` the name's start.
    let Some(cut) = typed.rfind('/') else { return none };
    let (shown, start) = typed.split_at(cut + 1);
    // Only a full path or one under the home folder: never one read against the daemon's working folder. Extra
    // slashes after `~/` stay under it (joining a full path would replace the home folder).
    let folder = match shown.strip_prefix("~/") {
        Some(rest) => match home {
            Some(home) => home.join(rest.trim_start_matches('/')),
            None => return none,
        },
        None if shown.starts_with('/') => PathBuf::from(shown),
        None => return none,
    };
    let Ok(entries) = std::fs::read_dir(&folder) else { return none };
    let wanted = start.to_lowercase();
    let dots = start.starts_with('.');
    let mut more = false;
    let mut names = Vec::new();
    for (read, entry) in entries.enumerate() {
        if read == read_most {
            more = true;
            break;
        }
        let Ok(entry) = entry else { continue };
        // A name that is not UTF-8 is skipped, never answered as an error.
        let Ok(name) = entry.file_name().into_string() else { continue };
        if (!dots && name.starts_with('.')) || !name.to_lowercase().starts_with(&wanted) {
            continue;
        }
        if is_folder(&entry) {
            names.push(name);
        }
    }
    names.sort_by_cached_key(|name| (name.to_lowercase(), name.clone()));
    more |= names.len() > MOST;
    names.truncate(MOST);
    FoldersListResult { folders: names.into_iter().map(|name| format!("{shown}{name}")).collect(), more }
}

/// A directory, or a link whose target is one (answered by the link's own name; nothing under it is read).
fn is_folder(entry: &std::fs::DirEntry) -> bool {
    match entry.file_type() {
        Ok(t) if t.is_dir() => true,
        Ok(t) if t.is_symlink() => std::fs::metadata(entry.path()).is_ok_and(|m| m.is_dir()),
        _ => false,
    }
}

#[cfg(test)]
#[path = "folders_tests.rs"]
mod tests;
