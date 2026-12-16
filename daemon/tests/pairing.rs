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
