use std::fs;
use std::io::Write as _;
use std::os::unix::fs::{PermissionsExt as _, symlink};
use std::path::PathBuf;

use agentloft_protocol::LineEnds;

use super::*;

struct World {
    _tmp: tempfile::TempDir,
    project: PathBuf,
    fence: std::sync::Arc<dyn Fence>,
}

impl World {
    fn new() -> World {
        let tmp = tempfile::Builder::new().prefix("files").tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        for dir in ["project/src", "data", "elsewhere"] {
            fs::create_dir_all(base.join(dir)).unwrap();
        }
        fs::write(base.join("elsewhere/secret"), "SECRET").unwrap();
        World { _tmp: tmp, project: base.join("project"), fence: crate::plugins::fence::port(base.join("data")) }
    }
    fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
        fs::write(self.project.join(path), bytes).unwrap();
    }
    fn root(&self) -> Root {
        root(&*self.fence, &self.project).unwrap()
    }
    fn find(&self, typed: &str) -> Result<String, Refusal> {
        find(&self.root(), &self.project, typed)
    }
    fn look(&self, path: &str) -> Look {
        look(&self.root(), path).unwrap()
    }
}

#[test]
fn one_file_has_one_path_however_it_is_named() {
    let w = World::new();
    w.write("src/a.ts", "a");
    symlink("src/a.ts", w.project.join("link")).unwrap();
    symlink("src", w.project.join("s")).unwrap();
    let absolute = w.project.join("src/a.ts").to_str().unwrap().to_string();
    for typed in ["src/a.ts", "./src//a.ts", "link", "s/a.ts", &absolute] {
        assert_eq!(w.find(typed).as_deref(), Ok("src/a.ts"), "{typed}");
    }
    // A Mac's disk takes any case, and is asked how it spells the name.
    if w.project.join("SRC/A.TS").exists() {
        assert_eq!(w.find("SRC/A.TS").as_deref(), Ok("src/a.ts"));
    }
}

#[test]
fn only_a_file_in_the_project_is_found() {
    let w = World::new();
    symlink("../elsewhere/secret", w.project.join("out")).unwrap();
    symlink("../elsewhere", w.project.join("outdir")).unwrap();
    let secret = w.project.parent().unwrap().join("elsewhere/secret").to_str().unwrap().to_string();
    // A folder that only begins with the project's name is not in it.
    let beside = format!("{}-2/a", w.project.display());
    for typed in ["out", "outdir/secret", &secret, &beside, "/etc/hosts"] {
        assert_eq!(w.find(typed), Err(Refusal::Outside), "{typed}");
    }
    for typed in ["../elsewhere/secret", "src/../../elsewhere/secret", "a\0b"] {
        assert_eq!(w.find(typed), Err(Refusal::BadPath), "{typed:?}");
    }
    let climbing = format!("{}/../elsewhere/secret", w.project.display());
    assert_eq!(w.find(&climbing), Err(Refusal::BadPath));
    assert_eq!(w.find("missing"), Err(Refusal::NotFound));
    for folder in ["src", "", "."] {
        assert_eq!(w.find(folder), Err(Refusal::NotFile), "{folder:?}");
    }
    let pipe = std::ffi::CString::new(w.project.join("pipe").to_str().unwrap()).unwrap();
    // SAFETY: a valid C string.
    assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
    assert_eq!(w.find("pipe"), Err(Refusal::NotFile), "and nothing waits for it");
}

/// agentloft's own folder is out of reach even for a project around it.
#[test]
fn the_data_folder_is_never_found() {
    let w = World::new();
    let base = w.project.parent().unwrap().to_path_buf();
    fs::write(base.join("data/local-token"), "TOKEN").unwrap();
    let root = root(&*w.fence, &base).unwrap();
    assert_eq!(find(&root, &base, "data/local-token"), Err(Refusal::Outside));
    assert_eq!(look(&root, "data/local-token"), Err(Refusal::Outside));
}

#[test]
fn a_file_says_what_it_is_and_why_it_is_read_only() {
    let w = World::new();
    w.write("plain", "a\nb\n");
    let plain = w.look("plain");
    assert_eq!((plain.mark.size, plain.shown, plain.read_only), (4, 4, None));
    assert_eq!(plain.text, Some(FileText { utf8: true, line_ends: LineEnds::Lf, bom: false }));
    w.write("empty", "");
    assert_eq!((w.look("empty").read_only, w.look("empty").shown), (None, 0));

    w.write("picture", b"\x89PNG\0\0");
    let picture = w.look("picture");
    assert_eq!((picture.text, picture.read_only), (None, Some(FileReadOnly::NotText)));
    w.write("latin", b"caf\xe9");
    assert_eq!(w.look("latin").read_only, Some(FileReadOnly::NotUtf8));
    w.write("linked", "a");
    fs::hard_link(w.project.join("linked"), w.project.join("other")).unwrap();
    assert_eq!(w.look("linked").read_only, Some(FileReadOnly::HardLinks));
    // SAFETY: no arguments, no failure.
    if unsafe { libc::geteuid() } == 0 {
        return; // The system lets root write anything.
    }
    w.write("locked", "a");
    fs::set_permissions(w.project.join("locked"), fs::Permissions::from_mode(0o444)).unwrap();
    assert_eq!(w.look("locked").read_only, Some(FileReadOnly::NoWrite));
    w.write("src/in", "a");
    fs::set_permissions(w.project.join("src"), fs::Permissions::from_mode(0o555)).unwrap();
    assert_eq!(w.look("src/in").read_only, Some(FileReadOnly::NoWrite), "a save puts a new file in the folder");
    fs::set_permissions(w.project.join("src"), fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn the_limits_are_5_and_16_mb() {
    let w = World::new();
    w.write("at", vec![b'a'; EDIT_MAX as usize]);
    assert_eq!(w.look("at").read_only, None);
    w.write("over", vec![b'a'; EDIT_MAX as usize + 1]);
    let over = w.look("over");
    assert_eq!((over.read_only, over.shown), (Some(FileReadOnly::TooBig), EDIT_MAX + 1));
    // Cut where the 16 MB end, in the middle of the character there.
    let mut long = vec![b'a'; TEXT_MAX as usize - 1];
    long.extend("€ and more".as_bytes());
    w.write("long", &long);
    let long = w.look("long");
    assert_eq!((long.shown, long.text.map(|t| t.utf8)), (TEXT_MAX - 1, Some(true)));
}

#[test]
fn a_file_that_grew_holds_and_any_other_change_does_not() {
    let w = World::new();
    w.write("log", "one\n");
    let file = open(&w.root(), "log").unwrap();
    let mark = Mark::of(&file).unwrap();
    assert!(mark.holds(&Mark::of(&file).unwrap()));
    fs::OpenOptions::new().append(true).open(w.project.join("log")).unwrap().write_all(b"two\n").unwrap();
    let grown = Mark::of(&file).unwrap();
    assert!(mark.holds(&grown) && mark.revision != grown.revision);
    w.write("log", "on\n");
    assert!(!mark.holds(&Mark::of(&file).unwrap()), "shorter");
    // Another file under the name, as an editor saves.
    w.write("new", "one, and longer\n");
    fs::rename(w.project.join("new"), w.project.join("log")).unwrap();
    assert!(!mark.holds(&Mark::of(&open(&w.root(), "log").unwrap()).unwrap()), "replaced");
}
