//! After a pairing, an invite, two redeems and a revoke, no secret or credential appears anywhere it could leak: the
//! daemon's stderr, `access.log`, the store's files, or any frame sent to another owner connection or to the guest.
//! A link appears only in the answer to the connection that asked for it.

mod common;

use std::time::Duration;

use common::*;
use serde_json::json;

fn files_under(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap().map_while(Result::ok) {
        let path = entry.path();
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            files_under(&path, out);
        } else if kind.is_file() {
            out.push(path);
        }
    }
}

#[tokio::test]
async fn no_secret_or_credential_is_written_or_sent_anywhere_else() {
    let folder = Folder::new("nosecret");
    let mut d = Daemon::start(&folder.0);

    let mut asker = tcp(&d).await;
    asker.hello(&d.token).await;
    let mut other_owner = tcp(&d).await;
    other_owner.hello(&d.token).await;

    let project = asker.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let pair_link = asker.call("access.pairLink", json!({})).await["result"]["link"].as_str().unwrap().to_string();
    let invite = asker
        .call(
            "access.invite",
            json!({"project": project, "name": "Dana", "scope": "all", "tabs": [], "expires": "day"}),
        )
        .await;
    let invite_link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let device_credential = credential(&redeem(&d, "pair", &secret(&pair_link)).await);
    let guest_credential = credential(&redeem(&d, "invite", &secret(&invite_link)).await);

    let mut browser = tcp(&d).await;
    browser.hello(&device_credential).await;

    // A desktop window: a ticket and an approval from the local socket, spent by the window's pairLink.
    let mut shell = unix(&d).await;
    shell.hello("").await;
    let ticket = shell.call("access.windowTicket", json!({})).await["result"]["ticket"].as_str().unwrap().to_string();
    let approval = shell.call("access.approve", json!({"what": {"kind": "pair"}})).await;
    let approval = approval["result"]["approval"].as_str().unwrap_or_else(|| panic!("{approval}")).to_string();
    let mut window = tcp(&d).await;
    window.hello(&ticket).await;
    let window_link = window.call("access.pairLink", json!({"approval": approval})).await;
    let window_link = window_link["result"]["link"].as_str().unwrap_or_else(|| panic!("{window_link}")).to_string();
    let mut guest = tcp(&d).await;
    let welcome = guest.hello(&guest_credential).await;
    let guest_id = welcome["principal"]["guest"].as_str().unwrap().to_string();
    guest.drain(Duration::from_millis(200)).await;
    let removed = asker.call("access.removeGuest", json!({"guest": guest_id})).await;
    assert!(removed.get("result").is_some(), "{removed}");
    for ws in [&mut other_owner, &mut browser] {
        ws.drain(Duration::from_millis(300)).await;
    }
    asker.drain(Duration::from_millis(100)).await;
    let _ = guest.next_text().await;
    d.stop();

    let secrets = [
        secret(&pair_link),
        secret(&invite_link),
        device_credential.clone(),
        guest_credential.clone(),
        ticket.clone(),
        approval.clone(),
        secret(&window_link),
    ];
    let mut places: Vec<(String, Vec<u8>)> = vec![("stderr".into(), d.stderr.lock().unwrap().clone().into_bytes())];
    let mut files = Vec::new();
    files_under(&d.data, &mut files);
    assert!(files.iter().any(|f| f.ends_with("access.log")), "{files:?}");
    for f in files {
        // The token file holds this Mac's token by design; it is checked as a secret everywhere else.
        if f.ends_with("local-token") {
            continue;
        }
        places.push((f.display().to_string(), std::fs::read(&f).unwrap()));
    }
    for (name, frames) in
        [("the other owner", &other_owner.seen), ("the browser", &browser.seen), ("the guest", &guest.seen)]
    {
        places.push((name.into(), frames.join("\n").into_bytes()));
    }
    let local = d.token.clone();
    for (place, bytes) in &places {
        let text = String::from_utf8_lossy(bytes);
        for s in secrets.iter().chain([&local]) {
            assert!(!text.contains(s.as_str()), "a secret or credential in {place}");
        }
        assert!(!text.contains("/open#") && !text.contains("/join#"), "a link in {place}");
    }
    // Each use is logged, without the secret (checked above).
    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap();
    for event in ["window-ticket", "ticket-signed-in", "approved", "approval-spent"] {
        assert!(log.contains(&format!("\"event\":\"{event}\"")), "no {event} line: {log}");
    }
    // The asker saw each link exactly once: in its own answers.
    let asked = asker.seen.join("\n");
    assert_eq!(asked.matches(&secret(&pair_link)).count(), 1);
    assert_eq!(asked.matches(&secret(&invite_link)).count(), 1);
    assert!(!asked.contains(&device_credential) && !asked.contains(&guest_credential));
}
