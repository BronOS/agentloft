//! A followed link, a file made for one and a picture added (ADR 0079): what a plugin's page gets by it, and what not.

use std::collections::BTreeMap;

use agentloft_protocol::{Axis, Leaf, Top};

use super::*;
use crate::ports::{Layouts as _, SaveTemps as _};
use crate::transfers::upload::KEEP_FREE;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n and the rest";

/// `docs` has the .md files and may write them, `agentloft.look` the .raw ones, both with an opener for any text beside
/// it; `view` only shows .txt files, and `edit` has every other text. None has a right but `rights`, and `docs` names
/// what no plugin's page gets by a link too.
fn rig_with_links(rights: &[ProtocolRight]) -> Rig {
    use crate::plugins::host_fake::ManyRecords;
    use crate::plugins::ports::PluginRecords as _;
    let r = rig_with(|d, p, ports| {
        let registry = Arc::new(ManyRecords::new("/none".into()));
        let any = json!({"id": "any", "title": "A", "view": "v", "files": ["*"], "write": true});
        let of =
            |files: Value, write: bool| json!({"id": "own", "title": "O", "view": "v", "files": files, "write": write});
        for (id, openers) in [
            ("edit", json!([any])),
            ("view", json!([of(json!([".txt"]), false)])),
            ("agentloft.look", json!([of(json!([".raw"]), true), any])),
            ("docs", json!([of(json!([".md", ".envrc", "Notes"]), true), any])),
        ] {
            let rights = crate::access::Rights { protocol: rights.iter().copied().collect(), ..Default::default() };
            let mut r = crate::plugins::record::test_record(id, PluginScope::App, &[&p.0], rights);
            let mut m = serde_json::to_value(&*r.manifest).unwrap();
            m["contributes"] = json!({
                "views": [{"id": "v", "page": "v/index.html", "hosts": ["file"], "title": "V"}], "openers": openers,
            });
            r.manifest = Arc::new(serde_json::from_value(m).unwrap());
            let taken = |tx: &rusqlite::Transaction<'_>| {
                let openers = &r.manifest.contributes.openers;
                crate::domain::files::change_rules(tx, |rules| rules.install(&r.id, openers, true))
            };
            d.plugin_store().write(taken).unwrap();
            d.set_plugin(Arc::new(r.clone()));
            registry.add(r);
        }
        ports.plugins.registry = registry;
    });
    for (path, text) in [
        ("project/docs/a.md", "a"),
        ("project/docs/b.MD", "b"),
        ("project/docs/notes", "n"),
        ("project/docs/c.txt", "c"),
        ("project/docs/c.raw", "c"),
        ("project/.env", "KEY=1"),
        ("project/.envrc", "run"),
        ("project/.claude/x.md", "run"),
        ("project/.git/x.md", "run"),
        ("allowed/x.md", "x"),
    ] {
        std::fs::create_dir_all(r.base.join(path).parent().unwrap()).unwrap();
        std::fs::write(r.base.join(path), text).unwrap();
    }
    crate::ports::Folders::allow_folder(&*r.d, &r.p, &r.base.join("allowed"), true).unwrap();
    r
}

fn at(file: &FileInfo, with: Value) -> Value {
    let mut all = json!({"file": file.id.0, "generation": file.generation});
    all.as_object_mut().unwrap().extend(with.as_object().unwrap().clone());
    all
}

impl Rig {
    fn lay(&self, path: &str, text: &str) {
        std::fs::create_dir_all(self.base.join(path).parent().unwrap()).unwrap();
        std::fs::write(self.base.join(path), text).unwrap();
    }
    fn link(&self, path: &str, to: &str) {
        std::os::unix::fs::symlink(to, self.base.join(path)).unwrap();
    }
    async fn follow(&self, me: &Conn, from: &FileInfo, path: &str) -> Value {
        self.call(me, "files.follow", at(from, json!({"path": path}))).await.unwrap()
    }
    /// What a click on a link opens a file with, whose pane closes again.
    async fn with(&self, me: &Conn, from: &FileInfo, path: &str) -> Value {
        let got = self.follow(me, from, path).await;
        let file = &got["opened"]["file"];
        if file.is_null() {
            return got;
        }
        let close = json!({"file": file["id"], "generation": file["generation"]});
        self.call(me, "files.close", close).await.unwrap();
        file["opener"].clone()
    }
    /// After the person said yes to `makes`.
    async fn make(&self, me: &Conn, from: &FileInfo, path: &str, makes: &str) -> Result<String, WireError> {
        let made = self.call(me, "files.make", at(from, json!({"path": path, "makes": makes}))).await?;
        Ok(made["path"].as_str().unwrap().to_string())
    }
    async fn begin_picture(&self, me: &Conn, from: &FileInfo, name: &str, size: usize) -> Result<String, WireError> {
        let got = self.call(me, "files.addPicture", at(from, json!({"name": name, "size": size}))).await?;
        Ok(got["token"].as_str().unwrap().to_string())
    }
    /// `None`: the token is good for nothing any more.
    fn put_picture(&self, token: &str, bytes: &[u8]) -> Option<Result<String, WireError>> {
        let held = self.s.transfers.take_picture(token, Place::Here)?;
        Some(self.s.transfers.add_picture(&held, bytes)?.map(|added| added.path))
    }
    async fn add(&self, me: &Conn, from: &FileInfo, name: &str, bytes: &[u8]) -> Result<String, WireError> {
        let token = self.begin_picture(me, from, name, bytes.len()).await?;
        self.put_picture(&token, bytes).expect("a good token")
    }
    /// Every file and folder in the world but the store's, with its bytes.
    fn world(&self) -> BTreeMap<String, Vec<u8>> {
        fn walk(root: &Path, at: &Path, all: &mut BTreeMap<String, Vec<u8>>) {
            for entry in std::fs::read_dir(at).unwrap() {
                let (path, kind) = entry.map(|e| (e.path(), e.file_type().unwrap())).unwrap();
                let name = path.strip_prefix(root).unwrap().display().to_string();
                if kind.is_dir() {
                    all.insert(format!("{name}/"), Vec::new());
                    walk(root, &path, all);
                } else {
                    all.insert(name, std::fs::read(&path).unwrap_or_default());
                }
            }
        }
        let mut all = BTreeMap::new();
        walk(&self.base, &self.base, &mut all);
        all
    }
    fn main(&self) -> Vec<Top> {
        self.d.layout(&self.p).unwrap().1.main
    }
}

/// With every right a plugin can have over files too: it is by the kind alone.
#[tokio::test]
async fn a_followed_link_never_gives_the_plugin_what_its_manifest_does_not_name() {
    for rights in [&[][..], &[ProtocolRight::FilesOpen, ProtocolRight::TerminalsOpen]] {
        let r = rig_with_links(rights);
        let me = r.owner();
        r.link("project/docs/x.md", "../.env");
        r.link("project/docs/run.md", "../.envrc");
        r.link("project/docs/agents.md", "../.claude/x.md");
        r.link("project/docs/alias", "../.claude");
        let from = r.kept(&me, "docs/a.md").await;
        assert_eq!(from.opener, plugin("docs", "own"));
        // The person chose its opener for any text: that is not for its own page's click.
        let choice = json!({"opener": plugin("docs", "any"), "place": "tab"});
        r.call(&me, "files.setType", json!({"kind": "*", "choice": choice})).await.unwrap();
        let mine = r.open(&me, ".env").await.unwrap();
        assert_eq!(mine.opener, plugin("docs", "any"));
        r.call(&me, "files.close", at(&mine, json!({}))).await.unwrap();
        for path in [
            "../.env",
            "/.env",
            "x.md",
            "../a.csv",
            // Named by its manifest, and can make something run.
            "../.envrc",
            "run.md",
            "../.claude/x.md",
            "../.git/x.md",
            "agents.md",
            "alias/x.md",
        ] {
            let with = r.with(&me, &from, path).await;
            assert!(with["plugin"].is_string() && with["plugin"] != "docs", "{path} with {rights:?}: {with}");
        }
        assert_eq!(r.started(), 0);
    }
}

#[tokio::test]
async fn a_followed_link_starts_no_command_without_terminals_open() {
    let command = json!({"opener": {"kind": "command", "argv": ["vim", "{file}"]}, "place": "overlay"});
    let system = json!({"opener": {"kind": "system"}, "place": "tab"});
    for (rights, starts) in [(&[ProtocolRight::FilesOpen][..], false), (&[ProtocolRight::TerminalsOpen], true)] {
        let r = rig_with_links(rights);
        let me = r.owner().by_ticket();
        let from = r.kept(&me, "docs/a.md").await;
        r.call(&me, "files.setType", json!({"kind": ".txt", "choice": command})).await.unwrap();
        r.call(&me, "files.setType", json!({"kind": ".bin", "choice": system})).await.unwrap();
        let (txt, bin) = (r.follow(&me, &from, "c.txt").await, r.follow(&me, &from, "../a.bin").await);
        assert_eq!(r.started(), usize::from(starts));
        if starts {
            assert_eq!((&txt["opened"]["kind"], &bin["opened"]["kind"]), (&json!("terminal"), &json!("system")));
            // Beside the page a terminal does not go: it is a tab.
            let split = at(&from, json!({"path": "../a.txt", "split": true}));
            assert_eq!(r.call(&me, "files.follow", split).await.unwrap()["opened"]["kind"], "terminal");
            assert_eq!((r.main().len(), r.started()), (2, 2));
        } else {
            assert_eq!(txt["opened"]["file"]["opener"], json!(plugin("view", "own")));
            assert_eq!(bin["opened"]["file"]["opener"], json!(FileOpener::Card));
            // What the person runs already is only shown.
            let mine = r.call(&me, "files.open", json!({"project": r.p.0, "path": "a.txt"})).await.unwrap();
            assert_eq!(r.follow(&me, &from, "../a.txt").await["opened"]["terminal"], mine["terminal"]);
            assert_eq!(r.started(), 1);
        }
    }
}

/// Without a plugin's page there is no link, and one that is off here has no page.
#[tokio::test]
async fn only_a_plugin_s_page_follows_links() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    let card = r.kept(&me, "a.bin").await;
    let e = r.call(&me, "files.follow", at(&card, json!({"path": "docs/a.md"}))).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused);
    assert_eq!(
        why(r.make(&me, &card, "n.md", "n.md").await.unwrap_err()),
        (ErrorCode::Refused, Some("viewOnly".into()))
    );
    let r = rig();
    let me = r.owner();
    let file = r.kept(&me, "a.md").await;
    let with = OpenWith { opener: plugin("gone", "x"), place: FilePlace::Tab, always: None, by: Opener::Shell };
    let file = r.d.open_with(file.id, file.generation, with).unwrap();
    let e = r.call(&me, "files.follow", at(&file, json!({"path": "b.md"}))).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused);
}

#[tokio::test]
async fn a_link_opens_in_what_the_person_has_for_its_kind() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    r.link("project/docs/ok.md", "../../allowed/x.md");
    r.link("project/docs/other.txt", "b.MD");
    let from = r.kept(&me, "docs/a.md").await;
    for (path, with) in [
        ("b.MD", plugin("docs", "own")),
        ("notes", plugin("docs", "own")),
        ("/b.md", plugin("docs", "own")),
        ("ok.md", plugin("docs", "own")),
        // By what the link leads to.
        ("other.txt", plugin("docs", "own")),
        ("c.txt", plugin("view", "own")),
        ("c.raw", plugin("agentloft.look", "own")),
        ("../a.bin", FileOpener::Card),
    ] {
        assert_eq!(r.with(&me, &from, path).await, json!(with), "{path}");
    }
    let got = r.call(&me, "files.follow", at(&from, json!({"path": "b.MD", "line": 7}))).await.unwrap();
    let file: FileInfo = serde_json::from_value(got["opened"]["file"].clone()).unwrap();
    assert_eq!((file.path.as_str(), file.line, file.preview), ("docs/b.MD", Some(7), true));
    let outside = r.follow(&me, &from, "ok.md").await;
    assert_eq!(outside["opened"]["file"]["path"], json!(r.base.join("allowed/x.md")));
    assert_eq!(outside["opened"]["file"]["asks"], Value::Null);
    // The person's other choice for the kind stands.
    let choice = json!({"opener": plugin("edit", "any"), "place": "tab"});
    r.call(&me, "files.setType", json!({"kind": ".md", "choice": choice})).await.unwrap();
    assert_eq!(r.with(&me, &from, "/b.md").await, json!(plugin("edit", "any")));
}

#[tokio::test]
async fn a_file_that_is_open_comes_up_where_it_is() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    let from = r.kept(&me, "docs/a.md").await;
    let open = r.kept(&me, "docs/c.txt").await;
    let over = r.kept(&me, "a.txt").await;
    r.call(&me, "files.place", at(&over, json!({"place": "overlay"}))).await.unwrap();
    let before = r.d.layout(&r.p).unwrap().1;
    for (path, id) in [("c.txt", open.id), ("../a.txt", over.id), ("a.md", from.id)] {
        let got =
            r.call(&me, "files.follow", at(&from, json!({"path": path, "line": 3, "split": true}))).await.unwrap();
        let file: FileInfo = serde_json::from_value(got["opened"]["file"].clone()).unwrap();
        assert_eq!((file.id, file.line), (id, Some(3)), "{path}");
        assert_eq!(r.d.layout(&r.p).unwrap().1, before, "{path} is not moved");
    }
}

#[tokio::test]
async fn a_split_goes_beside_the_page_where_it_can() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    let from = r.kept(&me, "docs/a.md").await;
    let last = r.kept(&me, "docs/c.txt").await;
    for n in 0..9 {
        r.lay(&format!("project/docs/{n}.md"), "n");
    }
    let split = async |from: &FileInfo, path: &str| -> FileInfo {
        let got = r.call(&me, "files.follow", at(from, json!({"path": path, "split": true}))).await.unwrap();
        serde_json::from_value(got["opened"]["file"].clone()).unwrap()
    };
    let one = split(&from, "0.md").await;
    assert!(!one.preview, "it stays");
    let main = r.main();
    let Top::Split(s) = &main[0] else { panic!("{main:?}") };
    let leaves: Vec<_> = s.children.iter().map(|c| c.leaf().unwrap()).collect();
    assert_eq!((s.axis, leaves), (Axis::Row, vec![Leaf::File { file: from.id }, Leaf::File { file: one.id }]));
    assert_eq!((main.len(), main[1].leaf()), (2, Some(Leaf::File { file: last.id })));
    for n in 1..7 {
        split(&from, &format!("{n}.md")).await;
    }
    assert_eq!(r.main().len(), 2, "eight panes share the tab");
    let ninth = split(&from, "7.md").await;
    assert_eq!((r.main().len(), r.main()[2].leaf()), (3, Some(Leaf::File { file: ninth.id })), "full: a tab");
    assert!(!ninth.preview);
    // From an overlay and from a panel.
    r.call(&me, "files.place", at(&last, json!({"place": "overlay"}))).await.unwrap();
    let last = r.now(&last);
    let tab = split(&last, "8.md").await;
    assert_eq!(r.main().last().unwrap().leaf(), Some(Leaf::File { file: tab.id }));
    let item = json!({"kind": "file", "file": ninth.id.0});
    let dock = json!({"project": r.p.0, "item": item, "to": {"kind": "dock", "where": "left"}});
    r.call(&me, "layout.move", dock).await.unwrap();
    let tab = split(&ninth, "/b.md").await;
    assert_eq!(r.main().last().unwrap().leaf(), Some(Leaf::File { file: tab.id }));
}

/// What is not there is told apart for the window alone: whether the person can be asked to have it made.
#[tokio::test]
async fn a_link_to_no_file_says_whether_one_can_be_made() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    r.link("project/docs/out", "../../elsewhere");
    r.link("project/docs/there", "../docs");
    let from = r.kept(&me, "docs/a.md").await;
    let missing = |makes: Option<&str>| match makes {
        Some(path) => json!({"kind": "missing", "makes": path}),
        None => json!({"kind": "missing"}),
    };
    for (path, makes) in [
        ("new.md", Some("docs/new.md")),
        ("there/new.md", Some("docs/new.md")),
        ("/new.md", Some("new.md")),
        ("out/secret", None),
        ("out/new.md", None),
        ("../../elsewhere/secret", None),
        ("../docs", None),
        ("no/new.md", None),
        ("/.claude/new.md", None),
    ] {
        assert_eq!(r.follow(&me, &from, path).await, missing(makes), "{path}");
    }
    // By an opener that only shows, none.
    let shows = r.kept(&me, "docs/c.txt").await;
    assert_eq!(r.follow(&me, &shows, "new.md").await, missing(None));
}

/// Nothing changes on the disk by any of them.
#[tokio::test]
async fn what_a_page_may_not_make_or_add_is_refused() {
    let r = rig_with_links(&[ProtocolRight::FilesOpen]);
    let me = r.owner();
    for link in [("out", "../../elsewhere"), ("ok", "../../allowed"), ("alias", "../.claude"), ("dangling.md", "no")] {
        r.link(&format!("project/docs/{}", link.0), link.1);
    }
    let from = r.kept(&me, "docs/a.md").await;
    let (shows, outside) =
        (r.kept(&me, "docs/c.txt").await, r.kept(&me, r.base.join("allowed/x.md").to_str().unwrap()).await);
    let runs = r.kept(&me, ".git/x.md").await;
    let before = r.world();
    let view_only = (ErrorCode::Refused, Some("viewOnly".to_string()));
    assert_eq!(why(r.make(&me, &shows, "new.md", "docs/new.md").await.unwrap_err()), view_only);
    assert_eq!(why(r.begin_picture(&me, &shows, "a.png", 9).await.unwrap_err()), view_only);
    // Its folder may even be changed: that was for this file.
    assert_eq!(r.make(&me, &outside, "new.md", "docs/new.md").await.unwrap_err().reason.as_deref(), Some("outside"));
    assert_eq!(r.make(&me, &outside, "/new.md", "new.md").await.unwrap_err().reason.as_deref(), Some("outside"));
    assert_eq!(r.begin_picture(&me, &outside, "a.png", 9).await.unwrap_err().reason.as_deref(), Some("outside"));
    assert_eq!(r.begin_picture(&me, &runs, "a.png", 9).await.unwrap_err().reason.as_deref(), Some("denied"));
    for (path, word) in [
        ("../../new.md", "badPath"),
        ("../../project/new.md", "badPath"),
        ("out/new.md", "outside"),
        ("ok/new.md", "outside"),
        ("no/new.md", "notFound"),
        ("a.md/new.md", "notDir"),
        ("new.md/", "badPath"),
        ("", "badPath"),
        ("..", "badPath"),
        ("a\nb.md", "badPath"),
        ("gpj\u{202e}.md", "badPath"),
        (".al-0123456789abcdef.tmp", "badPath"),
        // Taken: by a file, a folder, and a link to nothing.
        ("b.MD", "exists"),
        ("../docs", "exists"),
        ("dangling.md", "exists"),
        ("../.git/new.md", "denied"),
        ("../.git", "denied"),
        ("../.claude/new.md", "denied"),
        ("alias/new.md", "denied"),
        ("/.CLAUDE", "denied"),
        ("../.codex", "denied"),
        ("../.envrc", "denied"),
        (".envrc", "denied"),
        (".Env\u{200d}rc", "badPath"),
        ("../.vscode", "denied"),
        ("../.idea", "denied"),
        ("../.mcp.json", "denied"),
        ("../.husky", "denied"),
        ("../.githooks", "denied"),
    ] {
        let e = r.make(&me, &from, path, "docs/new.md").await.unwrap_err();
        assert_eq!(e.reason.as_deref(), Some(word), "{path:?}: {e:?}");
    }
    let mut older = from.clone();
    older.generation += 1;
    assert_eq!(why(r.make(&me, &older, "new.md", "docs/new.md").await.unwrap_err()).1.as_deref(), Some("changed"));
    for (size, code) in [(0, ErrorCode::BadParams), ((20 << 20) + 1, ErrorCode::Refused)] {
        assert_eq!(r.begin_picture(&me, &from, "a.png", size).await.unwrap_err().code, code, "{size}");
    }
    assert_eq!(r.world(), before);
    // agentloft's own opener may have what runs, and never a `.git`.
    let own = r.kept(&me, "docs/c.raw").await;
    assert_eq!(r.make(&me, &own, "../.git/new.md", ".git/new.md").await.unwrap_err().reason.as_deref(), Some("denied"));
    assert_eq!(r.make(&me, &own, "../.vscode", ".vscode").await.unwrap(), ".vscode");
}

#[tokio::test]
async fn a_file_is_made_once_and_then_opens() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    r.link("project/docs/there", "../docs");
    let from = r.kept(&me, "docs/a.md").await;
    assert_eq!(r.make(&me, &from, "there/Übersicht é.md", "docs/Übersicht é.md").await.unwrap(), "docs/Übersicht é.md");
    let made = r.base.join("project/docs/Übersicht é.md");
    let mode = std::fs::metadata(&made).unwrap().permissions().mode() & 0o777;
    assert!(mode & 0o111 == 0 && mode & 0o600 == 0o600, "{mode:o}");
    assert_eq!(r.with(&me, &from, "Übersicht é.md").await, json!(plugin("docs", "own")));
    std::fs::write(&made, "typed").unwrap();
    assert_eq!(
        r.make(&me, &from, "Übersicht é.md", "docs/Übersicht é.md").await.unwrap_err().reason.as_deref(),
        Some("exists")
    );
    assert_eq!(std::fs::read_to_string(&made).unwrap(), "typed");
}

/// The yes was to the path in the question, not to wherever the link leads later.
#[tokio::test]
async fn a_file_is_made_only_at_the_path_the_person_was_shown() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    std::fs::create_dir(r.base.join("project/other")).unwrap();
    r.link("project/docs/there", "../docs");
    let from = r.kept(&me, "docs/a.md").await;
    let shown = r.follow(&me, &from, "there/n.md").await["makes"].as_str().unwrap().to_string();
    assert_eq!(shown, "docs/n.md");
    std::fs::remove_file(r.base.join("project/docs/there")).unwrap();
    r.link("project/docs/there", "../other");
    let before = r.world();
    let e = r.make(&me, &from, "there/n.md", &shown).await.unwrap_err();
    assert_eq!(e.reason.as_deref(), Some("stale"), "{e:?}");
    assert_eq!(r.world(), before);
    // Asked again, with the path it has now.
    assert_eq!(r.make(&me, &from, "there/n.md", "other/n.md").await.unwrap(), "other/n.md");
}

#[tokio::test]
async fn only_a_picture_is_added() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    let from = r.kept(&me, "docs/a.md").await;
    let before = r.world();
    for no in
        [&b"#!/bin/sh"[..], b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>", b"GIF", b"RIFF\x10\0\0\0WAVEfmt "]
    {
        let e = r.add(&me, &from, "a.svg", no).await.unwrap_err();
        assert_eq!(why(e), (ErrorCode::Refused, Some("notPicture".into())));
    }
    // Other bytes than were said.
    let token = r.begin_picture(&me, &from, "a.png", 5).await.unwrap();
    assert_eq!(r.put_picture(&token, PNG).unwrap().unwrap_err().code, ErrorCode::BadParams);
    assert!(r.put_picture(&token, &PNG[..5]).is_none(), "spent");
    // Its pane shows another file by now, or its window is gone.
    let token = r.begin_picture(&me, &from, "a.png", PNG.len()).await.unwrap();
    let with = OpenWith { opener: plugin("edit", "any"), place: FilePlace::Tab, always: None, by: Opener::Shell };
    let from = r.d.open_with(from.id, from.generation, with).unwrap();
    assert!(r.put_picture(&token, PNG).is_none());
    let token = r.begin_picture(&me, &from, "a.png", PNG.len()).await.unwrap();
    let held = r.s.transfers.take_picture(&token, Place::Here).unwrap();
    me.caller.outbox.close(4403.into(), "access removed");
    assert!(r.s.transfers.add_picture(&held, PNG).is_none(), "its bytes came just before");
    assert_eq!(r.world(), before);
}

#[tokio::test]
async fn a_picture_goes_into_images_and_nowhere_else() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    let from = r.kept(&me, "docs/a.md").await;
    let before = r.world();
    r.s.transfers.uploads.set_room(KEEP_FREE);
    assert_eq!(why(r.add(&me, &from, "a.png", PNG).await.unwrap_err()).1.as_deref(), Some("noSpace"));
    assert_eq!(r.world(), before, "nor the folder it would have made");
    r.s.transfers.uploads.set_room(u64::MAX);
    let images = r.base.join("project/docs/images");
    for (what, to) in [
        ("outside", Some("../../elsewhere")),
        ("denied", Some("../.git")),
        ("denied", Some("../.vscode")),
        ("notDir", None),
    ] {
        std::fs::create_dir_all(r.base.join("project/.vscode")).unwrap();
        match to {
            Some(to) => r.link("project/docs/images", to),
            None => std::fs::write(&images, "a file").unwrap(),
        }
        let before = r.world();
        let e = r.begin_picture(&me, &from, "a.png", PNG.len()).await.unwrap_err();
        assert_eq!(e.reason.as_deref(), Some(what), "{to:?}: {e:?}");
        assert_eq!(r.world(), before);
        std::fs::remove_file(&images).unwrap();
        // The same when it is put there between the token and the bytes.
        let token = r.begin_picture(&me, &from, "a.png", PNG.len()).await.unwrap();
        match to {
            Some(to) => r.link("project/docs/images", to),
            None => std::fs::write(&images, "a file").unwrap(),
        }
        assert_eq!(r.put_picture(&token, PNG).unwrap().unwrap_err().reason.as_deref(), Some(what), "{to:?}");
        assert_eq!(r.world(), before);
        std::fs::remove_file(&images).unwrap();
    }
    // The folder of the file itself is another one now.
    let token = r.begin_picture(&me, &from, "a.png", PNG.len()).await.unwrap();
    std::fs::rename(r.base.join("project/docs"), r.base.join("project/was")).unwrap();
    r.link("project/docs", "was");
    assert_eq!(r.put_picture(&token, PNG).unwrap().unwrap_err().reason.as_deref(), Some("moved"));
    assert!(!r.base.join("project/was/images").exists());
}

#[tokio::test]
async fn a_picture_gets_its_ending_and_a_name_that_is_free() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    let from = r.kept(&me, "docs/a.md").await;
    let long = "ü".repeat(200);
    let cut = format!("images/{}.png", "ü".repeat(125));
    for (name, bytes, path) in [
        ("shot.png", PNG, "images/shot.png"),
        ("shot.png", PNG, "images/shot (2).png"),
        ("shot.PNG", b"\xff\xd8\xff\xe0 JFIF", "images/shot.jpg"),
        ("photo.jpeg", b"\xff\xd8\xff\xe0 JFIF", "images/photo.jpeg"),
        ("x.svg", b"GIF89a...", "images/x.gif"),
        ("Bild ü 1", PNG, "images/Bild ü 1.png"),
        ("Shot 10.15.22", PNG, "images/Shot 10.15.22.png"),
        ("run.sh", PNG, "images/run.sh.png"),
        ("", PNG, "images/picture.png"),
        (".png", PNG, "images/picture (2).png"),
        ("..", PNG, "images/picture (3).png"),
        // Its last part alone, whichever way it is written, and nothing that is not seen.
        ("../../up.png", PNG, "images/up.png"),
        ("c:\\dir\\win.png", PNG, "images/win.png"),
        (".envrc", PNG, "images/envrc.png"),
        ("a\u{202e}\nb.png", PNG, "images/a__b.png"),
        (&long, PNG, &cut),
    ] {
        assert_eq!(r.add(&me, &from, name, bytes).await.unwrap(), path, "{name:?}");
        assert_eq!(std::fs::read(r.base.join("project/docs").join(path)).unwrap(), bytes, "{name:?}");
    }
    assert_eq!(std::fs::read_dir(r.base.join("project/docs/images")).unwrap().count(), 16, "and nothing beside them");
    assert!(r.d.temps_left().is_empty());
    // More than one piece of an upload.
    let mut big = PNG.to_vec();
    big.resize((9 << 20) + 5, 7);
    r.add(&me, &from, "big.png", &big).await.unwrap();
    assert!(std::fs::read(r.base.join("project/docs/images/big.png")).unwrap() == big);
    // Through a link in the project, and from its top folder.
    std::fs::rename(r.base.join("project/docs/images"), r.base.join("project/pics")).unwrap();
    r.link("project/docs/images", "../pics");
    assert_eq!(r.add(&me, &from, "linked.png", PNG).await.unwrap(), "images/linked.png");
    assert!(r.base.join("project/pics/linked.png").is_file());
    let top = r.kept(&me, "b.md").await;
    assert_eq!(r.add(&me, &top, "top.png", PNG).await.unwrap(), "images/top.png");
    assert!(r.base.join("project/images/top.png").is_file());
}

/// The project's folder has no name in the project, and the file links to the picture through `images` all the same.
#[tokio::test]
async fn images_may_be_a_link_to_the_project_s_own_folder() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    r.link("project/docs/images", "..");
    r.link("project/images", ".");
    let (deep, top) = (r.kept(&me, "docs/a.md").await, r.kept(&me, "b.md").await);
    for (from, at) in [(&deep, "a.png"), (&top, "a (2).png"), (&deep, "a (3).png")] {
        assert_eq!(r.add(&me, from, "a.png", PNG).await.unwrap(), format!("images/{at}"));
        assert_eq!(std::fs::read(r.base.join("project").join(at)).unwrap(), PNG);
    }
    std::fs::remove_file(r.base.join("project/docs/images")).unwrap();
    assert_eq!(r.add(&me, &deep, "a.png", PNG).await.unwrap(), "images/a.png");
    assert!(r.base.join("project/docs/images/a.png").is_file());
}

/// One picture that went wrong is not the end of every later one, in every project.
#[tokio::test]
async fn a_panic_at_one_picture_does_not_stop_the_next() {
    let r = rig_with_links(&[]);
    let me = r.owner();
    let from = r.kept(&me, "docs/a.md").await;
    r.s.transfers.uploads.panic_at_a_picture();
    assert_eq!(r.add(&me, &from, "a.png", PNG).await.unwrap(), "images/a.png");
}
