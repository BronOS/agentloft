//! What lies near an open file (ADR 0079), against a real daemon: `files.beside` says which files are there,
//! `files.picture` gives a token for a picture, `files.follow` opens a link, `files.make` makes the file for one that
//! leads nowhere, and `files.addPicture` takes a picture into `images/`. A plugin's page makes these calls through its
//! window, so what it may not have and what is not there are one answer, and nobody but a window of the person's has
//! any.

use serde_json::{Value, json};

mod common;
mod plugins;
use common::*;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n and the rest";
/// The one answer for a picture that a page does not get.
const NOTHING: &str = r#"{"code":"failed","message":"there is no such file","reason":"notFound"}"#;

type Window = Ws<tokio::net::TcpStream>;

/// `project/docs/a.md` is open, with files near it; `ok` is a folder outside, and `no` another, with a secret.
struct World {
    folder: Folder,
    d: Daemon,
    owner: Window,
    project: String,
    file: Value,
}

async fn world(tag: &str) -> World {
    let folder = Folder::new(tag);
    let at = |path: &str| folder.0.join(path);
    for dir in ["project/docs/images", "project/.git", "ok", "no"] {
        std::fs::create_dir_all(at(dir)).unwrap();
    }
    for (path, bytes) in [
        ("project/docs/a.md", &b"# a"[..]),
        ("project/docs/b.md", b"b"),
        ("project/docs/images/Bild ü 1.png", PNG),
        ("project/top.svg", b"<svg></svg>"),
        ("project/.env", b"KEY=1"),
        ("ok/x.md", b"x"),
        ("ok/x.png", PNG),
        ("no/secret.md", b"SECRET"),
        ("no/secret.png", PNG),
    ] {
        std::fs::write(at(path), bytes).unwrap();
    }
    for (link, to) in [("x.png", "../.env"), ("out.png", "../../no/secret.png"), ("ok.png", "../../ok/x.png")] {
        std::os::unix::fs::symlink(to, at("project/docs").join(link)).unwrap();
    }
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let added = owner.call("project.add", json!({"folder": at("project")})).await;
    let project = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    let file = open(&mut owner, &project, "docs/a.md").await;
    World { folder, d, owner, project, file }
}

async fn open(owner: &mut Window, project: &str, path: &str) -> Value {
    let opened = owner.call("files.open", json!({"project": project, "path": path, "keep": true})).await;
    assert!(opened.get("result").is_some(), "{opened}");
    opened["result"]["file"].clone()
}

fn pane(file: &Value, with: Value) -> Value {
    let mut all = json!({"file": file["id"], "generation": file["generation"]});
    all.as_object_mut().unwrap().extend(with.as_object().unwrap().clone());
    all
}

/// A plugin with an opener that writes .md files, and one for every text.
fn docs_plugin(dir: &std::path::Path) {
    plugins::editor_plugin(dir);
    let manifest = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
    let mut manifest: Value = serde_json::from_str(&manifest).unwrap();
    manifest["id"] = json!("dev.test.docs");
    let of = |id: &str, files: Value| json!({"id": id, "title": id, "view": "text", "files": files, "write": true});
    manifest["contributes"]["openers"] = json!([of("docs", json!([".md"])), of("any", json!(["*"]))]);
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
}

fn images(folder: &Folder) -> Vec<String> {
    let all = std::fs::read_dir(folder.0.join("project/docs/images")).unwrap();
    let mut all: Vec<_> = all.map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    all.sort();
    all
}

impl World {
    /// The open file is one that a plugin's page shows and writes, and that plugin has no right at all.
    async fn with_docs(mut self) -> World {
        let dir = self.folder.0.join("docs-plugin");
        docs_plugin(&dir);
        let approved = plugins::link_and_approve(&self.d, &dir, Some(&self.project)).await;
        assert!(approved.get("result").is_some(), "{approved}");
        let closed = self.owner.call("files.close", pane(&self.file, json!({}))).await;
        assert!(closed.get("result").is_some(), "{closed}");
        self.file = open(&mut self.owner, &self.project, "docs/a.md").await;
        assert_eq!(self.file["opener"]["plugin"], "dev.test.docs", "{}", self.file);
        self
    }
    /// The token for a picture.
    async fn adding(&mut self, name: &str, size: usize) -> String {
        let got = self.owner.call("files.addPicture", pane(&self.file, json!({"name": name, "size": size}))).await;
        got["result"]["token"].as_str().unwrap_or_else(|| panic!("{got}")).to_string()
    }
    async fn there(&mut self, file: &Value, paths: &[&str]) -> Vec<bool> {
        let got = self.owner.call("files.beside", pane(file, json!({"paths": paths}))).await;
        serde_json::from_value(got["result"]["there"].clone()).unwrap_or_else(|_| panic!("{got}"))
    }
    async fn picture(&mut self, file: &Value, path: &str) -> Value {
        self.owner.call("files.picture", pane(file, json!({"path": path}))).await
    }
    async fn allow(&mut self, folder: &str, yes: bool) {
        let folder = self.folder.0.join(folder).canonicalize().unwrap();
        let mut params = json!({"project": self.project, "folder": folder});
        let method = if yes { "folders.allow" } else { "folders.forget" };
        if yes {
            params["change"] = json!(false);
        }
        let done = self.owner.call(method, params).await;
        assert!(done.get("result").is_some(), "{done}");
    }
}

async fn put(d: &Daemon, token: &str, origin: &str, bytes: &'static [u8]) -> (u16, Value) {
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let got = http.put(format!("{}/u/{token}", d.origin())).header("origin", origin).body(bytes).send().await.unwrap();
    (got.status().as_u16(), serde_json::from_slice(&got.bytes().await.unwrap()).unwrap_or(Value::Null))
}

async fn get(d: &Daemon, picture: &Value) -> Option<Vec<u8>> {
    let token = picture["result"]["token"].as_str().unwrap_or_else(|| panic!("{picture}"));
    let url = format!("http://localhost:{}/d/{token}", d.port);
    let got = reqwest::Client::builder().no_proxy().build().unwrap().get(url).send().await.unwrap();
    if got.status() == 200 { Some(got.bytes().await.unwrap().to_vec()) } else { None }
}

#[tokio::test]
async fn not_there_and_not_allowed_are_one_answer() {
    let mut w = world("beside-no").await.with_docs().await;
    let file = w.file.clone();
    std::fs::write(w.folder.0.join("project/docs/text.png"), "just text").unwrap();
    std::fs::create_dir(w.folder.0.join("project/docs/dir.png")).unwrap();
    let big = std::fs::File::create(w.folder.0.join("project/docs/big.png")).unwrap();
    std::io::Write::write_all(&mut &big, PNG).unwrap();
    big.set_len((20 << 20) + 1).unwrap();
    let absolute = w.folder.0.join("no/secret.png").display().to_string();
    let outside = [
        "none.png",
        "../../no/secret.png",
        "../../project/docs/images/Bild ü 1.png",
        "out.png",
        "images/link/../x.png",
        &absolute,
        "dir.png",
        "",
        // Not before the person allows its folder, and the page is not told that it could be asked about.
        "ok.png",
    ];
    // `link` leads out, where an `x.png` is beside its folder.
    std::os::unix::fs::symlink("../../../no/d", w.folder.0.join("project/docs/images/link")).unwrap();
    std::fs::create_dir(w.folder.0.join("no/d")).unwrap();
    std::fs::write(w.folder.0.join("no/x.png"), PNG).unwrap();
    assert!(w.folder.0.join("project/docs/images/link/../x.png").is_file(), "where the disk would lead");
    assert_eq!(w.there(&file, &outside).await, [false; 9]);
    // As a picture also a file that is there and is none, or too big.
    let no_picture = ["../.env", "x.png", "text.png", "big.png", "b.md"];
    for path in outside.iter().chain(&no_picture) {
        let got = w.picture(&file, path).await;
        assert_eq!(got["error"].to_string(), NOTHING, "{path}");
    }
}

#[tokio::test]
async fn only_a_window_of_the_person_s_asks() {
    let mut w = world("beside-who").await.with_docs().await;
    let calls = [
        ("files.beside", pane(&w.file, json!({"paths": ["b.md"]}))),
        ("files.picture", pane(&w.file, json!({"path": "images/Bild ü 1.png"}))),
        ("files.follow", pane(&w.file, json!({"path": "b.md"}))),
        // The person's comes last, and nobody made it before.
        ("files.make", pane(&w.file, json!({"path": "new.md", "makes": "docs/new.md"}))),
        ("files.addPicture", pane(&w.file, json!({"name": "a.png", "size": 8}))),
    ];
    let invite = json!({"project": w.project, "name": "Dana", "scope": "all", "tabs": [], "expires": "day"});
    let invite = w.owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let mut guest = tcp(&w.d).await;
    guest.hello(&credential(&redeem(&w.d, "invite", &secret(&link)).await)).await;
    // A program an agent started outside its terminal is the local shell.
    let mut shell = unix(&w.d).await;
    shell.hello("").await;
    let out = w.folder.0.join("token");
    let script = format!("printf %s \"$AGENTLOFT_TOKEN\" > {0}.new; mv {0}.new {0}; exec sleep 300", out.display());
    let launch = json!({"kind": "command", "argv": ["sh", "-c", script]});
    let tab = json!({"project": w.project, "launch": launch, "cols": 80, "rows": 24});
    let opened = w.owner.call("terminal.open", tab).await;
    assert!(opened.get("result").is_some(), "{opened}");
    let deadline = std::time::Instant::now() + WAIT;
    while !out.exists() {
        assert!(std::time::Instant::now() < deadline, "the tab's program wrote its token");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let mut agent = unix(&w.d).await;
    let welcome = agent.hello(&std::fs::read_to_string(&out).unwrap()).await;
    assert_eq!(welcome["principal"]["kind"], "agent", "{welcome}");
    for (method, params) in calls {
        for (who, answer) in [
            ("a guest", guest.call(method, params.clone()).await),
            ("the shell", shell.call(method, params.clone()).await),
            ("an agent", agent.call(method, params.clone()).await),
        ] {
            assert_eq!(answer["error"]["code"], "refused", "{who} on {method}: {answer}");
            assert!(answer.get("result").is_none(), "{who} on {method}: {answer}");
        }
        assert!(w.owner.call(method, params).await.get("result").is_some(), "{method}");
    }
}

#[tokio::test]
async fn an_older_pane_and_too_much_are_refused() {
    let mut w = world("beside-old").await.with_docs().await;
    let mut older = w.file.clone();
    older["generation"] = json!(w.file["generation"].as_u64().unwrap() + 1);
    for (method, with) in [
        ("files.beside", json!({"paths": ["b.md"]})),
        ("files.picture", json!({"path": "x"})),
        ("files.follow", json!({"path": "b.md"})),
        ("files.make", json!({"path": "x.md", "makes": "docs/x.md"})),
        ("files.addPicture", json!({"name": "x", "size": 8})),
    ] {
        let no = w.owner.call(method, pane(&older, with)).await;
        assert_eq!(no["error"]["reason"], "changed", "{method}: {no}");
    }
    let many = json!({"paths": vec!["b.md"; 201]});
    let no = w.owner.call("files.beside", pane(&w.file, many)).await;
    assert_eq!(no["error"]["code"], "badParams", "{no}");
    assert_eq!(w.there(&w.file.clone(), &["b.md"; 200]).await, [true; 200]);
    let mut limited = None;
    for _ in 0..20 {
        let got = w.owner.call("files.beside", pane(&w.file, json!({"paths": ["b.md"]}))).await;
        limited = limited.or(got["error"]["code"].as_str().map(|code| (code.to_string(), got.clone())));
    }
    let (code, answer) = limited.expect("a page that goes on asking is slowed down");
    assert_eq!(code, "limited", "{answer}");
    assert!(answer["error"]["retryMs"].as_u64().is_some_and(|ms| ms <= 1000), "{answer}");
}

/// It is in no folder, also when a folder on the disk has its name.
#[tokio::test]
async fn near_a_file_that_a_plugin_keeps_is_nothing() {
    let mut w = world("beside-own").await;
    let dir = w.folder.0.join("keeps");
    std::fs::create_dir_all(&dir).unwrap();
    let manifest = json!({
        "api": 2, "id": "dev.test.keeps", "name": "Keeps", "version": "1.0.0", "sdk": "^1.0", "scope": "app",
        "main": "main.ts",
    });
    let main = "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate(ctx) {\n\
                const is = () => ({ name: 'k.md', size: 1, revision: 'r', write: false })\n\
                ctx.files.provideOwn({ stat: is, read: () => new Uint8Array([97]) })\n} })\n";
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(dir.join("main.ts"), main).unwrap();
    let approved = plugins::link_and_approve(&w.d, &dir, Some(&w.project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let like = w.folder.0.join("project/plugin:/dev.test.keeps/k");
    std::fs::create_dir_all(&like).unwrap();
    std::fs::write(like.join("x.png"), PNG).unwrap();
    let file = open(&mut w.owner, &w.project, "plugin://dev.test.keeps/k").await;
    for (method, with) in [
        ("files.beside", json!({"paths": ["x.png", "/top.svg"]})),
        ("files.picture", json!({"path": "x.png"})),
        ("files.picture", json!({"path": "/top.svg"})),
        ("files.follow", json!({"path": "/docs/b.md"})),
        ("files.make", json!({"path": "x.md", "makes": "docs/x.md"})),
        ("files.addPicture", json!({"name": "x", "size": 8})),
    ] {
        let no = w.owner.call(method, pane(&file, with)).await;
        assert_eq!(no["error"].to_string(), NOTHING, "{method}");
    }
}

#[tokio::test]
async fn a_page_s_file_reaches_its_pictures_and_links() {
    let mut w = world("beside-yes").await.with_docs().await;
    let file = w.file.clone();
    let links = ["b.md", "../top.svg", "/top.svg", "/docs/b.md", "images/Bild ü 1.png", "images", "none.md"];
    assert_eq!(w.there(&file, &links).await, [true, true, true, true, true, false, false]);
    for (path, kind, bytes) in [
        ("images/Bild ü 1.png", "image/png", PNG),
        ("../top.svg", "image/svg+xml", b"<svg></svg>"),
        ("/top.svg", "image/svg+xml", b"<svg></svg>"),
    ] {
        let got = w.picture(&file, path).await;
        assert_eq!((&got["result"]["type"], &got["result"]["length"]), (&json!(kind), &json!(bytes.len())), "{got}");
        assert_eq!(get(&w.d, &got).await.as_deref(), Some(bytes), "{path}");
        assert_eq!(get(&w.d, &got).await, None, "once");
    }
    // Another picture under a name that was told of is not what was told of.
    let got = w.picture(&file, "../top.svg").await;
    std::fs::remove_file(w.folder.0.join("project/top.svg")).unwrap();
    std::os::unix::fs::symlink(".env", w.folder.0.join("project/top.svg")).unwrap();
    assert_eq!(get(&w.d, &got).await, None);
}

/// Eight reads at once are a window's share; bodies that are not taken hold theirs.
#[tokio::test]
async fn pictures_on_their_way_leave_a_file_s_read_its_place() {
    let mut w = world("beside-slow").await.with_docs().await;
    let file = w.file.clone();
    let mut big = PNG.to_vec();
    big.resize(8 << 20, 0);
    std::fs::write(w.folder.0.join("project/docs/big.png"), big).unwrap();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = |answer: &Value| {
        let token = answer["result"]["token"].as_str().or(answer["result"]["bytes"]["token"].as_str());
        format!("http://localhost:{}/d/{}", w.d.port, token.unwrap_or_else(|| panic!("{answer}")))
    };
    let mut held = Vec::new();
    for _ in 0..8 {
        let got = w.owner.call("files.picture", pane(&file, json!({"path": "big.png"}))).await;
        let answer = client.get(url(&got)).send().await.unwrap();
        assert_eq!(answer.status(), 200);
        held.push(answer);
    }
    let ninth = w.owner.call("files.picture", pane(&file, json!({"path": "big.png"}))).await;
    assert_eq!(client.get(url(&ninth)).send().await.unwrap().status(), 429, "the pictures' share is used up");
    let read = w.owner.call("files.read", pane(&file, json!({"form": "bytes"}))).await;
    assert_eq!(client.get(url(&read)).send().await.unwrap().status(), 200);
}

/// A page that asks for picture after picture and fetches none is refused before the disk is read for it, and takes no
/// place from what the window reads of its files.
#[tokio::test]
async fn pictures_that_nobody_fetches_use_up_their_own_places_alone() {
    let mut w = world("beside-room").await.with_docs().await;
    let file = w.file.clone();
    for n in 0..64 {
        let got = w.picture(&file, "/top.svg").await;
        assert!(got["result"]["token"].is_string(), "{n}: {got}");
    }
    // Also for one that is not there: nobody looked.
    for path in ["/top.svg", "none.png"] {
        let got = w.picture(&file, path).await;
        assert_eq!(got["error"]["code"], "limited", "{path}: {got}");
    }
    let read = w.owner.call("files.read", pane(&file, json!({"form": "bytes"}))).await;
    assert!(read["result"]["bytes"]["token"].is_string(), "{read}");
}

#[tokio::test]
async fn a_folder_that_is_allowed_gives_until_it_is_taken_back() {
    let mut w = world("beside-ok").await.with_docs().await;
    let file = w.file.clone();
    w.allow("ok", true).await;
    assert_eq!(w.there(&file, &["ok.png", "out.png", "../../ok/x.png"]).await, [true, false, false]);
    let own = w.picture(&file, "images/Bild ü 1.png").await;
    let (one, two) = (w.picture(&file, "ok.png").await, w.picture(&file, "ok.png").await);
    assert_eq!(get(&w.d, &one).await.as_deref(), Some(PNG));
    // A file open from there has its own pictures, and those of the project.
    let there = w.folder.0.canonicalize().unwrap().join("ok/x.md");
    let outside = open(&mut w.owner, &w.project, there.to_str().unwrap()).await;
    assert_eq!(w.there(&outside, &["x.png", "/docs/b.md", "../no/secret.png"]).await, [true, true, false]);
    let theirs = w.picture(&outside, "x.png").await;
    // One on its way, too big for what the two ends hold of it.
    let mut big = PNG.to_vec();
    big.resize(20 << 20, 0);
    std::fs::write(w.folder.0.join("ok/x.png"), big).unwrap();
    let running = w.picture(&file, "ok.png").await;
    let url = format!("http://localhost:{}/d/{}", w.d.port, running["result"]["token"].as_str().unwrap());
    let running = reqwest::Client::builder().no_proxy().build().unwrap().get(url).send().await.unwrap();
    assert_eq!(running.status(), 200);

    w.allow("ok", false).await;
    assert!(running.bytes().await.is_err(), "it is cut off");
    assert_eq!((get(&w.d, &two).await, get(&w.d, &theirs).await), (None, None));
    assert_eq!(get(&w.d, &own).await.as_deref(), Some(PNG), "the project's own stay");
    assert_eq!(w.picture(&file, "ok.png").await["error"].to_string(), NOTHING);
    let asks = w.owner.call("files.beside", pane(&outside, json!({"paths": ["x.png"]}))).await;
    assert!(asks.get("error").is_some(), "{asks}");
}

#[tokio::test]
async fn a_link_opens_its_file_and_the_plugin_gets_only_its_kind() {
    let mut w = world("beside-follow").await.with_docs().await;
    let file = w.file.clone();
    let follow = |path: &str| pane(&file, json!({"path": path, "line": 2, "split": true}));
    // Its `*` is for what the person opens with it, and `x.png` is a link to `.env`.
    for path in ["../.env", "x.png"] {
        let got = w.owner.call("files.follow", follow(path)).await;
        let opened = &got["result"]["opened"]["file"];
        assert_eq!((&opened["path"], &opened["opener"]["kind"]), (&json!(".env"), &json!("card")), "{got}");
    }
    let got = w.owner.call("files.follow", follow("b.md")).await;
    let opened = &got["result"]["opened"]["file"];
    assert_eq!((&opened["path"], &opened["opener"]["plugin"]), (&json!("docs/b.md"), &json!("dev.test.docs")), "{got}");
    assert_eq!((&opened["line"], &opened["preview"]), (&json!(2), &json!(false)), "{got}");

    let got = w.owner.call("files.follow", follow("new.md")).await;
    assert_eq!(got["result"], json!({"kind": "missing", "makes": "docs/new.md"}));
    for path in ["../../no/secret.md", "out.png", "../.git/new.md"] {
        let got = w.owner.call("files.follow", follow(path)).await;
        assert_eq!(got["result"], json!({"kind": "missing"}), "{path}");
    }
    let make = pane(&file, json!({"path": "new.md", "makes": "docs/new.md"}));
    let made = w.owner.call("files.make", make.clone()).await;
    assert_eq!(made["result"], json!({"path": "docs/new.md"}), "{made}");
    assert_eq!(std::fs::read(w.folder.0.join("project/docs/new.md")).unwrap(), b"");
    let again = w.owner.call("files.make", make).await;
    assert_eq!(again["error"]["reason"], "exists", "{again}");
}

/// Sends the head of a `PUT` that says it has `length` bytes, and the first of them.
async fn begin_put(d: &Daemon, token: &str, length: usize) -> tokio::net::TcpStream {
    use tokio::io::AsyncWriteExt as _;
    let mut raw = tokio::net::TcpStream::connect(("127.0.0.1", d.port)).await.unwrap();
    let (port, origin) = (d.port, d.origin());
    let head = format!(
        "PUT /u/{token} HTTP/1.1\r\nhost: localhost:{port}\r\norigin: {origin}\r\ncontent-length: {length}\r\n\r\n"
    );
    raw.write_all(head.as_bytes()).await.unwrap();
    raw.write_all(&PNG[..9]).await.unwrap();
    raw
}

/// Each is held whole in memory: none is taken in that is bigger than a picture may be, and only two at once.
#[tokio::test]
async fn the_pictures_on_their_way_in_are_bounded() {
    use tokio::io::AsyncReadExt as _;
    let mut w = world("beside-many").await.with_docs().await;
    let origin = w.d.origin();
    let token = w.adding("a.png", PNG.len()).await;
    let mut raw = begin_put(&w.d, &token, (20 << 20) + 1).await;
    let mut head = [0; 12];
    // Before the rest of it comes.
    tokio::time::timeout(WAIT, raw.read_exact(&mut head)).await.expect("an answer at once").unwrap();
    assert_eq!(&head, b"HTTP/1.1 400");

    let token = w.adding("b.png", PNG.len()).await;
    let one = begin_put(&w.d, &token, PNG.len()).await;
    let token = w.adding("c.png", PNG.len()).await;
    assert_eq!(put(&w.d, &token, &origin, PNG).await.0, 200, "a second one has a place");
    let token = w.adding("d.png", PNG.len()).await;
    let _two = begin_put(&w.d, &token, PNG.len()).await;
    // The daemon hears of one that begins, and of one that is cut off, in a moment.
    let mut until = async |status: u16| {
        for _ in 0..100 {
            let token = w.adding("e.png", PNG.len()).await;
            let (got, answer) = put(&w.d, &token, &origin, PNG).await;
            if got == status {
                return answer;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("never {status}");
    };
    assert_eq!(until(429).await["error"]["code"], "limited", "no third");
    drop(one);
    until(200).await;
}

#[tokio::test]
async fn a_picture_comes_whole_or_not_at_all() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let mut w = world("beside-add").await.with_docs().await;
    let (origin, before) = (w.d.origin(), images(&w.folder));

    let token = w.adding("shot.png", PNG.len()).await;
    assert_eq!(put(&w.d, &token, "http://evil.example", PNG).await.0, 403);
    assert_eq!(put(&w.d, &token, &origin, PNG).await, (200, json!({"path": "images/shot.png"})));
    assert_ne!(put(&w.d, &token, &origin, PNG).await.0, 200, "once");
    let token = w.adding("shot.png", PNG.len()).await;
    assert_eq!(put(&w.d, &token, &origin, PNG).await, (200, json!({"path": "images/shot (2).png"})));
    assert_eq!(std::fs::read(w.folder.0.join("project/docs/images/shot (2).png")).unwrap(), PNG);
    for name in ["shot.png", "shot (2).png"] {
        std::fs::remove_file(w.folder.0.join("project/docs/images").join(name)).unwrap();
    }

    let svg = b"<svg onload='x()'></svg>";
    let token = w.adding("a.svg", svg.len()).await;
    let (status, no) = put(&w.d, &token, &origin, svg).await;
    assert!(status >= 400 && no["error"]["reason"] == "notPicture", "{status} {no}");
    // Cut off: the socket closes with half of it sent.
    let token = w.adding("half.png", PNG.len()).await;
    let mut raw = begin_put(&w.d, &token, PNG.len()).await;
    raw.shutdown().await.unwrap();
    let mut answer = Vec::new();
    let _ = raw.read_to_end(&mut answer).await;
    assert!(!answer.starts_with(b"HTTP/1.1 200"), "{}", String::from_utf8_lossy(&answer));
    assert_ne!(put(&w.d, &token, &origin, PNG).await.0, 200, "its token was for that one");
    // Its window is gone: the daemon hears of it in a moment, and then what it gave that window to read is dead too.
    let token = w.adding("late.png", PNG.len()).await;
    let (file, mut given) = (w.file.clone(), Vec::new());
    for _ in 0..60 {
        given.push(w.picture(&file, "/top.svg").await);
    }
    let World { folder, d, owner, .. } = w;
    drop(owner);
    while get(&d, &given.pop().expect("the daemon heard of it")).await.is_some() {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_ne!(put(&d, &token, &origin, PNG).await.0, 200);
    assert_eq!(images(&folder), before, "and nothing is left of any");
}
