//! A view's page through its ticket, end to end: a backend opens a view, the owner's window attaches it, and the URL
//! it is given loads the page from the plugin's folder; nothing else of the package, and nothing once the ticket's
//! holder is gone. The ticket never reaches `access.log` or stderr.

mod common;
mod plugins;

use common::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// `GET path` on the daemon's port: the status, the headers (names lower-cased) and the body.
async fn get(d: &Daemon, path: &str) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", d.port)).await.unwrap();
    let head = format!("GET {path} HTTP/1.1\r\nHost: localhost:{}\r\nConnection: close\r\n\r\n", d.port);
    s.write_all(head.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    tokio::time::timeout(WAIT, s.read_to_end(&mut out)).await.unwrap().unwrap();
    let split = out.windows(4).position(|w| w == b"\r\n\r\n").expect("a response head");
    let head = String::from_utf8_lossy(&out[..split]).to_string();
    let mut lines = head.lines();
    let status = lines.next().unwrap().split(' ').nth(1).unwrap().parse().unwrap();
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    (status, headers, out[split + 4..].to_vec())
}

/// The reach plugin with a view `v` (a tab) whose page is `views/v/index.html`, and a dotfile beside it.
fn view_plugin(dir: &std::path::Path) {
    plugins::reach_plugin(dir, json!({}));
    let mut manifest: Value = serde_json::from_slice(&std::fs::read(dir.join("plugin.json")).unwrap()).unwrap();
    manifest["contributes"]["views"] =
        json!([{"id": "v", "page": "views/v/index.html", "hosts": ["tab"], "title": "V"}]);
    std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
    std::fs::create_dir_all(dir.join("views/v")).unwrap();
    std::fs::write(dir.join("views/v/index.html"), "<p>hello</p>").unwrap();
    std::fs::write(dir.join("views/v/.env"), "TOKEN=planted").unwrap();
}

#[tokio::test]
#[ignore = "the backend is driven by its command, and command.run is not built yet"]
async fn a_view_page_loads_through_its_ticket() {
    let folder = Folder::new("view-routes");
    let d = plugins::start(&folder.0, json!({}));
    let mut owner = plugins::owner(&d).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let dir = folder.0.join("plugin");
    view_plugin(&dir);
    let approved = plugins::link_and_approve(&d, &dir, Some(&project)).await;
    assert!(approved["result"].is_object(), "{approved}");

    let opened = plugins::reach(&d, &project, "views.open", json!([{"view": "v", "host": "tab"}])).await;
    let placement = opened["result"]["placement"].clone();
    assert!(placement.is_u64(), "{opened}");
    let attached = owner.call("view.attach", json!({"placement": placement})).await;
    let url = attached["result"]["url"].as_str().unwrap_or_else(|| panic!("{attached}")).to_string();
    let (path, fragment) = url.split_once('#').expect("the nonce in a fragment");
    assert!(fragment.starts_with("al="), "{url}");
    let ticket = path.strip_prefix("/v/").and_then(|r| r.split_once('/')).map(|(t, _)| t.to_string()).unwrap();

    let (status, headers, body) = get(&d, path).await;
    assert_eq!((status, body.as_slice()), (200, &b"<p>hello</p>"[..]), "{url}");
    let header = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
    let csp = header("content-security-policy").unwrap();
    assert!(csp.starts_with("sandbox allow-scripts; default-src 'none'; script-src"), "{csp}");
    assert!(csp.contains(&format!("{}/v/{ticket}/dev.test.reach@1.0.0/", d.origin())), "{csp}");
    assert_eq!(header("cache-control").as_deref(), Some("no-store"));

    let beside = path.replace("index.html", ".env");
    assert_eq!(get(&d, &beside).await.0, 404, "a dotfile");
    assert_eq!(get(&d, &path.replace("views/v/index.html", "main.ts")).await.0, 404, "the backend's code");
    assert_eq!(get(&d, &path.replace("@1.0.0", "@0.9.0")).await.0, 404, "another version");

    // Turned off in its one project: the ticket is dead.
    let off = owner.call("plugin.disable", json!({"plugin": "dev.test.reach", "project": project})).await;
    if off["result"].is_object() {
        assert_eq!(get(&d, path).await.0, 404, "disabled: {off}");
    }

    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap_or_default();
    assert!(!log.contains(&ticket) && !log.contains("/v/"), "access.log: {log}");
    assert!(!d.stderr.lock().unwrap().contains(&ticket), "stderr");
}
