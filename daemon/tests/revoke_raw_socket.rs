//! Removing a guest closes its sockets at once with 4403 and nothing else, and its credential names no one after.

mod common;

use std::time::Duration;

use common::*;
use serde_json::json;

#[tokio::test]
async fn a_removed_guest_gets_only_the_4403_close_and_its_credential_names_no_one() {
    let folder = Folder::new("revoke");
    let d = Daemon::start(&folder.0);
    let mut owner = tcp(&d).await;
    owner.hello(&d.token).await;
    let project = owner.call("project.add", json!({"folder": folder.0})).await;
    let project = project["result"]["id"].as_str().unwrap_or_else(|| panic!("{project}")).to_string();
    let invite = owner
        .call(
            "access.invite",
            json!({"project": project, "name": "Dana", "scope": "all", "tabs": [], "expires": "hour"}),
        )
        .await;
    let link = invite["result"]["link"].as_str().unwrap_or_else(|| panic!("{invite}")).to_string();
    let guest_credential = credential(&redeem(&d, "invite", &secret(&link)).await);

    let mut guest = tcp(&d).await;
    let welcome = guest.hello(&guest_credential).await;
    assert_eq!(welcome["principal"]["kind"], "guest", "{welcome}");
    let guest_id = welcome["principal"]["guest"].as_str().unwrap().to_string();
    // Whatever the guest was sent before the removal is not part of the check.
    guest.drain(Duration::from_millis(300)).await;
    let before = guest.seen.len();

    let removed = owner.call("access.removeGuest", json!({"guest": guest_id})).await;
    assert!(removed.get("result").is_some(), "{removed}");
    assert!(guest.next_text().await.is_none(), "no frame after the removal: {:?}", &guest.seen[before..]);
    assert_eq!(guest.closed, Some(agentloft_protocol::close::ACCESS_REMOVED));

    // The credential is dead: a new hello is told so (an error frame, then the close), never welcomed.
    let mut again = tcp(&d).await;
    let answer = again.hello(&guest_credential).await;
    assert_eq!(answer["error"]["code"], "unauthenticated", "{answer}");
    assert!(again.next_text().await.is_none(), "then the socket closes");
    assert_ne!(again.closed, Some(agentloft_protocol::close::ACCESS_REMOVED), "4403 is only for a welcomed socket");
}
