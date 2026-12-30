//! Where only looking makes the system reach another computer: an automounter mounts what is named beneath its folder
//! (`/net/<host>/…`). Text in a terminal is anybody's, and must not do that by being pointed at. So a path out of such
//! text is followed here name by name, links by hand, and nothing is asked of a name an automounter would answer.

use std::ffi::{OsStr, OsString};
use std::path::{Component, Path, PathBuf};

use crate::plugins::fence::fold;

/// As many links as the system itself follows.
const LINKS_MAX: usize = 40;
/// An automounter's usual folders, whatever the list of mounts says.
const ALWAYS: [&str; 2] = ["net", "network"];
/// The Mac's other ways to name any file, which are no links: by number, and with a rule for its links.
const OTHER_WAYS: [&str; 3] = [".vol", ".nofollow", ".resolve"];

/// The folders with a file system on them, and whether it is an automounter's.
pub struct Away {
    mounts: Vec<(Vec<String>, bool)>,
}

impl Away {
    /// As the system has them now. Reading the list waits for no file system.
    pub fn now() -> Away {
        Away::of(mounts())
    }

    pub fn of(mounts: Vec<(PathBuf, bool)>) -> Away {
        Away { mounts: mounts.into_iter().map(|(at, auto)| (names(&at), auto)).collect() }
    }

    /// The absolute `path` without a link in it. `None`: nothing is there, or looking would reach another computer.
    pub fn followed(&self, path: &Path) -> Option<PathBuf> {
        let mut left: Vec<OsString> = Vec::new();
        let mut at = PathBuf::from("/");
        let mut links = 0;
        let next = |left: &mut Vec<OsString>, path: &Path| {
            left.extend(path.components().rev().filter_map(|c| match c {
                Component::Normal(_) | Component::ParentDir => Some(c.as_os_str().to_os_string()),
                Component::RootDir | Component::CurDir | Component::Prefix(_) => None,
            }));
        };
        next(&mut left, path);
        while let Some(name) = left.pop() {
            if name == ".." {
                at.pop();
                continue;
            }
            at.push(name);
            // A folder with a file system on it is no link. An automounter's is only passed on the way to what is beneath.
            if self.is_mount(&at) {
                continue;
            }
            if self.reaches(&at) {
                return None;
            }
            let is = at.symlink_metadata().ok()?;
            if !is.is_symlink() {
                // `file/..` is no way to its folder, whatever the names say.
                if !is.is_dir() && !left.is_empty() {
                    return None;
                }
                continue;
            }
            links += 1;
            if links > LINKS_MAX {
                return None;
            }
            let to = at.read_link().ok()?;
            at.pop();
            if to.is_absolute() {
                at = PathBuf::from("/");
            }
            next(&mut left, &to);
        }
        (!self.reaches(&at)).then_some(at)
    }

    fn is_mount(&self, at: &Path) -> bool {
        let at = names(at);
        self.mounts.iter().any(|(on, _)| *on == at)
    }

    /// Whether looking at `at`, whose folder has no link in it, asks an automounter. What it has mounted already is a
    /// file system of its own, and is only looked at.
    fn reaches(&self, at: &Path) -> bool {
        let at = names(at);
        let first = at.first().map(String::as_str).unwrap_or_default();
        if ALWAYS.contains(&first) || cfg!(target_os = "macos") && OTHER_WAYS.contains(&first) {
            return true;
        }
        // The deepest one holds it, and of two on one folder the later.
        let holds = self.mounts.iter().filter(|(on, _)| at.starts_with(on)).max_by_key(|(on, _)| on.len());
        holds.is_some_and(|(_, auto)| *auto)
    }
}

/// A path's names as a disk that ignores case compares them. The Mac shows its data volume in two places.
fn names(path: &Path) -> Vec<String> {
    let mut names: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(name) => Some(fold(name)),
            _ => None,
        })
        .collect();
    if cfg!(target_os = "macos") && names.starts_with(&["system", "volumes", "data"].map(String::from)) {
        names.drain(..3);
    }
    names
}

#[cfg(target_os = "macos")]
fn mounts() -> Vec<(PathBuf, bool)> {
    use std::os::unix::ffi::OsStrExt as _;
    let text = |chars: &[libc::c_char]| -> Vec<u8> {
        chars.iter().take_while(|c| **c != 0).map(|c| c.to_ne_bytes()[0]).collect()
    };
    // SAFETY: without a buffer it only answers how many there are.
    let there = unsafe { libc::getfsstat(std::ptr::null_mut(), 0, libc::MNT_NOWAIT) };
    // A few more may come meanwhile.
    let room = usize::try_from(there).unwrap_or(0) + 8;
    let mut list: Vec<libc::statfs> = Vec::with_capacity(room);
    let bytes = libc::c_int::try_from(room * size_of::<libc::statfs>()).unwrap_or(0);
    // SAFETY: `list` has room for `bytes`; the call fills whole entries and answers how many.
    let got = unsafe { libc::getfsstat(list.as_mut_ptr(), bytes, libc::MNT_NOWAIT) };
    // SAFETY: that many entries were filled, never more than there is room for.
    unsafe { list.set_len(usize::try_from(got).unwrap_or(0).min(room)) };
    let on = |fs: &libc::statfs| PathBuf::from(OsStr::from_bytes(&text(&fs.f_mntonname)));
    list.iter().map(|fs| (on(fs), text(&fs.f_fstypename) == b"autofs")).collect()
}

#[cfg(not(target_os = "macos"))]
fn mounts() -> Vec<(PathBuf, bool)> {
    listed(&std::fs::read("/proc/self/mounts").unwrap_or_default())
}

/// Linux's list: what is mounted, where, and its kind, in columns; a space in a name is `\040`.
#[cfg(any(test, not(target_os = "macos")))]
fn listed(text: &[u8]) -> Vec<(PathBuf, bool)> {
    use std::os::unix::ffi::OsStrExt as _;
    let plain = |name: &[u8]| {
        let mut out = Vec::new();
        let mut rest = name;
        while let Some((&c, after)) = rest.split_first() {
            let code = after.get(..3).filter(|_| c == b'\\').and_then(|d| std::str::from_utf8(d).ok());
            match code.and_then(|d| u8::from_str_radix(d, 8).ok()) {
                Some(c) => {
                    out.push(c);
                    rest = &after[3..];
                }
                None => {
                    out.push(c);
                    rest = after;
                }
            }
        }
        PathBuf::from(OsStr::from_bytes(&out))
    };
    let row = |line: &[u8]| {
        let mut columns = line.split(|c| *c == b' ');
        let (on, kind) = (columns.nth(1)?, columns.next()?);
        Some((plain(on), kind == b"autofs"))
    };
    text.split(|c| *c == b'\n').filter_map(row).collect()
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::symlink;

    use super::*;

    /// A folder `far` with a file, on which an automounter is said to be, and links to it.
    fn world() -> (tempfile::TempDir, PathBuf, Away) {
        let tmp = tempfile::Builder::new().prefix("away").tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        for path in ["far/host/x.md", "far/near/x.md", "p/docs/a.md"] {
            fs::create_dir_all(base.join(path).parent().unwrap()).unwrap();
            fs::write(base.join(path), "text").unwrap();
        }
        let away = Away::of(vec![("/".into(), false), (base.join("far"), true), (base.join("far/near"), false)]);
        (tmp, base, away)
    }

    #[test]
    fn a_link_never_reaches_another_computer() {
        let (_tmp, base, away) = world();
        let link = |to: &str, at: &str| symlink(to, base.join(at)).unwrap();
        link("../../far/host/x.md", "p/docs/guide.md");
        link(base.join("far").to_str().unwrap(), "p/mirror");
        link("p/mirror", "twice");
        link("/", "p/disk");
        link("/net/evil.example/x.md", "p/evil.md");
        link("a.md", "p/docs/b.md");
        link("loop", "p/loop");
        for path in ["far/host/x.md", "p/docs/guide.md", "p/mirror/host/x.md", "twice/host/x.md", "p/../far/host/x.md"]
        {
            assert!(base.join(path).is_file(), "{path} is there");
            assert_eq!(away.followed(&base.join(path)), None, "{path}");
        }
        // Nothing lies beneath a file, nor above one. The system opens none of these, though the Mac's `realpath` knows them.
        link("docs/a.md/../a.md", "p/through.md");
        link("docs/b.md/../a.md", "p/linked.md");
        for path in ["p/through.md", "p/linked.md", "p/docs/a.md/../a.md"] {
            assert!(fs::File::open(base.join(path)).is_err(), "{path}");
            assert_eq!(away.followed(&base.join(path)), None, "{path}");
        }
        for path in ["far", "p/evil.md", "p/disk/net/evil.example/x.md", "p/loop", "p/none.md"] {
            assert_eq!(away.followed(&base.join(path)), None, "{path}");
        }
        for (path, real) in [
            ("p/docs/a.md", "p/docs/a.md"),
            ("p/docs/b.md", "p/docs/a.md"),
            ("p/mirror/../p/docs/a.md", "p/docs/a.md"),
            // Mounted by now: a file system like any other.
            ("far/near/x.md", "far/near/x.md"),
            ("p/mirror/near/x.md", "far/near/x.md"),
        ] {
            assert_eq!(away.followed(&base.join(path)), Some(base.join(real)), "{path}");
        }
    }

    #[test]
    fn an_automounter_s_folders_are_known_by_name_and_by_the_list() {
        let list = b"/dev/sda1 / ext4 rw 0 0\nauto /home autofs rw 0 0\nnas:/o /home/oleg nfs4 rw 0 0\n\
                     systemd-1 /mnt/my\\040disk autofs rw 0 0\nauto /srv autofs rw 0 0\n/dev/sdb /srv ext4 rw 0 0\n";
        let away = Away::of(listed(list));
        for path in ["/net/host/x", "/Network/Servers/x", "/NET/x", "/home/eve/x", "/HOME/eve", "/mnt/my disk/x"] {
            assert!(away.reaches(Path::new(path)), "{path}");
        }
        for path in ["/home/oleg/x", "/network.d/x", "/a/net/x", "/srv/x", "/mnt/other/x", "/homes/x"] {
            assert!(!away.reaches(Path::new(path)), "{path}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_mac_s_own_list_and_its_two_names_for_a_folder() {
        let list = mounts();
        assert!(list.iter().any(|(on, auto)| on == Path::new("/") && !auto), "{list:?}");
        let away = Away::of(vec![("/".into(), false), ("/System/Volumes/Data/home".into(), true)]);
        for path in
            ["/home/eve/x", "/System/Volumes/Data/home/eve/x", "/System/Volumes/Data/net/h/x", "/.vol/1/2/net/h"]
        {
            assert!(away.reaches(Path::new(path)), "{path}");
        }
        assert!(!away.reaches(Path::new("/System/Volumes/Data/Users/x")));
    }
}
