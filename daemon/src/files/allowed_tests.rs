use std::fs;

use super::*;

struct World {
    _tmp: tempfile::TempDir,
    base: PathBuf,
}

fn world() -> World {
    let tmp = tempfile::Builder::new().prefix("allowed").tempdir().unwrap();
    let base = tmp.path().canonicalize().unwrap();
    for path in ["p/a.rs", "p/src/a.rs", "p/src/deep/b c.rs", "out/x.md", "out/sub/y.md", "wide/z.md"] {
        fs::create_dir_all(base.join(path).parent().unwrap()).unwrap();
        fs::write(base.join(path), "text").unwrap();
    }
    // The fence opens nothing while it cannot tell where the data folder is.
    fs::create_dir(base.join("data")).unwrap();
    World { _tmp: tmp, base }
}

impl World {
    fn at(&self, path: &str) -> String {
        self.base.join(path).display().to_string()
    }
    fn allowed(&self, list: &[(&str, bool)]) -> Vec<Allowed> {
        list.iter().map(|(f, change)| Allowed { folder: self.base.join(f), change: *change }).collect()
    }
    fn never(&self) -> impl Fn(&Path) -> Option<String> {
        let wide = self.base.join("wide");
        move |folder| (folder == wide).then(|| "too much".into())
    }
    fn among(&self, from: Option<&str>, allowed: &[Allowed], words: &[&str]) -> Vec<Option<String>> {
        let words: Vec<String> = words.iter().map(|w| w.to_string()).collect();
        let from = from.map(|f| self.base.join(f));
        let rule = Rule { allowed, never: &self.never() };
        among(&words, from.as_deref(), Some(&self.base.join("out")), &self.base.join("p"), &rule)
    }
}

#[test]
fn a_file_outside_is_reached_through_the_folder_that_was_allowed() {
    let w = world();
    let allowed = w.allowed(&[("out", false), ("out/sub", true)]);
    let p = w.base.join("p");
    let of = |path: &str| spot(&p, &allowed, path);
    let there = of(&w.at("out/x.md")).unwrap();
    assert_eq!((there.folder.clone(), there.path.as_str()), (w.base.join("out"), "x.md"));
    assert_eq!(there.show_only(), Some(w.base.join("out").as_path()));
    assert_eq!(of(&w.at("out/sub/y.md")).unwrap().show_only(), None, "the one that may be changed");
    assert_eq!(of("src/a.rs").unwrap().show_only(), None);
    for no in ["wide/z.md", "out", "outer/x.md"] {
        assert_eq!(of(&w.at(no)), None, "{no}");
    }
    assert_eq!(asks(&allowed, &w.at("wide/z.md")), Some(w.at("wide")));
    assert_eq!((asks(&allowed, &w.at("out/x.md")), asks(&allowed, "a.rs")), (None, None));
}

/// The folder was swapped for a link after the yes: it is not what the person was asked about.
#[test]
fn a_folder_that_became_a_link_is_refused() {
    let w = world();
    let fence = crate::plugins::fence::port(w.base.join("data"));
    let there = spot(&w.base.join("p"), &w.allowed(&[("out", false)]), &w.at("out/x.md")).unwrap();
    assert!(there.root(&*fence).is_ok());
    fs::rename(w.base.join("out"), w.base.join("was")).unwrap();
    std::os::unix::fs::symlink("wide", w.base.join("out")).unwrap();
    assert_eq!(there.root(&*fence).err().and_then(|e| e.reason).as_deref(), Some("outside"));
}

#[test]
fn a_file_outside_is_named_and_asked_about() {
    let w = world();
    let fence = crate::plugins::fence::port(w.base.join("data"));
    let (p, never) = (w.base.join("p"), w.never());
    std::os::unix::fs::symlink(w.base.join("out/x.md"), p.join("link.md")).unwrap();
    let with = |allowed: &[Allowed], typed: &str| named(&*fence, &p, Some(&Rule { allowed, never: &never }), typed);
    let inside = with(&[], &w.at("p/src/a.rs")).unwrap();
    assert_eq!((inside.path.as_str(), inside.asks, inside.text), ("src/a.rs", None, true));
    for typed in [w.at("out/x.md"), "link.md".into()] {
        let asked = with(&[], &typed).unwrap();
        assert_eq!((asked.path, asked.asks, asked.text), (w.at("out/x.md"), Some(w.at("out")), false), "{typed}");
        assert_eq!(asked.whole, None, "no program gets it before the yes");
        let shown = with(&w.allowed(&[("out", false)]), &typed).unwrap();
        assert_eq!((shown.path, shown.asks, shown.text), (w.at("out/x.md"), None, true), "{typed}");
    }
    assert!(matches!(with(&[], &w.at("wide/z.md")), Err(Lost::Never(_))));
    assert!(matches!(with(&[], &w.at("out/none.md")), Err(Lost::Fence(Refusal::NotFound))));
    assert!(matches!(with(&[], &w.at("out")), Err(Lost::Fence(Refusal::NotFile))));
    // Without a rule nothing is told of what is outside, not even that it is not there.
    for typed in [w.at("out/x.md"), w.at("out/none.md")] {
        assert!(matches!(named(&*fence, &p, None, &typed), Err(Lost::Fence(Refusal::Outside))));
    }
}

#[test]
fn words_are_looked_for_in_front_then_in_the_project() {
    let w = world();
    let found = |file: &str| Some(file.to_string());
    let words = ["a.rs", "deep/b c.rs", "src/a.rs", "none.rs", "src", "", "a\0b"];
    assert_eq!(
        w.among(Some("p/src"), &[], &words),
        [found("src/a.rs"), found("src/deep/b c.rs"), found("src/a.rs"), None, None, None, None]
    );
    assert_eq!(w.among(None, &[], &words[..2]), [found("a.rs"), None]);
    // Outside: where the folder is allowed, or can be asked about; never where it holds too much.
    let outside = [w.at("out/x.md"), w.at("wide/z.md")];
    let outside: Vec<&str> = outside.iter().map(String::as_str).collect();
    assert_eq!(w.among(Some("p"), &[], &outside), [found(&w.at("out/x.md")), None]);
    assert_eq!(w.among(Some("out"), &[], &["x.md", "~/x.md"]), vec![found(&w.at("out/x.md")); 2]);
    assert_eq!(w.among(Some("p"), &w.allowed(&[("wide", false)]), &["../wide/z.md"]), [found(&w.at("wide/z.md"))]);
}

/// A link in a repository is anybody's too: it is looked at only where its file is on a disk that is there.
#[test]
fn text_never_reaches_another_computer() {
    let w = world();
    fs::create_dir(w.base.join("p/docs")).unwrap();
    std::os::unix::fs::symlink("../../out/x.md", w.base.join("p/docs/guide.md")).unwrap();
    let rule = Rule { allowed: &[], never: &w.never() };
    let on = |away: &Away| {
        let words = ["docs/guide.md".to_string(), w.at("out/x.md"), "a.rs".into()];
        among_on(away, &words, None, None, &w.base.join("p"), &rule)
    };
    let (there, own) = (Some(w.at("out/x.md")), Some("a.rs".to_string()));
    assert_eq!(on(&Away::now()), [there.clone(), there, own.clone()]);
    assert_eq!(on(&Away::of(vec![("/".into(), false), (w.base.join("out"), true)])), [None, None, own]);
}
