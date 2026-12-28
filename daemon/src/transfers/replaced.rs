//! A save puts a new file in the old one's place, so the file a person was asked about before it (the question before the
//! Trash) has another number after it. This says which became which.

use std::collections::VecDeque;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::Mutex;

/// A file, whatever its name: its disk and its number there.
pub type Id = (u64, u64);

/// The saves remembered. One forgotten only makes its file another one than the person was asked about.
const KEPT: usize = 256;

#[derive(Default)]
pub struct Replaced(Mutex<Saves>);

#[derive(Default)]
struct Saves {
    /// How many there were.
    count: u64,
    /// The last ones, oldest first.
    last: VecDeque<(Id, Id)>,
}

/// The file at a path, the one a link leads to.
pub fn id_at(path: &Path) -> Option<Id> {
    std::fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
}

impl Replaced {
    pub fn saved(&self, before: Id, after: Id) {
        let mut saves = self.0.lock().expect("saves lock");
        saves.count += 1;
        saves.last.push_back((before, after));
        if saves.last.len() > KEPT {
            saves.last.pop_front();
        }
    }

    /// The moment to follow a file from.
    pub fn now(&self) -> u64 {
        self.0.lock().expect("saves lock").count
    }

    /// What the file `id` of the moment `since` is now, after the saves in between.
    pub fn follow(&self, id: Id, since: u64) -> Id {
        let saves = self.0.lock().expect("saves lock");
        let new = usize::try_from(saves.count - since).unwrap_or(usize::MAX);
        let skip = saves.last.len().saturating_sub(new);
        saves.last.iter().skip(skip).fold(id, |id, (before, after)| if *before == id { *after } else { id })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_is_followed_through_the_saves_after_the_moment_alone() {
        let r = Replaced::default();
        r.saved((1, 5), (1, 6));
        let since = r.now();
        assert_eq!(r.follow((1, 5), since), (1, 5), "that save was before: this one has its old number");
        r.saved((1, 5), (1, 7));
        r.saved((1, 8), (1, 9));
        r.saved((1, 7), (1, 10));
        assert_eq!(r.follow((1, 5), since), (1, 10));
        assert_eq!(r.follow((2, 5), since), (2, 5), "another disk");
        for n in 0..1000 {
            r.saved((3, n), (3, n + 1));
        }
        assert_eq!(r.follow((1, 5), since), (1, 5), "forgotten");
        assert_eq!(r.follow((3, 990), since), (3, 1000));
    }
}
