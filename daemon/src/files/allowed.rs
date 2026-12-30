//! Files outside the project (ADR 0060): the folders the person allowed there, and where the file of a pane is. A pane
//! keeps a path relative to its project, or an absolute one for a file outside it; what that path may be opened through
//! is asked here at every read, save and look, so a folder taken back is taken back at once.

use std::path::{Path, PathBuf};

use agentloft_protocol::{ErrorCode, WireError};

use super::away::Away;
use super::{Refusal, Root, find, is_text, root, whole};
use crate::plugins::ports::Fence;

/// A folder outside a project it may show files from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Allowed {
    /// Absolute, with no link in it.
    pub folder: PathBuf,
    /// Files there may be changed too.
    pub change: bool,
}

/// Where a file is: the folder it is opened through, and its path beneath that.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spot {
    pub folder: PathBuf,
    pub path: String,
    /// `None`: the folder is the project's own.
    outside: Option<Allowed>,
}

impl Spot {
    /// A file of the project whose folder is `project`, by its path in it.
    pub fn inside(project: &Path, path: &str) -> Spot {
        Spot { folder: project.to_path_buf(), path: path.to_string(), outside: None }
    }

    /// The folder, when files there may only be shown.
    pub fn show_only(&self) -> Option<&Path> {
        self.outside.as_ref().filter(|o| !o.change).map(|o| o.folder.as_path())
    }

    /// The path a pane keeps for the file there: relative to its project, or whole outside it.
    pub fn kept(&self) -> Option<String> {
        match &self.outside {
            None => Some(self.path.clone()),
            Some(_) => self.folder.join(&self.path).to_str().map(str::to_string),
        }
    }

    /// Whether the project may still show what is there, now that `allowed` are its folders.
    pub fn still(&self, allowed: &[Allowed]) -> bool {
        self.outside.as_ref().is_none_or(|o| allowed.iter().any(|a| a.folder == o.folder))
    }

    /// Opens the folder. One the person allowed is the very folder they were asked about: a link that took its place
    /// leads somewhere else, and is refused.
    pub fn root(&self, fence: &dyn Fence) -> Result<Root, WireError> {
        let root = root(fence, &self.folder)?;
        match self.outside.is_some() && root.real() != self.folder {
            true => Err(Refusal::Outside.wire()),
            false => Ok(root),
        }
    }

    /// The file as it is there now, for a pane that keeps it as `kept`. Only through the folder: a link that took the
    /// file's place and leads out of it is refused, also into a folder that is allowed or could be asked about. The
    /// person said yes to this file here, so a command, the system's app and what shows it all go by this. Blocking.
    pub fn found(&self, fence: &dyn Fence, kept: &str) -> Result<Found, WireError> {
        let root = self.root(fence)?;
        let path = find(&root, &self.folder, &self.path).map_err(Refusal::wire)?;
        let whole = whole(&root, &path).map_err(Refusal::wire)?;
        Ok(Found { path: kept.to_string(), whole: Some(whole), text: is_text(&root, &path), asks: None })
    }
}

/// Where the file with a pane's `path` is. `None`: outside the project, in no folder that is allowed.
pub fn spot(project: &Path, allowed: &[Allowed], path: &str) -> Option<Spot> {
    if !Path::new(path).is_absolute() {
        return Some(Spot::inside(project, path));
    }
    let beneath = |a: &&Allowed| Path::new(path).strip_prefix(&a.folder).is_ok_and(|rest| rest != Path::new(""));
    // Of two that hold it, one that may be changed.
    let a = allowed.iter().filter(beneath).max_by_key(|a| (a.change, a.folder.as_os_str().len()))?;
    let rest = Path::new(path).strip_prefix(&a.folder).ok()?.to_str()?.to_string();
    Some(Spot { folder: a.folder.clone(), path: rest, outside: Some(a.clone()) })
}

/// The folder a pane with `path` asks about: it is outside the project, and in no folder that is allowed.
pub fn asks(allowed: &[Allowed], path: &str) -> Option<String> {
    let outside = Path::new(path).is_absolute() && spot(Path::new("/"), allowed, path).is_none();
    outside.then(|| Path::new(path).parent().unwrap_or(Path::new("/")).display().to_string())
}

/// Which file is meant, and whether it is text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    /// As a pane keeps it.
    pub path: String,
    /// Absolute, with no link in it: what a program gets. `None`: there is no such file any more, or its folder has to be
    /// allowed first, so nothing can be started on it before that.
    pub whole: Option<String>,
    pub text: bool,
    /// The folder the person has to allow first. Nothing of the file was read.
    pub asks: Option<String>,
}

/// Why a file is not found.
#[derive(Debug)]
pub enum Lost {
    Fence(Refusal),
    /// Its folder is one that is never asked about, and why.
    Never(String),
    Wire(WireError),
}

impl From<Refusal> for Lost {
    fn from(why: Refusal) -> Lost {
        Lost::Fence(why)
    }
}

/// What decides about a folder outside the project.
pub struct Rule<'a> {
    pub allowed: &'a [Allowed],
    /// Why this folder is never asked about, if it is not.
    pub never: &'a dyn Fn(&Path) -> Option<String>,
}

/// The file `typed` names: relative to `project`, or absolute, in it or not. A link in the project that leads out of it
/// means the file it leads to. Without a `rule` a file outside is refused, there or not. Blocking.
pub fn named(fence: &dyn Fence, project: &Path, rule: Option<&Rule<'_>>, typed: &str) -> Result<Found, Lost> {
    let own = root(fence, project).map_err(Lost::Wire)?;
    let here = |typed: &str| -> Result<Found, Refusal> {
        let path = find(&own, project, typed)?;
        Ok(Found { text: is_text(&own, &path), whole: Some(whole(&own, &path)?), path, asks: None })
    };
    let rule = match (here(typed), rule) {
        (Err(Refusal::Outside), Some(rule)) => rule,
        (found, _) => return Ok(found?),
    };
    let real = regular(&project.join(typed))?;
    if real.starts_with(own.real()) {
        return Ok(here(real.to_str().ok_or(Refusal::BadPath)?)?);
    }
    let (folder, asks) = place(&real, rule)?;
    let at = Spot { path: String::new(), outside: Some(Allowed { folder: folder.clone(), change: false }), folder };
    let root = at.root(fence).map_err(Lost::Wire)?;
    let path = find(&root, &at.folder, real.to_str().ok_or(Refusal::BadPath)?)?;
    let whole = whole(&root, &path)?;
    if asks {
        let asks = Some(at.folder.display().to_string());
        return Ok(Found { path: whole, whole: None, text: false, asks });
    }
    Ok(Found { path: whole.clone(), whole: Some(whole), text: is_text(&root, &path), asks: None })
}

/// The file at `path` without a link in it; a folder, a pipe or a device is none.
fn regular(path: &Path) -> Result<PathBuf, Refusal> {
    let real = path.canonicalize().map_err(|e| Refusal::from_io(&e))?;
    match std::fs::metadata(&real).map_err(|e| Refusal::from_io(&e))?.is_file() {
        true => Ok(real),
        false => Err(Refusal::NotFile),
    }
}

/// The folder a file outside the project is shown through, and whether the person has to allow it first.
fn place(real: &Path, rule: &Rule<'_>) -> Result<(PathBuf, bool), Lost> {
    if let Some(a) = rule.allowed.iter().find(|a| real.starts_with(&a.folder)) {
        return Ok((a.folder.clone(), false));
    }
    let parent = real.parent().ok_or(Refusal::NotFile)?;
    // The question names the folder, so its name is text.
    parent.to_str().ok_or(Refusal::BadPath)?;
    match (rule.never)(parent) {
        Some(why) => Err(Lost::Never(why)),
        None => Ok((parent.to_path_buf(), true)),
    }
}

/// The longest path asked about, as the system's own limit.
const PATH_BYTES: usize = 4096;

/// Which of `words`, out of what a terminal shows, are files `files.open` would take: each as it takes them. A relative
/// one is looked for in `from`, the folder of the program in front, then in the project. Only looks: nothing is opened,
/// and what a word names is not told apart from nothing when it is no such file. Blocking.
pub fn among(
    words: &[String],
    from: Option<&Path>,
    home: Option<&Path>,
    project: &Path,
    rule: &Rule<'_>,
) -> Vec<Option<String>> {
    among_on(&Away::now(), words, from, home, project, rule)
}

fn among_on(
    away: &Away,
    words: &[String],
    from: Option<&Path>,
    home: Option<&Path>,
    project: &Path,
    rule: &Rule<'_>,
) -> Vec<Option<String>> {
    let own = project.canonicalize().unwrap_or_else(|_| project.to_path_buf());
    let kept = |path: &Path| -> Option<String> {
        let real = regular(&away.followed(path)?).ok()?;
        let path = match real.strip_prefix(&own) {
            Ok(rest) => rest,
            Err(_) => {
                place(&real, rule).ok()?;
                &real
            }
        };
        path.to_str().map(str::to_string)
    };
    let one = |word: &String| {
        if word.is_empty() || word.len() > PATH_BYTES || word.contains('\0') {
            return None;
        }
        let at = match word.strip_prefix("~/") {
            Some(rest) => vec![home?.join(rest)],
            // An absolute word is itself in both.
            None => from.into_iter().chain([project]).map(|folder| folder.join(word)).collect(),
        };
        at.iter().find_map(|path| kept(path))
    };
    words.iter().map(one).collect()
}

/// The person has not allowed the folder of an open file, or took it back.
pub fn not_allowed() -> WireError {
    WireError::new(ErrorCode::Refused, "the person has not allowed files from that folder").because("asksFolder")
}

#[cfg(test)]
#[path = "allowed_tests.rs"]
mod tests;
