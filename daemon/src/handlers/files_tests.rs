use std::path::PathBuf;

use serde_json::{Value, json};

use super::*;
use crate::auth::front_door::Place;
use crate::domain::SqlDomains;
use crate::ports::{FilePanes as _, Projects as _};
use crate::router::Answer;
use crate::transfers::tokens::PER_CONNECTION;
use crate::viewers::testing::Conn;

struct Rig {
    _tmp: tempfile::TempDir,
    base: PathBuf,
    d: Arc<SqlDomains>,
    s: Arc<State>,
    r: Router<State>,
    p: ProjectId,
}

fn rig() -> Rig {
    rig_with(|_, _, _| {})
}

/// Plugins on in the project: `edit` for any text and for .md, `pics` for .png in an overlay, `down`, whose backend
/// failed, for .txt, and `off`, for .csv, which is on nowhere.
fn rig_with_openers() -> Rig {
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
            ("off", false, json!([{"id": "csv", "title": "O", "view": "v", "files": [".csv"]}])),
        ] {
            let on: &[&str] = if on { &[&project] } else { &[] };
            let mut r = crate::plugins::record::test_record(id, PluginScope::App, on, Default::default());
            let mut m = serde_json::to_value(&*r.manifest).unwrap();
            m["contributes"] = json!({
                "views": [{"id": "v", "page": "v/index.html", "hosts": ["file"], "title": "V"}], "openers": openers,
            });
            r.manifest = Arc::new(serde_json::from_value(m).unwrap());
            d.set_plugin(Arc::new(r.clone()));
            registry.add(r);
        }
        assert_eq!(registry.on_in(&ProjectId(project)).len(), 3);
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
    let s = Arc::new(crate::domain::tests::state_with(&d, |ports| {
        ports.plugins.fence = crate::plugins::fence::port(base.join("data"));
        change(&d, &p, ports);
    }));
    Rig { _tmp: tmp, base, d, s, r: crate::router(), p }
}

impl Rig {
    async fn call(&self, c: &Conn, method: &str, params: Value) -> Result<Value, WireError> {
        match self.r.handle(&self.s, &c.caller, method, params, Default::default()).answer {
            Answer::Now(answer) => answer,
            Answer::Later { future, .. } => future.await.0,
        }
    }
    async fn open(&self, c: &Conn, path: &str) -> Result<FileInfo, WireError> {
        let got = self.call(c, "files.open", json!({"project": self.p.0, "path": path})).await?;
        Ok(serde_json::from_value(got["file"].clone()).unwrap())
    }
    async fn read(&self, c: &Conn, file: &FileInfo, form: Option<&str>) -> Result<FilesReadResult, WireError> {
        let mut params = json!({"file": file.id.0, "generation": file.generation});
        if let Some(form) = form {
            params["form"] = json!(form);
        }
        Ok(serde_json::from_value(self.call(c, "files.read", params).await?).unwrap())
    }
    async fn token(&self, c: &Conn, file: &FileInfo) -> String {
        self.read(c, file, Some("bytes")).await.unwrap().bytes.unwrap().token
    }
    fn owner(&self) -> Conn {
        Conn::new(&self.s, crate::state::owner(), 1)
    }
    /// An agent in a terminal of the project.
    fn agent(&self, connection: u32) -> Conn {
        use crate::ports::CreateTab as _;
        let shell = crate::ports::Launch::Shell;
        let t = self.d.create_tab(&self.p, shell, None, &Identity::LocalShell).unwrap().id;
        Conn::new(&self.s, Identity::Agent { terminal: t }, connection)
    }
}

fn why(e: WireError) -> (ErrorCode, Option<String>) {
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
    assert!(held.of.open(&*r.s.transfers.fence).is_some());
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
async fn a_file_outside_the_project_is_refused() {
    let r = rig();
    let (me, agent) = (r.owner(), r.agent(2));
    let secret = r.base.join("elsewhere/secret").display().to_string();
    for who in [&me, &agent] {
        for path in [secret.as_str(), "out", "/etc/hosts"] {
            let e = r.open(who, path).await.unwrap_err();
            assert_eq!(why(e), (ErrorCode::Refused, Some("outside".into())), "{path}");
        }
        assert_eq!(r.open(who, "../elsewhere/secret").await.unwrap_err().code, ErrorCode::BadParams);
        assert_eq!(why(r.open(who, "missing").await.unwrap_err()).1.as_deref(), Some("notFound"));
    }
    assert!(r.d.files_of(&r.p).is_empty());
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
    assert!(held.of.open(&*r.s.transfers.fence).is_none());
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
    let id = json!({"file": file.id.0, "generation": file.generation, "place": "tab"});
    for method in ["files.read", "files.view", "files.keep", "files.place", "files.close"] {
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
    r.call(&me, "files.close", keep(&other)).await.unwrap();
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
