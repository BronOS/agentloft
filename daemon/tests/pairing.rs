//! Only the trusted device widens access: the token file's device and the local shell may make a pairing link; a
//! paired browser (an owner, but not trusted) may not.

mod common;

use common::*;
use serde_json::json;

#[tokio::test]
async fn only_the_trusted_device_and_the_local_shell_make_pairing_links() {
    let folder = Folder::new("pairing");
    let d = Daemon::start(&folder.0);

    let mut mac = tcp(&d).await;
    assert_eq!(mac.hello(&d.token).await["type"], "welcome");
    let link = mac.call("access.pairLink", json!({})).await;
    let link = link["result"]["link"].as_str().unwrap_or_else(|| panic!("{link}")).to_string();
    assert!(link.starts_with(&format!("{}/open#", d.origin())), "{link}");

    let mut shell = unix(&d).await;
    assert_eq!(shell.hello("").await["type"], "welcome");
    let from_shell = shell.call("access.pairLink", json!({})).await;
    assert!(from_shell["result"]["link"].is_string(), "{from_shell}");

    let browser_credential = credential(&redeem(&d, "pair", &secret(&link)).await);
    let mut browser = tcp(&d).await;
    let welcome = browser.hello(&browser_credential).await;
    assert_eq!(welcome["principal"]["kind"], "owner", "{welcome}");
    assert_eq!(welcome["principal"]["trusted"], false, "{welcome}");
    let refused = browser.call("access.pairLink", json!({})).await;
    assert_eq!(refused["error"]["code"], "refused", "{refused}");

    // A paired browser still invites guests and lists access: it is an owner.
    let access = browser.call("state.sync", json!({})).await;
    assert!(access.get("result").is_some(), "{access}");
}

/// Removing a device revokes the invites it left pending, and the access log says so: one `ended` line for each
/// invite, beside the device's own.
#[tokio::test]
async fn a_removed_device_s_pending_invites_each_get_an_ended_line() {
    let folder = Folder::new("pairing-ended");
    let d = Daemon::start(&folder.0);
    let mut mac = tcp(&d).await;
    assert_eq!(mac.hello(&d.token).await["type"], "welcome");
    let project = mac.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let link = mac.call("access.pairLink", json!({})).await;
    let link = link["result"]["link"].as_str().unwrap_or_else(|| panic!("{link}")).to_string();

    let mut browser = tcp(&d).await;
    let welcome = browser.hello(&credential(&redeem(&d, "pair", &secret(&link)).await)).await;
    let device = welcome["principal"]["device"].as_str().unwrap_or_else(|| panic!("{welcome}")).to_string();
    let invite = browser
        .call(
            "access.invite",
            json!({"project": project, "name": "Left", "scope": "all", "tabs": [], "expires": "hour"}),
        )
        .await;
    let invite = invite["result"]["invite"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();

    let removed = mac.call("access.removeDevice", json!({"device": device})).await;
    assert!(removed.get("result").is_some(), "{removed}");
    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap();
    let ended: Vec<&str> = log.lines().filter(|l| l.contains("\"ended\"")).collect();
    assert!(ended.iter().any(|l| l.contains(&format!("device {device}"))), "{ended:?}");
    assert!(ended.iter().any(|l| l.contains(&format!("invite {invite}"))), "the invite's own line: {ended:?}");
}

/// Removing a device ends the guests who came in by its invites (a device is removed when it is lost): the guest's
/// socket is closed with 4403, its credential is refused after, and the access log has its own `ended` line.
#[tokio::test]
async fn a_removed_device_s_guests_end_with_it() {
    let folder = Folder::new("pairing-guests");
    let d = Daemon::start(&folder.0);
    let mut mac = tcp(&d).await;
    assert_eq!(mac.hello(&d.token).await["type"], "welcome");
    let project = mac.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let invite = |name: &str| json!({"project": project, "name": name, "scope": "all", "tabs": [], "expires": "hour"});
    let link = mac.call("access.pairLink", json!({})).await;
    let link = link["result"]["link"].as_str().unwrap_or_else(|| panic!("{link}")).to_string();

    let mut browser = tcp(&d).await;
    let welcome = browser.hello(&credential(&redeem(&d, "pair", &secret(&link)).await)).await;
    let device = welcome["principal"]["device"].as_str().unwrap_or_else(|| panic!("{welcome}")).to_string();
    let theirs = browser.call("access.invite", invite("Theirs")).await;
    let theirs = credential(&redeem(&d, "invite", &secret(theirs["result"]["link"].as_str().unwrap())).await);
    let mine = mac.call("access.invite", invite("Mine")).await;
    let mine = credential(&redeem(&d, "invite", &secret(mine["result"]["link"].as_str().unwrap())).await);

    let mut guest = tcp(&d).await;
    let welcome = guest.hello(&theirs).await;
    let guest_id = welcome["principal"]["guest"].as_str().unwrap_or_else(|| panic!("{welcome}")).to_string();
    let mut other = tcp(&d).await;
    assert_eq!(other.hello(&mine).await["type"], "welcome");

    let removed = mac.call("access.removeDevice", json!({"device": device})).await;
    assert!(removed.get("result").is_some(), "{removed}");
    let closing = async { while guest.next_text().await.is_some() {} };
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), closing).await;
    assert_eq!(guest.closed, Some(agentloft_protocol::close::ACCESS_REMOVED), "the guest's socket ends with 4403");
    let mut again = tcp(&d).await;
    let refused = again.hello(&theirs).await;
    assert_ne!(refused["type"], "welcome", "its credential is refused: {refused}");

    // A guest invited by another device stays.
    let state = other.call("state.sync", json!({})).await;
    assert!(state.get("result").is_some(), "the Mac's guest is still in: {state}");
    let log = std::fs::read_to_string(d.data.join("access.log")).unwrap();
    let ended: Vec<&str> = log.lines().filter(|l| l.contains("\"ended\"")).collect();
    assert!(ended.iter().any(|l| l.contains(&format!("guest {guest_id} (with device {device})"))), "{ended:?}");
}
