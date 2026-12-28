//! `folders.*` (ADR 0060): the folders outside a project it may show files from, or also change them in. The Browser's
//! pages and the open files ask about them; only the person says yes, and what they take back is taken back everywhere.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use agentloft_protocol::*;

use super::browser::{again, real, too_wide};
use super::files::{end_downloads, panes_changed, repick};
use crate::auth::Links;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>, links: Arc<Links>) {
    r.add::<FoldersAllowed>(|s: &State, _, p| {
        let shown = |a: crate::files::allowed::Allowed| AllowedFolder {
            folder: a.folder.display().to_string(),
            change: a.change,
        };
        Ok(FoldersAllowedResult { folders: s.folders.folders_of(&p.project).into_iter().map(shown).collect() })
    });
    r.add_later::<FoldersAllow>(Limit::DEFAULT, move |s, call, p| {
        let (s, links) = (s.clone(), links.clone());
        Box::pin(async move {
            let folder = PathBuf::from(&p.folder);
            // Only a folder as the daemon names it: canonical, there, and not one that holds too much.
            if !folder.is_dir() || real(&folder) != folder {
                return Err(HandlerError::bad_params("no such folder"));
            }
            if let Some(why) = too_wide(&s, &folder, "file") {
                return Err(HandlerError::failed(why));
            }
            let what = Approve::Folder { project: p.project.clone(), folder: p.folder.clone(), change: p.change };
            let ticket = call.is_by_ticket();
            super::access::approved_as::<FoldersAllow>(
                &links,
                &s,
                &call.identity,
                ticket,
                what,
                p.approval.as_deref(),
            )?;
            s.folders.allow_folder(&p.project, &folder, p.change)?;
            again(&s, &p.project, &folder);
            // The panes that asked about it, or about a folder in it, show their files.
            for file in beneath(&s, &p.project, &folder).into_iter().filter(|f| f.asks.is_some()) {
                repick(&s, file).await;
            }
            Ok(Empty {})
        })
    });
    r.add_later::<FoldersForget>(Limit::DEFAULT, |s, _, p| {
        let s = s.clone();
        Box::pin(async move {
            let folder = PathBuf::from(&p.folder);
            let showing = s.folders.showing(&folder);
            s.folders.forget_folder(&p.project, &folder)?;
            // The Browser's keys and its port for it go, for the other projects that show it too: their pages load again.
            s.files.forget_folder(&folder);
            for project in showing {
                again(&s, &project, &folder);
            }
            // Its open files ask again, and what was given out for them is good for nothing any more.
            for file in beneath(&s, &p.project, &folder) {
                repick(&s, file).await;
            }
            end_downloads(&s, &p.project);
            panes_changed(&s);
            Ok(Empty {})
        })
    });
}

/// The project's open files outside it that are in `folder`.
fn beneath(s: &State, project: &ProjectId, folder: &Path) -> Vec<FileInfo> {
    let mut files = s.file_panes.files_of(project);
    files.retain(|f| Path::new(&f.path).is_absolute() && Path::new(&f.path).starts_with(folder));
    files
}

#[cfg(test)]
#[path = "folders_tests.rs"]
mod tests;
