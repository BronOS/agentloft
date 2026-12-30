use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::sync::Arc;

use proptest::prelude::*;

use super::*;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n and the rest";

/// A project `p`, a folder `ok` the person allowed, and what nobody allowed in `no`.
struct World {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    fence: Arc<dyn Fence>,
    allowed: Vec<Allowed>,
}

impl World {
    fn new() -> World {
        let tmp = tempfile::Builder::new().prefix("beside").tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        for dir in ["p/docs", "ok/sub", "no/d", "data"] {
            fs::create_dir_all(base.join(dir)).unwrap();
        }
        for secret in ["no/secret", "no/d/secret"] {
            fs::write(base.join(secret), "SECRET").unwrap();
        }
        let fence = crate::plugins::fence::port(base.join("data"));
        let allowed = vec![Allowed { folder: base.join("ok"), change: false }];
        World { _tmp: tmp, base, fence, allowed }
    }
    fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
        fs::create_dir_all(self.base.join(path).parent().unwrap()).unwrap();
        fs::write(self.base.join(path), bytes).unwrap();
    }
    fn link(&self, at: &str, to: impl AsRef<Path>) {
        symlink(to, self.base.join(at)).unwrap();
    }
    /// The file a page of `from` finds, from the world's folder.
    fn find(&self, from: &str, asked: &str) -> Option<String> {
        let project = self.base.join("p");
        let (spot, file) = Near::of(&*self.fence, &project, &self.allowed, from).find(asked)?;
        assert!(file.metadata().unwrap().is_file());
        let at = spot.folder.join(&spot.path);
        Some(at.strip_prefix(&self.base).unwrap().to_str().unwrap().to_string())
    }
    fn picture(&self, asked: &str) -> Option<FilePictureType> {
        let project = self.base.join("p");
        Near::of(&*self.fence, &project, &self.allowed, "docs/a.md").picture(asked).map(|p| p.kind)
    }
    /// Where a file of the folder that is allowed has its pane.
    fn ok(&self, path: &str) -> String {
        self.base.join("ok").join(path).display().to_string()
    }
}

#[test]
fn nothing_outside_is_found() {
    let w = World::new();
    for path in ["p/docs/x.md", "p/x.md", "x.md", "no/x.md", "ok/x.md", "ok/sub/y.md"] {
        w.write(path, "x");
    }
    w.link("p/docs/out.md", "../../no/secret");
    w.link("p/docs/far.md", w.base.join("no/secret"));
    w.link("p/docs/outdir", "../../no/d");
    w.link("p/docs/loop", "loop");
    w.link("p/docs/net.md", "/net/evil.example/x.md");
    let absolute = w.base.join("no/secret").display().to_string();
    let whole = w.base.join("p/x.md").display().to_string();
    let long = format!("{}x.md", "./".repeat(crate::plugins::fence::PATH_BYTES));
    for asked in [
        "../../x.md",
        // Out and in again: it had to climb out.
        "../../p/x.md",
        "/../x.md",
        "/../p/x.md",
        // The disk's own paths mean nothing here, whether they lead out or in.
        &absolute,
        &whole,
        "out.md",
        "far.md",
        "outdir/secret",
        "loop",
        "net.md",
        // Folders, and what is no path.
        "../docs",
        "outdir",
        "",
        ".",
        "/",
        "..",
        "x.md\0",
        "none.md",
        &long,
    ] {
        assert_eq!(w.find("docs/a.md", asked), None, "{asked:?}");
    }
    // Nor from a file outside: a folder nobody allowed, and one beside the folder that is.
    for asked in ["../no/secret", "../x.md", "../../../../../../../../../../../../../../../etc/hosts"] {
        assert_eq!(w.find(&w.ok("a.md"), asked), None, "{asked:?}");
    }
    // Out of the folder that is allowed and in again, to it or to the project: that would tell the names above it.
    for asked in ["../../ok/sub/y.md", "../../ok/x.md", "../../p/x.md"] {
        assert_eq!(w.find(&w.ok("sub/a.md"), asked), None, "{asked:?}");
    }
}

#[test]
fn a_dot_dot_after_a_link_is_never_asked_of_the_disk() {
    let w = World::new();
    w.write("no/x.md", "SECRET");
    w.link("p/docs/link", "../../no/d");
    assert!(w.base.join("p/docs/link/../x.md").is_file(), "where the disk would lead");
    assert_eq!(w.find("docs/a.md", "link/../x.md"), None);
    w.write("p/docs/x.md", "x");
    assert_eq!(w.find("docs/a.md", "link/../x.md").as_deref(), Some("p/docs/x.md"), "the one beside the file");
}

#[test]
fn the_data_folder_is_nowhere() {
    let w = World::new();
    w.write("data/local-token", "TOKEN");
    let base = w.base.clone();
    let near = Near::of(&*w.fence, &base, &[], "x.md");
    assert!(near.find("no/secret").is_some(), "a project around it");
    assert!(near.find("data/local-token").is_none());
}

#[test]
fn only_a_picture_is_one() {
    let w = World::new();
    w.write("p/docs/.env", "KEY=1");
    w.write("p/docs/text.png", "just text");
    w.write("p/docs/empty.png", "");
    w.write("p/docs/page.html", "<svg></svg>");
    w.write("no/secret.png", PNG);
    for (at, to) in [("x.png", ".env"), ("x.svg", ".env"), ("y.svg", "page.html"), ("out.png", "../../no/secret.png")] {
        w.link(&format!("p/docs/{at}"), to);
    }
    fs::create_dir(w.base.join("p/docs/dir.png")).unwrap();
    w.write("p/docs/big.png", PNG);
    fs::File::options().write(true).open(w.base.join("p/docs/big.png")).unwrap().set_len(PICTURE_MAX + 1).unwrap();
    for asked in
        [".env", "text.png", "empty.png", "page.html", "x.png", "x.svg", "y.svg", "out.png", "dir.png", "big.png"]
    {
        assert_eq!(w.picture(asked), None, "{asked}");
    }
    fs::File::options().write(true).open(w.base.join("p/docs/big.png")).unwrap().set_len(PICTURE_MAX).unwrap();
    assert_eq!(w.picture("big.png"), Some(FilePictureType::Png));
}

#[test]
fn a_picture_is_told_by_its_first_bytes() {
    use FilePictureType::*;
    let w = World::new();
    // The names say another kind, or none.
    let kinds: [(&[u8], FilePictureType); 7] = [
        (PNG, Png),
        (b"\xff\xd8\xff\xe0 JFIF", Jpeg),
        (b"GIF87a...", Gif),
        (b"GIF89a...", Gif),
        (b"RIFF\x10\0\0\0WEBPVP8 ", Webp),
        (b"\0\0\0\x1cftypavif\0\0\0\0", Avif),
        (b"\0\0\0\x1cftypmif1\0\0\0\0mif1avifmiaf", Avif),
    ];
    for (n, (bytes, kind)) in kinds.into_iter().enumerate() {
        for name in [format!("{n}.png"), format!("{n}")] {
            w.write(&format!("p/docs/{name}"), bytes);
            assert_eq!(w.picture(&name), Some(kind), "{kind:?}");
        }
    }
    for no in
        [&b"RIFF\x10\0\0\0WAVEfmt "[..], b"\0\0\0\x1cftypisom\0\0\0\0isom", b"\0\0\0\x10ftypmif1\0\0\0\0avif", b"GIF"]
    {
        w.write("p/docs/no.png", no);
        assert_eq!(w.picture("no.png"), None, "{no:?}");
    }
    // An SVG has no first bytes of its own: the real file's name says it.
    w.write("p/docs/drawn.SVG", "<svg></svg>");
    w.link("p/docs/link.png", "drawn.SVG");
    assert_eq!((w.picture("drawn.SVG"), w.picture("link.png")), (Some(Svg), Some(Svg)));
}

#[test]
fn what_lies_near_a_file_is_found() {
    let w = World::new();
    let odd = "Übersicht der Pläne é.md";
    for path in ["p/x.md", "p/docs/x.md", "p/docs/sub/y.md", "ok/x.md", "ok/sub/y.md"] {
        w.write(path, "x");
    }
    w.write(&format!("p/docs/{odd}"), "x");
    w.link("p/docs/ok.md", "../../ok/x.md");
    w.link("p/docs/within.md", w.base.join("p/x.md"));
    w.link("ok/home.md", "../p/x.md");
    let from = "docs/a.md";
    for (asked, there) in [
        ("x.md", "p/docs/x.md"),
        ("./sub//y.md", "p/docs/sub/y.md"),
        ("../x.md", "p/x.md"),
        ("sub/../../docs/x.md", "p/docs/x.md"),
        ("/x.md", "p/x.md"),
        ("/docs/../x.md", "p/x.md"),
        ("ok.md", "ok/x.md"),
        ("within.md", "p/x.md"),
    ] {
        assert_eq!(w.find(from, asked).as_deref(), Some(there), "{asked}");
    }
    assert_eq!(w.find(from, odd), Some(format!("p/docs/{odd}")));
    // From a file in the folder that was allowed; a `/` is still the project's.
    let from = w.ok("sub/a.md");
    for (asked, there) in
        [("y.md", "ok/sub/y.md"), ("../x.md", "ok/x.md"), ("/x.md", "p/x.md"), ("../home.md", "p/x.md")]
    {
        assert_eq!(w.find(&from, asked).as_deref(), Some(there), "{asked}");
    }
}

/// Whatever comes between the look and the making: nothing is written over, and nothing of anybody's is deleted.
#[test]
fn a_file_is_made_only_where_nothing_is() {
    let w = World::new();
    let project = w.base.join("p");
    let make = |asked: &str, meanwhile: &mut dyn FnMut(Step)| {
        let near = Near::of(&*w.fence, &project, &w.allowed, "docs/a.md");
        near.make_while(asked, "docs/new.md", true, &|| true, meanwhile)
    };
    let new = w.base.join("p/docs/new.md");
    let theirs = make("new.md", &mut |step| {
        if step == Step::Looked {
            fs::write(&new, "theirs").unwrap();
        }
    });
    assert_eq!((theirs, fs::read_to_string(&new).unwrap()), (Err(Refusal::Exists), "theirs".into()));
    fs::remove_file(&new).unwrap();
    let link = make("new.md", &mut |step| {
        if step == Step::Looked {
            symlink(w.base.join("no/made"), &new).unwrap();
        }
    });
    assert_eq!((link, w.base.join("no/made").exists()), (Err(Refusal::Exists), false));
    fs::remove_file(&new).unwrap();
    // The folder is moved out of the project, before the file is made and after. The empty file stays there then: what
    // others put in its place in that moment may be as empty.
    for (at, left) in
        [(Step::Looked, None), (Step::Checked, Some("")), (Step::Made, Some("")), (Step::Made, Some("typed"))]
    {
        let moved = make("new.md", &mut |step| {
            if step == at {
                if let Some(text) = left.filter(|text| !text.is_empty()) {
                    fs::write(&new, text).unwrap();
                }
                fs::rename(w.base.join("p/docs"), w.base.join("no/docs")).unwrap();
                symlink(w.base.join("no/docs"), w.base.join("p/docs")).unwrap();
            }
        });
        assert_eq!(moved, Err(Refusal::Stale));
        let there = fs::read_to_string(w.base.join("no/docs/new.md")).ok();
        assert_eq!(there.as_deref(), left, "{at:?}");
        fs::remove_file(w.base.join("p/docs")).unwrap();
        fs::rename(w.base.join("no/docs"), w.base.join("p/docs")).unwrap();
        let _ = fs::remove_file(&new);
    }
    // A link on its way is turned: before the last look nothing is made, after it the file has the path that was shown.
    fs::create_dir(w.base.join("p/other")).unwrap();
    for (at, made) in [(Step::Looked, false), (Step::Checked, true), (Step::Made, true)] {
        w.link("p/docs/there", "../docs");
        let got = make("there/new.md", &mut |step| {
            if step == at {
                fs::remove_file(w.base.join("p/docs/there")).unwrap();
                w.link("p/docs/there", "../other");
            }
        });
        let shown = if made { Ok("docs/new.md".into()) } else { Err(Refusal::Stale) };
        assert_eq!((got, new.exists(), w.base.join("p/other/new.md").exists()), (shown, made, false), "{at:?}");
        fs::remove_file(w.base.join("p/docs/there")).unwrap();
        let _ = fs::remove_file(&new);
    }
    // The link on its way leads elsewhere than it did when the person was asked.
    let elsewhere = make("/new.md", &mut |step| panic!("{step:?}"));
    assert_eq!((elsewhere, w.base.join("p/new.md").exists()), (Err(Refusal::Stale), false));
    assert_eq!(make("new.md", &mut |_| {}), Ok("docs/new.md".into()));
}

/// The names the random trees and paths are made of; `c` is agentloft's data folder.
const NAMES: [&str; 5] = ["a", "b", "c", "d", ".."];
/// What their links lead to; `BASE` is the world's folder.
const TARGETS: [&str; 14] = [
    "a",
    "b/a",
    "..",
    ".",
    "../ok/a",
    "../../ok",
    "../no/secret",
    "../../no",
    "../no/d",
    "BASE/no/secret",
    "BASE/ok",
    "BASE/p/a",
    "c/a",
    "a/../../no/secret",
];

#[derive(Debug, Clone, Copy)]
enum Entry {
    File,
    Link(&'static str),
}

fn entry() -> impl Strategy<Value = (bool, Vec<usize>, Entry)> {
    let kind = prop_oneof![Just(Entry::File), (0..TARGETS.len()).prop_map(|t| Entry::Link(TARGETS[t]))];
    (any::<bool>(), prop::collection::vec(0..4usize, 1..4), kind)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 400, ..ProptestConfig::default() })]

    /// For random trees with links in the project and in the folder that is allowed, random files open there and random
    /// paths from them: what is found is a regular file, really in one of the two, never in agentloft's data folder,
    /// and what was opened is what is there.
    #[test]
    fn nothing_resolves_outside_the_project_and_the_allowed_folders(
        entries in prop::collection::vec(entry(), 0..14),
        from in (any::<bool>(), prop::collection::vec(0..4usize, 0..3)),
        asks in prop::collection::vec((any::<bool>(), prop::collection::vec(0..NAMES.len(), 1..6)), 1..12),
    ) {
        let mut w = World::new();
        fs::create_dir(w.base.join("p/c")).unwrap();
        w.fence = crate::plugins::fence::port(w.base.join("p/c"));
        for (inside, path, kind) in &entries {
            let names: Vec<&str> = path.iter().map(|&i| NAMES[i]).collect();
            let at = w.base.join(if *inside { "p" } else { "ok" }).join(names.join("/"));
            let parent = at.parent().unwrap();
            if fs::symlink_metadata(&at).is_ok() || fs::create_dir_all(parent).is_err() {
                continue;
            }
            // Through a link of the tree, maybe: what is written outside it is no test of anything.
            if parent.canonicalize().unwrap() != parent {
                continue;
            }
            match kind {
                Entry::File => fs::write(&at, "in").unwrap(),
                Entry::Link(to) => symlink(to.replace("BASE", w.base.to_str().unwrap()), &at).unwrap(),
            }
        }
        let folder: String = from.1.iter().map(|&i| format!("{}/", NAMES[i])).collect();
        let from = if from.0 { format!("{folder}open.md") } else { w.ok(&format!("{folder}open.md")) };
        let project = w.base.join("p");
        for (whole, ask) in &asks {
            let names: Vec<&str> = ask.iter().map(|&i| NAMES[i]).collect();
            let asked = format!("{}{}", if *whole { "/" } else { "" }, names.join("/"));
            let near = Near::of(&*w.fence, &project, &w.allowed, &from);
            if let Some(made) = near.makes(&asked, true) {
                let got = near.make(&asked, &made, true, &|| true);
                prop_assert_eq!(got.as_ref(), Ok(&made), "{} from {} is made where it was said", asked, from);
                let at = project.join(&made);
                let folder = at.parent().unwrap();
                prop_assert_eq!(folder.canonicalize().unwrap(), folder, "{} from {} is a real path", asked, from);
                prop_assert!(at.starts_with(&project) && !at.starts_with(project.join("c")), "{asked} made {at:?}");
                prop_assert!(!Path::new(&from).is_absolute(), "from outside");
                prop_assert_eq!(fs::read(&at).unwrap(), b"");
                fs::remove_file(&at).unwrap();
            }
            let Some((spot, mut file)) = near.find(&asked) else { continue };
            let at = spot.folder.join(&spot.path);
            let real = at.canonicalize().unwrap();
            prop_assert_eq!(&real, &at, "{} from {} is a real path", asked, from);
            prop_assert!(real.starts_with(&project) || real.starts_with(w.base.join("ok")), "{asked} is {real:?}");
            prop_assert!(!real.starts_with(project.join("c")), "{asked} is in the data folder");
            let mut text = String::new();
            file.read_to_string(&mut text).unwrap();
            prop_assert_eq!(text, "in");
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_pane_asks_so_often_and_not_more() {
    let turns = Turns::default();
    let (one, two) = (FileId(1), FileId(2));
    for _ in 0..ASKS {
        turns.ask(one).unwrap();
    }
    let wait = turns.ask(one).unwrap_err();
    assert_eq!((wait.code, wait.retry_ms), (agentloft_protocol::ErrorCode::Limited, Some(1000 / ASKS_A_SECOND)));
    turns.ask(two).unwrap();
    tokio::time::advance(std::time::Duration::from_secs(1)).await;
    for _ in 0..ASKS_A_SECOND {
        turns.ask(one).unwrap();
    }
    assert!(turns.ask(one).is_err());
    // What is kept of a pane goes with it.
    turns.keep(|id| id != one);
    assert_eq!(turns.panes(), [two]);
}

/// Lookups on a disk that does not answer take a pane's places, and no thread more.
#[tokio::test]
async fn a_pane_has_so_many_lookups_at_once() {
    let turns = Turns::default();
    let mut held = Vec::new();
    for _ in 0..AT_ONCE {
        held.push(turns.place(FileId(1)).await);
    }
    let soon = std::time::Duration::from_millis(20);
    assert!(tokio::time::timeout(soon, turns.place(FileId(1))).await.is_err());
    assert!(tokio::time::timeout(soon, turns.place(FileId(2))).await.is_ok(), "another's are its own");
    held.pop();
    assert!(tokio::time::timeout(soon, turns.place(FileId(1))).await.is_ok());
}
