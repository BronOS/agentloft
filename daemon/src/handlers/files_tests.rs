use std::os::unix::fs::PermissionsExt as _;
use std::path::PathBuf;

use serde_json::{Value, json};

use super::*;
use crate::auth::front_door::Place;
use crate::domain::SqlDomains;
use crate::ports::{FilePanes as _, Projects as _};
use crate::router::Answer;
use crate::transfers::tokens::PER_CONNECTION;
use crate::viewers::testing::Conn;

thread_local! {
    /// What happens right after the next look at whether a file's command ended, once.
    pub static LOOKED: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    /// What happens as the environment for a program is asked for, right before its program is looked for, once.
    pub static STARTING: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

pub fn looked() {
    let then = LOOKED.with_borrow_mut(Option::take);
    then.into_iter().for_each(|then| then());
}

pub struct Rig {
    _tmp: tempfile::TempDir,
    pub base: PathBuf,
    pub d: Arc<SqlDomains>,
    pub s: Arc<State>,
    r: Router<State>,
    pub p: ProjectId,
}

pub fn rig() -> Rig {
    rig_with(|_, _, _| {})
}

/// Plugins on in the project: `edit` for any text and for .md, `pics` for .png in an overlay, `down`, whose backend
/// failed, for .txt, and `off`, for .csv, which is on nowhere.
pub fn rig_with_openers() -> Rig {
    use crate::plugins::fake::RecordingHosts;
    use crate::plugins::host_fake::ManyRecords;
    use crate::plugins::ports::{PluginRecords as _, Registry as _};
    let hosts = Arc::new(RecordingHosts::default());
    let failed = json!({"state": "failed", "since": "", "holds": [], "restarts": 3});
    let failed = serde_json::from_value(failed).unwrap();
    hosts.statuses.lock().unwrap().insert(PluginId("down".into()), vec![failed]);
    rig_with(|d, p, ports| {
        let project = p.0.clone();
        let registry = Arc::new(ManyRecords::new("/none".into()));
        for (id, on, openers) in [
            ("edit", true, json!([{"id": "code", "title": "E", "view": "v", "files": ["*", ".md"], "write": true}])),
            ("pics", true, json!([{"id": "pic", "title": "P", "view": "v", "files": [".png"], "place": "overlay"}])),
            ("down", true, json!([{"id": "txt", "title": "D", "view": "v", "files": [".txt"]}])),
            (
                "agentloft.look",
                true,
                json!([{"id": "raw", "title": "L", "view": "v", "files": [".raw"], "write": true}]),
            ),
            ("types", true, json!([{"id": "dts", "title": "T", "view": "v", "files": [".d.ts"]}])),
            ("off", false, json!([{"id": "csv", "title": "O", "view": "v", "files": [".csv"]}])),
        ] {
            let on: &[&str] = if on { &[&project] } else { &[] };
            let mut r = crate::plugins::record::test_record(id, PluginScope::App, on, Default::default());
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
        assert_eq!(registry.on_in(&ProjectId(project)).len(), 5);
        let views = crate::plugins::views::live::Live::new(
            d.clone(),
            d.clone(),
            hosts.clone(),
            d.clone(),
            ports.fanout.clone(),
            ports.clock.clone(),
        );
        ports.plugins.registry = registry;
        ports.plugins.hosts = hosts;
        ports.plugins.views = Arc::new(views);
    })
}

fn rig_with(change: impl FnOnce(&Arc<SqlDomains>, &ProjectId, &mut crate::state::Ports)) -> Rig {
    // Programs that only stay.
    rig_on(crate::terminal::fake::FakeBackend::new(Default::default()), change)
}

pub fn rig_on(
    backend: crate::terminal::fake::FakeBackend,
    change: impl FnOnce(&Arc<SqlDomains>, &ProjectId, &mut crate::state::Ports),
) -> Rig {
    let tmp = tempfile::Builder::new().prefix("files").tempdir().unwrap();
    let base = tmp.path().canonicalize().unwrap();
    for (path, text) in [
        ("project/a.md", "# a\r\n"),
        ("project/b.md", "b"),
        ("project/picture.png", "\u{89}PNG\0"),
        ("project/a.csv", "1,2"),
        ("project/a.txt", "t"),
        ("project/a.bin", "\0"),
        ("elsewhere/secret", "SECRET"),
        ("data/x", ""),
    ] {
        std::fs::create_dir_all(base.join(path).parent().unwrap()).unwrap();
        std::fs::write(base.join(path), text).unwrap();
    }
    std::os::unix::fs::symlink("../elsewhere/secret", base.join("project/out")).unwrap();
    let d = Arc::new(SqlDomains::memory(Arc::new(crate::ports::SystemClock)).unwrap());
    let p = d.add(base.join("project")).unwrap().id;
    // The person's PATH has a folder of the project.
    let path = format!("{}/project/bin:/usr/bin:/bin", base.display());
    let spawner = crate::state::Spawner {
        backend: Some(Arc::new(backend)),
        grid: Arc::new(|c, r| Box::new(crate::terminal::fake::ReplayGrid::new(c, r))),
        env: Arc::new(move || {
            let then = STARTING.with_borrow_mut(Option::take);
            then.into_iter().for_each(|then| then());
            vec![("PATH".into(), path.clone())]
        }),
    };
    let s = Arc::new(crate::domain::tests::state_on(&d, spawner, |ports| {
        ports.plugins.fence = crate::plugins::fence::port(base.join("data"));
        change(&d, &p, ports);
    }));
    Rig { _tmp: tmp, base, d, s, r: crate::router(), p }
}

impl Rig {
    pub async fn call(&self, c: &Conn, method: &str, params: Value) -> Result<Value, WireError> {
        match self.r.handle(&self.s, &c.caller, method, params, Default::default()).answer {
            Answer::Now(answer) => answer,
            Answer::Later { future, .. } => future.await.0,
        }
    }
    pub async fn open(&self, c: &Conn, path: &str) -> Result<FileInfo, WireError> {
        let got = self.call(c, "files.open", json!({"project": self.p.0, "path": path})).await?;
        Ok(serde_json::from_value(got["file"].clone()).unwrap())
    }
    pub async fn kept(&self, c: &Conn, path: &str) -> FileInfo {
        let params = json!({"project": self.p.0, "path": path, "keep": true});
        serde_json::from_value(self.call(c, "files.open", params).await.unwrap()["file"].clone()).unwrap()
    }
    pub async fn read(&self, c: &Conn, file: &FileInfo, form: Option<&str>) -> Result<FilesReadResult, WireError> {
        let mut params = json!({"file": file.id.0, "generation": file.generation});
        if let Some(form) = form {
            params["form"] = json!(form);
        }
        Ok(serde_json::from_value(self.call(c, "files.read", params).await?).unwrap())
    }
    pub async fn token(&self, c: &Conn, file: &FileInfo) -> String {
        self.read(c, file, Some("bytes")).await.unwrap().bytes.unwrap().token
    }
    pub fn owner(&self) -> Conn {
        Conn::new(&self.s, crate::state::owner(), 1)
    }
    /// An agent in a terminal of the project.
    pub fn agent(&self, connection: u32) -> Conn {
        use crate::ports::CreateTab as _;
        let shell = crate::ports::Launch::Shell;
        let t = self.d.create_tab(&self.p, shell, None, &Identity::LocalShell).unwrap().id;
        Conn::new(&self.s, Identity::Agent { terminal: t }, connection)
    }
}

pub fn why(e: WireError) -> (ErrorCode, Option<String>) {
    (e.code, e.reason)
}

#[tokio::test]
async fn a_window_opens_a_file_and_reads_it() {
    let r = rig();
    let me = r.owner();
    let file = r.open(&me, "a.md").await.unwrap();
    assert_eq!((file.path.as_str(), &file.opener, file.preview), ("a.md", &FileOpener::Card, true));
    let told = r.read(&me, &file, None).await.unwrap();
    assert_eq!((told.size, told.read_only, told.bytes), (5.0, None, None));
    assert_eq!(told.text, Some(FileText { utf8: true, line_ends: LineEnds::Crlf, bom: false }));
    let bytes = r.read(&me, &file, Some("text")).await.unwrap().bytes.unwrap();
    assert_eq!((bytes.length, bytes.cut), (5, false));
    let held = r.s.transfers.take(&bytes.token, Place::Here).unwrap();
    assert!(held.0.of.open(&*r.s.transfers.fence).is_some());
    assert!(r.s.transfers.take(&bytes.token, Place::Here).is_none(), "once");

    let picture = r.open(&me, "picture.png").await.unwrap();
    let refused = r.read(&me, &picture, Some("text")).await.unwrap_err();
    assert_eq!(why(refused), (ErrorCode::Failed, Some("notText".into())));
    assert_eq!(r.read(&me, &picture, Some("bytes")).await.unwrap().text, None);
}

fn plugin(id: &str, opener: &str) -> FileOpener {
    FileOpener::Plugin { plugin: PluginId(id.into()), opener: opener.into() }
}

#[tokio::test]
async fn a_file_opens_with_the_plugin_that_names_its_kind() {
    use crate::ports::Layouts as _;
    let r = rig_with_openers();
    let me = r.owner();
    for (path, with) in [
        ("a.md", plugin("edit", "code")),
        ("a.csv", plugin("edit", "code")),
        ("a.txt", plugin("edit", "code")),
        ("a.bin", FileOpener::Card),
        ("picture.png", plugin("pics", "pic")),
    ] {
        assert_eq!(r.open(&me, path).await.unwrap().opener, with, "{path}");
    }
    let overlays = || r.d.layout(&r.p).unwrap().1.overlays.len();
    assert_eq!(overlays(), 1, "the picture's opener says an overlay");
    // The person names a place: that one.
    let file = r.d.files_of(&r.p).into_iter().find(|f| f.path == "picture.png").unwrap();
    r.call(&me, "files.close", json!({"file": file.id.0, "generation": file.generation})).await.unwrap();
    let params = json!({"project": r.p.0, "path": "picture.png", "place": "tab"});
    r.call(&me, "files.open", params).await.unwrap();
    assert_eq!(overlays(), 0);
    // An agent never covers what the person has in front.
    let file = r.d.files_of(&r.p).into_iter().find(|f| f.path == "picture.png").unwrap();
    r.call(&me, "files.close", json!({"file": file.id.0, "generation": file.generation})).await.unwrap();
    let file = r.open(&r.agent(2), "picture.png").await.unwrap();
    assert_eq!((file.opener, overlays()), (plugin("pics", "pic"), 0));
}

/// "Open with...": what can show the file, this once or from now on, in the same pane.
#[tokio::test]
async fn a_file_is_opened_with_another_opener() {
    let r = rig_with_openers();
    let me = r.owner();
    std::fs::write(r.base.join("project/b.PNG"), "text").unwrap();
    let file = r.open(&me, "b.PNG").await.unwrap();
    assert_eq!(file.opener, plugin("pics", "pic"));
    let at = |f: &FileInfo| json!({"file": f.id.0, "generation": f.generation});
    let said = r.call(&me, "files.openers", at(&file)).await.unwrap();
    assert_eq!(
        said,
        json!({
            "openers": [
                {"opener": plugin("pics", "pic"), "title": "P", "plugin": "pics", "kind": ".PNG"},
                {"opener": plugin("edit", "code"), "title": "E", "plugin": "edit", "kind": ".PNG"},
            ],
            "now": plugin("pics", "pic"),
            "kind": ".PNG",
        })
    );
    let with = |f: &FileInfo, opener: FileOpener, place: &str, always: bool| json!({"file": f.id.0, "generation": f.generation, "opener": opener, "place": place, "always": always});
    // Only what is offered for this file, here and now.
    for no in [plugin("down", "txt"), plugin("off", "csv"), plugin("agentloft.look", "raw"), FileOpener::Card] {
        let e = r.call(&me, "files.openWith", with(&file, no.clone(), "tab", true)).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::BadParams, "{no:?}");
    }
    let once = r.call(&me, "files.openWith", with(&file, plugin("edit", "code"), "tab", false)).await.unwrap();
    let once: FileInfo = serde_json::from_value(once["file"].clone()).unwrap();
    assert_eq!((once.id, &once.opener, once.preview), (file.id, &plugin("edit", "code"), false));
    assert!(once.generation > file.generation);
    let late = r.call(&me, "files.openWith", with(&file, plugin("pics", "pic"), "tab", true)).await.unwrap_err();
    assert_eq!(why(late), (ErrorCode::Failed, Some("changed".into())));
    r.call(&me, "files.close", at(&once)).await.unwrap();
    let file = r.open(&me, "b.PNG").await.unwrap();
    assert_eq!(file.opener, plugin("pics", "pic"), "it was this once");

    let always = r.call(&me, "files.openWith", with(&file, plugin("edit", "code"), "tab", true)).await.unwrap();
    let always: FileInfo = serde_json::from_value(always["file"].clone()).unwrap();
    assert_eq!(r.call(&me, "files.openers", at(&always)).await.unwrap()["now"], json!(plugin("edit", "code")));
    r.call(&me, "files.close", at(&always)).await.unwrap();
    assert_eq!(r.open(&me, "b.PNG").await.unwrap().opener, plugin("edit", "code"), "from now on");
    // The choice cannot open what is no text: the rule under it does.
    assert_eq!(r.open(&me, "picture.png").await.unwrap().opener, plugin("pics", "pic"));
}

/// A choice is for a kind whose files the chosen opener shows: one of `.d.ts` files alone never becomes the one of `.ts`.
#[tokio::test]
async fn a_choice_from_now_on_is_for_what_its_opener_shows() {
    let r = rig_with_openers();
    let me = r.owner();
    std::fs::write(r.base.join("project/a.d.ts"), "text").unwrap();
    std::fs::write(r.base.join("project/b.ts"), "text").unwrap();
    let edit = plugin("edit", "code");
    let ts = r.open(&me, "b.ts").await.unwrap();
    let always = |f: &FileInfo, with: &FileOpener| json!({"file": f.id.0, "generation": f.generation, "opener": with, "place": "overlay", "always": true});
    r.call(&me, "files.openWith", always(&ts, &edit)).await.unwrap();
    // As one offered only, its install took nothing.
    let none = |tx: &rusqlite::Transaction<'_>| {
        crate::domain::files::change_rules(tx, |rules| rules.install(&PluginId("types".into()), &[], false))
    };
    r.d.plugin_store().write(none).unwrap();
    let dts = r.open(&me, "a.d.ts").await.unwrap();
    assert_eq!(dts.opener, edit);
    let said = r.call(&me, "files.openers", json!({"file": dts.id.0, "generation": dts.generation})).await.unwrap();
    let kinds: Vec<_> = said["openers"].as_array().unwrap().iter().map(|o| (&o["title"], &o["kind"])).collect();
    assert_eq!(kinds, [(&json!("T"), &json!(".d.ts")), (&json!("E"), &json!(".ts"))]);
    r.call(&me, "files.openWith", always(&dts, &plugin("types", "dts"))).await.unwrap();
    let rules = r.d.plugin_store().read(crate::domain::files::load_rules).unwrap().0;
    let chosen = rules.iter().filter(|r| r.by == rules::By::Person).map(|r| (r.kind.as_str(), r.opener.clone()));
    assert_eq!(chosen.collect::<Vec<_>>(), [(".ts", edit), (".d.ts", plugin("types", "dts"))]);
}

#[tokio::test]
async fn a_files_view_is_the_windows_for_one_generation() {
    let r = rig_with_openers();
    let me = r.owner();
    let at = |f: &FileInfo| json!({"file": f.id.0, "generation": f.generation});
    let first = r.open(&me, "a.md").await.unwrap();
    let view = r.call(&me, "files.view", at(&first)).await.unwrap()["placement"].clone();
    assert_eq!(r.call(&me, "files.view", at(&first)).await.unwrap()["placement"], view);
    r.call(&me, "view.attach", json!({"placement": view})).await.unwrap();
    // The next file takes the preview's pane: the view of the one before is gone with it.
    let next = r.open(&me, "b.md").await.unwrap();
    assert_eq!(next.id, first.id);
    let e = r.call(&me, "view.attach", json!({"placement": view})).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Refused);
    assert!(r.s.plugins.views.infos().is_empty(), "swept");
    let e = r.call(&me, "files.view", at(&first)).await.unwrap_err();
    assert_eq!(why(e), (ErrorCode::Failed, Some("changed".into())));
    let view = r.call(&me, "files.view", at(&next)).await.unwrap()["placement"].clone();
    // It is the pane's: closed with it, never by itself.
    let close = json!({"project": r.p.0, "placement": view});
    assert!(r.call(&me, "view.close", close).await.is_err());
    r.call(&me, "files.close", at(&next)).await.unwrap();
    assert!(r.s.plugins.views.infos().is_empty());
    // What core shows itself has none.
    let card = r.open(&me, "a.bin").await.unwrap();
    assert_eq!(r.call(&me, "files.view", at(&card)).await.unwrap_err().code, ErrorCode::Refused);
}

#[tokio::test]
async fn the_largest_view_is_64_mb_and_the_longest_text_16() {
    let r = rig();
    let me = r.owner();
    let sized = |size: u64| std::fs::File::create(r.base.join("project/big")).unwrap().set_len(size).unwrap();
    sized(BYTES_MAX);
    let big = r.open(&me, "big").await.unwrap();
    let at = r.read(&me, &big, Some("bytes")).await.unwrap().bytes.unwrap();
    assert_eq!((u64::from(at.length), at.cut), (BYTES_MAX, false));
    sized(BYTES_MAX + 1);
    let over = r.read(&me, &big, Some("bytes")).await.unwrap_err();
    assert_eq!(why(over), (ErrorCode::Failed, Some("tooBig".into())));
    std::fs::write(r.base.join("project/big"), vec![b'a'; files::TEXT_MAX as usize + 1]).unwrap();
    let text = r.read(&me, &big, Some("text")).await.unwrap().bytes.unwrap();
    assert_eq!((u64::from(text.length), text.cut), (files::TEXT_MAX, true));
}

#[tokio::test]
async fn a_file_outside_the_project_is_refused_where_nobody_is_asked() {
    let r = rig();
    let (me, agent) = (r.owner(), r.agent(2));
    let at = |path: &str| r.base.join(path).display().to_string();
    let (secret, hidden, data) = (at("elsewhere/secret"), at(".ssh/key"), at("data/x"));
    std::fs::create_dir(r.base.join(".ssh")).unwrap();
    std::fs::write(&hidden, "KEY").unwrap();
    for who in [&me, &agent] {
        // Folders nobody is asked about: they hold too much.
        for path in ["/etc/../secret", hidden.as_str(), data.as_str()] {
            let e = r.open(who, path).await.unwrap_err();
            assert!(matches!(e.reason.as_deref(), Some("outside" | "badPath" | "notFound")), "{path}: {e:?}");
        }
        assert_eq!(why(r.open(who, &hidden).await.unwrap_err()), (ErrorCode::Refused, Some("outside".into())));
        assert_eq!(r.open(who, "../elsewhere/secret").await.unwrap_err().code, ErrorCode::BadParams);
        assert_eq!(why(r.open(who, "missing").await.unwrap_err()).1.as_deref(), Some("notFound"));
    }
    assert!(r.d.files_of(&r.p).is_empty());
    // "Open with..." of a path is about the project's files alone.
    for path in [secret.as_str(), "out"] {
        let e = r.call(&me, "files.openers", json!({"project": r.p.0, "path": path})).await.unwrap_err();
        assert_eq!(why(e), (ErrorCode::Refused, Some("outside".into())), "{path}");
    }
}

/// A link swapped in under an open pane leads nowhere: every read goes through the fence again.
#[tokio::test]
async fn a_link_swapped_in_later_is_not_followed_out() {
    let r = rig();
    let me = r.owner();
    let file = r.open(&me, "a.md").await.unwrap();
    let token = r.token(&me, &file).await;
    std::fs::remove_file(r.base.join("project/a.md")).unwrap();
    std::os::unix::fs::symlink("../elsewhere/secret", r.base.join("project/a.md")).unwrap();
    let e = r.read(&me, &file, Some("bytes")).await.unwrap_err();
    assert_eq!(why(e), (ErrorCode::Refused, Some("outside".into())));
    let held = r.s.transfers.take(&token, Place::Here).unwrap();
    assert!(held.0.of.open(&*r.s.transfers.fence).is_none());
}

impl Rig {
    /// Puts a link to `to` where the file at `path` was.
    fn swap(&self, path: &str, to: &str) {
        std::fs::remove_file(self.base.join(path)).unwrap();
        std::os::unix::fs::symlink(self.base.join(to), self.base.join(path)).unwrap();
    }
    fn started(&self) -> usize {
        self.s.model.terminal_records().len()
    }
}

/// Nor does a command get where it leads, or the system's app, or Reveal: into a folder nobody was asked about, or into
/// one that may be shown.
#[tokio::test]
async fn a_link_swapped_in_later_starts_nothing_outside() {
    let command = json!({"kind": "command", "argv": ["vim", "{file}"]});
    for (path, to) in [
        ("project/a.md", "elsewhere/secret"),
        ("project/a.md", "allowed/x.md"),
        ("allowed/x.md", "elsewhere/secret"),
        ("allowed/x.md", "project/b.md"),
    ] {
        let r = rig();
        let (me, app) = (r.owner().by_ticket(), Conn::new(&r.s, Identity::LocalShell, 9));
        std::fs::create_dir(r.base.join("allowed")).unwrap();
        std::fs::write(r.base.join("allowed/x.md"), "x").unwrap();
        crate::ports::Folders::allow_folder(&*r.d, &r.p, &r.base.join("allowed"), false).unwrap();
        let file = r.kept(&me, r.base.join(path).to_str().unwrap()).await;
        assert_eq!(file.asks, None);
        r.swap(path, to);
        for opener in [command.clone(), json!({"kind": "system"})] {
            let with = json!({"file": file.id.0, "generation": file.generation, "opener": opener, "place": "tab", "always": true});
            let e = r.call(&me, "files.openWith", with).await.unwrap_err();
            assert_eq!(e.reason.as_deref(), Some("notFound"), "{path} to {to}");
        }
        assert_eq!(r.started(), 0, "{path} to {to}");
        assert!(r.d.rules().unwrap().0.iter().all(|rule| rule.by != By::Person), "and is nobody's choice");
        for folder in [false, true] {
            let at = json!({"project": r.p.0, "path": file.path, "folder": folder});
            r.call(&app, "files.locate", at).await.expect_err("neither the system's app nor Reveal");
        }
        // The pane is left as it was, and says itself why it shows nothing.
        assert_eq!(why(r.read(&me, &file, None).await.unwrap_err()).1.as_deref(), Some("outside"));
    }
}

/// The one command is for every project, so it is asked at the start: a program that lies in this one runs for none of its
/// files, however it was chosen, and what is refused is nobody's choice.
#[tokio::test]
async fn a_program_inside_the_project_opens_none_of_its_files() {
    let r = rig();
    let me = r.owner();
    let command = |at: &str| json!({"kind": "command", "argv": [r.base.join(at), "{file}"]});
    std::fs::write(r.base.join("project/viewer"), "").unwrap();
    std::fs::write(r.base.join("elsewhere/viewer"), "").unwrap();
    let with =
        |at: &str| json!({"project": r.p.0, "path": "a.md", "opener": command(at), "place": "tab", "always": true});
    let e = r.call(&me, "files.openWith", with("project/viewer")).await.unwrap_err();
    assert!(e.message.contains("inside this project"), "{e:?}");
    assert!(r.d.rules().unwrap().0.iter().all(|rule| rule.by != By::Person));
    let choice = json!({"kind": ".md", "choice": {"opener": command("project/viewer"), "place": "tab"}});
    r.call(&me, "files.setType", choice).await.unwrap();
    let open = json!({"project": r.p.0, "path": "a.md"});
    assert!(r.call(&me, "files.open", open).await.unwrap_err().message.contains("inside this project"));
    // Nor by its name, when the person's PATH leads there.
    std::fs::create_dir(r.base.join("project/bin")).unwrap();
    std::fs::write(r.base.join("project/bin/viewer"), "").unwrap();
    std::fs::set_permissions(r.base.join("project/bin/viewer"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let named = json!({"kind": "command", "argv": ["viewer", "{file}"]});
    let with_name = json!({"project": r.p.0, "path": "a.md", "opener": named, "place": "tab"});
    let e = r.call(&me, "files.openWith", with_name).await.unwrap_err();
    assert!(e.message.contains("inside this project"), "{e:?}");
    assert_eq!(r.started(), 0);
    r.call(&me, "files.openWith", with("elsewhere/viewer")).await.unwrap();
    assert_eq!(r.started(), 1);
}

/// The person said yes to the folder the question named. The file there was swapped for a link meanwhile: their own
/// command for its kind does not get where that leads.
#[tokio::test]
async fn a_link_swapped_in_between_the_question_and_the_yes_starts_nothing() {
    let r = rig();
    let me = r.owner();
    let command = json!({"kind": "command", "argv": ["vim", "{file}"]});
    r.call(&me, "files.setType", json!({"kind": ".md", "choice": {"opener": command, "place": "tab"}})).await.unwrap();
    std::fs::create_dir(r.base.join("asked")).unwrap();
    for name in ["x.md", "y.md"] {
        std::fs::write(r.base.join("asked").join(name), "x").unwrap();
    }
    let mut files = Vec::new();
    for name in ["x.md", "y.md"] {
        let file = r.kept(&me, r.base.join("asked").join(name).to_str().unwrap()).await;
        assert!(file.asks.is_some() && r.started() == 0, "a command waits for the yes too");
        files.push(file);
    }
    r.swap("asked/x.md", "elsewhere/secret");
    let folder = r.base.join("asked");
    r.call(&me, "folders.allow", json!({"project": r.p.0, "folder": folder, "change": false})).await.unwrap();
    for (file, starts) in files.iter().zip([false, true]) {
        let file = r.d.file(file.id).unwrap();
        assert_eq!(file.asks, None);
        // As the window goes on after the yes.
        let at = json!({"file": file.id.0, "generation": file.generation});
        assert_eq!(r.call(&me, "files.openers", at.clone()).await.unwrap()["now"], command);
        let mut with = at;
        with["opener"] = command.clone();
        with["place"] = json!("tab");
        let got = r.call(&me, "files.openWith", with).await;
        assert_eq!((got.is_ok(), r.started()), (starts, usize::from(starts)), "{}: {got:?}", file.path);
    }
}

#[tokio::test]
async fn an_agent_opens_and_does_nothing_else() {
    let r = rig();
    let (agent, me) = (r.agent(2), r.owner());
    let params = json!({"project": r.p.0, "path": "a.md", "line": 3});
    let got = r.call(&agent, "files.open", params.clone()).await.unwrap();
    let file: FileInfo = serde_json::from_value(got["file"].clone()).unwrap();
    assert_eq!((file.line, file.preview, file.opened_by.is_some()), (Some(3), false, true));
    for (key, value) in [("place", json!("overlay")), ("keep", json!(true))] {
        let mut more = params.clone();
        more[key] = value;
        assert_eq!(r.call(&agent, "files.open", more).await.unwrap_err().code, ErrorCode::BadParams, "{key}");
    }
    // Its own file included.
    let card = json!({"kind": "card"});
    let id = json!({"file": file.id.0, "generation": file.generation, "place": "tab", "opener": card});
    let save = json!({"file": file.id.0, "generation": file.generation, "revision": "x"});
    assert_eq!(r.call(&agent, "files.save", save).await.unwrap_err().code, ErrorCode::Refused);
    for method in
        ["files.read", "files.view", "files.openers", "files.openWith", "files.keep", "files.place", "files.close"]
    {
        let e = r.call(&agent, method, id.clone()).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::Refused, "{method}");
    }
    assert!(r.read(&me, &file, Some("text")).await.is_ok(), "the owner reads it");
    // Asking too often is slowed down.
    let mut limited = 0;
    for _ in 0..12 {
        limited += u32::from(r.open(&agent, "a.md").await.is_err_and(|e| e.code == ErrorCode::Limited));
    }
    assert!(limited > 0);
}

#[tokio::test]
async fn a_pane_is_kept_placed_and_closed() {
    let r = rig();
    let me = r.owner();
    let first = r.open(&me, "a.md").await.unwrap();
    let next = r.open(&me, "b.md").await.unwrap();
    assert_eq!(next.id, first.id, "the preview shows the next file");
    assert_ne!(next.generation, first.generation);
    // What was meant for the file before does nothing to this one.
    let changed = (ErrorCode::Failed, Some("changed".to_string()));
    assert_eq!(why(r.read(&me, &first, Some("text")).await.unwrap_err()), changed);
    let keep = |f: &FileInfo| json!({"file": f.id.0, "generation": f.generation});
    assert_eq!(why(r.call(&me, "files.keep", keep(&first)).await.unwrap_err()), changed);
    let place = |f: &FileInfo| json!({"file": f.id.0, "generation": f.generation, "place": "overlay"});
    assert_eq!(why(r.call(&me, "files.place", place(&first)).await.unwrap_err()), changed);
    assert_eq!(why(r.call(&me, "files.close", keep(&first)).await.unwrap_err()), changed);
    assert_eq!(r.d.file(next.id).as_ref(), Some(&next));
    let kept = r.call(&me, "files.keep", keep(&next)).await.unwrap();
    assert!(!serde_json::from_value::<FileInfo>(kept["file"].clone()).unwrap().preview);
    let other = r.open(&me, "a.md").await.unwrap();
    assert_ne!(other.id, next.id);

    r.call(&me, "files.place", place(&other)).await.unwrap();
    let (_, layout) = crate::ports::Layouts::layout(&*r.d, &r.p).unwrap();
    assert_eq!(layout.overlays.len(), 1);
    assert!(!r.d.file(other.id).unwrap().preview, "moved is kept");
    // Opened again since the person closed it: it stays.
    let named = |f: &FileInfo| json!({"file": f.id.0, "generation": f.generation, "opens": f.opens});
    let again = r.open(&me, "a.md").await.unwrap();
    assert_eq!((again.id, again.opens), (other.id, other.opens + 1));
    assert_eq!(why(r.call(&me, "files.close", named(&other)).await.unwrap_err()), changed);
    assert!(r.d.file(other.id).is_some());
    r.call(&me, "files.close", named(&again)).await.unwrap();
    assert!(r.d.file(other.id).is_none() && r.base.join("project/a.md").exists());
    let gone = r.call(&me, "files.close", keep(&other)).await.unwrap_err();
    assert_eq!(gone.code, ErrorCode::Refused);
}

#[tokio::test]
async fn a_token_dies_with_its_pane_and_its_connection() {
    let r = rig();
    let me = r.owner();
    let take = |token: &str| r.s.transfers.take(token, Place::Here).is_some();
    let file = r.open(&me, "a.md").await.unwrap();
    let before = r.token(&me, &file).await;
    let file = r.open(&me, "b.md").await.unwrap();
    assert!(!take(&before), "the pane shows another file");
    let closed = r.token(&me, &file).await;
    r.call(&me, "files.close", json!({"file": file.id.0, "generation": file.generation})).await.unwrap();
    assert!(!take(&closed));
    let file = r.open(&me, "a.md").await.unwrap();
    let ended = r.token(&me, &file).await;
    crate::server::Connections::disconnected(&*r.s, me.id());
    assert!(!take(&ended));
}

#[tokio::test]
async fn a_connection_asks_for_so_many_tokens() {
    let r = rig();
    let me = r.owner();
    let file = r.open(&me, "a.md").await.unwrap();
    for _ in 0..PER_CONNECTION {
        r.token(&me, &file).await;
    }
    let e = r.read(&me, &file, Some("bytes")).await.unwrap_err();
    assert_eq!((e.code, e.retry_ms.is_some()), (ErrorCode::Limited, true));
    assert!(r.read(&me, &file, None).await.is_ok(), "what the file is costs none");
}

impl Rig {
    pub async fn save(&self, c: &Conn, file: &FileInfo, revision: Option<&str>) -> Result<FilesSaveResult, WireError> {
        let mut params = json!({"file": file.id.0, "generation": file.generation});
        if let Some(revision) = revision {
            params["revision"] = json!(revision);
        }
        Ok(serde_json::from_value(self.call(c, "files.save", params).await?).unwrap())
    }
    /// What `PUT /u/<token>` does with a text; `None`: the token is good for nothing.
    fn put(&self, token: &str, text: &str) -> Option<Result<FileSaved, WireError>> {
        let held = self.s.transfers.take_write(token, Place::Here)?;
        self.s.transfers.write(&held, text)
    }
    fn on_disk(&self, path: &str) -> String {
        std::fs::read_to_string(self.base.join("project").join(path)).unwrap()
    }
}

#[tokio::test]
async fn a_window_saves_the_version_it_read() {
    let r = rig_with_openers();
    let me = r.owner();
    let file = r.open(&me, "a.md").await.unwrap();
    assert!(file.preview);
    let read = r.read(&me, &file, Some("text")).await.unwrap();
    let begun = r.save(&me, &file, Some(&read.revision)).await.unwrap();
    assert_eq!(u64::from(begun.max), files::EDIT_MAX);
    assert!(!r.d.file(file.id).unwrap().preview, "what is edited stays open");
    assert_eq!(r.on_disk("a.md"), "# a\r\n", "nothing yet");
    let saved = r.put(&begun.token, "# b\n").unwrap().unwrap();
    assert_eq!((r.on_disk("a.md").as_str(), saved.size), ("# b\r\n", 5));
    assert!(r.put(&begun.token, "# c\n").is_none(), "once");
    assert_eq!(r.read(&me, &file, None).await.unwrap().revision, saved.revision);
    // The next save goes on from its answer, and one more on the first version is told so before a byte is sent.
    let stale = (ErrorCode::Failed, Some("stale".to_string()));
    assert_eq!(why(r.save(&me, &file, Some(&read.revision)).await.unwrap_err()), stale);
    let next = r.save(&me, &file, Some(&saved.revision)).await.unwrap();
    assert_ne!(next.save, begun.save);
    // Somebody writes while the text is on its way.
    std::fs::write(r.base.join("project/a.md"), "# x\r\n").unwrap();
    assert_eq!(why(r.put(&next.token, "# c\n").unwrap().unwrap_err()), stale);
    assert_eq!(r.on_disk("a.md"), "# x\r\n");
    // Gone: only a save that says so makes it again.
    let now = r.read(&me, &file, None).await.unwrap().revision;
    assert_eq!(why(r.save(&me, &file, None).await.unwrap_err()), stale);
    // A mode no umask gives.
    let private = std::os::unix::fs::PermissionsExt::from_mode(0o640);
    std::fs::set_permissions(r.base.join("project/a.md"), private).unwrap();
    r.read(&me, &file, None).await.unwrap();
    std::fs::remove_file(r.base.join("project/a.md")).unwrap();
    assert_eq!(why(r.save(&me, &file, Some(&now)).await.unwrap_err()), stale);
    let again = r.save(&me, &file, None).await.unwrap();
    r.put(&again.token, "# d\n").unwrap().unwrap();
    assert_eq!(r.on_disk("a.md"), "# d\n");
    let again = std::fs::metadata(r.base.join("project/a.md")).unwrap().permissions();
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&again) & 0o777, 0o640, "as private as it was");
}

/// What opens a file saves it only when its manifest says `write`, and one that is not agentloft's own never saves what can
/// make something run.
#[tokio::test]
async fn a_file_is_saved_by_an_opener_that_writes() {
    let r = rig_with_openers();
    let me = r.owner();
    let project = r.base.join("project");
    std::fs::create_dir(project.join(".vscode")).unwrap();
    for name in [".vscode/tasks.json", ".vscode/tasks.raw", "a.raw"] {
        std::fs::write(project.join(name), "old").unwrap();
    }
    for (path, answer) in [
        ("b.md", None),
        ("a.raw", None),
        ("picture.png", Some("viewOnly")),
        ("a.bin", Some("viewOnly")),
        (".vscode/tasks.json", Some("runs")),
        (".vscode/tasks.raw", None),
    ] {
        let file = r.open(&me, path).await.unwrap();
        let read = r.read(&me, &file, None).await.unwrap();
        assert_eq!(read.read_only == Some(FileReadOnly::Runs), answer == Some("runs"), "{path}");
        let got = r.save(&me, &file, Some(&read.revision)).await;
        let got = got.err().map(|e| (e.code, e.reason.unwrap()));
        assert_eq!(got, answer.map(|word| (ErrorCode::Refused, word.to_string())), "{path}");
    }
}

#[tokio::test]
async fn a_token_for_a_save_dies_with_its_pane_and_its_connection() {
    let r = rig_with_openers();
    let me = r.owner();
    let begin = async |file: &FileInfo| {
        let read = r.read(&me, file, None).await.unwrap();
        r.save(&me, file, Some(&read.revision)).await.unwrap().token
    };
    let file = r.open(&me, "a.md").await.unwrap();
    let before = begin(&file).await;
    // One token is no other: this one neither reads nor saves from another place.
    assert!(r.s.transfers.take(&before, Place::Here).is_none());
    let bytes = r.token(&me, &file).await;
    assert!(r.put(&bytes, "x").is_none());
    // Taken in time, and then the pane is closed while the text is on its way.
    let held = r.s.transfers.take_write(&before, Place::Here).unwrap();
    let after = begin(&file).await;
    r.call(&me, "files.close", json!({"file": file.id.0, "generation": file.generation})).await.unwrap();
    assert!(r.s.transfers.write(&held, "x").is_none());
    assert!(r.put(&after, "x").is_none());
    let file = r.open(&me, "a.md").await.unwrap();
    let ended = begin(&file).await;
    crate::server::Connections::disconnected(&*r.s, me.id());
    assert!(r.put(&ended, "x").is_none());
    assert_eq!(r.on_disk("a.md"), "# a\r\n");
}

/// A file is followed once a window has read it, until its pane is closed.
#[tokio::test]
async fn only_a_file_that_was_read_is_followed() {
    let r = rig();
    let me = r.owner();
    let file = r.open(&me, "a.md").await.unwrap();
    let watching = &r.s.transfers.watching;
    assert_eq!((watching.followed(), watching.folders()), (0, 0));
    r.read(&me, &file, None).await.unwrap();
    assert_eq!(watching.followed(), 1);
    std::fs::remove_file(r.base.join("project/a.md")).unwrap();
    let next = r.open(&me, "b.md").await.unwrap();
    assert_eq!(watching.followed(), 0, "the preview shows another");
    std::fs::remove_file(r.base.join("project/b.md")).unwrap();
    r.read(&me, &next, None).await.unwrap_err();
    assert_eq!(watching.followed(), 1, "it may come back");
    r.call(&me, "files.close", json!({"file": next.id.0, "generation": next.generation})).await.unwrap();
    assert_eq!(watching.followed(), 0);
}

/// Two plugins that open files at a click, with these rights and this reach into the project's folder: `edit`, which has
/// an opener of its own for any text, and `look`, whose view only reads.
pub fn rig_with_clickers(rights: &[ProtocolRight], reach: Option<bool>) -> Rig {
    use crate::plugins::host_fake::ManyRecords;
    use crate::plugins::ports::PluginRecords as _;
    use crate::ports::Model as _;
    rig_with(|d, p, ports| {
        let registry = Arc::new(ManyRecords::new("/none".into()));
        let path = d.project(p).unwrap().folder;
        *registry.roots.lock().unwrap() = reach.map(|write| Granted { path, write, also: vec![] });
        for (id, write) in [("edit", true), ("look", false)] {
            let rights = crate::access::Rights { protocol: rights.iter().copied().collect(), ..Default::default() };
            let mut r = crate::plugins::record::test_record(id, PluginScope::App, &[&p.0], rights);
            let mut m = serde_json::to_value(&*r.manifest).unwrap();
            m["contributes"] = json!({
                "views": [{"id": "v", "page": "v/index.html", "hosts": ["file"], "title": "V"}],
                "openers": [{"id": "any", "title": "A", "view": "v", "files": ["*"], "write": write}],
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
    })
}

impl Rig {
    /// Opens `path` for a click in `by`'s page, and closes the pane again.
    async fn clicked(&self, me: &Conn, by: &str, path: &str) -> Result<Value, WireError> {
        let opened = self.call(me, "files.open", json!({"project": self.p.0, "path": path, "by": by})).await?;
        if opened["kind"] == "file" {
            let file = &opened["file"];
            let close = json!({"file": file["id"], "generation": file["generation"]});
            self.call(me, "files.close", close).await.unwrap();
            return Ok(file["opener"].clone());
        }
        Ok(opened)
    }
}

/// One click gives a plugin's own page a file only as far as the plugin's file right goes: with more, a plugin that may
/// not read the project would read any file the person clicks, and more than that one.
#[tokio::test]
async fn a_click_in_a_plugin_never_gives_its_own_view_more_than_its_right() {
    let own = |id: &str| json!({"kind": "plugin", "plugin": id, "opener": "any"});
    for (reach, edit_by, look_by) in
        [(None, "look", "edit"), (Some(false), "look", "edit"), (Some(true), "edit", "edit")]
    {
        let r = rig_with_clickers(&[ProtocolRight::FilesOpen], reach);
        let me = r.owner();
        assert_eq!(r.clicked(&me, "edit", "a.txt").await.unwrap(), own(edit_by), "{reach:?}");
        assert_eq!(r.clicked(&me, "look", "a.txt").await.unwrap(), own(look_by), "{reach:?}");
        // The person's choice stands, but not for that plugin's own click.
        let choice = json!({"opener": own("edit"), "place": "tab"});
        r.call(&me, "files.setType", json!({"kind": ".txt", "choice": choice})).await.unwrap();
        assert_eq!(r.clicked(&me, "edit", "a.txt").await.unwrap(), own(edit_by), "{reach:?}");
        assert_eq!(r.open(&me, "a.txt").await.unwrap().opener, plugin("edit", "any"));
    }
}

/// A plugin that may not open terminals could write a file whose click runs it: nothing starts, the next opener takes it.
#[tokio::test]
async fn a_click_in_a_plugin_starts_no_command_without_terminals_open() {
    let command = json!({"opener": {"kind": "command", "argv": ["sh", "{file}"]}, "place": "tab"});
    let system = json!({"opener": {"kind": "system"}, "place": "tab"});
    let r = rig_with_clickers(&[ProtocolRight::FilesOpen], None);
    let me = r.owner().by_ticket();
    r.call(&me, "files.setType", json!({"kind": ".txt", "choice": command})).await.unwrap();
    r.call(&me, "files.setType", json!({"kind": ".bin", "choice": system})).await.unwrap();
    assert_eq!(r.clicked(&me, "edit", "a.txt").await.unwrap()["plugin"], "look");
    assert_eq!(r.clicked(&me, "edit", "a.bin").await.unwrap()["kind"], "card");
    // What the person runs already is only shown.
    let mine = r.call(&me, "files.open", json!({"project": r.p.0, "path": "a.txt"})).await.unwrap();
    assert_eq!(mine["kind"], "terminal");
    assert_eq!(r.clicked(&me, "edit", "a.txt").await.unwrap()["terminal"], mine["terminal"]);

    let r = rig_with_clickers(&[ProtocolRight::FilesOpen, ProtocolRight::TerminalsOpen], None);
    let me = r.owner().by_ticket();
    r.call(&me, "files.setType", json!({"kind": ".txt", "choice": command})).await.unwrap();
    r.call(&me, "files.setType", json!({"kind": ".bin", "choice": system})).await.unwrap();
    assert_eq!(r.clicked(&me, "edit", "a.txt").await.unwrap()["kind"], "terminal");
    assert_eq!(r.clicked(&me, "edit", "a.bin").await.unwrap()["kind"], "system");
}

#[tokio::test]
async fn only_a_plugin_that_may_open_files_is_named() {
    let r = rig_with_clickers(&[], Some(true));
    let me = r.owner();
    for by in ["edit", "none"] {
        assert_eq!(r.clicked(&me, by, "a.txt").await.unwrap_err().code, ErrorCode::Refused, "{by}");
    }
    let agent = r.agent(2);
    assert_eq!(r.clicked(&agent, "edit", "a.txt").await.unwrap_err().code, ErrorCode::BadParams);
}

impl Rig {
    fn rename(&self, from: &str, to: &str) -> Result<(), Refusal> {
        use crate::plugins::fence::{RelPath, Root};
        let root = Root::open(&self.base.join("project"), true, vec![]).unwrap();
        let (from, to) = (RelPath::parse(from).unwrap(), RelPath::parse(to).unwrap());
        crate::files::moved::rename(&self.s, &root, &from, &to)
    }

    fn now(&self, file: &FileInfo) -> FileInfo {
        self.d.file(file.id).unwrap()
    }
}

/// The pane keeps its id and its generation, so what is typed there stays; only the tokens under the old name die.
#[tokio::test]
async fn an_open_file_follows_a_rename_and_a_move() {
    let r = rig();
    let me = r.owner();
    std::fs::create_dir_all(r.base.join("project/src/deep")).unwrap();
    std::fs::write(r.base.join("project/src/deep/x.md"), "x").unwrap();
    let (a, x) = (r.kept(&me, "a.md").await, r.kept(&me, "src/deep/x.md").await);
    r.read(&me, &a, None).await.unwrap();
    let held = r.token(&me, &a).await;
    r.rename("a.md", "b2.md").unwrap();
    assert_eq!(r.now(&a), FileInfo { path: "b2.md".into(), ..a.clone() });
    assert!(r.s.transfers.take(&held, Place::Here).is_none());
    assert_eq!(r.s.transfers.watching.followed(), 1);
    assert_eq!(r.read(&me, &a, None).await.unwrap().size, 5.0);
    std::fs::create_dir(r.base.join("project/lib")).unwrap();
    r.rename("src", "lib/src").unwrap();
    assert_eq!(r.now(&x).path, "lib/src/deep/x.md");
    r.rename("lib/src/deep/x.md", "x.md").unwrap();
    assert_eq!((r.now(&x).path.as_str(), r.now(&x).generation), ("x.md", x.generation));
    // Only what is beneath: a name that starts alike stays.
    std::fs::create_dir(r.base.join("project/x")).unwrap();
    r.rename("x", "y").unwrap();
    assert_eq!(r.now(&x).path, "x.md");
    // It is opened by its new name in the same pane.
    assert_eq!(r.open(&me, "x.md").await.unwrap().id, x.id);
}

/// A tab with a file that is gone may have the only copy of its text: nothing is put under its name.
#[tokio::test]
async fn a_rename_onto_the_name_of_an_open_file_is_refused() {
    let r = rig();
    let me = r.owner();
    let (a, b) = (r.kept(&me, "a.md").await, r.kept(&me, "b.md").await);
    std::fs::remove_file(r.base.join("project/b.md")).unwrap();
    assert_eq!(r.rename("a.md", "b.md"), Err(Refusal::TabOpen));
    assert!(r.base.join("project/a.md").exists());
    r.call(&me, "files.close", json!({"file": b.id.0, "generation": b.generation})).await.unwrap();
    r.rename("a.md", "b.md").unwrap();
    assert_eq!(r.now(&a).path, "b.md");
}

/// Also when what is renamed is not open: the tab would show it from then on, with the text of the one that is gone.
#[tokio::test]
async fn a_file_that_is_not_open_takes_no_open_file_s_name() {
    let r = rig();
    let me = r.owner();
    let project = r.base.join("project");
    for dir in ["old", "new"] {
        std::fs::create_dir(project.join(dir)).unwrap();
    }
    std::fs::write(project.join("old/x.md"), "x").unwrap();
    let (b, x) = (r.kept(&me, "b.md").await, r.kept(&me, "old/x.md").await);
    let one = project.join("B.md").exists();
    std::fs::remove_file(project.join("b.md")).unwrap();
    std::fs::remove_dir_all(project.join("old")).unwrap();
    assert_eq!(r.rename("a.md", "b.md"), Err(Refusal::TabOpen));
    if one {
        assert_eq!(r.rename("a.md", "B.md"), Err(Refusal::TabOpen));
    }
    assert!(project.join("a.md").exists());
    // A folder brings a file of that name, or it does not.
    std::fs::write(project.join("new/x.md"), "another").unwrap();
    assert_eq!(r.rename("new", "old"), Err(Refusal::TabOpen));
    std::fs::rename(project.join("new/x.md"), project.join("new/y.md")).unwrap();
    r.rename("new", "old").unwrap();
    assert_eq!((r.now(&b).path.as_str(), r.now(&x).path.as_str()), ("b.md", "old/x.md"));
    // A name nobody shows is free, and so is this one once its tab is closed.
    r.rename("a.md", "c.md").unwrap();
    r.call(&me, "files.close", json!({"file": b.id.0, "generation": b.generation})).await.unwrap();
    r.rename("c.md", "b.md").unwrap();
}

/// The same file under another case, where the disk takes both for one; where it does not, they are two files.
#[tokio::test]
async fn a_rename_onto_an_open_file_in_another_case_is_refused() {
    let r = rig();
    let me = r.owner();
    let (a, _) = (r.kept(&me, "a.md").await, r.kept(&me, "b.md").await);
    let one = r.base.join("project/B.md").exists();
    std::fs::remove_file(r.base.join("project/b.md")).unwrap();
    assert_eq!(r.rename("a.md", "B.md"), if one { Err(Refusal::TabOpen) } else { Ok(()) });
    assert_eq!(r.now(&a).path, if one { "a.md" } else { "B.md" });
    // Its own name in another case is no other file's.
    let mine = r.now(&a).path;
    r.rename(&mine, "A.md").unwrap();
    assert_eq!(r.now(&a).path, "A.md");
}

/// A folder is shown where it is; everything else asks for a file.
#[tokio::test]
async fn a_folder_is_located_only_to_be_shown() {
    let r = rig();
    let me = Conn::new(&r.s, Identity::LocalShell, 1);
    std::fs::create_dir(r.base.join("project/sub")).unwrap();
    std::os::unix::fs::symlink("../elsewhere", r.base.join("project/away")).unwrap();
    let locate = |path: &'static str, folder: bool| {
        let params = json!({"project": r.p.0, "path": path, "folder": folder});
        let (r, me) = (&r, &me);
        async move { r.call(me, "files.locate", params).await }
    };
    assert_eq!(locate("sub", true).await.unwrap()["path"], json!(r.base.join("project/sub")));
    assert_eq!(locate("a.md", true).await.unwrap()["path"], json!(r.base.join("project/a.md")));
    locate("sub", false).await.unwrap_err();
    for out in ["away", "out", ".", "none"] {
        locate(out, true).await.unwrap_err();
    }
}

#[path = "files_beside_tests.rs"]
mod beside;
