//! Uploads (design 020, section 8), against a real daemon: `files.upload` answers how the files may go in, `PUT
//! /u/<token>?at=<byte>` takes a file piece by piece, and `terminal.drop` types where dropped files are.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

mod agents;
mod common;
mod plugins;
use common::*;

type Window = Ws<tokio::net::TcpStream>;

async fn started(tag: &str) -> (Folder, Daemon, Window, String) {
    let folder = Folder::new(tag);
    let project = folder.0.join("project");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("a.md"), "theirs").unwrap();
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let added = owner.call("project.add", json!({"folder": project})).await;
    let id = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    (folder, d, owner, id)
}

/// The number of an upload of one file, and its token.
async fn upload(window: &mut Window, project: &str, path: &str, size: usize) -> (Value, String) {
    let files = json!([{"path": path, "size": size}]);
    let begun = window.call("files.upload", json!({"project": project, "folder": "", "files": files})).await;
    let id = begun["result"]["upload"].clone();
    (id.clone(), token(window, &id, 0).await)
}

async fn token(window: &mut Window, upload: &Value, file: usize) -> String {
    let got = window.call("files.uploadFile", json!({"upload": upload, "file": file})).await;
    got["result"]["token"].as_str().unwrap_or_else(|| panic!("{got}")).to_string()
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap()
}

async fn put(d: &Daemon, token: &str, at: usize, bytes: impl Into<reqwest::Body>) -> (u16, Value) {
    let url = format!("{}/u/{token}?at={at}", d.origin());
    let got = http().put(url).header("origin", d.origin()).body(bytes).send().await.unwrap();
    (got.status().as_u16(), serde_json::from_slice(&got.bytes().await.unwrap()).unwrap_or(Value::Null))
}

/// The names in the project's folder, once it holds `want` of them or a while has passed.
async fn names(folder: &Path, want: usize) -> Vec<String> {
    for _ in 0..200 {
        let mut names: Vec<String> =
            std::fs::read_dir(folder).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        if names.len() == want {
            return names;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("not {want} names in {}: {:?}", folder.display(), std::fs::read_dir(folder).unwrap().collect::<Vec<_>>());
}

#[tokio::test]
async fn a_file_comes_in_pieces_and_the_offset_is_the_daemon_s() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let (folder, d, mut owner, project) = started("up-pieces").await;
    let whole: Vec<u8> = (0..5 << 20).map(|n: u32| (n % 251) as u8).collect();
    let (id, token) = upload(&mut owner, &project, "to/big.bin", whole.len()).await;
    let cut = 4 << 20;
    let url = format!("{}/u/{token}", d.origin());
    let foreign = http().put(format!("{url}?at=0")).header("origin", "http://evil.example").body("x").send().await;
    assert_eq!(foreign.unwrap().status(), 403);
    for bad in [&url[..], &format!("{url}?at=-1"), &format!("{url}?at=x"), &format!("{url}?at=5000000000")] {
        assert_eq!(http().put(bad).header("origin", d.origin()).body("x").send().await.unwrap().status(), 400, "{bad}");
    }
    // Said by its length, before a byte of it: a client that is sending meanwhile can meet a closed socket and not read it.
    let mut raw = tokio::net::TcpStream::connect(("127.0.0.1", d.port)).await.unwrap();
    let (port, origin, long) = (d.port, d.origin(), cut + 1);
    let head = format!(
        "PUT /u/{token}?at=0 HTTP/1.1\r\nhost: localhost:{port}\r\norigin: {origin}\r\ncontent-length: {long}\r\n\r\n"
    );
    raw.write_all(head.as_bytes()).await.unwrap();
    let mut status = [0; 12];
    raw.read_exact(&mut status).await.unwrap();
    assert_eq!(&status, b"HTTP/1.1 400", "a piece is 4 MB at most");
    assert_eq!(put(&d, &token, 0, whole[..cut].to_vec()).await, (200, json!({"received": cut})));
    let (status, again) = put(&d, &token, 0, whole[..cut].to_vec()).await;
    assert_eq!((status, &again["received"], &again["error"]["reason"]), (409, &json!(cut), &json!("offset")));
    let (status, last) = put(&d, &token, cut, whole[cut..].to_vec()).await;
    assert_eq!((status, last["path"].as_str()), (200, Some("to/big.bin")), "{last}");
    assert!(std::fs::read(folder.0.join("project/to/big.bin")).unwrap() == whole);
    owner.call("files.endUpload", json!({"upload": id})).await;
    assert_eq!(put(&d, &token, 0, "x").await, (204, Value::Null));
}

/// A piece cut off half way was never there: the same one is sent again.
#[tokio::test]
async fn a_piece_cut_off_is_sent_again() {
    use tokio::io::AsyncWriteExt as _;
    let (folder, d, mut owner, project) = started("up-cut").await;
    let (_, token) = upload(&mut owner, &project, "n.md", 6).await;
    assert_eq!(put(&d, &token, 0, "abc").await.0, 200);
    let mut raw = tokio::net::TcpStream::connect(("127.0.0.1", d.port)).await.unwrap();
    let head = format!(
        "PUT /u/{token}?at=3 HTTP/1.1\r\nhost: localhost:{}\r\norigin: {}\r\ncontent-length: 3\r\n\r\nX",
        d.port,
        d.origin()
    );
    raw.write_all(head.as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    drop(raw);
    assert_eq!(put(&d, &token, 3, "def").await.0, 200);
    assert_eq!(std::fs::read_to_string(folder.0.join("project/n.md")).unwrap(), "abcdef");
}

/// A closed window, a cancel, a removed device and a stopped daemon each leave the project as it was.
#[tokio::test]
async fn nothing_half_done_is_left() {
    let (folder, mut d, mut owner, project) = started("up-gone").await;
    let at = folder.0.join("project");
    let (id, token) = upload(&mut owner, &project, "to/n.md", 6).await;
    assert_eq!(put(&d, &token, 0, "abc").await.0, 200);
    assert_eq!(names(&at, 2).await.len(), 2);
    let ended = owner.call("files.endUpload", json!({"upload": id})).await;
    assert!(ended.get("result").is_some(), "{ended}");
    assert_eq!(std::fs::read_dir(&at).unwrap().count(), 1, "gone when the answer is there");
    assert_eq!(put(&d, &token, 3, "def").await.0, 204);

    let mut window = tcp(&d).await;
    window.hello(&d.token).await;
    let (_, token) = upload(&mut window, &project, "to/n.md", 6).await;
    assert_eq!(put(&d, &token, 0, "abc").await.0, 200);
    drop(window);
    assert_eq!(names(&at, 1).await, ["a.md"]);
    assert_eq!(put(&d, &token, 3, "def").await.0, 204);

    let link = owner.call("access.pairLink", json!({})).await["result"]["link"].as_str().unwrap().to_string();
    let mut lost = tcp(&d).await;
    let welcome = lost.hello(&credential(&redeem(&d, "pair", &secret(&link)).await)).await;
    let (_, token) = upload(&mut lost, &project, "to/n.md", 6).await;
    assert_eq!(put(&d, &token, 0, "abc").await.0, 200);
    owner.call("access.removeDevice", json!({"device": welcome["principal"]["device"]})).await;
    assert_eq!(names(&at, 1).await, ["a.md"]);
    assert_eq!(put(&d, &token, 3, "def").await.0, 204);

    let (_, token) = upload(&mut owner, &project, "to/n.md", 6).await;
    assert_eq!(put(&d, &token, 0, "abc").await.0, 200);
    d.stop();
    let _again = Daemon::start(&folder.0);
    assert_eq!(names(&at, 1).await, ["a.md"], "after the next start at the latest");
}

/// An open pane shows a file that an upload replaced as one that changed on the disk.
#[tokio::test]
async fn an_open_file_that_is_replaced_is_a_change_on_the_disk() {
    let (_folder, d, mut owner, project) = started("up-open").await;
    let file = owner.call("files.open", json!({"project": project, "path": "a.md"})).await["result"]["file"].clone();
    let read = json!({"file": file["id"], "generation": file["generation"]});
    let before = owner.call("files.read", read.clone()).await["result"]["revision"].clone();
    let files = json!([{"path": "a.md", "size": 3}]);
    let begun = owner.call("files.upload", json!({"project": project, "folder": "", "files": files})).await;
    assert_eq!(begun["result"]["taken"], json!([{"files": [0], "path": "a.md", "folder": false, "replace": true}]));
    let of = json!({"upload": begun["result"]["upload"], "file": 0, "replace": true});
    let token = owner.call("files.uploadFile", of).await["result"]["token"].as_str().unwrap().to_string();
    assert_eq!(put(&d, &token, 0, "new").await.1["path"], "a.md");
    loop {
        let told = owner.next_text().await.expect("told of the change");
        if told["topic"] == "files.changed" {
            break;
        }
    }
    let after = owner.call("files.read", read).await["result"]["revision"].clone();
    assert!(before.is_string() && after.is_string() && before != after, "{before} {after}");
}

#[tokio::test]
async fn a_guest_uploads_nothing() {
    let (_folder, d, mut owner, project) = started("up-guest").await;
    let open = json!({"project": project, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
    let terminal = owner.call("terminal.open", open).await["result"]["terminal"].clone();
    let invite = json!({"project": project, "name": "Dana", "scope": "all", "tabs": [], "expires": "day"});
    let link = owner.call("access.invite", invite).await["result"]["link"].as_str().unwrap().to_string();
    let mut guest = tcp(&d).await;
    guest.hello(&credential(&redeem(&d, "invite", &secret(&link)).await)).await;
    let files = json!([{"path": "n", "size": 1}]);
    for (method, params) in [
        ("files.upload", json!({"project": project, "folder": "", "files": files})),
        ("terminal.drop", json!({"terminal": terminal, "files": files})),
        ("terminal.typeDrop", json!({"terminal": terminal, "upload": 1, "clicked": true})),
    ] {
        let refused = guest.call(method, params).await;
        assert_eq!(refused["error"]["code"], "refused", "{method}: {refused}");
    }
}

/// An agent tab that waits, attached to.
async fn agent_tab(tag: &str) -> (Folder, Daemon, Window, u64) {
    let (folder, d, mut owner, project) = agents::with_adapter(tag).await;
    let open = json!({"project": project, "launch": {"kind": "agent", "agent": "qa"}, "cols": 200, "rows": 24});
    let opened = owner.call("terminal.open", open).await;
    let terminal = opened["result"]["terminal"].as_u64().unwrap_or_else(|| panic!("{opened}"));
    let waiting = agents::tab_when(&d, terminal, |t| t["agent"]["status"] == "waiting").await;
    assert_eq!(waiting["agent"]["status"], "waiting", "{waiting}");
    at_its_prompt(&d, terminal).await;
    owner.call("terminal.attach", json!({"terminal": terminal, "cols": 200, "rows": 24})).await;
    (folder, d, owner, terminal)
}

/// Drops one file on the tab: the upload, and where the file is.
async fn drop_one(d: &Daemon, owner: &mut Window, terminal: u64, name: &str) -> (Value, PathBuf) {
    let files = json!([{"path": name, "size": 1}]);
    let begun = owner.call("terminal.drop", json!({"terminal": terminal, "files": files})).await;
    let id = begun["result"]["upload"].clone();
    let token = token(owner, &id, 0).await;
    let (status, done) = put(d, &token, 0, "x").await;
    assert_eq!(status, 200, "{done}");
    (id, done["path"].as_str().unwrap().into())
}

async fn typed(owner: &mut Window, terminal: u64, upload: &Value, clicked: bool) -> bool {
    let params = json!({"terminal": terminal, "upload": upload, "clicked": clicked});
    let got = owner.call("terminal.typeDrop", params).await;
    got["result"]["typed"].as_bool().unwrap_or_else(|| panic!("{got}"))
}

/// What the stand-in took: each paste, and each line it was given with an Enter.
fn log_of(folder: &Folder) -> String {
    let sessions = std::fs::read_dir(folder.0.join("stand-in-state")).into_iter().flatten().flatten();
    sessions.filter_map(|s| std::fs::read_to_string(s.path().join("paste.log")).ok()).collect()
}

async fn log_has(folder: &Folder, text: &str) {
    for _ in 0..400 {
        if log_of(folder).contains(text) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("no {text} in {}", log_of(folder));
}

/// A waiting agent gets the path as one paste and no Enter; one that works, or whose prompt holds text, gets nothing
/// until the person presses the button.
#[tokio::test]
async fn an_agent_gets_a_path_only_at_its_empty_prompt() {
    let (folder, d, mut owner, terminal) = agent_tab("up-agent").await;
    let (id, path) = drop_one(&d, &mut owner, terminal, "one.png").await;
    assert!(typed(&mut owner, terminal, &id, false).await);
    log_has(&folder, &json!({"paste": format!("{} ", path.display())}).to_string()).await;
    assert!(!log_of(&folder).contains("submit"), "never an Enter");

    // The path is a draft now: the next one is the person's to add.
    let (id, path) = drop_one(&d, &mut owner, terminal, "two.png").await;
    assert!(!typed(&mut owner, terminal, &id, false).await);
    assert!(!log_of(&folder).contains("two.png"));
    assert!(typed(&mut owner, terminal, &id, true).await);
    log_has(&folder, &path.display().to_string()).await;

    // Busy: a drop then, and one from before the Enter, are held both.
    let (before, _) = drop_one(&d, &mut owner, terminal, "three.png").await;
    owner.call("terminal.input", json!({"terminal": terminal, "data": "\u{3}sleep 4000\r"})).await;
    let busy = agents::tab_when(&d, terminal, |t| t["agent"]["status"] == "busy").await;
    assert_eq!(busy["agent"]["status"], "busy", "{busy}");
    let (during, _) = drop_one(&d, &mut owner, terminal, "four.png").await;
    for id in [&before, &during] {
        assert!(!typed(&mut owner, terminal, id, false).await);
    }
    let log = log_of(&folder);
    assert!(!log.contains("three.png") && !log.contains("four.png"), "{log}");
}
