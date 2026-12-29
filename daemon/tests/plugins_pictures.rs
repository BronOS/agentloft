//! Plugins' pictures (ADR 0074) against a real daemon: `plugin.list` says which there are, `plugin.picture` answers a
//! token, and `GET /d/<token>` the bytes, once, to the owner's window and to nobody else.

mod common;
mod plugins;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use common::*;
use serde_json::{Value, json};

const ID: &str = "dev.it.seen";

/// A PNG of `w` by `h` pixels, all of the one grey `shade`.
fn png(w: u32, h: u32, shade: u8) -> Vec<u8> {
    use std::io::Write as _;
    let chunk = |kind: &[u8; 4], data: &[u8]| {
        let body = [&kind[..], data].concat();
        let mut crc = flate2::Crc::new();
        crc.update(&body);
        [&(data.len() as u32).to_be_bytes()[..], &body, &crc.sum().to_be_bytes()].concat()
    };
    let row = [&[0][..], &vec![shade; w as usize]].concat();
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    z.write_all(&row.repeat(h as usize)).unwrap();
    let head = [&w.to_be_bytes()[..], &h.to_be_bytes(), &[8, 0, 0, 0, 0]].concat();
    let idat = z.finish().unwrap();
    [b"\x89PNG\r\n\x1a\n".to_vec(), chunk(b"IHDR", &head), chunk(b"IDAT", &idat), chunk(b"IEND", b"")].concat()
}

fn write_plugin(dir: &Path, version: &str) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    let manifest = json!({
        "api": 2, "id": ID, "name": "Seen", "version": version, "sdk": "^1.0", "scope": "project", "main": "main.ts",
    });
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::write(dir.join("main.ts"), "export default {}").unwrap();
    dir.to_path_buf()
}

/// The plugin's `pictures`, as the list has them.
async fn listed<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(ws: &mut Ws<S>) -> Value {
    let list = ws.call("plugin.list", json!({})).await;
    list["result"]["plugins"][0]["pictures"].clone()
}

async fn ask<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(ws: &mut Ws<S>, id: &str, kind: &str) -> Value {
    ws.call("plugin.picture", json!({"plugin": id, "kind": kind})).await
}

/// The address of a picture.
async fn address(d: &Daemon, ws: &mut Ws<tokio::net::TcpStream>, id: &str, kind: &str) -> String {
    let got = ask(ws, id, kind).await;
    let token = got["result"]["token"].as_str().unwrap_or_else(|| panic!("{got}"));
    format!("http://localhost:{}/d/{token}", d.port)
}

async fn fetch(url: &str) -> reqwest::Response {
    reqwest::Client::builder().no_proxy().build().unwrap().get(url).send().await.unwrap()
}

#[tokio::test]
async fn a_linked_plugin_s_pictures_are_told_of_and_fetched_once() {
    let folder = Folder::new("pic-linked");
    let dir = write_plugin(&folder.0.join("pl"), "1.0.0");
    let (card, shot) = (png(640, 400, 9), png(1600, 1000, 9));
    std::fs::write(dir.join("card.png"), &card).unwrap();
    std::fs::write(dir.join("screenshot.png"), &shot).unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let approved = plugins::link_and_approve(&d, &dir, None).await;
    assert_eq!(approved["result"]["plugin"]["pictures"]["card"]["width"], 640, "{approved}");
    let mut ws = plugins::owner(&d).await;
    let told = listed(&mut ws).await;
    assert_eq!((&told["screenshot"]["width"], &told["screenshot"]["height"]), (&json!(1600), &json!(1000)), "{told}");

    for (kind, bytes) in [("card", &card), ("screenshot", &shot)] {
        let url = address(&d, &mut ws, ID, kind).await;
        let got = fetch(&url).await;
        assert_eq!(got.status(), 200);
        let header = |name: &str| got.headers().get(name).map(|v| v.to_str().unwrap().to_string());
        assert_eq!(header("content-type").as_deref(), Some("image/png"));
        assert_eq!(header("x-content-type-options").as_deref(), Some("nosniff"));
        assert!(header("content-security-policy").unwrap().starts_with("sandbox; default-src 'none'"));
        assert_eq!(header("cross-origin-resource-policy").as_deref(), Some("same-origin"));
        assert_eq!(header("cache-control").as_deref(), Some("no-store"));
        assert_eq!(&got.bytes().await.unwrap()[..], &bytes[..]);
        let again = fetch(&url).await;
        assert_eq!((again.status().as_u16(), again.bytes().await.unwrap().len()), (204, 0), "once");
    }

    // Drawn anew: the open window hears of it at the plugin's restart, and gets the new one.
    let newer = png(1280, 800, 200);
    std::fs::write(dir.join("card.png"), &newer).unwrap();
    ws.call("plugin.restart", json!({"plugin": ID})).await;
    ws.drain(Duration::from_millis(200)).await;
    assert!(ws.seen.iter().any(|f| f.contains("plugin.changed") && f.contains("\"width\":1280")), "{:?}", ws.seen);
    let now = listed(&mut ws).await;
    assert_ne!(now["card"]["revision"], told["card"]["revision"]);
    let got = fetch(&address(&d, &mut ws, ID, "card").await).await;
    assert_eq!(&got.bytes().await.unwrap()[..], &newer[..]);

    // Swapped for something else between the token and its request: nothing of that goes out.
    let url = address(&d, &mut ws, ID, "card").await;
    std::fs::write(dir.join("card.png"), "<script>").unwrap();
    assert_eq!(fetch(&url).await.status(), 204);
}

#[tokio::test]
async fn a_wrong_picture_stops_no_install_and_says_so_in_the_log() {
    let folder = Folder::new("pic-wrong");
    let dir = write_plugin(&folder.0.join("pl"), "1.0.0");
    std::fs::write(dir.join("real.png"), png(640, 400, 9)).unwrap();
    std::os::unix::fs::symlink("real.png", dir.join("card.png")).unwrap();
    std::fs::write(dir.join("screenshot.png"), png(4000, 500, 9)).unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let approved = plugins::link_and_approve(&d, &dir, None).await;
    assert_eq!(approved["result"]["plugin"]["id"], ID, "{approved}");
    let mut ws = plugins::owner(&d).await;
    assert_eq!(listed(&mut ws).await, Value::Null);
    for kind in ["card", "screenshot"] {
        assert_eq!(ask(&mut ws, ID, kind).await["error"]["reason"], "notFound", "{kind}");
    }
    let log = plugins::plugin_log(&d, ID).await;
    let lines = |name: &str| log.iter().filter(|l| l.contains(&format!("{name} is not shown"))).count();
    assert_eq!((lines("card.png"), lines("screenshot.png")), (1, 1), "{log:?}");
}

/// Only the owner's windows: not a guest, not an agent, and not a device that is removed. (A plugin's backend is refused
/// every core method: `a_plugin_is_refused_every_core_method`, `router.rs`.)
#[tokio::test]
async fn nobody_but_the_owner_gets_a_picture() {
    let folder = Folder::new("pic-who");
    let dir = write_plugin(&folder.0.join("pl"), "1.0.0");
    std::fs::write(dir.join("card.png"), png(640, 400, 9)).unwrap();
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    std::fs::create_dir_all(folder.0.join("p")).unwrap();
    let project = owner.call("project.add", json!({"folder": folder.0.join("p")})).await["result"]["id"].clone();
    plugins::link_and_approve(&d, &dir, project.as_str()).await;

    let invite = json!({"project": project, "name": "Dana", "scope": "all", "tabs": [], "expires": "day"});
    let invite = owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let mut guest = tcp(&d).await;
    guest.hello(&credential(&redeem(&d, "invite", &secret(&link)).await)).await;
    assert_eq!(ask(&mut guest, ID, "card").await["error"]["code"], "refused");

    let file = folder.0.join("token");
    let script = format!("printf %s \"$AGENTLOFT_TOKEN\" > {}; exec sleep 300", file.display());
    let launch = json!({"kind": "command", "argv": ["sh", "-c", script]});
    owner.call("terminal.open", json!({"project": project, "launch": launch, "cols": 80, "rows": 24})).await;
    let deadline = Instant::now() + WAIT;
    let token = loop {
        let token = std::fs::read_to_string(&file).unwrap_or_default();
        if !token.is_empty() {
            break token;
        }
        assert!(Instant::now() < deadline, "the tab's program wrote its token");
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let mut agent = unix(&d).await;
    assert_eq!(agent.hello(&token).await["principal"]["kind"], "agent");
    assert_eq!(ask(&mut agent, ID, "card").await["error"]["code"], "refused");

    let link = owner.call("access.pairLink", json!({})).await;
    let link = link["result"]["link"].as_str().unwrap_or_else(|| panic!("{link}")).to_string();
    let mut lost = tcp(&d).await;
    let welcome = lost.hello(&credential(&redeem(&d, "pair", &secret(&link)).await)).await;
    let url = address(&d, &mut lost, ID, "card").await;
    owner.call("access.removeDevice", json!({"device": welcome["principal"]["device"]})).await;
    assert_eq!(fetch(&url).await.status(), 204);
}

fn git(repo: &Path, args: &[&str]) {
    let who = ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
    let mut git = std::process::Command::new("git");
    git.args(who).args(args).current_dir(repo);
    let out = git.env("GIT_CONFIG_NOSYSTEM", "1").env("GIT_CONFIG_GLOBAL", "/dev/null").output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

#[tokio::test]
async fn an_update_brings_its_own_picture() {
    let folder = Folder::new("pic-update");
    let repo = folder.0.join("repo");
    let (old, new) = (png(640, 400, 9), png(640, 400, 200));
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main", "."]);
    for (version, card) in [("1.0.0", &old), ("1.1.0", &new)] {
        write_plugin(&repo, version);
        std::fs::write(repo.join("card.png"), card).unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-q", "-m", version]);
        git(&repo, &["tag", version]);
    }
    let d = plugins::start(&folder.0, json!({}));
    let mut ws = plugins::owner(&d).await;
    let mut revisions = Vec::new();
    for (tag, card) in [("1.0.0", &old), ("1.1.0", &new)] {
        let source = json!({"kind": "git", "url": format!("file://{}", repo.display()), "tag": tag});
        let staged = ws.call("plugin.stage", json!({"source": source})).await;
        let approved = ws.call("plugin.approve", json!({"stage": staged["result"]["stage"]})).await;
        let picture = approved["result"]["plugin"]["pictures"]["card"].clone();
        revisions.push(picture["revision"].as_str().unwrap_or_else(|| panic!("{staged} {approved}")).to_string());
        let got = fetch(&address(&d, &mut ws, ID, "card").await).await;
        assert_eq!(&got.bytes().await.unwrap()[..], &card[..], "{tag}");
    }
    assert_ne!(revisions[0], revisions[1]);
}

#[tokio::test]
async fn a_bundled_plugin_that_waits_shows_its_card() {
    let folder = Folder::new("pic-bundled");
    let root = folder.0.join("bundled");
    let from = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled/agentloft.reply").canonicalize().unwrap();
    std::fs::create_dir_all(&root).unwrap();
    let copied = std::process::Command::new("cp").arg("-R").args([&from, &root.join("agentloft.reply")]).status();
    assert!(copied.unwrap().success());
    let d = plugins::start(&folder.0, json!({"bundledRoots": [root]}));
    let mut ws = plugins::owner(&d).await;
    let waiting = ws.call("plugin.bundled", json!({})).await;
    assert_eq!(waiting["result"]["plugins"][0]["pictures"]["card"]["width"], 1280, "{waiting}");
    let got = fetch(&address(&d, &mut ws, "agentloft.reply", "card").await).await;
    assert_eq!(&got.bytes().await.unwrap()[..], &std::fs::read(from.join("card.png")).unwrap()[..]);
    assert_eq!(ask(&mut ws, "agentloft.none", "card").await["error"]["reason"], "notFound");
}
