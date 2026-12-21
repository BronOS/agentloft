//! `folders.list`: the folders under a path as the person types it, so the New project dialog can complete the
//! folder field. The owner's alone (the grant rule); this module only reads.

use std::path::{Path, PathBuf};

use agentloft_protocol::{FoldersList, FoldersListResult};
use futures_util::FutureExt;

use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

/// The most folders one answer lists.
pub const MOST: usize = 50;

pub fn register(r: &mut Router<State>) {
    // Answered later, off the runtime: a folder on a slow disk or a network mount must not hold the connection.
    r.add_later::<FoldersList>(Limit::DEFAULT, |_, _, p| {
        async move {
            let home = crate::projects::home();
            tokio::task::spawn_blocking(move || list(&p.path, home.as_deref()))
                .await
                .map_err(|e| HandlerError::failed(format!("listing folders: {e}")))
        }
        .boxed()
    });
}

/// The folders matching `typed`, `~` meaning `home`. Never an error: what cannot be listed answers none.
pub fn list(typed: &str, home: Option<&Path>) -> FoldersListResult {
    let none = FoldersListResult { folders: Vec::new(), more: false };
    let typed = match typed.trim_start() {
        "~" => "~/",
        t => t,
    };
    // `shown` is the typed folder up to its last `/` (kept as typed, `~/` included), `start` the name's start.
    let Some(cut) = typed.rfind('/') else { return none };
    let (shown, start) = typed.split_at(cut + 1);
    let folder = match shown.strip_prefix("~/") {
        Some(rest) => match home {
            Some(home) => home.join(rest),
            None => return none,
        },
        None if shown.starts_with('/') => PathBuf::from(shown),
        None => return none,
    };
    let Ok(entries) = std::fs::read_dir(&folder) else { return none };
    let wanted = start.to_lowercase();
    let dots = start.starts_with('.');
    // A directory entry's own type: a link is not followed, so it is not listed.
    let mut names: Vec<String> = entries
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| (dots || !name.starts_with('.')) && name.to_lowercase().starts_with(&wanted))
        .collect();
    names.sort_by_cached_key(|name| (name.to_lowercase(), name.clone()));
    let more = names.len() > MOST;
    names.truncate(MOST);
    FoldersListResult { folders: names.into_iter().map(|name| format!("{shown}{name}")).collect(), more }
}

#[cfg(test)]
#[path = "folders_tests.rs"]
mod tests;
