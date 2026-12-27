//! A file's bytes over HTTP (ADR 0058), against a real daemon: `files.read` answers a token on the socket, `GET
//! /d/<token>` the bytes, once, and nothing else but an empty 204. `files.save` answers one too, and `PUT /u/<token>` saves
//! the text sent with it.

use serde_json::{Value, json};

mod common;
mod plugins;
use common::*;

/// A daemon with one project holding `a.html`, its owner's connection, and the project's id.
async fn started(tag: &str) -> (Folder, Daemon, Ws<tokio::net::TcpStream>, String) {
    let folder = Folder::new(tag);
    let project = folder.0.join("project");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("a.html"), "<script>1</script>").unwrap();
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let added = owner.call("project.add", json!({"folder": project})).await;
    let id = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    (folder, d, owner, id)
}

async fn open(owner: &mut Ws<tokio::net::TcpStream>, project: &str, path: &str) -> Value {
    let opened = owner.call("files.open", json!({"project": project, "path": path})).await;
    assert!(opened.get("result").is_some(), "{opened}");
    opened["result"]["file"].clone()
}

async fn token(owner: &mut Ws<tokio::net::TcpStream>, file: &Value) -> String {
    let read = json!({"file": file["id"], "generation": file["generation"], "form": "bytes"});
    let read = owner.call("files.read", read).await;
    read["result"]["bytes"]["token"].as_str().unwrap_or_else(|| panic!("{read}")).to_string()
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap()
}

fn at(d: &Daemon, token: &str) -> String {
    format!("http://localhost:{}/d/{token}", d.port)
}

#[tokio::test]
async fn a_token_gives_the_bytes_once_and_never_a_page() {
    let (_folder, d, mut owner, project) = started("files-once").await;
    let file = open(&mut owner, &project, "a.html").await;
    let url = at(&d, &token(&mut owner, &file).await);
    let http = http();
    let head = http.head(&url).send().await.unwrap();
    assert_eq!(head.status(), 204, "a HEAD spends nothing");
    // Nor does a page of another origin, or another name of this computer.
    let foreign = http.get(&url).header("origin", "http://evil.example").send().await.unwrap();
    assert_eq!(foreign.status(), 403);
    let alias = http.get(url.replace("localhost", "127.0.0.1")).send().await.unwrap();
    assert_eq!((alias.status().as_u16(), alias.headers().get("location")), (403, None));

    let got = http.get(&url).header("origin", d.origin()).send().await.unwrap();
    assert_eq!(got.status(), 200);
    let header = |name: &str| got.headers().get(name).map(|v| v.to_str().unwrap().to_string()).unwrap_or_default();
    assert_eq!(header("content-type"), "application/octet-stream", "HTML of a project is no page of ours");
    assert_eq!(header("content-disposition"), "attachment");
    assert!(header("content-security-policy").starts_with("sandbox; default-src 'none'"));
    assert_eq!((header("cache-control").as_str(), header("content-length").as_str()), ("no-store", "18"));
    assert_eq!(header("access-control-allow-origin"), "");
    assert_eq!(got.text().await.unwrap(), "<script>1</script>");

    for url in [url, at(&d, "nope"), at(&d, &"A".repeat(43))] {
        let nothing = http.get(&url).send().await.unwrap();
        assert_eq!(nothing.status(), 204);
        assert!(nothing.bytes().await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn of_two_requests_with_one_token_one_reads() {
    let (_folder, d, mut owner, project) = started("files-race").await;
    let file = open(&mut owner, &project, "a.html").await;
    let http = http();
    for _ in 0..5 {
        let url = at(&d, &token(&mut owner, &file).await);
        let all = futures_util::future::join_all((0..8).map(|_| http.get(&url).send())).await;
        let read = all.into_iter().filter(|r| r.as_ref().unwrap().status() == 200).count();
        assert_eq!(read, 1);
    }
}

#[tokio::test]
async fn a_token_is_dead_after_its_connection_and_after_the_file_changed() {
    let (folder, d, mut owner, project) = started("files-dead").await;
    let file = open(&mut owner, &project, "a.html").await;
    let http = http();
    let url = at(&d, &token(&mut owner, &file).await);
    std::fs::write(folder.0.join("project/a.html"), "short").unwrap();
    assert_eq!(http.get(&url).send().await.unwrap().status(), 204, "not the file that was told of");

    let mut other = tcp(&d).await;
    other.hello(&d.token).await;
    let (gone, stays) = (at(&d, &token(&mut other, &file).await), at(&d, &token(&mut owner, &file).await));
    drop(other);
    // The daemon hears of the end a moment later.
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(http.get(&gone).send().await.unwrap().status(), 204);
    assert_eq!(http.get(&stays).send().await.unwrap().status(), 200);
}

/// A file written anew under a token, longer and in place, is not the one that was told of; one that only grew is.
#[tokio::test]
async fn a_token_never_gives_the_bytes_of_another_revision() {
    let (folder, d, mut owner, project) = started("files-anew").await;
    let file = open(&mut owner, &project, "a.html").await;
    let path = folder.0.join("project/a.html");
    let get = async |token: &str| match http().get(at(&d, token)).send().await {
        Ok(got) => got.text().await.ok(),
        Err(_) => None,
    };
    let grown = token(&mut owner, &file).await;
    std::fs::write(&path, "<script>1</script> and more").unwrap();
    assert_eq!(get(&grown).await.as_deref(), Some("<script>1</script>"));
    let anew = token(&mut owner, &file).await;
    std::fs::write(&path, "<b>something else, and longer</b>").unwrap();
    assert_eq!(get(&anew).await, None, "a broken answer, never a whole one");
}

/// Reads until the answer is no longer 429, with a new token each time: a slot is given back a moment after its read ends.
async fn read_once_free(owner: &mut Ws<tokio::net::TcpStream>, d: &Daemon, file: &Value) -> reqwest::Response {
    for _ in 0..100 {
        let got = http().get(at(d, &token(owner, file).await)).send().await.unwrap();
        if got.status() != 429 {
            return got;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("no slot came back");
}

/// Eight reads at once a connection, 32 in all. Each keeps its slot until its body ends or its connection does.
#[tokio::test]
async fn reads_at_once_are_limited_and_their_slots_come_back() {
    let (folder, d, mut owner, project) = started("files-slots").await;
    // More than the system holds on its way, so that a body nobody takes does not end.
    std::fs::File::create(folder.0.join("project/big")).unwrap().set_len(12 << 20).unwrap();
    let file = open(&mut owner, &project, "big").await;
    let http = http();
    let mut held = Vec::new();
    for _ in 0..8 {
        let got = http.get(at(&d, &token(&mut owner, &file).await)).send().await.unwrap();
        assert_eq!(got.status(), 200);
        held.push(got);
    }
    let ninth = at(&d, &token(&mut owner, &file).await);
    let busy = http.get(&ninth).send().await.unwrap();
    assert_eq!(busy.status(), 429);
    let said: Value = serde_json::from_slice(&busy.bytes().await.unwrap()).unwrap();
    assert_eq!(said["error"]["code"], "limited");
    // One is read to its end, and its slot is free. The token that heard 429 stays spent.
    assert_eq!(held.pop().unwrap().bytes().await.unwrap().len(), 12 << 20);
    held.push(read_once_free(&mut owner, &d, &file).await);
    assert_eq!(http.get(&ninth).send().await.unwrap().status(), 204);

    // Three more connections take the rest of the 32: a fifth has no share left to take, until one of them ends.
    let mut others = Vec::new();
    for _ in 0..3 {
        let mut other = tcp(&d).await;
        other.hello(&d.token).await;
        for _ in 0..8 {
            let got = http.get(at(&d, &token(&mut other, &file).await)).send().await.unwrap();
            assert_eq!(got.status(), 200);
            held.push(got);
        }
        others.push(other);
    }
    let mut fifth = tcp(&d).await;
    fifth.hello(&d.token).await;
    let busy = http.get(at(&d, &token(&mut fifth, &file).await)).send().await.unwrap();
    assert_eq!(busy.status(), 429);
    // Its bodies are still in our hands: only the connection's end gives their slots back.
    drop(others.pop());
    assert_eq!(read_once_free(&mut fifth, &d, &file).await.status(), 200);
    drop(held);
}

/// A window that goes away takes the read under way with it.
#[tokio::test]
async fn a_read_under_way_ends_with_its_connection() {
    let (folder, d, mut owner, project) = started("files-cut").await;
    std::fs::File::create(folder.0.join("project/big")).unwrap().set_len(60 << 20).unwrap();
    let file = open(&mut owner, &project, "big").await;
    let url = at(&d, &token(&mut owner, &file).await);
    let mut got = http().get(&url).send().await.unwrap();
    assert_eq!(got.status(), 200);
    assert!(got.chunk().await.unwrap().is_some());
    drop(owner);
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let mut read = 0;
    let ended = loop {
        match got.chunk().await {
            Ok(Some(c)) => read += c.len(),
            Ok(None) => break Ok(()),
            Err(e) => break Err(e),
        }
    };
    assert!(ended.is_err() && read < 60 << 20, "{read} bytes, {ended:?}");
}

// ---- saving -------------------------------------------------------------------------------------------------------

type Window = Ws<tokio::net::TcpStream>;

/// [`started`], with a plugin that opens every text file and may change it.
async fn with_editor(tag: &str) -> (Folder, Daemon, Window, Value) {
    let (folder, d, mut owner, project) = started(tag).await;
    let plugin = plugins::editor_plugin(&folder.0.join("editor"));
    let approved = plugins::link_and_approve(&d, &plugin, Some(&project)).await;
    assert!(approved.get("result").is_some(), "{approved}");
    let file = open(&mut owner, &project, "a.html").await;
    assert_eq!(file["opener"]["plugin"], "dev.test.editor", "{file}");
    (folder, d, owner, file)
}

/// Asks to save over what is there now: the address of the text, and the save's number.
async fn begin(owner: &mut Window, d: &Daemon, file: &Value) -> (String, Value) {
    let mut params = json!({"file": file["id"], "generation": file["generation"]});
    let read = owner.call("files.read", params.clone()).await;
    params["revision"] = read["result"]["revision"].clone();
    let begun = owner.call("files.save", params).await;
    let token = begun["result"]["token"].as_str().unwrap_or_else(|| panic!("{read} {begun}"));
    (format!("http://localhost:{}/u/{token}", d.port), begun["result"]["save"].clone())
}

/// Sends a text: the status, and the answer.
async fn put(d: &Daemon, url: &str, text: impl Into<reqwest::Body>) -> (u16, Value) {
    let got = http().put(url).header("origin", d.origin()).body(text).send().await.unwrap();
    (got.status().as_u16(), serde_json::from_slice(&got.bytes().await.unwrap()).unwrap_or(Value::Null))
}

/// A `PUT` that says of its body what `framed` says and stops after `sent`, written by hand; the socket, still open.
async fn by_hand(d: &Daemon, url: &str, framed: &str, sent: &[u8]) -> tokio::net::TcpStream {
    use tokio::io::AsyncWriteExt as _;
    let mut raw = tokio::net::TcpStream::connect(("127.0.0.1", d.port)).await.unwrap();
    let path = &url[url.find("/u/").unwrap()..];
    let head =
        format!("PUT {path} HTTP/1.1\r\nHost: localhost:{}\r\nOrigin: {}\r\n{framed}\r\n\r\n", d.port, d.origin());
    raw.write_all(head.as_bytes()).await.unwrap();
    raw.write_all(sent).await.unwrap();
    raw
}

/// The answer on such a socket. An answer may come before the whole text is there, and the daemon then hangs up: a client
/// that goes on sending can meet a closed socket and never read it (reqwest does, now and then).
async fn answer(raw: tokio::net::TcpStream) -> (u16, Value) {
    use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _};
    let (mut from, mut head) = (tokio::io::BufReader::new(raw), String::new());
    while from.read_line(&mut head).await.unwrap() > 2 {}
    let head = head.to_ascii_lowercase();
    let field = |name: &str| head.lines().find_map(|l| l.strip_prefix(name)).map(str::trim);
    let mut body = vec![0; field("content-length:").map_or(0, |n| n.parse().unwrap())];
    from.read_exact(&mut body).await.unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

/// The names in the project's folder, and what `a.html` says.
fn there(folder: &Folder) -> (Vec<String>, String) {
    let project = folder.0.join("project");
    let names = std::fs::read_dir(&project).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap());
    (names.collect(), std::fs::read_to_string(project.join("a.html")).unwrap())
}

const BEFORE: &str = "<script>1</script>";

fn untouched(folder: &Folder) {
    assert_eq!(there(folder), (vec!["a.html".to_string()], BEFORE.to_string()));
}

/// The next `files.changed` a connection hears, within `ms`.
async fn changed(window: &mut Window, ms: u64) -> Option<Value> {
    let next = async {
        loop {
            let v = window.next_text().await?;
            if v["topic"] == "files.changed" {
                return Some(v["data"].clone());
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_millis(ms), next).await.ok().flatten()
}

#[tokio::test]
async fn a_text_is_saved_once_and_every_window_hears_of_it() {
    let (folder, d, mut owner, file) = with_editor("save-once").await;
    let mut other = tcp(&d).await;
    other.hello(&d.token).await;
    let (url, save) = begin(&mut owner, &d, &file).await;
    // Another origin spends nothing, and neither does another method; the token is no token for reading.
    let evil = http().put(&url).header("origin", "http://evil.example").body("x").send().await.unwrap();
    let none = http().put(&url).body("x").send().await.unwrap();
    assert_eq!((evil.status().as_u16(), none.status().as_u16()), (403, 403));
    assert_ne!(http().get(&url).send().await.unwrap().status(), 200);
    assert_eq!(http().get(url.replace("/u/", "/d/")).send().await.unwrap().status(), 204);
    untouched(&folder);

    let (status, saved) = put(&d, &url, "new").await;
    assert_eq!((status, &saved["size"]), (200, &json!(3)), "{saved}");
    assert_eq!(there(&folder), (vec!["a.html".to_string()], "new".to_string()));
    for window in [&mut owner, &mut other] {
        let told = changed(window, 5000).await.unwrap();
        let (id, generation) = (&file["id"], &file["generation"]);
        assert_eq!(told, json!({"project": file["project"], "file": id, "generation": generation, "save": save}));
        assert_eq!(changed(window, 700).await, None, "once, and not as somebody else's");
    }
    let read = json!({"file": file["id"], "generation": file["generation"]});
    assert_eq!(owner.call("files.read", read).await["result"]["revision"], saved["revision"]);
    for url in [url, format!("http://localhost:{}/u/nope", d.port)] {
        assert_eq!(put(&d, &url, "again").await, (204, Value::Null));
    }
    assert_eq!(there(&folder).1, "new");
    // An agent's write is told without a number.
    std::fs::write(folder.0.join("project/a.html"), "an agent's").unwrap();
    let told = changed(&mut other, 5000).await.unwrap();
    assert_eq!((&told["file"], told.get("save")), (&file["id"], None));
}

#[tokio::test]
async fn of_two_texts_with_one_token_one_is_saved() {
    let (folder, d, mut owner, file) = with_editor("save-race").await;
    for round in 0..5 {
        let (url, _) = begin(&mut owner, &d, &file).await;
        let all = (0..8).map(|i| put(&d, &url, format!("{round} {i}")));
        let all = futures_util::future::join_all(all).await;
        let won: Vec<_> = (0..8).filter(|i| all[*i].0 == 200).collect();
        assert_eq!(won.len(), 1, "{all:?}");
        assert_eq!(there(&folder).1, format!("{round} {}", won[0]));
    }
}

/// Whatever is wrong with a text, or stops it on its way: the file is as it was, and nothing lies beside it.
#[tokio::test]
async fn a_text_that_does_not_come_whole_changes_nothing() {
    let (folder, d, mut owner, file) = with_editor("save-cut").await;
    let wait = async |ms| tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    // Cut off half way, by the browser's end.
    let (url, _) = begin(&mut owner, &d, &file).await;
    let raw = by_hand(&d, &url, "Content-Length: 1000", b"half of the te").await;
    wait(200).await;
    untouched(&folder);
    drop(raw);
    wait(300).await;
    assert_eq!(put(&d, &url, "again").await.0, 204, "the token is spent");
    // Longer than is allowed, and without a length: both said at once, before a byte of the text. And not UTF-8.
    let (url, _) = begin(&mut owner, &d, &file).await;
    let too_long = format!("Content-Length: {}", (5 << 20) + 1);
    let (status, why) = answer(by_hand(&d, &url, &too_long, b"").await).await;
    assert_eq!((status, &why["error"]["reason"]), (413, &json!("tooBig")));
    let (url, _) = begin(&mut owner, &d, &file).await;
    assert_eq!(answer(by_hand(&d, &url, "Transfer-Encoding: chunked", b"").await).await.0, 411);
    let (url, _) = begin(&mut owner, &d, &file).await;
    let (status, why) = put(&d, &url, &b"caf\xe9"[..]).await;
    assert_eq!((status, &why["error"]["reason"]), (400, &json!("notUtf8")));
    // Written by somebody while the text was on its way.
    let (url, _) = begin(&mut owner, &d, &file).await;
    std::fs::write(folder.0.join("project/a.html"), "an agent's words..").unwrap();
    let (status, why) = put(&d, &url, "mine").await;
    assert_eq!((status, &why["error"]["reason"]), (409, &json!("stale")), "{why}");
    assert_eq!(there(&folder), (vec!["a.html".to_string()], "an agent's words..".to_string()));
    std::fs::write(folder.0.join("project/a.html"), BEFORE).unwrap();
    // The most there is goes through.
    let (url, _) = begin(&mut owner, &d, &file).await;
    assert_eq!(put(&d, &url, vec![b'a'; 5 << 20]).await.0, 200);
}

/// A window that goes away takes its saves with it: the token it did not use, and the text still on its way.
#[tokio::test]
async fn a_save_dies_with_its_connection() {
    let (folder, d, mut owner, file) = with_editor("save-dead").await;
    let (unused, _) = begin(&mut owner, &d, &file).await;
    let (under_way, _) = begin(&mut owner, &d, &file).await;
    let mut raw = by_hand(&d, &under_way, "Content-Length: 4", b"ne").await;
    drop(owner);
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(put(&d, &unused, "new").await.0, 204);
    use tokio::io::AsyncWriteExt as _;
    let _ = raw.write_all(b"w!").await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    untouched(&folder);
}

/// What a save left when the daemon ended in the middle of it is gone after the next start.
#[tokio::test]
async fn a_start_removes_what_a_save_left() {
    let (folder, mut d, owner, _) = with_editor("save-left").await;
    drop(owner);
    d.stop();
    let (name, theirs) = (".al-0123456789abcdef.tmp", ".al-0000000000000000.tmp");
    let project = folder.0.join("project");
    for name in [name, theirs] {
        std::fs::write(project.join(name), "half a te").unwrap();
    }
    let db = rusqlite::Connection::open(d.data.join("agentloft.db")).unwrap();
    let sql = "INSERT INTO save_temps (root, folder, name) VALUES (?1, '', ?2)";
    db.execute(sql, [project.to_str().unwrap(), name]).unwrap();
    drop(db);
    let _again = Daemon::start(&folder.0);
    let end = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while project.join(name).exists() {
        assert!(std::time::Instant::now() < end, "still there");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(project.join(theirs).exists(), "nobody recorded that one");
}
