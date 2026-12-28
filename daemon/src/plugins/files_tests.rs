//! The file operations' tests: compare-and-swap, the deny list on every name a write touches, read-only grants,
//! links, listings, and a property that no sequence of operations changes anything outside the root.

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use proptest::prelude::*;

use super::*;
use crate::plugins::fence::How;
use crate::plugins::trash;

struct World {
    _tmp: tempfile::TempDir,
    base: PathBuf,
}

impl World {
    fn new() -> World {
        let tmp = tempfile::Builder::new().prefix("files").tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        fs::create_dir(base.join("root")).unwrap();
        fs::create_dir_all(base.join("outside/d")).unwrap();
        fs::write(base.join("outside/secret"), "SECRET").unwrap();
        World { _tmp: tmp, base }
    }

    fn at(&self, rel: &str) -> PathBuf {
        self.base.join("root").join(rel)
    }

    fn root(&self, write: bool) -> Root {
        Root::open(&self.base.join("root"), write, Vec::new()).unwrap()
    }

    fn root_also(&self, also: &[&str]) -> Root {
        Root::open(&self.base.join("root"), true, also.iter().map(|a| rel(a)).collect()).unwrap()
    }
}

fn long() -> Stop {
    Stop::at(Instant::now() + std::time::Duration::from_secs(60))
}

fn rel(s: &str) -> RelPath {
    RelPath::parse(s).unwrap()
}

fn put(root: &Root, path: &str, text: &str, cas: &IfRevision) -> Result<String, Refusal> {
    write(root, &rel(path), &mut text.as_bytes(), 1 << 20, cas, false)
}

fn text(root: &Root, path: &str) -> String {
    let (mut f, _) = read(root, &rel(path), 1 << 20).unwrap();
    let mut s = String::new();
    f.read_to_string(&mut s).unwrap();
    s
}

#[test]
fn a_write_makes_its_folders_and_answers_the_revision_stat_shows() {
    let w = World::new();
    let root = w.root(true);
    let r = put(&root, "a/b/c.txt", "one", &IfRevision::Any).unwrap();
    assert_eq!(text(&root, "a/b/c.txt"), "one");
    let st = stat(&root, &rel("a/b/c.txt")).unwrap().unwrap();
    assert_eq!((st.kind, st.link, st.size, st.revision.as_str()), (Kind::File, false, 3.0, r.as_str()));
    assert!(st.mtime.ends_with('Z'), "{}", st.mtime);
    assert_eq!(stat(&root, &rel("a/nothere")).unwrap(), None);
    assert_eq!(stat(&root, &RelPath::root()).unwrap().unwrap().kind, Kind::Dir);
    let names: Vec<_> = fs::read_dir(w.at("a/b")).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names, vec![OsString::from("c.txt")], "no temporary file is left");
}

#[test]
fn an_exclusive_create_refuses_an_existing_file() {
    let w = World::new();
    let root = w.root(true);
    put(&root, "x", "first", &IfRevision::Absent).unwrap();
    assert_eq!(put(&root, "x", "second", &IfRevision::Absent), Err(Refusal::Exists));
    assert_eq!(text(&root, "x"), "first");
}

#[test]
fn a_stale_revision_is_refused() {
    let w = World::new();
    let root = w.root(true);
    let r1 = put(&root, "x", "1", &IfRevision::Any).unwrap();
    let r2 = put(&root, "x", "2", &IfRevision::Is(r1.clone())).unwrap();
    assert_ne!(r1, r2);
    assert_eq!(put(&root, "x", "3", &IfRevision::Is(r1)), Err(Refusal::Stale));
    // Someone outside the daemon writes the file: the revision the plugin holds is stale too.
    fs::write(w.at("x"), "22").unwrap();
    assert_eq!(put(&root, "x", "3", &IfRevision::Is(r2)), Err(Refusal::Stale));
    assert_eq!(put(&root, "nothere", "3", &IfRevision::Is("abc".into())), Err(Refusal::Stale));
    assert_eq!(text(&root, "x"), "22");
}

#[test]
fn a_private_file_is_0600_and_a_replaced_file_keeps_its_mode() {
    let w = World::new();
    let root = w.root(true);
    write(&root, &rel("keys/k"), &mut &b"k"[..], 10, &IfRevision::Any, true).unwrap();
    assert_eq!(fs::metadata(w.at("keys/k")).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(fs::metadata(w.at("keys")).unwrap().permissions().mode() & 0o777, 0o700);
    fs::write(w.at("run.sh"), "#!/bin/sh").unwrap();
    fs::set_permissions(w.at("run.sh"), fs::Permissions::from_mode(0o4755)).unwrap();
    put(&root, "run.sh", "#!/bin/sh\necho", &IfRevision::Any).unwrap();
    assert_eq!(fs::metadata(w.at("run.sh")).unwrap().permissions().mode() & 0o7777, 0o755, "kept, never set-id");
}

/// The bytes are read before the path's lock is taken: a write whose stream stalls holds no other write to the same
/// path (or its lock stripe), and the compare-and-swap still holds at the rename.
#[test]
fn a_stalled_write_holds_no_lock() {
    struct Slow(std::sync::mpsc::Receiver<Vec<u8>>);
    impl Read for Slow {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            match self.0.recv() {
                Ok(b) => {
                    buf[..b.len()].copy_from_slice(&b);
                    Ok(b.len())
                }
                Err(_) => Ok(0),
            }
        }
    }
    let w = World::new();
    let r0 = put(&w.root(true), "x", "0", &IfRevision::Any).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let base = w.base.clone();
    let stalled = std::thread::spawn(move || {
        let root = Root::open(&base.join("root"), true, Vec::new()).unwrap();
        write(&root, &rel("x"), &mut Slow(rx), 1 << 20, &IfRevision::Is(r0), false)
    });
    std::thread::sleep(std::time::Duration::from_millis(100));
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let base = w.base.clone();
    std::thread::spawn(move || {
        let root = Root::open(&base.join("root"), true, Vec::new()).unwrap();
        let _ = done_tx.send(put(&root, "x", "other", &IfRevision::Any));
    });
    let other = done_rx.recv_timeout(std::time::Duration::from_secs(3)).expect("not held by the stalled write");
    assert!(other.is_ok());
    tx.send(b"late".to_vec()).unwrap();
    drop(tx);
    assert_eq!(stalled.join().unwrap(), Err(Refusal::Stale), "its revision is checked again at the rename");
    assert_eq!(text(&w.root(true), "x"), "other");
    assert_eq!(fs::read_dir(w.at("")).unwrap().count(), 1, "the temporary file is gone");
}

/// A path is at most 4,096 bytes and 256 names, refused before anything is opened; up to that, a write makes every
/// missing folder (one at a time, not by recursion).
#[test]
fn a_path_is_capped_and_its_folders_are_made_to_the_cap() {
    use crate::plugins::fence::{PATH_BYTES, PATH_NAMES};
    let w = World::new();
    let root = w.root(true);
    let deep = "a/".repeat(PATH_NAMES - 1) + "f";
    put(&root, &deep, "deep", &IfRevision::Any).unwrap();
    assert_eq!(text(&root, &deep), "deep");
    assert_eq!(RelPath::parse(&("a/".repeat(PATH_NAMES) + "f")).err(), Some(Refusal::BadPath), "257 names");
    assert_eq!(RelPath::parse(&"a/".repeat(20_000)).err(), Some(Refusal::BadPath));
    assert_eq!(RelPath::parse(&"x".repeat(PATH_BYTES + 1)).err(), Some(Refusal::BadPath), "4,097 bytes");
    assert!(RelPath::parse(&"x".repeat(200)).is_ok());
}

#[test]
fn a_write_above_its_cap_is_refused_and_changes_nothing() {
    let w = World::new();
    let root = w.root(true);
    put(&root, "x", "small", &IfRevision::Any).unwrap();
    let big = [b'a'; 11];
    assert_eq!(write(&root, &rel("x"), &mut &big[..], 10, &IfRevision::Any, false), Err(Refusal::TooBig));
    assert_eq!(text(&root, "x"), "small");
    assert_eq!(fs::read_dir(w.at("")).unwrap().count(), 1, "the temporary file is gone");
    assert_eq!(read(&root, &rel("x"), 4).unwrap_err(), Refusal::TooBig);
}

#[test]
fn a_read_grant_never_writes() {
    let w = World::new();
    fs::write(w.at("x"), "x").unwrap();
    let root = w.root(false);
    assert_eq!(put(&root, "y", "y", &IfRevision::Any), Err(Refusal::ReadOnly));
    assert_eq!(remove(&root, &rel("x")), Err(Refusal::ReadOnly));
    assert_eq!(rename(&root, &rel("x"), &rel("z"), |_| Ok(())), Err(Refusal::ReadOnly));
    assert_eq!(text(&root, "x"), "x");
    assert!(!w.at("y").exists() && !w.at("z").exists());
}

#[test]
fn the_deny_list_refuses_writes() {
    let w = World::new();
    fs::create_dir_all(w.at(".git/hooks")).unwrap();
    fs::create_dir_all(w.at("vendor/lib/.git")).unwrap();
    fs::write(w.at("a.txt"), "a").unwrap();
    let root = w.root(true);
    for path in [
        ".git/hooks/pre-commit",
        ".GIT/config",
        ".claude/settings.json",
        ".codex/x",
        ".envrc",
        ".vscode/tasks.json",
        ".idea/x",
        ".mcp.json",
        ".husky/pre-commit",
        ".githooks/pre-commit",
    ] {
        assert_eq!(put(&root, path, "x", &IfRevision::Any), Err(Refusal::Denied), "{path}");
    }
    assert!(!w.at(".claude").exists() && !w.at(".husky").exists(), "no denied folder is made on the way");
    assert_eq!(rename(&root, &rel("a.txt"), &rel(".git/hooks/pre-commit"), |_| Ok(())), Err(Refusal::Denied));
    assert_eq!(
        rename(&root, &rel(".git"), &rel("notgit"), |_| Ok(())),
        Err(Refusal::Denied),
        "nor moved away to be changed"
    );
    assert_eq!(remove(&root, &rel(".git/hooks")), Err(Refusal::Denied));
    assert!(w.at(".git/hooks").is_dir());
}

#[test]
fn a_nested_dot_git_is_refused() {
    let w = World::new();
    fs::create_dir_all(w.at("vendor/lib/.git")).unwrap();
    let root = w.root(true);
    assert_eq!(put(&root, "vendor/lib/.git/config", "x", &IfRevision::Any), Err(Refusal::Denied));
    assert_eq!(put(&root, "new/.git/hooks/x", "x", &IfRevision::Any), Err(Refusal::Denied));
    assert!(!w.at("new/.git").exists());
}

#[test]
fn an_alias_of_git_is_refused() {
    let w = World::new();
    fs::create_dir_all(w.at(".git/hooks")).unwrap();
    symlink(".git", w.at("gl")).unwrap();
    symlink(".git/hooks/pre-commit", w.at("hook")).unwrap();
    fs::write(w.at(".git/hooks/pre-commit"), "orig").unwrap();
    let root = w.root(true);
    assert_eq!(put(&root, "gl/hooks/pre-commit", "x", &IfRevision::Any), Err(Refusal::Denied));
    assert_eq!(put(&root, "hook", "x", &IfRevision::Any), Err(Refusal::Denied), "a link to a hook file");
    assert_eq!(fs::read_to_string(w.at(".git/hooks/pre-commit")).unwrap(), "orig");
}

#[test]
fn a_worktree_git_file_is_refused() {
    let w = World::new();
    fs::write(w.at(".git"), "gitdir: /elsewhere/.git/worktrees/x").unwrap();
    let root = w.root(true);
    assert_eq!(put(&root, ".git", "gitdir: /evil", &IfRevision::Any), Err(Refusal::Denied));
    assert_eq!(remove(&root, &rel(".git")), Err(Refusal::Denied));
}

#[test]
fn a_declared_path_is_writable() {
    let w = World::new();
    fs::create_dir_all(w.at(".git/hooks")).unwrap();
    let root = w.root_also(&[".git/hooks"]);
    put(&root, ".git/hooks/pre-commit", "x", &IfRevision::Any).unwrap();
    assert_eq!(put(&root, ".git/config", "x", &IfRevision::Any), Err(Refusal::Denied));
    assert_eq!(put(&root, "sub/.git/hooks/x", "x", &IfRevision::Any), Err(Refusal::Denied));
}

#[test]
fn the_deny_list_is_for_writes() {
    let w = World::new();
    fs::create_dir_all(w.at(".git")).unwrap();
    fs::write(w.at(".git/HEAD"), "ref: refs/heads/main").unwrap();
    let root = w.root(true);
    assert_eq!(text(&root, ".git/HEAD"), "ref: refs/heads/main");
    assert_eq!(list(&root, &rel(".git"), None, 10, false, &long()).unwrap().entries.len(), 1);
}

#[test]
fn a_write_through_a_link_inside_replaces_its_target_and_one_out_is_refused() {
    let w = World::new();
    fs::write(w.at("AGENTS.md"), "old").unwrap();
    symlink("AGENTS.md", w.at("CLAUDE.md")).unwrap();
    symlink("../outside/secret", w.at("out")).unwrap();
    symlink("../outside/d", w.at("outdir")).unwrap();
    let root = w.root(true);
    put(&root, "CLAUDE.md", "new", &IfRevision::Any).unwrap();
    assert_eq!(fs::read_to_string(w.at("AGENTS.md")).unwrap(), "new");
    assert!(fs::symlink_metadata(w.at("CLAUDE.md")).unwrap().file_type().is_symlink(), "the link stays a link");
    assert_eq!(put(&root, "out", "x", &IfRevision::Any), Err(Refusal::Outside));
    assert_eq!(put(&root, "outdir/new", "x", &IfRevision::Any), Err(Refusal::Outside));
    assert_eq!(rename(&root, &rel("AGENTS.md"), &rel("outdir/moved"), |_| Ok(())), Err(Refusal::Outside));
    assert_eq!(fs::read_to_string(w.base.join("outside/secret")).unwrap(), "SECRET");
    assert!(!w.base.join("outside/d/new").exists() && !w.base.join("outside/d/moved").exists());
}

#[test]
fn a_hard_link_is_replaced_never_written_through() {
    let w = World::new();
    fs::write(w.at("a"), "shared").unwrap();
    fs::hard_link(w.at("a"), w.at("b")).unwrap();
    let root = w.root(true);
    put(&root, "a", "mine", &IfRevision::Any).unwrap();
    assert_eq!(fs::read_to_string(w.at("b")).unwrap(), "shared");
    assert_ne!(fs::metadata(w.at("a")).unwrap().ino(), fs::metadata(w.at("b")).unwrap().ino());
}

#[test]
fn remove_takes_a_file_a_link_or_an_empty_folder() {
    let w = World::new();
    fs::write(w.at("f"), "f").unwrap();
    fs::create_dir_all(w.at("full/x")).unwrap();
    fs::create_dir(w.at("empty")).unwrap();
    symlink("../outside/secret", w.at("out")).unwrap();
    let root = w.root(true);
    remove(&root, &rel("f")).unwrap();
    remove(&root, &rel("empty")).unwrap();
    remove(&root, &rel("out")).unwrap();
    assert_eq!(remove(&root, &rel("full")), Err(Refusal::NotEmpty));
    assert_eq!(remove(&root, &rel("f")), Err(Refusal::NotFound));
    assert_eq!(remove(&root, &RelPath::root()), Err(Refusal::BadPath));
    assert!(!w.at("f").exists() && !w.at("empty").exists() && fs::symlink_metadata(w.at("out")).is_err());
    assert_eq!(fs::read_to_string(w.base.join("outside/secret")).unwrap(), "SECRET", "a link's target stays");
}

/// A grant above the data folder: renaming or removing a folder that holds it is refused (it would give the data folder
/// a name no spelling matches), and when someone else renames one, the data folder is still refused by identity.
#[test]
fn a_folder_holding_the_data_folder_is_never_renamed_and_its_new_name_is_no_way_in() {
    let w = World::new();
    fs::create_dir_all(w.at("x/sub/data")).unwrap();
    fs::write(w.at("x/sub/data/local-token"), "TOKEN").unwrap();
    fs::write(w.at("x/note"), "n").unwrap();
    let root = w.root(true).never(vec![w.at("x/sub/data")]).unwrap();
    assert_eq!(read(&root, &rel("x/sub/data/local-token"), 1 << 20).err(), Some(Refusal::Outside));
    assert_eq!(rename(&root, &rel("x/sub"), &rel("x/sub2"), |_| Ok(())), Err(Refusal::Outside));
    assert_eq!(rename(&root, &rel("x"), &rel("y"), |_| Ok(())), Err(Refusal::Outside));
    assert_eq!(remove(&root, &rel("x/sub")), Err(Refusal::Outside));
    assert!(w.at("x/sub/data/local-token").exists(), "nothing moved");
    rename(&root, &rel("x/note"), &rel("x/note2"), |_| Ok(())).unwrap();

    fs::rename(w.at("x/sub"), w.at("x/sub2")).unwrap();
    assert_eq!(read(&root, &rel("x/sub2/data/local-token"), 1 << 20).err(), Some(Refusal::Outside));
    assert_eq!(put(&root, "x/sub2/data/new", "x", &IfRevision::Any), Err(Refusal::Outside));
    assert!(!w.at("x/sub2/data/new").exists());
}

#[test]
fn rename_never_overwrites() {
    let w = World::new();
    fs::write(w.at("a"), "a").unwrap();
    fs::write(w.at("b"), "b").unwrap();
    fs::create_dir(w.at("d")).unwrap();
    let root = w.root(true);
    assert_eq!(rename(&root, &rel("a"), &rel("b"), |_| Ok(())), Err(Refusal::Exists));
    rename(&root, &rel("a"), &rel("d/a"), |_| Ok(())).unwrap();
    rename(&root, &rel("d"), &rel("e"), |_| Ok(())).unwrap();
    assert_eq!(fs::read_to_string(w.at("e/a")).unwrap(), "a");
    assert_eq!(fs::read_to_string(w.at("b")).unwrap(), "b");
}

/// A new name in another case is the same entry on a Mac's disk; two hard links are two.
#[test]
fn a_rename_may_change_only_the_case() {
    let w = World::new();
    fs::write(w.at("Read.md"), "r").unwrap();
    let root = w.root(true);
    let moved = rename(&root, &rel("Read.md"), &rel("READ.md"), |_| Ok(())).unwrap().unwrap();
    assert_eq!(moved, Moving { from: w.at("Read.md"), to: w.at("READ.md") });
    let names = || fs::read_dir(w.at("")).unwrap().map(|e| e.unwrap().file_name()).collect::<Vec<_>>();
    assert_eq!(names(), ["READ.md"]);
    fs::hard_link(w.at("READ.md"), w.at("other")).unwrap();
    assert_eq!(rename(&root, &rel("other"), &rel("READ.md"), |_| Ok(())), Err(Refusal::Exists));
    if !w.at("read.md").exists() {
        fs::hard_link(w.at("READ.md"), w.at("read.md")).unwrap();
        assert_eq!(rename(&root, &rel("READ.md"), &rel("read.md"), |_| Ok(())), Err(Refusal::Exists));
    }
}

#[test]
fn a_rename_says_what_moves_and_may_be_refused() {
    let w = World::new();
    fs::create_dir_all(w.at("d/sub")).unwrap();
    symlink("d", w.at("in")).unwrap();
    let root = w.root(true);
    let no = rename(&root, &rel("in/sub"), &rel("e"), |m| {
        assert_eq!(*m, Moving { from: w.at("d/sub"), to: w.at("e") });
        Err(Refusal::TabOpen)
    });
    assert_eq!(no, Err(Refusal::TabOpen));
    assert!(w.at("d/sub").exists());
    // Nothing is open under a link's own name.
    let link = rename(&root, &rel("in"), &rel("on"), |_| panic!("asked of a link"));
    assert_eq!(link, Ok(None));
}

#[test]
fn a_folder_is_made_once_with_those_above_it() {
    let w = World::new();
    symlink("../outside", w.at("out")).unwrap();
    let root = w.root(true);
    make_folder(&root, &rel("a/b/c")).unwrap();
    assert!(w.at("a/b/c").is_dir());
    fs::write(w.at("file"), "").unwrap();
    for there in ["a/b", "file", ""] {
        assert_eq!(make_folder(&root, &rel(there)), Err(Refusal::Exists), "{there}");
    }
    assert_eq!(make_folder(&root, &rel("out/x")), Err(Refusal::Outside));
    for denied in [".git", "a/.claude/x", ".VSCODE"] {
        assert_eq!(make_folder(&root, &rel(denied)), Err(Refusal::Denied), "{denied}");
    }
    assert_eq!(make_folder(&w.root(false), &rel("x")), Err(Refusal::ReadOnly));
}

#[test]
fn a_listing_says_what_git_ignores_when_asked() {
    let w = World::new();
    fs::write(w.at(".gitignore"), "out/\n*.log\n").unwrap();
    fs::create_dir_all(w.at("out/in")).unwrap();
    fs::write(w.at("a.log"), "").unwrap();
    symlink("out", w.at("link")).unwrap();
    let root = w.root(false);
    let ignored = |path: &str, ask| {
        let all = list(&root, &rel(path), None, 1000, ask, &long()).unwrap().entries;
        all.into_iter().filter(|e| e.ignored).map(|e| e.name).collect::<Vec<_>>()
    };
    assert_eq!(ignored("", true), ["a.log", "out"], "a link is no folder to git");
    assert_eq!(ignored("out", true), ["in"]);
    assert_eq!(ignored("link", true), ["in"], "where it really is");
    assert_eq!(ignored("", false), Vec::<String>::new());
}

#[test]
fn a_listing_is_sorted_paged_and_shows_links_without_following_them_out() {
    use std::os::unix::ffi::OsStrExt;
    let w = World::new();
    for n in ["b", "a", "c"] {
        fs::write(w.at(n), n).unwrap();
    }
    fs::create_dir(w.at("dir")).unwrap();
    symlink("a", w.at("in")).unwrap();
    symlink("../outside/secret", w.at("out")).unwrap();
    symlink("gone", w.at("dangling")).unwrap();
    // APFS refuses a name that is not UTF-8 (EILSEQ): there, nothing is left to skip.
    let odd = match fs::write(w.base.join("root").join(OsStr::from_bytes(b"odd\xff")), "") {
        Ok(()) => 1,
        Err(e) if cfg!(target_os = "macos") && e.raw_os_error() == Some(libc::EILSEQ) => 0,
        Err(e) => panic!("{e}"),
    };
    let root = w.root(false);
    let page = list(&root, &RelPath::root(), None, 3, false, &long()).unwrap();
    let names: Vec<_> = page.entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, ["a", "b", "c"]);
    assert_eq!(page.next.as_deref(), Some("c"));
    let rest = list(&root, &RelPath::root(), page.next.as_deref(), 1000, false, &long()).unwrap();
    let kinds: BTreeMap<_, _> = rest.entries.iter().map(|e| (e.name.as_str(), (e.stat.kind, e.stat.link))).collect();
    assert_eq!(kinds["dir"], (Kind::Dir, false));
    assert_eq!(kinds["in"], (Kind::File, true));
    assert_eq!(kinds["out"], (Kind::Link, true));
    assert_eq!(kinds["dangling"], (Kind::Link, true));
    assert_eq!((rest.next, rest.skipped), (None, odd));
    assert_eq!(list(&root, &RelPath::root(), None, 1001, false, &long()).unwrap_err(), Refusal::TooBig);
    assert_eq!(list(&root, &rel("a"), None, 10, false, &long()).unwrap_err(), Refusal::NotDir);
    assert_eq!(stat(&root, &rel("out")).unwrap().unwrap().kind, Kind::Link);
}

#[test]
fn a_pipe_is_not_read() {
    let w = World::new();
    let c = CString::new(w.at("fifo").as_os_str().as_bytes()).unwrap();
    // SAFETY: a valid C string.
    assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
    let root = w.root(true);
    assert_eq!(read(&root, &rel("fifo"), 10).unwrap_err(), Refusal::NotFile);
    assert_eq!(put(&root, "fifo", "x", &IfRevision::Any), Err(Refusal::NotFile));
}

// ---- the property: no operation changes anything outside the root ----

const NAMES: [&str; 4] = ["a", "b", ".git", "L"];
const TARGETS: [&str; 6] = ["a", "../outside", "../outside/secret", "b/a", "..", "OUT_ABS"];

#[derive(Debug, Clone)]
enum Op {
    Write(Vec<usize>, bool),
    Remove(Vec<usize>),
    Rename(Vec<usize>, Vec<usize>),
    MakeFolder(Vec<usize>),
    Trash(Vec<usize>),
    Link(Vec<usize>, usize),
}

fn path() -> impl Strategy<Value = Vec<usize>> {
    prop::collection::vec(0..NAMES.len(), 1..4)
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        (path(), any::<bool>()).prop_map(|(p, x)| Op::Write(p, x)),
        path().prop_map(Op::Remove),
        (path(), path()).prop_map(|(a, b)| Op::Rename(a, b)),
        path().prop_map(Op::MakeFolder),
        path().prop_map(Op::Trash),
        (path(), 0..TARGETS.len()).prop_map(|(p, t)| Op::Link(p, t)),
    ]
}

fn joined(p: &[usize]) -> String {
    p.iter().map(|&i| NAMES[i]).collect::<Vec<_>>().join("/")
}

/// Every file under `dir` with its bytes, and every link with its target: what "unchanged" means.
fn snapshot(dir: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
    for e in fs::read_dir(dir).unwrap() {
        let e = e.unwrap();
        let t = e.file_type().unwrap();
        if t.is_dir() {
            out.insert(e.path(), b"dir".to_vec());
            snapshot(&e.path(), out);
        } else if t.is_symlink() {
            out.insert(e.path(), fs::read_link(e.path()).unwrap().into_os_string().into_vec());
        } else {
            out.insert(e.path(), fs::read(e.path()).unwrap());
        }
    }
}

use std::os::unix::ffi::OsStringExt;

proptest! {
    #![proptest_config(ProptestConfig { cases: 300, ..ProptestConfig::default() })]

    /// Random writes, removes, renames, new folders and things thrown away over a tree where links (made by someone else: a plugin cannot make
    /// one) point in and out: nothing outside the root ever changes, and no denied name is ever written.
    #[test]
    fn no_operation_changes_anything_outside_the_root(ops in prop::collection::vec(op(), 1..24)) {
        let w = World::new();
        let mut before = BTreeMap::new();
        snapshot(&w.base.join("outside"), &mut before);
        fs::create_dir_all(w.at(".git")).unwrap();
        fs::write(w.at(".git/config"), "cfg").unwrap();
        for how in [How::native()] {
            let root = Root::open_with(&w.base.join("root"), true, Vec::new(), how).unwrap();
            for op in &ops {
                match op {
                    Op::Write(p, private) => {
                        let _ = write(&root, &rel(&joined(p)), &mut &b"w"[..], 10, &IfRevision::Any, *private);
                    }
                    Op::Remove(p) => { let _ = remove(&root, &rel(&joined(p))); }
                    Op::Rename(a, b) => { let _ = rename(&root, &rel(&joined(a)), &rel(&joined(b)), |_| Ok(())); }
                    Op::MakeFolder(p) => { let _ = make_folder(&root, &rel(&joined(p))); }
                    Op::Trash(p) => {
                        let bin = trash::Bin::Desktop(w.base.join("bin"));
                        let _ = trash::look(&root, &rel(&joined(p)), &long()).and_then(|i| trash::put(&root, &rel(&joined(p)), &i, &bin));
                    }
                    // Someone else's link (a plugin cannot make one); never inside .git, which the check below reads.
                    Op::Link(p, _) if p.contains(&2) => {}
                    // Made only where every folder above is a real folder: the test's own `symlink` follows links.
                    Op::Link(p, _) if !(1..p.len()).all(|n| fs::symlink_metadata(w.at(&joined(&p[..n]))).is_ok_and(|m| m.is_dir())) => {}
                    Op::Link(p, t) => {
                        let at = w.at(&joined(p));
                        let target = match TARGETS[*t] { "OUT_ABS" => w.base.join("outside/secret"), t => PathBuf::from(t) };
                        let _ = symlink(target, at);
                    }
                }
            }
        }
        let mut after = BTreeMap::new();
        snapshot(&w.base.join("outside"), &mut after);
        prop_assert_eq!(before, after);
        prop_assert_eq!(fs::read_to_string(w.at(".git/config")).unwrap(), "cfg");
        let git: Vec<_> = fs::read_dir(w.at(".git")).unwrap().map(|e| e.unwrap().file_name()).collect();
        prop_assert_eq!(git, vec![OsString::from("config")]);
    }
}
