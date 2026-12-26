//! `host.files.search`: the files beneath a granted folder whose paths have every word. A walk through the fence that
//! follows no link and never enters `.git`, folder by folder, the near ones first. It ends at a number of names, at its
//! time, or when nobody waits for it any more; what it did not get to, its answer says.

use std::collections::{BinaryHeap, VecDeque};
use std::ffi::OsStr;
use std::os::fd::AsFd;

use agentloft_protocol::{FileKind, FoundFile, HostFilesSearchResult};
use icu_normalizer::ComposingNormalizerBorrowed;

use super::fence::{PATH_NAMES, Refusal, RelPath, Root};
use super::files::{self, Kind, Stop};
use super::ignored::{Budget, Level, is_git};

/// The most files one search answers.
pub const FOUND_MAX: usize = 200;
/// How many names one search looks at.
pub const NAMES_MAX: usize = 200_000;
/// The most words, and bytes in them.
const WORDS_MAX: usize = 16;
const WORDS_BYTES: usize = 1024;

/// What is looked for.
pub struct Search<'a> {
    pub words: &'a str,
    pub limit: usize,
    /// In what git ignores as well.
    pub ignored: bool,
}

/// A text as it is compared: in small letters, and an accent the same however it is written (a Mac's disk may keep `й` as
/// two characters).
fn plain(text: &str) -> String {
    ComposingNormalizerBorrowed::new_nfc().normalize(&text.to_lowercase()).into_owned()
}

/// A file found, the best one the smallest: how many words are not in its name but in a folder's, then the length of its
/// path.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Hit {
    beside: usize,
    length: usize,
    path: String,
    link: bool,
    other: bool,
    ignored: bool,
}

pub fn search(root: &Root, what: &Search<'_>, stop: &Stop) -> Result<HostFilesSearchResult, Refusal> {
    search_at_most(root, what, stop, NAMES_MAX)
}

fn search_at_most(root: &Root, what: &Search<'_>, stop: &Stop, most: usize) -> Result<HostFilesSearchResult, Refusal> {
    if what.limit > FOUND_MAX || what.words.len() > WORDS_BYTES {
        return Err(Refusal::TooBig);
    }
    let words = plain(what.words);
    let words: Vec<&str> = words.split_whitespace().collect();
    if words.len() > WORDS_MAX {
        return Err(Refusal::TooBig);
    }
    let (mut best, mut more, mut seen) = (BinaryHeap::new(), false, 0);
    let mut folders = VecDeque::from([(RelPath::root(), None::<Level>)]);
    let budget = Budget::default();
    'walk: while let Some((at, above)) = folders.pop_front() {
        let dir = match root.open_at(&at, libc::O_DIRECTORY | libc::O_RDONLY) {
            Ok(dir) => dir,
            Err(e) if at.is_root() => return Err(e),
            // Gone since, not the person's to read, or agentloft's own.
            Err(_) => continue,
        };
        // One that became a link since leads to another folder.
        if dir.real != at {
            continue;
        }
        let level = match (&above, at.split_leaf()) {
            (Some(above), Some((_, name))) => above.below(name, dir.fd.as_fd(), &budget),
            _ => Level::top(root, &budget)?,
        };
        // What git ignores is not known any more.
        if budget.is_spent() {
            more = true;
            break;
        }
        let Some(folder) = at.names().iter().map(|n| n.to_str()).collect::<Option<Vec<_>>>() else { continue };
        let folder = folder.iter().map(|n| format!("{n}/")).collect::<String>();
        let folder_plain = plain(&folder);
        let names = match files::read_names(dir.fd.as_fd(), most - seen, stop) {
            Ok(names) => names,
            Err(Refusal::Stopped) => {
                more = true;
                break;
            }
            Err(_) => continue,
        };
        more |= names.more;
        for (name, kind) in names.names {
            if stop.now() {
                more = true;
                break 'walk;
            }
            seen += 1;
            let Some(text) = name.to_str().filter(|n| !is_git(OsStr::new(n)) && !files::own_temp(n)) else { continue };
            let kind = match kind {
                Some(kind) => kind,
                None => match files::kind_at(dir.fd.as_fd(), &name) {
                    Ok(Some(kind)) => kind,
                    _ => continue,
                },
            };
            let ignored = level.ignores(&name, kind == Kind::Dir);
            if ignored && !what.ignored {
                continue;
            }
            if kind == Kind::Dir {
                match at.names().len() + 1 < PATH_NAMES {
                    true => folders.push_back((at.join(&name), Some(level.clone()))),
                    false => more = true,
                }
                continue;
            }
            let name_plain = plain(text);
            let beside = words.iter().filter(|w| !name_plain.contains(*w)).count();
            // A word may go over the slash: `src/ma`.
            if beside > 0 && !words.iter().all(|w| format!("{folder_plain}{name_plain}").contains(w)) {
                continue;
            }
            let path = format!("{folder}{text}");
            let length = path.chars().count();
            best.push(Hit { beside, length, path, link: kind == Kind::Link, other: kind == Kind::Other, ignored });
            if best.len() > what.limit {
                best.pop();
                more = true;
            }
        }
        if seen >= most {
            more |= !folders.is_empty();
            break;
        }
    }
    let found = best.into_sorted_vec().into_iter().map(|hit| FoundFile {
        path: hit.path,
        kind: match (hit.link, hit.other) {
            (true, _) => FileKind::Link,
            (_, true) => FileKind::Other,
            _ => FileKind::File,
        },
        ignored: hit.ignored.then_some(true),
    });
    Ok(HostFilesSearchResult { files: found.collect(), more })
}

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;
