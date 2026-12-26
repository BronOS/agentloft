use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use super::*;

fn long() -> Stop {
    Stop::at(Instant::now() + Duration::from_secs(60))
}

struct World {
    tmp: tempfile::TempDir,
}

impl World {
    fn new(files: &[(&str, &str)]) -> World {
        let w = World { tmp: tempfile::Builder::new().prefix("ignored").tempdir().unwrap() };
        for (path, text) in files {
            fs::create_dir_all(w.at(path).parent().unwrap()).unwrap();
            fs::write(w.at(path), text).unwrap();
        }
        w
    }

    fn at(&self, path: &str) -> PathBuf {
        self.tmp.path().canonicalize().unwrap().join("root").join(path)
    }

    /// Whether git would leave `path` out; a folder's ends with a slash.
    fn ignores(&self, path: &str) -> bool {
        let root = Root::open(&self.at("").canonicalize().unwrap(), false, Vec::new()).unwrap();
        let real = RelPath::parse(path).unwrap();
        let (folder, name) = real.split_leaf().unwrap();
        Level::of(&root, &folder, &long()).unwrap().ignores(name, path.ends_with('/'))
    }

    fn check(&self, out: &[&str], kept: &[&str]) {
        for path in out {
            assert!(self.ignores(path), "{path} is ignored");
        }
        for path in kept {
            assert!(!self.ignores(path), "{path} is not ignored");
        }
    }
}

#[test]
fn as_git_reads_its_files() {
    let w = World::new(&[
        (
            ".gitignore",
            "\u{feff}# what is built\r\n/target\n*.log\nbuild/\n!keep.log\ndocs/*.pdf\n**/cache/*\nsp\\ ace \n[bad\n",
        ),
        ("a/.gitignore", "!a.log\n/only-here\n*.tmp\n"),
        ("a/b/x", ""),
        ("docs/deep/x", ""),
        ("x/cache/x", ""),
        ("sub/target/x", ""),
        (".git/info/exclude", "mine\n*.tmp\n!never.log\n"),
    ]);
    w.check(
        &[
            "target",
            "target/",
            "x.log",
            "a/b/x.log",
            "build/",
            "a/build/",
            "docs/x.pdf",
            "x/cache/y",
            "sp ace",
            "a/only-here",
            "a/b/x.tmp",
            "mine",
            "a/b/mine",
            "x.tmp",
            ".git/",
            ".git",
            "never.log",
        ],
        &[
            "keep.log",
            "a/keep.log",
            "a/a.log",
            "a/b/a.log",
            "build",
            "docs/deep/x.pdf",
            "a/b/only-here",
            "sub/target",
            ".gitignore",
            "bad",
        ],
    );
}

/// What is beneath an ignored folder is ignored, whatever a file in there says.
#[test]
fn nothing_comes_back_from_beneath_an_ignored_folder() {
    let w = World::new(&[(".gitignore", "/out\n!/out/keep\n"), ("out/.gitignore", "!*\n"), ("out/deep/x", "")]);
    w.check(&["out/", "out/keep", "out/x", "out/deep/", "out/deep/x"], &["x"]);
}

/// Only the granted folder's own files count: nothing above it, no link, nothing that is no file.
#[test]
fn only_files_beneath_the_folder_are_read() {
    let w =
        World::new(&[("../.gitignore", "*.up\n"), ("../elsewhere", "*.out\n"), ("a/x", ""), ("b/.gitignore/x", "")]);
    symlink("../../elsewhere", w.at("a/.gitignore")).unwrap();
    symlink("../elsewhere", w.at(".gitignore")).unwrap();
    symlink("..", w.at(".git")).unwrap();
    w.check(&[], &["x.up", "x.out", "a/x.out", "b/x"]);
    // A pipe is not waited for.
    fs::remove_file(w.at("a/.gitignore")).unwrap();
    let pipe = std::ffi::CString::new(w.at("a/.gitignore").to_str().unwrap()).unwrap();
    // SAFETY: a valid C string.
    assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
    w.check(&[], &["a/x"]);
}

#[test]
fn of_a_long_file_the_first_lines_count() {
    let long = format!("*.first\n{}\n*.last\n", "# padding\n".repeat(30_000));
    let w = World::new(&[(".gitignore", &long)]);
    w.check(&["x.first"], &["x.last"]);
}

/// A project made to keep the daemon busy: a full ignore file in each of many folders, one in the other.
#[test]
fn many_long_files_are_read_up_to_a_limit() {
    let lines = "x\n".repeat(MAX_LINES);
    let (mut files, mut path) = (Vec::new(), String::new());
    for n in 0..MAX_ALL / (MAX_LINES * LINE_COST) + 3 {
        files.push((format!("{path}.gitignore"), format!("{lines}\n")));
        path += &format!("d{n}/");
    }
    files.push((format!("{path}.gitignore"), "*.late\n".into()));
    let w = World::new(&files.iter().map(|(p, t)| (p.as_str(), t.as_str())).collect::<Vec<_>>());
    let root = Root::open(&w.at("").canonicalize().unwrap(), false, Vec::new()).unwrap();
    let real = RelPath::parse(path.trim_end_matches('/')).unwrap();
    let deep = Level::of(&root, &real, &long()).unwrap();
    assert!(deep.ignores("x".as_ref(), false));
    assert!(!deep.ignores("a.late".as_ref(), false), "past the limit no more is read");
    // Nobody waits any more: it ends before the next file.
    let stop = long();
    drop(stop.with_me());
    assert_eq!(Level::of(&root, &real, &stop).err(), Some(Refusal::Stopped));
    let what = crate::plugins::search::Search { words: "", limit: 200, ignored: true };
    assert!(crate::plugins::search::search(&root, &what, &long()).unwrap().more, "a search says that it ended there");
}
