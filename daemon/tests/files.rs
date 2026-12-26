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
