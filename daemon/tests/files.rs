//! A file's bytes over HTTP (ADR 0058), against a real daemon: `files.read` answers a token on the socket, `GET
//! /d/<token>` the bytes, once, and nothing else but an empty 204.

use serde_json::{Value, json};

mod common;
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
