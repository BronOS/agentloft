//! Downloads (design 020, section 8), against a real daemon: `files.download` answers a token on the socket, and `GET
//! /d/<token>` a file, or a folder as a .zip, for as long as the device and its connection may have it.

use std::time::Duration;

use serde_json::{Value, json};

mod common;
use common::*;

type Window = Ws<tokio::net::TcpStream>;

async fn started(tag: &str) -> (Folder, Daemon, Window, String) {
    let folder = Folder::new(tag);
    let project = folder.0.join("project");
    std::fs::create_dir_all(project.join("docs/.git")).unwrap();
    std::fs::write(project.join("docs/Отчёт \"1\".md"), "report").unwrap();
    std::fs::write(project.join("docs/.git/config"), "SECRET").unwrap();
    // More than the system holds on its way.
    std::fs::File::create(project.join("big")).unwrap().set_len(200 << 20).unwrap();
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let added = owner.call("project.add", json!({"folder": project})).await;
    let id = added["result"]["id"].as_str().unwrap_or_else(|| panic!("{added}")).to_string();
    (folder, d, owner, id)
}

/// The address of a download, and its number.
async fn download(d: &Daemon, window: &mut Window, project: &str, path: &str) -> (String, Value) {
    let got = window.call("files.download", json!({"project": project, "path": path})).await;
    let token = got["result"]["token"].as_str().unwrap_or_else(|| panic!("{got}"));
    (format!("http://localhost:{}/d/{token}", d.port), got["result"]["download"].clone())
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap()
}

/// How a download ended, as the window was told.
async fn end_of(window: &mut Window, download: &Value) -> Value {
    loop {
        let told = window.next_text().await.expect("an open socket");
        let data = &told["data"];
        if told["topic"] == "files.download.progress" && data["download"] == *download && data["state"] != "running" {
            return data.clone();
        }
    }
}

/// Reads on until the body ends or breaks off: how much came, and whether that was all.
async fn rest(mut got: reqwest::Response) -> (usize, bool) {
    let mut read = 0;
    loop {
        match got.chunk().await {
            Ok(Some(chunk)) => read += chunk.len(),
            Ok(None) => return (read, true),
            Err(_) => return (read, false),
        }
    }
}

#[tokio::test]
async fn a_file_and_a_folder_come_as_a_download_and_never_as_a_page() {
    let (_folder, d, mut owner, project) = started("down-both").await;
    let exact = "%D0%9E%D1%82%D1%87%D1%91%D1%82%20%221%22.md";
    for (path, name, length) in [
        ("docs/Отчёт \"1\".md", format!("filename=\"_____ _1_.md\"; filename*=UTF-8''{exact}"), Some("6")),
        ("docs", "filename=\"docs.zip\"; filename*=UTF-8''docs.zip".to_string(), None),
    ] {
        let (url, number) = download(&d, &mut owner, &project, path).await;
        let foreign = http().get(&url).header("origin", "http://evil.example").send().await.unwrap();
        assert_eq!(foreign.status(), 403);
        assert_eq!(http().head(&url).send().await.unwrap().status(), 204, "a HEAD spends nothing");
        let got = http().get(&url).send().await.unwrap();
        assert_eq!(got.status(), 200);
        let header = |name: &str| got.headers().get(name).map(|v| v.to_str().unwrap().to_string());
        assert_eq!(header("content-disposition"), Some(format!("attachment; {name}")));
        assert_eq!(header("content-type").as_deref(), Some("application/octet-stream"));
        assert_eq!(header("content-length").as_deref(), length);
        assert!(header("content-security-policy").unwrap().starts_with("sandbox; default-src 'none'"));
        assert_eq!(header("x-content-type-options").as_deref(), Some("nosniff"));
        let bytes = got.bytes().await.unwrap();
        if path == "docs" {
            assert!(bytes.starts_with(b"PK\x03\x04") && !bytes.windows(4).any(|w| w == b".git"));
        } else {
            assert_eq!(bytes, "report");
        }
        assert_eq!(end_of(&mut owner, &number).await["state"], "done");
        let again = http().get(&url).send().await.unwrap();
        assert_eq!((again.status().as_u16(), again.bytes().await.unwrap().len()), (204, 0), "once");
    }
}

/// What the person takes back takes its downloads with it: a device that is removed gets no more of one under way, and
/// nothing for a token it still has.
#[tokio::test]
async fn a_removed_device_gets_no_more() {
    let (_folder, d, mut owner, project) = started("down-revoked").await;
    let link = owner.call("access.pairLink", json!({})).await;
    let link = link["result"]["link"].as_str().unwrap_or_else(|| panic!("{link}")).to_string();
    let mut lost = tcp(&d).await;
    let welcome = lost.hello(&credential(&redeem(&d, "pair", &secret(&link)).await)).await;
    let device = welcome["principal"]["device"].as_str().unwrap_or_else(|| panic!("{welcome}")).to_string();
    let (runs, _) = download(&d, &mut lost, &project, "big").await;
    let (waits, _) = download(&d, &mut lost, &project, "docs").await;
    let mut got = http().get(&runs).send().await.unwrap();
    assert!(got.chunk().await.unwrap().is_some());

    let removed = owner.call("access.removeDevice", json!({"device": device})).await;
    assert!(removed.get("result").is_some(), "{removed}");
    assert_eq!(http().get(&waits).send().await.unwrap().status(), 204);
    let (read, whole) = rest(got).await;
    assert!(!whole && read < 200 << 20, "{read}");
}

#[tokio::test]
async fn a_download_ends_with_its_window_and_when_the_person_says_so() {
    let (_folder, d, mut owner, project) = started("down-gone").await;
    let (url, number) = download(&d, &mut owner, &project, "big").await;
    let mut got = http().get(&url).send().await.unwrap();
    assert!(got.chunk().await.unwrap().is_some());
    let done = owner.call("files.cancelDownload", json!({"download": number})).await;
    assert!(done.get("result").is_some(), "{done}");
    assert!(!rest(got).await.1);

    // The browser stops taking it: the window hears that too, and the place is free again.
    let (url, number) = download(&d, &mut owner, &project, "big").await;
    let mut got = http().get(&url).send().await.unwrap();
    assert!(got.chunk().await.unwrap().is_some());
    drop(got);
    assert_eq!(end_of(&mut owner, &number).await["state"], "cancelled");

    let (url, _) = download(&d, &mut owner, &project, "big").await;
    let mut got = http().get(&url).send().await.unwrap();
    assert!(got.chunk().await.unwrap().is_some());
    drop(owner);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!rest(got).await.1);
}

#[tokio::test]
async fn a_guest_gets_none() {
    let (_folder, d, mut owner, project) = started("down-guest").await;
    let invite = json!({"project": project, "name": "Dana", "scope": "all", "tabs": [], "expires": "day"});
    let invite = owner.call("access.invite", invite).await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let mut guest = tcp(&d).await;
    guest.hello(&credential(&redeem(&d, "invite", &secret(&link)).await)).await;
    let refused = guest.call("files.download", json!({"project": project, "path": "big"})).await;
    assert_eq!(refused["error"]["code"], "refused", "{refused}");
    // Nor does it hear of the owner's.
    let (url, number) = download(&d, &mut owner, &project, "docs").await;
    http().get(&url).send().await.unwrap().bytes().await.unwrap();
    end_of(&mut owner, &number).await;
    guest.drain(Duration::from_millis(300)).await;
    assert!(!guest.seen.join("\n").contains("files.download.progress"));
}
