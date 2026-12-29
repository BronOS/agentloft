use super::*;

#[test]
fn only_an_owner_act_with_a_client_signs_in() {
    let from = |principal, client| CallFrom {
        principal,
        client,
        project: None,
        chain: vec![],
        guest: None,
        handed: None,
        agent: None,
    };
    assert_eq!(owner_client(Some(&from(FromPrincipal::Owner, Some(3))), None), Ok(3));
    assert_eq!(owner_client(Some(&from(FromPrincipal::Owner, Some(3))), Some(3)), Ok(3));
    assert_eq!(
        owner_client(Some(&from(FromPrincipal::Owner, Some(3))), Some(4)),
        Err(OAuthRefusal::NoClient),
        "another client"
    );
    assert_eq!(owner_client(Some(&from(FromPrincipal::Owner, None)), None), Err(OAuthRefusal::NoClient));
    assert_eq!(owner_client(Some(&from(FromPrincipal::LocalShell, Some(3))), None), Err(OAuthRefusal::NoClient));
    assert_eq!(owner_client(None, Some(3)), Err(OAuthRefusal::NoClient), "the plugin's own work");
}

#[test]
fn a_grant_id_is_one_the_daemon_minted() {
    assert!(grant_id(&"a".repeat(43)).is_ok());
    for bad in ["", "x", &"a".repeat(44), &format!("{}/", "a".repeat(42)), "../../secret:token"] {
        assert_eq!(grant_id(bad), Err(OAuthRefusal::NotFound), "{bad}");
    }
}
