use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use proptest::prelude::*;

use super::*;

struct World {
    tmp: tempfile::TempDir,
}

impl World {
    fn new(files: &[&str]) -> World {
        let w = World { tmp: tempfile::Builder::new().prefix("search").tempdir().unwrap() };
        fs::create_dir(w.at("")).unwrap();
        for path in files {
            w.add(path, "");
        }
        w
    }

    fn at(&self, path: &str) -> PathBuf {
        self.tmp.path().canonicalize().unwrap().join("root").join(path)
    }

    fn add(&self, path: &str, text: &str) {
        fs::create_dir_all(self.at(path).parent().unwrap()).unwrap();
        fs::write(self.at(path), text).unwrap();
    }

    fn root(&self) -> Root {
        Root::open(&self.at("").canonicalize().unwrap(), false, Vec::new()).unwrap()
    }

    fn found(&self, words: &str, limit: usize, ignored: bool) -> (Vec<String>, bool) {
        let got = search(&self.root(), &Search { words, limit, ignored }, &long()).unwrap();
        (got.files.into_iter().map(|f| f.path).collect(), got.more)
    }
}

fn long() -> Stop {
    Stop::at(Instant::now() + Duration::from_secs(60))
}

#[test]
fn every_word_is_somewhere_in_the_path_and_the_nearest_comes_first() {
    let w = World::new(&[
        "src/tree/deep/view.ts",
        "src/view/tree.ts",
        "tree-view.ts",
        "docs/tree-view/notes.md",
        "src/other.ts",
    ]);
    let all = ["tree-view.ts", "src/view/tree.ts", "src/tree/deep/view.ts", "docs/tree-view/notes.md"];
    assert_eq!(w.found("TREE  view", 200, false), (all.map(String::from).to_vec(), false));
    assert_eq!(w.found("tree view", 2, false), (all[..2].iter().map(|p| p.to_string()).collect(), true));
    assert_eq!(w.found("c/ot", 200, false).0, ["src/other.ts"], "a word over the slash");
    assert_eq!(w.found("  ", 200, false).0.len(), 5, "no word leaves nothing out");
    assert_eq!(w.found("nothing", 200, false), (vec![], false));
    assert_eq!(w.found("tree", 0, false), (vec![], true));
}

#[test]
fn an_accent_is_found_however_the_disk_writes_it() {
    let w = World::new(&["cafe\u{301}.md", "\u{439}.md", "И\u{306}2.md"]);
    assert_eq!(w.found("caf\u{e9}", 200, false).0.len(), 1);
    assert_eq!(w.found("Й", 200, false).0.len(), 2);
}

#[test]
fn what_git_ignores_is_found_only_when_asked_and_git_s_own_never() {
    let w = World::new(&["a.log", "a.txt", "out/a.txt", ".git/a.txt", "sub/.git/a.txt", ".al-0123456789abcdef.tmp"]);
    w.add(".gitignore", "*.log\n/out\n");
    w.add("sub/.gitignore", "a.*\n");
    w.add("sub/a.txt", "");
    assert_eq!(w.found("a", 200, false).0, ["a.txt"]);
    let got = search(&w.root(), &Search { words: "a.", limit: 200, ignored: true }, &long()).unwrap();
    let got: Vec<_> = got.files.iter().map(|f| (f.path.as_str(), f.ignored)).collect();
    assert_eq!(got, [("a.log", Some(true)), ("a.txt", None), ("out/a.txt", Some(true)), ("sub/a.txt", Some(true))]);
}

#[test]
fn no_link_is_followed() {
    let w = World::new(&["in/x.txt"]);
    fs::create_dir(w.at("../elsewhere")).unwrap();
    fs::write(w.at("../elsewhere/x.txt"), "").unwrap();
    symlink("../elsewhere", w.at("out")).unwrap();
    symlink("..", w.at("in/round")).unwrap();
    symlink("../../elsewhere/x.txt", w.at("in/x.link")).unwrap();
    let got = search(&w.root(), &Search { words: "", limit: 200, ignored: true }, &long()).unwrap();
    let got: Vec<_> = got.files.iter().map(|f| (f.path.as_str(), f.kind)).collect();
    assert_eq!(
        got,
        [
            ("out", FileKind::Link),
            ("in/round", FileKind::Link),
            ("in/x.txt", FileKind::File),
            ("in/x.link", FileKind::Link)
        ]
    );
}

#[test]
fn caps_refuse() {
    let w = World::new(&["a"]);
    let ask = |words: &str, limit| search(&w.root(), &Search { words, limit, ignored: false }, &long()).unwrap_err();
    assert_eq!(ask("a", 201), Refusal::TooBig);
    assert_eq!(ask(&"a ".repeat(17), 1), Refusal::TooBig);
    assert_eq!(ask(&"a".repeat(1025), 1), Refusal::TooBig);
}

/// More than 20,000 files: a search sees them all, ends at its number of names, and ends when nobody waits.
#[test]
fn a_large_project_is_searched_within_bounds() {
    let w = World::new(&[]);
    for folder in 0..205 {
        fs::create_dir(w.at(&format!("d{folder}"))).unwrap();
        for file in 0..100 {
            fs::File::create(w.at(&format!("d{folder}/f{file}.txt"))).unwrap();
        }
    }
    let (found, more) = w.found("d204 f99", 200, false);
    assert_eq!((found, more), (vec!["d204/f99.txt".to_string()], false));
    assert_eq!((w.found("f", 200, false).0.len(), w.found("f", 200, false).1), (200, true));
    let what = Search { words: "f99", limit: 200, ignored: false };
    let some = search_at_most(&w.root(), &what, &long(), 1_000).unwrap();
    assert!(some.more && some.files.len() < 10, "{}", some.files.len());

    let stop = long();
    drop(stop.with_me());
    let none = search(&w.root(), &what, &stop).unwrap();
    assert_eq!((none.files.len(), none.more), (0, true));
    let late = search(&w.root(), &what, &Stop::at(Instant::now())).unwrap();
    assert_eq!((late.files.len(), late.more), (0, true));
    let listed = files::list(&w.root(), &RelPath::root(), None, 1000, true, &stop);
    assert_eq!(listed.unwrap_err(), Refusal::Stopped);
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 24, ..ProptestConfig::default() })]

    /// Against a plain model: what is found is what has every word, and nothing from behind a link or in `.git`.
    #[test]
    fn found_is_what_the_model_finds(
        paths in proptest::collection::btree_set("(a|b|[.]git|L)(/(a|b|[.]git)){0,2}/(ab|ba|c)[.](x|Y)", 0..12),
        words in "(a|b|x|y|/b|c[.])( (a|b|y|git))?",
    ) {
        let w = World::new(&[]);
        fs::create_dir_all(w.at("../elsewhere/a")).unwrap();
        fs::write(w.at("../elsewhere/a/ab.x"), "").unwrap();
        symlink("../elsewhere", w.at("L")).unwrap();
        let mut inside = Vec::new();
        for path in paths.iter().filter(|p| !p.starts_with("L/")) {
            w.add(path, "");
            if !path.split('/').any(|n| n == ".git") {
                inside.push(path.clone());
            }
        }
        inside.push("L".into());
        let has = |p: &String| words.split(' ').all(|word| p.to_lowercase().contains(word));
        let mut want: Vec<_> = inside.into_iter().filter(has).collect();
        let (mut got, more) = w.found(&words, 200, true);
        want.sort();
        got.sort();
        prop_assert_eq!((got, more), (want, false));
    }
}
