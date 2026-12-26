//! A save on its way from a window: what a token for writing stands for, and the write.

use std::path::PathBuf;

use agentloft_protocol::{ErrorCode, FileInfo, FileReadOnly, FileSaved, WireError};

use crate::files::save::{Refused, Save, save};
use crate::files::watch::Watching;
use crate::files::{self, EDIT_MAX};
use crate::plugins::fence::Refusal;
use crate::plugins::ports::Fence;
use crate::ports::SaveTemps;

/// One save, as `files.save` was asked for it.
#[derive(Debug, Clone)]
pub struct Writing {
    /// The pane as it was then: once it shows another file, this is written no more.
    pub file: FileInfo,
    /// The project's folder.
    pub folder: PathBuf,
    /// The revision the text is based on; `None`: there is no file any more.
    pub base: Option<String>,
    /// What opens the file is a plugin that is not agentloft's own.
    pub foreign: bool,
    /// Its number in `files.changed`.
    pub save: u32,
}

impl Writing {
    /// Refuses a save that has no chance: the file is not the version named, or cannot be edited.
    pub fn may_begin(&self, fence: &dyn Fence) -> Result<(), WireError> {
        let root = files::root(fence, &self.folder)?;
        let look = match files::look(&root, &self.file.path, None, self.foreign) {
            Ok(look) => Some(look),
            Err(Refusal::NotFound | Refusal::NotDir) => None,
            Err(Refusal::Stale) => return Err(refused(Refused::Changed)),
            Err(why) => return Err(refused(Refused::Other(why))),
        };
        let revision = |look: Option<files::Look>| look.map(|l| l.revision());
        let why = look.as_ref().and_then(|l| l.read_only);
        if revision(look) != self.base {
            return Err(refused(Refused::Changed));
        }
        let Some(why) = why else { return Ok(()) };
        // Some of it is asked by the file's name, which may be gone by now or another file's.
        let again = files::look(&root, &self.file.path, None, self.foreign).ok();
        Err(if revision(again) == self.base { read_only(why) } else { refused(Refused::Changed) })
    }

    /// Writes `text` over the version it is based on. Blocking.
    pub fn write(
        &self,
        fence: &dyn Fence,
        temps: &dyn SaveTemps,
        watching: &Watching,
        text: &str,
    ) -> Result<FileSaved, WireError> {
        let root = files::root(fence, &self.folder)?;
        let under_way = watching.saving(&self.file);
        let what = Save {
            root: &root,
            path: &self.file.path,
            base: self.base.as_deref(),
            text,
            mode: watching.mode(&self.file),
            foreign: self.foreign,
        };
        let saved = save(temps, &what).map_err(refused)?;
        under_way.saved(self.save, saved.mark);
        Ok(FileSaved { revision: saved.revision, size: u32::try_from(saved.size).expect("within 5 MB") })
    }
}

/// Why nothing was saved, as a person reads it and as a window matches it.
pub fn refused(why: Refused) -> WireError {
    let failed = |message: &str| WireError::new(ErrorCode::Failed, message);
    match why {
        Refused::Changed => failed("the file changed on disk").because(Refusal::Stale.reason()),
        Refused::Kept(name) => {
            failed(&format!("the file changed on disk, and another text written meanwhile is beside it, as {name}"))
                .because("kept")
        }
        Refused::ReadOnly(why) => read_only(why),
        Refused::TooBig => WireError::new(ErrorCode::Refused, format!("a text is saved up to {} MB", EDIT_MAX >> 20))
            .because(Refusal::TooBig.reason()),
        Refused::NoSpace => failed("the disk is full").because("noSpace"),
        Refused::Other(why) => {
            let mut e = why.wire();
            e.message = match why {
                Refusal::Outside => "that file is outside the project".into(),
                Refusal::NotFound | Refusal::NotDir => "its folder is gone".into(),
                Refusal::NotFile => "that is not a file any more".into(),
                Refusal::Failed => "the file could not be saved".into(),
                _ => e.message,
            };
            e
        }
    }
}

/// A file that cannot be edited, by its word.
pub fn read_only(why: FileReadOnly) -> WireError {
    let word = serde_json::to_value(why).ok().and_then(|w| w.as_str().map(str::to_string)).unwrap_or_default();
    let message = match why {
        FileReadOnly::NotText => "that file is not text",
        FileReadOnly::NotUtf8 => "that text is not UTF-8",
        FileReadOnly::TooBig => "that file is too big to be edited",
        FileReadOnly::HardLinks => "that file has other names, which a save would leave behind",
        FileReadOnly::NoWrite => "agentloft may not write that file",
        FileReadOnly::Runs => "that file can make something run: only agentloft's own editor changes it",
    };
    WireError::new(ErrorCode::Refused, message).because(word)
}
