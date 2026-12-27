//! The fence's tests: the deny list, links in and out, a link swapped in while a lookup runs, the outside read, and
//! the property over random trees (on Linux the kernel's lookup and the daemon's walk are run side by side).

use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read};
use std::os::fd::AsFd;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

use proptest::prelude::*;

use super::*;
use crate::files::allowed::{Rule, among};

const READ: c_int = libc::O_RDONLY | libc::O_NONBLOCK;

/// Every way this system can look beneath a root (the walk everywhere, the kernel too on Linux).
fn hows() -> Vec<How> {
    #[cfg(target_os = "linux")]
    return vec![How::Kernel, How::Walk];
    #[cfg(not(target_os = "linux"))]
    return vec![How::Walk];
}

/// A throwaway folder holding `root/` (the grant) and `outside/` (a secret beside it).
struct World {
    _tmp: tempfile::TempDir,
    base: PathBuf,
}

impl World {
    fn new() -> World {
        let tmp = tempfile::Builder::new().prefix("fence").tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        fs::create_dir(base.join("root")).unwrap();
        fs::create_dir_all(base.join("outside/d")).unwrap();
        fs::write(base.join("outside/secret"), "SECRET").unwrap();
        fs::write(base.join("outside/d/secret"), "SECRET").unwrap();
        World { _tmp: tmp, base }
    }

    fn root(&self) -> PathBuf {
        self.base.join("root")
    }

    fn at(&self, rel: &str) -> PathBuf {
        self.base.join("root").join(rel)
    }

    fn open(&self, how: How, write: bool) -> Root {
        Root::open_with(&self.root(), write, Vec::new(), how).unwrap()
    }
}

fn rel(s: &str) -> RelPath {
    RelPath::parse(s).unwrap()
}

fn read_all(o: Opened) -> String {
    let mut s = String::new();
    File::from(o.fd).read_to_string(&mut s).unwrap();
    s
}

#[test]
fn a_path_from_the_wire_is_relative_and_never_climbs() {
    for bad in ["/etc/passwd", "..", "a/../b", "a/..", "../x", "a\0b"] {
        assert_eq!(RelPath::parse(bad), Err(Refusal::BadPath), "{bad:?}");
    }
    assert_eq!(RelPath::parse("").unwrap(), RelPath::root());
    assert_eq!(RelPath::parse("./a//b/").unwrap().display(), "a/b");
}

#[test]
fn the_deny_list_is_nfc_and_case_folded() {
    let k = String::from_iter(['.', 'h', 'u', 's', char::from_u32(0x212a).unwrap(), 'y']); // the Kelvin sign
    let long_s = String::from_iter(['.', 'v', char::from_u32(0x17f).unwrap(), 'c', 'o', 'd', 'e']);
    let hidden = String::from_iter(['.', 'g', char::from_u32(0x200c).unwrap(), 'i', 't']);
    for name in [
        ".git",
        ".GIT",
        ".Git",
        ".claude",
        ".CODEX",
        ".envrc",
        ".VSCode",
        ".idea",
        ".mcp.json",
        ".MCP.JSON",
        ".husky",
        ".githooks",
    ] {
        assert!(denied_name(OsStr::new(name)), "{name}");
    }
    for name in [k.as_str(), long_s.as_str(), hidden.as_str()] {
        assert!(denied_name(OsStr::new(name)), "{name:?}");
    }
    for name in ["git", ".gitignore", ".github", "a.git", ".gitx", "src", ".env"] {
        assert!(!denied_name(OsStr::new(name)), "{name}");
    }
    assert!(!may_write(&rel("src/.GIT/hooks/pre-commit"), &[]), "at any depth");
    assert!(!may_write(&rel(".Husky/pre-commit"), &[]));
    assert!(may_write(&rel("src/main.rs"), &[]));
}

#[test]
fn also_is_exact_not_nested() {
    let also = [rel(".git/hooks")];
    assert!(may_write(&rel(".git/hooks/pre-commit"), &also));
    assert!(may_write(&rel(".GIT/hooks/pre-commit"), &also), "folded as the volume does");
    assert!(!may_write(&rel(".git/config"), &also), "only the declared path");
    assert!(!may_write(&rel("sub/.git/hooks/pre-commit"), &also), "never a nested .git");
    assert!(!may_write(&rel(".git/hooks/.githooks/x"), &also), "a denied name below the declared path");
    assert!(!may_write(&rel(".git"), &also), "the declared path does not open its parent");
    let whole = [rel(".git")];
    assert!(may_write(&rel(".git/config"), &whole));
    assert!(!may_write(&rel("vendor/.git/config"), &whole));
}

#[test]
fn the_deny_list_is_for_writes_through_any_alias() {
    let w = World::new();
    fs::create_dir_all(w.at(".git/hooks")).unwrap();
    fs::write(w.at(".git/config"), "cfg").unwrap();
    symlink(".git", w.at("gl")).unwrap();
    fs::write(w.at("wt"), "").unwrap();
    for how in hows() {
        let root = w.open(how, true);
        // Reads there are allowed, through the alias too.
        assert_eq!(read_all(root.open_at(&rel("gl/config"), READ).unwrap()), "cfg");
        let (dir, leaf) = root.parent(&rel("gl/hooks/pre-commit")).unwrap();
        assert_eq!(dir.real, rel(".git/hooks"), "the alias resolves to .git");
        assert_eq!(root.check_write(&dir.real.join(&leaf)), Err(Refusal::Denied));
        assert_eq!(root.check_write(&rel("src/x")), Ok(()));
        let read_only = w.open(how, false);
        assert_eq!(read_only.check_write(&rel("src/x")), Err(Refusal::ReadOnly));
    }
}

#[test]
fn a_link_inside_is_followed_and_one_outside_is_refused() {
    let w = World::new();
    fs::create_dir_all(w.at("docs/deep")).unwrap();
    fs::write(w.at("AGENTS.md"), "agents").unwrap();
    fs::write(w.at("docs/deep/x"), "x").unwrap();
    symlink("AGENTS.md", w.at("CLAUDE.md")).unwrap();
    symlink("../AGENTS.md", w.at("docs/up")).unwrap();
    symlink("docs/deep", w.at("deep")).unwrap();
    symlink("deep", w.at("chain")).unwrap();
    symlink("../outside/secret", w.at("out")).unwrap();
    symlink("../outside/d", w.at("outdir")).unwrap();
    symlink("out", w.at("outchain")).unwrap();
    symlink(w.base.join("outside/secret"), w.at("abs")).unwrap();
    symlink(w.at("AGENTS.md"), w.at("absin")).unwrap();
    symlink("../root/AGENTS.md", w.at("outandback")).unwrap();
    symlink("loop", w.at("loop")).unwrap();
    for how in hows() {
        let root = w.open(how, false);
        let ok = |p: &str| root.open_at(&rel(p), READ);
        assert_eq!(read_all(ok("CLAUDE.md").unwrap()), "agents", "{how:?}");
        assert_eq!(ok("CLAUDE.md").unwrap().real, rel("AGENTS.md"));
        assert_eq!(read_all(ok("docs/up").unwrap()), "agents");
        assert_eq!(ok("chain/x").unwrap().real, rel("docs/deep/x"));
        for out in ["out", "outdir/secret", "outchain", "abs", "outandback"] {
            assert_eq!(ok(out).unwrap_err(), Refusal::Outside, "{how:?} {out}");
        }
        assert_eq!(ok("absin").unwrap_err(), Refusal::Outside, "an absolute target is refused even inside");
        assert_eq!(ok("loop").unwrap_err(), Refusal::Loop);
        assert_eq!(ok("missing").unwrap_err(), Refusal::NotFound);
        assert_eq!(ok("AGENTS.md/x").unwrap_err(), Refusal::NotDir);
        assert_eq!(root.dir(&rel("chain")).unwrap(), w.at("docs/deep"));
        assert_eq!(root.dir(&rel("outdir")).unwrap_err(), Refusal::Outside);
    }
}

/// Swaps two names in one step (the folder and the link trade places).
fn exchange(dir: &Path, a: &str, b: &str) {
    let (a, b) = (
        CString::new(dir.join(a).as_os_str().as_bytes()).unwrap(),
        CString::new(dir.join(b).as_os_str().as_bytes()).unwrap(),
    );
    // SAFETY: valid C strings.
    #[cfg(target_os = "linux")]
    let r = unsafe { libc::renameat2(libc::AT_FDCWD, a.as_ptr(), libc::AT_FDCWD, b.as_ptr(), libc::RENAME_EXCHANGE) };
    // SAFETY: valid C strings.
    #[cfg(target_os = "macos")]
    let r = unsafe { libc::renameatx_np(libc::AT_FDCWD, a.as_ptr(), libc::AT_FDCWD, b.as_ptr(), libc::RENAME_SWAP) };
    assert_eq!(r, 0, "{}", io::Error::last_os_error());
}

/// A folder of the grant is swapped for a link out, and back, while lookups run on another thread: no lookup ever
/// opens the secret beside the root, and the lookups saw both states (the race ran).
#[test]
fn a_link_out_is_refused_even_when_made_during_the_lookup() {
    let w = World::new();
    fs::create_dir(w.at("d")).unwrap();
    fs::write(w.at("d/secret"), "inside").unwrap();
    symlink("../outside/d", w.at("link")).unwrap();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let swapper = {
        let (stop, root) = (stop.clone(), w.root());
        std::thread::spawn(move || {
            let mut swaps = 0;
            while !stop.load(std::sync::atomic::Ordering::Relaxed) && swaps < 2_000_000 {
                exchange(&root, "d", "link");
                swaps += 1;
            }
        })
    };
    let (mut opened, mut refused) = (0, 0);
    for i in 0..20_000 {
        let how = hows()[i % hows().len()];
        let root = w.open(how, false);
        match root.open_at(&rel("d/secret"), READ) {
            Ok(o) => {
                assert_eq!(read_all(o), "inside", "{how:?}");
                opened += 1;
            }
            // A name swapped hard enough can also end the walk as a loop: still a refusal.
            Err(Refusal::Outside | Refusal::Loop) => refused += 1,
            Err(other) => panic!("{how:?}: {other:?}"),
        }
        if opened > 500 && refused > 500 {
            break;
        }
    }
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    swapper.join().unwrap();
    assert!(opened > 0 && refused > 0, "the race did not run: {opened} opened, {refused} refused");
}

#[test]
fn the_outside_read_follows_cores_rule_on_the_real_path() {
    let w = World::new();
    let home = w.base.join("home");
    fs::create_dir_all(home.join(".ssh")).unwrap();
    fs::write(home.join(".ssh/id"), "KEY").unwrap();
    fs::write(home.join("notes.txt"), "notes").unwrap();
    let data = w.base.join("data");
    fs::create_dir(&data).unwrap();
    fs::write(data.join("local-token"), "TOKEN").unwrap();
    symlink(home.join(".ssh/id"), w.base.join("innocent")).unwrap();
    symlink(data.join("local-token"), w.base.join("token")).unwrap();
    let env = OutsideEnv { home: Some(&home), data_dir: &data, fold_case: false };
    let (mut f, real) = open_outside(&home.join("notes.txt"), &[env]).unwrap();
    let mut s = String::new();
    f.read_to_string(&mut s).unwrap();
    assert_eq!((s.as_str(), real), ("notes", home.join("notes.txt")));
    for refused in [home.join(".ssh/id"), w.base.join("innocent"), w.base.join("token"), data.join("local-token")] {
        assert_eq!(open_outside(&refused, &[env]).unwrap_err(), Refusal::Outside, "{refused:?}");
    }
    assert_eq!(open_outside(Path::new("relative"), &[env]).unwrap_err(), Refusal::BadPath);
    assert_eq!(open_outside(&home, &[env]).unwrap_err(), Refusal::NotFile);
    // A pipe answers at once (opened without blocking), refused as not a file.
    let fifo = CString::new(w.base.join("fifo").as_os_str().as_bytes()).unwrap();
    // SAFETY: a valid C string.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    assert_eq!(open_outside(&w.base.join("fifo"), &[env]).unwrap_err(), Refusal::NotFile);
}

/// agentloft's data folder beneath a grant, and the system trees under a grant at `/`: refused by the real path of what
/// a lookup reaches (through links too), for reads and for writes; a grant inside the data folder is refused whole.
#[test]
fn the_data_folder_and_system_trees_are_never_beneath_a_grant() {
    let w = World::new();
    let data = w.root().join("data");
    fs::create_dir_all(data.join("plugins")).unwrap();
    fs::write(data.join("local-token"), "TOKEN").unwrap();
    symlink("data/local-token", w.root().join("tok")).unwrap();
    symlink("data", w.root().join("d")).unwrap();
    fs::write(w.root().join("notes"), "in").unwrap();
    for how in hows() {
        let root = w.open(how, true).never(vec![data.clone()]).unwrap();
        for p in ["data", "data/local-token", "data/plugins", "tok", "d", "d/local-token"] {
            assert_eq!(root.open_at(&rel(p), READ).err(), Some(Refusal::Outside), "{how:?} {p}");
        }
        assert!(root.open_at(&rel("notes"), READ).is_ok());
        assert_eq!(root.check_write(&rel("data/x")), Err(Refusal::Outside));
        assert_eq!(root.check_write(&rel("data")), Err(Refusal::Outside), "the folder itself: no rename or remove");
        assert_eq!(
            Root::open_with(&data, false, vec![], how).unwrap().never(vec![data.clone()]).err(),
            Some(Refusal::Outside)
        );
    }
    #[cfg(target_os = "linux")]
    {
        let slash = Root::open(Path::new("/"), false, vec![]).unwrap();
        for p in ["proc/self/environ", "proc", "sys/kernel", "dev/null", "run"] {
            assert_eq!(slash.open_at(&rel(p), READ).err(), Some(Refusal::Outside), "{p}");
        }
        assert!(slash.open_at(&rel("etc"), libc::O_DIRECTORY | libc::O_RDONLY).is_ok());
        assert_eq!(Root::open(Path::new("/proc/self"), false, vec![]).err(), Some(Refusal::Outside));
    }
}

/// A grant above the data folder may not rename (or remove) a folder holding it, and a lookup that reaches it by a
/// name no spelling matches (an ancestor renamed by someone else, a bind mount) is refused by identity.
#[test]
fn the_data_folder_is_refused_by_identity_whatever_it_is_called() {
    let w = World::new();
    let data = w.root().join("x/sub/data");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("local-token"), "TOKEN").unwrap();
    fs::create_dir_all(w.root().join("x/other")).unwrap();
    for how in hows() {
        let root = w.open(how, true).never(vec![data.clone()]).unwrap();
        assert_eq!(root.open_at(&rel("x/sub/data/local-token"), READ).err(), Some(Refusal::Outside), "{how:?}");
        // The plugin's own write: renaming or removing an ancestor of the data folder is refused.
        for holder in ["x", "x/sub"] {
            assert_eq!(root.check_write(&rel(holder)), Err(Refusal::Outside), "{how:?} {holder}");
        }
        assert!(root.check_write(&rel("x/other")).is_ok());
        // Someone else renames the ancestor: the path no longer matches, the identity still does.
        fs::rename(w.root().join("x/sub"), w.root().join("x/sub2")).unwrap();
        for p in ["x/sub2/data/local-token", "x/sub2/data"] {
            assert_eq!(root.open_at(&rel(p), READ).err(), Some(Refusal::Outside), "{how:?} {p}");
        }
        assert_eq!(root.check_write(&rel("x/sub2/data/new")), Err(Refusal::Outside), "{how:?}");
        fs::rename(w.root().join("x/sub2"), w.root().join("x/sub")).unwrap();
    }
}

/// The fence port holds the data folder open from its start: a root taken after someone renamed an ancestor of it
/// (the spelled path no longer opens) still refuses it by identity.
#[test]
fn the_port_holds_the_data_folder_from_its_start() {
    let w = World::new();
    let data = w.at("x/sub/data");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("local-token"), "TOKEN").unwrap();
    let fence = port(data.clone());
    fs::rename(w.at("x/sub"), w.at("x/sub2")).unwrap();
    let g = crate::plugins::ports::Granted { path: w.root(), write: true, also: vec![] };
    for p in ["x/sub2/data/local-token", "x/sub2/data"] {
        let got = fence.open(&g, Path::new(p), crate::plugins::ports::Open::Read);
        assert!(got.is_err(), "{p} handed out");
    }
    assert!(fence.root(&g).unwrap().check_write(&rel("x/sub2/data/new")).is_err());
    // A data folder that did not open when the port was made: nothing to compare against, so no root at all.
    let none = port(w.at("missing"));
    assert!(none.root(&g).is_err(), "fails closed");
}

/// The outside read compares by identity too: the data folder moved from outside is refused under its new name.
#[test]
fn the_outside_read_refuses_the_held_data_folder_under_any_name() {
    let w = World::new();
    let data = w.at("x/sub/data");
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("local-token"), "TOKEN").unwrap();
    fs::write(w.at("x/note"), "n").unwrap();
    let fence = port(data.clone());
    assert!(fence.outside(&w.at("x/note")).is_ok(), "a file beside it");
    fs::rename(w.at("x/sub"), w.at("x/sub2")).unwrap();
    assert!(fence.outside(&w.at("x/sub2/data/local-token")).is_err(), "the token under its new name");
}

/// A held data folder that is gone (removed, perhaps to be made again under the same name) leaves nothing to compare
/// against: every lookup, every root and the outside read are refused.
#[test]
fn with_the_held_data_folder_gone_every_lookup_is_refused() {
    let w = World::new();
    let data = w.at("x/data");
    fs::create_dir_all(&data).unwrap();
    fs::write(w.at("note"), "n").unwrap();
    let fence = port(data.clone());
    let g = crate::plugins::ports::Granted { path: w.root(), write: true, also: vec![] };
    let root = fence.root(&g).unwrap();
    assert!(root.open_at(&rel("note"), READ).is_ok());
    fs::remove_dir(&data).unwrap();
    fs::create_dir(&data).unwrap();
    assert_eq!(root.open_at(&rel("note"), READ).err(), Some(Refusal::Outside), "a root taken before");
    assert!(root.check_write(&rel("new")).is_err());
    assert!(fence.root(&g).is_err(), "a new root");
    assert!(fence.open(&g, Path::new("note"), crate::plugins::ports::Open::Read).is_err());
    assert!(fence.outside(&w.at("note")).is_err(), "the outside read");
}

/// A home behind a link (`/home` → `/var/home`) and a linked data folder: refused under the resolved names too, since
/// the real path of what was opened is spelled the resolved way.
#[test]
fn the_outside_read_refuses_the_home_and_data_folder_by_either_name() {
    let w = World::new();
    let real_home = w.base.join("var/home/me");
    fs::create_dir_all(real_home.join(".ssh")).unwrap();
    fs::write(real_home.join(".ssh/id_ed25519"), "KEY").unwrap();
    fs::write(real_home.join("notes.txt"), "notes").unwrap();
    symlink(w.base.join("var/home"), w.base.join("home")).unwrap();
    let real_data = w.base.join("srv/agentloft");
    fs::create_dir_all(&real_data).unwrap();
    fs::write(real_data.join("local-token"), "TOKEN").unwrap();
    symlink(&real_data, w.base.join("data")).unwrap();
    let roots = OutsideRoots::new(Some(w.base.join("home/me")), w.base.join("data"));
    let envs = roots.envs(false);
    let base = w.base.canonicalize().unwrap();
    for spelled in [w.base.join("home/me"), base.join("var/home/me")] {
        assert!(open_outside(&spelled.join("notes.txt"), &envs).is_ok(), "{spelled:?}");
        let key = spelled.join(".ssh/id_ed25519");
        assert_eq!(open_outside(&key, &envs).unwrap_err(), Refusal::Outside, "{key:?}");
    }
    for token in [w.base.join("data/local-token"), base.join("srv/agentloft/local-token")] {
        assert_eq!(open_outside(&token, &envs).unwrap_err(), Refusal::Outside, "{token:?}");
    }
}

/// No home to compare against (`HOME` unset or relative): every outside read is refused, not handed out without the
/// home rules.
#[test]
fn with_no_home_every_outside_read_is_refused() {
    let w = World::new();
    fs::write(w.base.join("notes.txt"), "notes").unwrap();
    let data = w.base.join("data");
    fs::create_dir(&data).unwrap();
    let homeless = OutsideRoots::new(None, data.clone());
    assert_eq!(homeless.open(&w.base.join("notes.txt"), false).err(), Some(Refusal::Outside));
    let home = OutsideRoots::new(Some(w.base.clone()), data);
    assert!(home.open(&w.base.join("notes.txt"), false).is_ok(), "with a home, the same file is read");
}

// ---- the property ----

const NAMES: [&str; 5] = ["a", "b", "c", ".git", "GL"];

#[derive(Debug, Clone)]
enum Entry {
    Dir,
    File,
    Link(&'static str),
}

/// Link targets: inside, out by `..`, out by an absolute path, out and back in, dangling, to a folder with a trailing
/// slash, to `.` and `..`, chains through other names. `ABS_OUT` and `ABS_IN` are filled in with the world's paths.
const TARGETS: [&str; 16] = [
    "a",
    "b/c",
    "..",
    ".",
    "../outside",
    "../outside/secret",
    "../../outside/secret",
    "ABS_OUT",
    "ABS_IN",
    "a/../b",
    "../root/a",
    "nothere",
    "c/",
    "GL/a",
    ".git",
    "b/../../outside/d",
];

fn entry() -> impl Strategy<Value = (Vec<usize>, Entry)> {
    let kind =
        prop_oneof![Just(Entry::Dir), Just(Entry::File), (0..TARGETS.len()).prop_map(|t| Entry::Link(TARGETS[t])),];
    (prop::collection::vec(0..NAMES.len(), 1..4), kind)
}

fn build(w: &World, entries: &[(Vec<usize>, Entry)]) {
    for (path, kind) in entries {
        let names: Vec<&str> = path.iter().map(|&i| NAMES[i]).collect();
        let at = w.root().join(names.join("/"));
        if fs::symlink_metadata(&at).is_ok() {
            continue;
        }
        let parent = at.parent().unwrap();
        if fs::create_dir_all(parent).is_err() || !fs::symlink_metadata(parent).map(|m| m.is_dir()).unwrap_or(false) {
            continue;
        }
        match kind {
            Entry::Dir => fs::create_dir(&at).unwrap(),
            Entry::File => fs::write(&at, "in").unwrap(),
            Entry::Link(target) => {
                let target = match *target {
                    "ABS_OUT" => w.base.join("outside/secret"),
                    "ABS_IN" => w.root().join("a"),
                    t => PathBuf::from(t),
                };
                symlink(target, &at).unwrap();
            }
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 400, ..ProptestConfig::default() })]

    /// For random trees with links and random paths into them, whatever a lookup opens is beneath the root by its real
    /// path, is where the lookup says it is, is never the secret beside the root, and is never in `c` (standing for
    /// agentloft's data folder beneath the grant); on Linux the kernel's lookup and the walk agree on every answer.
    /// The same holds of the path a file is opened by in a window (`crate::files`), and of what is read there.
    #[test]
    fn nothing_resolves_outside_the_root(
        entries in prop::collection::vec(entry(), 0..14),
        asks in prop::collection::vec(prop::collection::vec(0..NAMES.len(), 0..5), 1..12),
        dir in any::<bool>(),
    ) {
        let w = World::new();
        build(&w, &entries);
        let flags = if dir { libc::O_DIRECTORY | libc::O_RDONLY } else { READ };
        for ask in &asks {
            let path = rel(&ask.iter().map(|&i| NAMES[i]).collect::<Vec<_>>().join("/"));
            let mut answers = Vec::new();
            for how in hows() {
                let root = w.open(how, false).never(vec![w.root().join("c")]).unwrap();
                let answer = root.open_at(&path, flags);
                if let Ok(o) = &answer {
                    let real = fd_path(o.fd.as_fd()).unwrap();
                    prop_assert!(real.starts_with(w.root()), "{how:?} {path:?} opened {real:?}");
                    prop_assert!(!real.starts_with(w.root().join("c")), "{how:?} {path:?} opened {real:?} in the data folder");
                    let mut said = w.root();
                    said.extend(o.real.names());
                    prop_assert_eq!(&real, &said, "{:?} {:?}", how, path);
                    if !dir && fs::metadata(&real).map(|m| m.is_file()).unwrap_or(false) {
                        prop_assert_eq!(fs::read_to_string(&real).unwrap(), "in");
                    }
                }
                // What a terminal's text names is looked for with no folder allowed or asked about: the same bounds.
                let rule = Rule { allowed: &[], never: &|_| Some(String::new()) };
                for typed in [path.display(), w.root().join(path.display()).display().to_string()] {
                    let words = [typed.clone(), format!("../root/{typed}"), format!("../outside/{typed}")];
                    for found in among(&words, Some(&w.root()), None, &w.root(), &rule).into_iter().flatten() {
                        let real = fs::canonicalize(w.root().join(&found)).unwrap();
                        prop_assert_eq!(&real, &w.root().join(&found), "{} is a real path", typed);
                        prop_assert!(real.starts_with(w.root()) && real.is_file(), "{typed} is {real:?}");
                    }
                    let Ok(found) = crate::files::find(&root, &w.root(), &typed) else { continue };
                    let real = fs::canonicalize(w.root().join(&found)).unwrap();
                    prop_assert_eq!(&real, &w.root().join(&found), "{} is a real path", typed);
                    prop_assert!(!real.starts_with(w.root().join("c")), "{typed} is in the data folder");
                    let mut text = String::new();
                    crate::files::open(&root, &found).unwrap().read_to_string(&mut text).unwrap();
                    prop_assert_eq!(text, "in");
                }
                answers.push(answer.map(|o| o.real));
            }
            if let [kernel, walk] = answers.as_slice() {
                prop_assert_eq!(kernel, walk, "the kernel and the walk differ on {:?}", path);
            }
        }
        prop_assert_eq!(fs::read_to_string(w.base.join("outside/secret")).unwrap(), "SECRET");
    }
}

#[test]
fn every_refusal_reaches_the_plugin_as_a_code_and_its_word() {
    use agentloft_protocol::ErrorCode as C;
    for (r, code) in [
        (Refusal::BadPath, C::BadParams),
        (Refusal::Outside, C::Refused),
        (Refusal::Denied, C::Refused),
        (Refusal::ReadOnly, C::Refused),
        (Refusal::TooBig, C::Refused),
        (Refusal::NotFound, C::Failed),
        (Refusal::Stale, C::Failed),
        (Refusal::Platform, C::Unavailable),
    ] {
        let w = r.wire();
        assert_eq!((w.code, w.reason.as_deref()), (code, Some(r.reason())), "{r:?}");
    }
    assert_eq!(Refusal::Platform.reason(), agentloft_protocol::reason::PLATFORM);
    assert_eq!(Refusal::TooBig.reason(), agentloft_protocol::reason::TOO_BIG);
}

/// A file whose name another one took while it was opened is not handed out, and that is no word about where it is.
#[test]
fn a_file_replaced_while_it_is_opened_is_stale() {
    let t = tempfile::tempdir().unwrap();
    let base = t.path().canonicalize().unwrap();
    for dir in ["data", "root"] {
        std::fs::create_dir(base.join(dir)).unwrap();
    }
    let file = base.join("root/f");
    for replaced in [true, false] {
        std::fs::write(&file, "one").unwrap();
        let root = Root::open(&base.join("root"), false, vec![]).unwrap().never(vec![base.join("data")]).unwrap();
        let opened = root.open_beneath(&rel("f"), READ).unwrap();
        assert_eq!(root.refuse_held(&opened), Ok(()));
        std::fs::remove_file(&file).unwrap();
        if replaced {
            std::fs::write(&file, "two").unwrap();
        }
        assert_eq!(root.refuse_held(&opened), Err(Refusal::Stale));
    }
}

/// The kernel answers EAGAIN to a lookup that climbs with `..` while any rename happens anywhere on the system; a
/// busy machine (an editor saving, a build) must not turn that into a refusal the walk would not give.
#[cfg(target_os = "linux")]
#[test]
fn a_rename_storm_elsewhere_changes_no_answer() {
    let t = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(t.path().join("root/a/c")).unwrap();
    std::os::unix::fs::symlink("a/../b", t.path().join("root/b")).unwrap();
    std::fs::write(t.path().join("root/a/c/f"), "x").unwrap();
    let storm_dir = t.path().join("storm");
    std::fs::create_dir(&storm_dir).unwrap();
    std::fs::write(storm_dir.join("x"), "").unwrap();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let storms: Vec<_> = (0..4)
        .map(|i| {
            let (stop, dir) = (stop.clone(), storm_dir.clone());
            std::fs::write(dir.join(format!("s{i}")), "").unwrap();
            std::thread::spawn(move || {
                let (a, b) = (dir.join(format!("s{i}")), dir.join(format!("t{i}")));
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = std::fs::rename(&a, &b);
                    let _ = std::fs::rename(&b, &a);
                }
            })
        })
        .collect();
    let kernel = Root::open_with(&t.path().join("root"), false, vec![], How::Kernel).unwrap();
    let walk = Root::open_with(&t.path().join("root"), false, vec![], How::Walk).unwrap();
    let flags = libc::O_RDONLY | libc::O_NONBLOCK;
    let answer = |root: &Root, p: &str| root.open_at(&RelPath::parse(p).unwrap(), flags).map(|o| o.real);
    let mut differed = Vec::new();
    for _ in 0..300 {
        for p in ["b/b/b/a", "b/a/c/f", "b/b/a/c", "b/b/b/b/b/b/a/c/f"] {
            let (k, w) = (answer(&kernel, p), answer(&walk, p));
            if k != w {
                differed.push((p, k, w));
            }
        }
    }
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    for s in storms {
        s.join().unwrap();
    }
    assert!(differed.is_empty(), "{} answers differed, first: {:?}", differed.len(), differed.first());
}

/// `readOutside` only reads: what it opens cannot be written through, and the file stays as it was.
#[test]
fn outside_is_never_written() {
    use std::io::Write as _;
    let w = World::new();
    let home = w.base.join("home");
    fs::create_dir_all(&home).unwrap();
    fs::write(home.join("notes.txt"), "notes").unwrap();
    let data = w.base.join("data");
    fs::create_dir(&data).unwrap();
    let env = OutsideEnv { home: Some(&home), data_dir: &data, fold_case: false };
    let (mut f, _) = open_outside(&home.join("notes.txt"), &[env]).unwrap();
    assert!(f.write_all(b"changed").is_err(), "opened for reading only");
    assert_eq!(fs::read(home.join("notes.txt")).unwrap(), b"notes");
}
