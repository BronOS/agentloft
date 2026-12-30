//! What lies near an open file (ADR 0079), against a real daemon: `files.beside` says which files are there,
//! `files.picture` gives a token for a picture. A plugin's page makes these calls through its window, so what it may
//! not have and what is not there are one answer, and nobody but a window of the person's has any.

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

impl World {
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

async fn get(d: &Daemon, picture: &Value) -> Option<Vec<u8>> {
    let token = picture["result"]["token"].as_str().unwrap_or_else(|| panic!("{picture}"));
    let url = format!("http://localhost:{}/d/{token}", d.port);
    let got = reqwest::Client::builder().no_proxy().build().unwrap().get(url).send().await.unwrap();
    if got.status() == 200 { Some(got.bytes().await.unwrap().to_vec()) } else { None }
}

#[tokio::test]
async fn not_there_and_not_allowed_are_one_answer() {
    let mut w = world("beside-no").await;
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
    let mut w = world("beside-who").await;
    let calls = [
        ("files.beside", pane(&w.file, json!({"paths": ["b.md"]}))),
        ("files.picture", pane(&w.file, json!({"path": "images/Bild ü 1.png"}))),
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
    let mut w = world("beside-old").await;
    let mut older = w.file.clone();
    older["generation"] = json!(w.file["generation"].as_u64().unwrap() + 1);
    for (method, with) in [("files.beside", json!({"paths": ["b.md"]})), ("files.picture", json!({"path": "x"}))] {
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
    ] {
        let no = w.owner.call(method, pane(&file, with)).await;
        assert_eq!(no["error"].to_string(), NOTHING, "{method}");
    }
}

#[tokio::test]
async fn a_page_s_file_reaches_its_pictures_and_links() {
    let mut w = world("beside-yes").await;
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
    let mut w = world("beside-slow").await;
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

#[tokio::test]
async fn a_folder_that_is_allowed_gives_until_it_is_taken_back() {
    let mut w = world("beside-ok").await;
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

    w.allow("ok", false).await;
    assert_eq!((get(&w.d, &two).await, get(&w.d, &theirs).await), (None, None));
    assert_eq!(get(&w.d, &own).await.as_deref(), Some(PNG), "the project's own stay");
    assert_eq!(w.picture(&file, "ok.png").await["error"].to_string(), NOTHING);
    let asks = w.owner.call("files.beside", pane(&outside, json!({"paths": ["x.png"]}))).await;
    assert!(asks.get("error").is_some(), "{asks}");
}
