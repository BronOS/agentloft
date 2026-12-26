//! The desktop standard's Trash in a throwaway folder, on every system; the system's own is tried by hand.

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::time::{Duration, Instant};

use super::*;

struct World {
    tmp: tempfile::TempDir,
    bin: Bin,
}

impl World {
    fn new() -> World {
        let tmp = tempfile::Builder::new().prefix("trash").tempdir().unwrap();
        fs::create_dir_all(tmp.path().join("root/sub")).unwrap();
        fs::write(tmp.path().join("root/a b%.txt"), "text").unwrap();
        // No desktop, and not even its data folder.
        let bin = Bin::Desktop(tmp.path().canonicalize().unwrap().join("home/.local/share"));
        World { tmp, bin }
    }

    fn at(&self, path: &str) -> PathBuf {
        self.tmp.path().canonicalize().unwrap().join("root").join(path)
    }

    fn trash(&self, path: &str) -> PathBuf {
        self.at("../home/.local/share/Trash").join(path)
    }

    fn root(&self) -> Root {
        Root::open(&self.at("").canonicalize().unwrap(), true, Vec::new()).unwrap()
    }

    fn look(&self, path: &str) -> Result<Item, Refusal> {
        look(&self.root(), &RelPath::parse(path).unwrap(), &Stop::at(Instant::now() + Duration::from_secs(20)))
    }

    fn put(&self, item: &Item) -> Result<(), Refusal> {
        put(&self.root(), &RelPath::parse(&item.path).unwrap(), item, &self.bin)
    }
}

#[test]
fn a_file_goes_to_the_trash_folder_with_its_note() {
    let w = World::new();
    let item = w.look("a b%.txt").unwrap();
    assert_eq!((item.path.as_str(), item.kind, item.files), ("a b%.txt", FileKind::File, 0));
    w.put(&item).unwrap();
    assert!(!w.at("a b%.txt").exists());
    assert_eq!(fs::read_to_string(w.trash("files/a b%.txt")).unwrap(), "text");
    let note = fs::read_to_string(w.trash("info/a b%.txt.trashinfo")).unwrap();
    let lines: Vec<&str> = note.lines().collect();
    assert_eq!(lines[0], "[Trash Info]");
    assert_eq!(
        lines[1],
        format!("Path={}", w.at("a b%.txt").to_str().unwrap().replace('%', "%25").replace(' ', "%20"))
    );
    let date = lines[2].strip_prefix("DeletionDate=").unwrap();
    assert_eq!((date.len(), &date[4..5], &date[10..11], &date[16..17]), (19, "-", "T", ":"));
    let mode = |p: &str| fs::metadata(w.trash(p)).unwrap().permissions().mode() & 0o777;
    assert_eq!((mode(""), mode("files"), mode("info")), (0o700, 0o700, 0o700));

    // The same name again, and one somebody left there without a note.
    fs::write(w.trash("files/a b%.txt.2"), "somebody's").unwrap();
    fs::write(w.at("a b%.txt"), "second").unwrap();
    w.put(&w.look("a b%.txt").unwrap()).unwrap();
    assert_eq!(fs::read_to_string(w.trash("files/a b%.txt.3")).unwrap(), "second");
    assert_eq!(fs::read_to_string(w.trash("files/a b%.txt.2")).unwrap(), "somebody's");
    assert!(w.trash("info/a b%.txt.3.trashinfo").exists() && !w.trash("info/a b%.txt.2.trashinfo").exists());
}

#[test]
fn a_folder_goes_with_all_that_is_in_it_and_a_link_goes_alone() {
    let w = World::new();
    fs::create_dir_all(w.at("sub/deep")).unwrap();
    for f in ["sub/1", "sub/deep/2", "../outside"] {
        fs::write(w.at(f), f).unwrap();
    }
    symlink("../../outside", w.at("sub/link")).unwrap();
    symlink("../..", w.at("sub/up")).unwrap();
    let item = w.look("sub").unwrap();
    assert_eq!((item.kind, item.files, item.more), (FileKind::Dir, 4, false));
    w.put(&item).unwrap();
    assert_eq!(fs::read_to_string(w.trash("files/sub/deep/2")).unwrap(), "sub/deep/2");

    symlink("../outside", w.at("alone")).unwrap();
    let item = w.look("alone").unwrap();
    assert_eq!(item.kind, FileKind::Link);
    w.put(&item).unwrap();
    assert!(w.trash("files/alone").is_symlink());
    assert_eq!(fs::read_to_string(w.at("../outside")).unwrap(), "../outside");
}

/// What the person was asked about goes, never what has its name by then.
#[test]
fn another_thing_under_the_name_stays() {
    let w = World::new();
    let item = w.look("a b%.txt").unwrap();
    fs::rename(w.at("a b%.txt"), w.at("moved")).unwrap();
    assert_eq!(w.put(&item), Err(Refusal::NotFound));
    fs::write(w.at("a b%.txt"), "another").unwrap();
    assert_eq!(w.put(&item), Err(Refusal::Stale));
    assert_eq!(fs::read_to_string(w.at("a b%.txt")).unwrap(), "another");
    assert!(!w.trash("").exists(), "nothing was made for it");
    // Its folder is another one by now, a link out at that.
    fs::write(w.at("sub/x"), "x").unwrap();
    let item = w.look("sub/x").unwrap();
    fs::rename(w.at("sub"), w.at("was-sub")).unwrap();
    fs::create_dir(w.at("../elsewhere")).unwrap();
    fs::write(w.at("../elsewhere/x"), "not yours").unwrap();
    symlink("../elsewhere", w.at("sub")).unwrap();
    assert_eq!(w.put(&item), Err(Refusal::Outside));
    assert!(w.at("../elsewhere/x").exists() && w.at("was-sub/x").exists());
}

/// One that took the name in the last moment goes back.
#[test]
fn what_took_the_name_meanwhile_is_put_back() {
    let w = World::new();
    let dir = open_folder(&w.at("")).unwrap();
    let can = Can { folder: w.trash(""), top: None };
    own_folder(&w.trash(""), true).unwrap();
    let another = can.take(dir.as_fd(), "a b%.txt".as_ref(), &w.at("a b%.txt"), (0, 0));
    assert_eq!(another, Err(Refusal::Stale));
    assert_eq!(fs::read_to_string(w.at("a b%.txt")).unwrap(), "text");
    assert_eq!(
        (fs::read_dir(w.trash("files")).unwrap().count(), fs::read_dir(w.trash("info")).unwrap().count()),
        (0, 0)
    );
}

/// One that took it, and whose name was taken once more by then: both are somebody's, so the first stays in the Trash with
/// its note, from which a file manager can put it back.
#[test]
fn what_cannot_go_back_keeps_its_note() {
    let w = World::new();
    let dir = open_folder(&w.at("")).unwrap();
    let can = Can { folder: w.trash(""), top: None };
    own_folder(&w.trash(""), true).unwrap();
    let whole = w.at("a b%.txt");
    let again = || fs::write(&whole, "one more").unwrap();
    assert_eq!(can.take_while(dir.as_fd(), "a b%.txt".as_ref(), &whole, (0, 0), again), Err(Refusal::Stale));
    assert_eq!(fs::read_to_string(&whole).unwrap(), "one more");
    assert_eq!(fs::read_to_string(w.trash("files/a b%.txt")).unwrap(), "text");
    assert!(w.trash("info/a b%.txt.trashinfo").exists());
    assert_eq!(fs::read_dir(w.trash("files")).unwrap().count(), 1);
}

/// A disk that knows only the plain rename, as some network folders.
#[test]
fn it_works_on_a_plain_disk() {
    struct Plain;
    impl Drop for Plain {
        fn drop(&mut self) {
            crate::files::save::plain_disk::set(false);
        }
    }
    let w = World::new();
    own_folder(&w.trash("files"), true).unwrap();
    fs::write(w.trash("files/a b%.txt"), "somebody's").unwrap();
    let item = w.look("a b%.txt").unwrap();
    crate::files::save::plain_disk::set(true);
    let _plain = Plain;
    w.put(&item).unwrap();
    assert_eq!(fs::read_to_string(w.trash("files/a b%.txt")).unwrap(), "somebody's");
    assert_eq!(fs::read_to_string(w.trash("files/a b%.txt.2")).unwrap(), "text");
    assert!(!w.at("a b%.txt").exists());
}

/// Only the address: nothing goes to the person's Trash from a test.
#[cfg(target_os = "macos")]
#[test]
fn a_link_to_a_folder_is_named_itself() {
    let w = World::new();
    symlink("sub", w.at("link")).unwrap();
    let path = w.at("link").to_str().unwrap().to_string();
    let url = |folder| address(&path, folder).absoluteString().unwrap().to_string();
    assert!(url(false).ends_with("/root/link"), "{}", url(false));
    assert!(url(true).ends_with("/root/link/"));
}

#[test]
fn the_deny_list_and_the_root_stay() {
    let w = World::new();
    fs::create_dir_all(w.at(".git")).unwrap();
    fs::write(w.at(".git/config"), "").unwrap();
    assert_eq!(w.look(".git").unwrap_err(), Refusal::Denied);
    assert_eq!(w.look(".git/config").unwrap_err(), Refusal::Denied);
    assert_eq!(w.look("").unwrap_err(), Refusal::BadPath);
    assert_eq!(w.look("none").unwrap_err(), Refusal::NotFound);
    let read_only = Root::open(&w.at("").canonicalize().unwrap(), false, Vec::new()).unwrap();
    let rel = RelPath::parse("a b%.txt").unwrap();
    assert_eq!(look(&read_only, &rel, &Stop::at(Instant::now())).unwrap_err(), Refusal::ReadOnly);
}

#[test]
fn a_test_has_no_trash_of_the_persons() {
    assert_eq!(Bin::of(&Knobs::default()), Bin::None);
    assert_eq!(Bin::of(&Knobs { given: true, ..Knobs::default() }), Bin::None);
    let w = World::new();
    let item = w.look("a b%.txt").unwrap();
    let none = put(&w.root(), &RelPath::parse("a b%.txt").unwrap(), &item, &Bin::None);
    assert_eq!(none, Err(Refusal::NoTrash));
    assert!(w.at("a b%.txt").exists());
}

/// A Trash that cannot be made: the file stays where it is. Another disk's is at its top, with the path from there.
#[test]
fn another_disk_has_its_own_trash() {
    let w = World::new();
    fs::write(w.at("../home"), "a file where the folder would be").unwrap();
    let item = w.look("a b%.txt").unwrap();
    let dir = open_folder(&w.at("")).unwrap();
    // As the top of a disk: found by hand here, since a test cannot mount one.
    // SAFETY: takes nothing and cannot fail.
    let me = unsafe { libc::getuid() };
    let folder = w.at(&format!("../.Trash-{me}"));
    own_folder(&folder, false).unwrap();
    let can = Can { folder: folder.clone(), top: Some(w.at("..").canonicalize().unwrap()) };
    let whole = w.at("a b%.txt").canonicalize().unwrap();
    can.take(dir.as_fd(), "a b%.txt".as_ref(), &whole, item.id).unwrap();
    let note = fs::read_to_string(folder.join("info/a b%.txt.trashinfo")).unwrap();
    assert!(note.contains("\nPath=root/a%20b%25.txt\n"), "{note}");
    let top = top_of(&whole, item.id.0).unwrap();
    assert!(whole.starts_with(&top) && fs::metadata(&top).unwrap().dev() == item.id.0);
    // A link, or somebody else's folder, is no Trash.
    symlink("root", w.at("../link")).unwrap();
    assert!(own_folder(&w.at("../link"), false).is_err());
}

#[test]
fn a_long_name_leaves_room_for_the_note() {
    let long = "й".repeat(127);
    let short = numbered(long.as_ref(), 12);
    assert_eq!(short.to_str().unwrap(), format!("{}.12", "й".repeat(115)));
    assert_eq!(numbered("a".as_ref(), 1), "a");
}
