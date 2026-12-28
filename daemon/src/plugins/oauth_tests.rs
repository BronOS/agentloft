//! oauth's tests: PKCE, the listener, the deadline and abort, the provider checks, and a whole sign-in and refresh
//! against a token endpoint on this machine (the test knob lets its address count as public and `https`).

use std::collections::HashMap;
use std::sync::Mutex as StdMutex;

use axum::Router;
use axum::extract::State;
use axum::routing::post;

use super::*;
use crate::plugins::http_client::Lookup;
use crate::ports::fake::FixedClock;

#[derive(Default)]
struct Kept(StdMutex<HashMap<String, Grant>>);

impl Grants for Kept {
    fn get(&self, grant: &str) -> Result<Option<Grant>, OAuthRefusal> {
        Ok(self.0.lock().unwrap().get(grant).cloned())
    }
    fn put(&self, grant: &str, value: &Grant) -> Result<(), OAuthRefusal> {
        self.0.lock().unwrap().insert(grant.to_string(), value.clone());
        Ok(())
    }
    fn delete(&self, grant: &str) -> Result<(), OAuthRefusal> {
        self.0.lock().unwrap().remove(grant);
        Ok(())
    }
}

struct NoNames;

impl Lookup for NoNames {
    fn lookup(&self, _: String) -> futures_util::future::BoxFuture<'static, std::io::Result<Vec<std::net::IpAddr>>> {
        Box::pin(async { Err(std::io::Error::other("no names in this test")) })
    }
}

/// The provider's side: the challenge its page was given, and the forms its token endpoint got.
#[derive(Default)]
struct Provider_ {
    challenge: StdMutex<Option<String>>,
    forms: StdMutex<Vec<HashMap<String, String>>>,
    rotate: StdMutex<bool>,
}

async fn token(State(p): State<Arc<Provider_>>, body: String) -> axum::response::Response {
    use axum::response::IntoResponse;
    let form: HashMap<String, String> = body
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (decode(k).unwrap(), decode(v).unwrap()))
        .collect();
    p.forms.lock().unwrap().push(form.clone());
    let ok = match form.get("grant_type").map(String::as_str) {
        Some("authorization_code") => {
            form.get("code").map(String::as_str) == Some("good")
                && Some(challenge(&form["code_verifier"])) == *p.challenge.lock().unwrap()
        }
        Some("refresh_token") => form.get("refresh_token").is_some_and(|r| r.starts_with("RT-")),
        _ => false,
    };
    match form.get("client_secret").map(String::as_str) {
        Some("WRONG-SECRET") => {
            return (axum::http::StatusCode::UNAUTHORIZED, r#"{"error":"invalid_client"}"#).into_response();
        }
        Some("BLOCKED-SECRET") => {
            return (axum::http::StatusCode::BAD_REQUEST, r#"{"error":"admin_policy_enforced"}"#).into_response();
        }
        Some("SLOW-SECRET") => std::future::pending().await,
        _ => {}
    }
    if !ok {
        return (axum::http::StatusCode::BAD_REQUEST, r#"{"error":"invalid_grant"}"#).into_response();
    }
    let refresh = if *p.rotate.lock().unwrap() { "RT-ROTATED" } else { "RT-SECRET-1" };
    let body = format!(
        r#"{{"access_token":"AT-1","token_type":"Bearer","expires_in":60,"refresh_token":"{refresh}","scope":"mail.read"}}"#
    );
    ([(axum::http::header::CONTENT_TYPE, "application/json")], body).into_response()
}

struct Setup {
    oauth: OAuth,
    reach: Reach,
    provider: Provider,
    side: Arc<Provider_>,
    grants: Kept,
}

async fn setup() -> Setup {
    let side = Arc::new(Provider_::default());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    let app = Router::new().route("/token", post(token)).with_state(side.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let http = Arc::new(HttpClient::new(Arc::new(NoNames), [at].into_iter().collect()));
    let clock = Arc::new(FixedClock(StdMutex::new(Time(0))));
    let host = at.to_string();
    let reach = Reach {
        oauth_hosts: vec![host.clone()],
        net_hosts: vec![host],
        also_https: [at].into_iter().collect(),
        ..Reach::default()
    };
    let provider = Provider {
        auth_url: format!("http://{at}/auth?access_type=offline"),
        token_url: format!("http://{at}/token"),
        client_id: "client-1".into(),
        client_secret: Some("CLIENT-SECRET".into()),
        scopes: vec!["mail.read".into(), "mail.send".into()],
        params: vec![("prompt".into(), "consent".into())],
    };
    Setup { oauth: OAuth::new(http, clock), reach, provider, side, grants: Kept::default() }
}

/// A browser: goes to the redirect URI with `query` (`STATE` replaced by the page's state).
fn browse(page: &Url, query: &str) -> tokio::task::JoinHandle<(u16, String)> {
    let state = page.query_pairs().find(|(k, _)| k == "state").unwrap().1.into_owned();
    let at = redirect_of(page);
    let query = query.replace("STATE", &state);
    tokio::spawn(async move {
        let mut s = TcpStream::connect(at).await.unwrap();
        s.write_all(format!("GET /callback?{query} HTTP/1.1\r\nHost: {at}\r\n\r\n").as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        (out[9..12].parse().unwrap(), out)
    })
}

#[test]
fn the_verifier_matches_the_challenge() {
    // RFC 7636, appendix B.
    assert_eq!(challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    assert_eq!(base64url(b""), "");
    assert_eq!(base64url(b"f"), "Zg");
    assert_eq!(base64url(b"fo"), "Zm8");
    assert_eq!(base64url(b"foo"), "Zm9v");
    assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
    assert_eq!(random_token().len(), 43);
}

#[tokio::test]
async fn a_sign_in_keeps_the_refresh_token_and_gives_the_plugin_an_access_token() {
    let s = setup().await;
    let side = s.side.clone();
    let mut browser = None;
    let got = s
        .oauth
        .authorize(
            "gmail",
            &s.provider,
            &s.reach,
            &s.grants,
            |page| {
                let q: HashMap<_, _> = page.query_pairs().into_owned().collect();
                assert_eq!(q["response_type"], "code");
                assert_eq!(q["code_challenge_method"], "S256");
                assert_eq!(q["scope"], "mail.read mail.send");
                assert_eq!((q["access_type"].as_str(), q["prompt"].as_str()), ("offline", "consent"));
                assert!(!q.contains_key("client_secret"), "the secret never goes to the browser");
                *side.challenge.lock().unwrap() = Some(q["code_challenge"].clone());
                browser = Some(browse(&page, "code=good&state=STATE"));
                Ok(())
            },
            std::future::pending(),
        )
        .await
        .unwrap();
    assert_eq!(browser.unwrap().await.unwrap().0, 200);
    assert_eq!((got.access_token.as_str(), got.granted_scopes.as_slice()), ("AT-1", &["mail.read".to_string()][..]));
    assert_eq!(got.expires_at, "1970-01-01T00:01:00.000Z");
    let kept = s.grants.get(&got.grant).unwrap().unwrap();
    assert_eq!((kept.refresh_token.as_str(), kept.client_secret.as_deref()), ("RT-SECRET-1", Some("CLIENT-SECRET")));
    let form = &s.side.forms.lock().unwrap()[0];
    assert_eq!(form["client_secret"], "CLIENT-SECRET");
    assert!(form["redirect_uri"].starts_with("http://127.0.0.1:"));
}

#[tokio::test]
async fn no_refresh_token_reaches_the_host() {
    let s = setup().await;
    *s.side.challenge.lock().unwrap() = None;
    let a = Authorized { grant: "g".into(), access_token: "AT".into(), expires_at: "t".into(), granted_scopes: vec![] };
    let json = serde_json::to_value(&a).unwrap();
    let keys: Vec<_> = json.as_object().unwrap().keys().cloned().collect();
    assert_eq!(keys, ["accessToken", "expiresAt", "grant", "grantedScopes"]);
    // A refresh answers the same type; a rotated refresh token is kept, never given.
    *s.side.rotate.lock().unwrap() = true;
    s.grants
        .put(
            "g1",
            &Grant {
                token_url: s.provider.token_url.clone(),
                client_id: "client-1".into(),
                client_secret: None,
                refresh_token: "RT-OLD".into(),
                scopes: vec!["mail.read".into()],
            },
        )
        .unwrap();
    let fresh = s.oauth.refresh("g1", &s.reach, &s.grants).await.unwrap();
    assert_eq!(fresh.access_token, "AT-1");
    assert!(!serde_json::to_string(&fresh).unwrap().contains("RT-"));
    assert_eq!(s.grants.get("g1").unwrap().unwrap().refresh_token, "RT-ROTATED");
}

#[tokio::test]
async fn a_revoked_grant_says_sign_in_again() {
    let s = setup().await;
    s.grants
        .put(
            "g",
            &Grant {
                token_url: s.provider.token_url.clone(),
                client_id: "c".into(),
                client_secret: None,
                refresh_token: "revoked".into(),
                scopes: vec![],
            },
        )
        .unwrap();
    assert_eq!(s.oauth.refresh("g", &s.reach, &s.grants).await, Err(OAuthRefusal::InvalidGrant));
    assert_eq!(s.oauth.refresh("nothere", &s.reach, &s.grants).await, Err(OAuthRefusal::NotFound));
    let narrowed = Reach { net_hosts: vec!["elsewhere.example".into()], ..s.reach.clone() };
    assert_eq!(s.oauth.refresh("g", &narrowed, &s.grants).await, Err(OAuthRefusal::NotAllowed));
}

/// A wrong client is told apart from a grant that ended and from a provider that cannot be reached, at the sign-in and at
/// a refresh, and leaves no grant.
#[tokio::test]
async fn a_wrong_client_has_its_own_reason() {
    let mut s = setup().await;
    s.provider.client_secret = Some("WRONG-SECRET".into());
    let open = |page: Url| {
        browse(&page, "code=good&state=STATE");
        Ok(())
    };
    let got = s.oauth.authorize("p", &s.provider, &s.reach, &s.grants, open, std::future::pending()).await;
    assert_eq!(got, Err(OAuthRefusal::InvalidClient));
    assert!(s.grants.0.lock().unwrap().is_empty());
    let wire = OAuthRefusal::InvalidClient.wire();
    assert_eq!(wire.reason.as_deref(), Some("invalidClient"));
    assert!(!wire.message.contains("SECRET"));
    let kept = Grant {
        token_url: s.provider.token_url.clone(),
        client_id: "c".into(),
        client_secret: s.provider.client_secret.clone(),
        refresh_token: "RT-1".into(),
        scopes: vec![],
    };
    s.grants.put("g", &kept).unwrap();
    assert_eq!(s.oauth.refresh("g", &s.reach, &s.grants).await, Err(OAuthRefusal::InvalidClient));
}

/// An administrator who does not allow the program is a refusal, not a provider out of reach.
#[tokio::test]
async fn an_administrator_s_no_is_denied() {
    let mut s = setup().await;
    s.provider.client_secret = Some("BLOCKED-SECRET".into());
    let open = |page: Url| {
        browse(&page, "code=good&state=STATE");
        Ok(())
    };
    let got = s.oauth.authorize("p", &s.provider, &s.reach, &s.grants, open, std::future::pending()).await;
    assert_eq!(got, Err(OAuthRefusal::Denied));
    let kept = Grant {
        token_url: s.provider.token_url.clone(),
        client_id: "c".into(),
        client_secret: s.provider.client_secret.clone(),
        refresh_token: "RT-1".into(),
        scopes: vec![],
    };
    s.grants.put("g", &kept).unwrap();
    assert_eq!(s.oauth.refresh("g", &s.reach, &s.grants).await, Err(OAuthRefusal::Denied));
    assert!(s.grants.get("g").unwrap().is_some(), "the administrator may change it");
}

/// `timeout` says that the person did not finish: a token address that is slow after they did is as one out of reach.
#[tokio::test]
async fn a_slow_exchange_is_not_the_persons_timeout() {
    let mut s = setup().await;
    s.provider.client_secret = Some("SLOW-SECRET".into());
    let oauth = OAuth { token_limits: Limits { deadline: Duration::from_millis(100), ..TOKEN_LIMITS }, ..s.oauth };
    let open = |page: Url| {
        browse(&page, "code=good&state=STATE");
        Ok(())
    };
    let got = oauth.authorize("p", &s.provider, &s.reach, &s.grants, open, std::future::pending()).await;
    assert_eq!(got, Err(OAuthRefusal::BadResponse));
    assert_eq!(s.side.forms.lock().unwrap().len(), 1, "the exchange was asked for");
}

/// The call that waits outlives the sign-in in it, the exchange included, so the sign-in's own reason is what is heard.
#[test]
fn the_sign_in_s_own_limit_ends_first() {
    assert!(SIGN_IN_CALL > SIGN_IN_DEADLINE + TOKEN_LIMITS.deadline);
    assert_eq!(OAuthRefusal::Timeout.wire().reason.as_deref(), Some("timeout"));
}

#[tokio::test]
async fn a_wrong_state_is_refused() {
    let s = setup().await;
    let side = s.side.clone();
    let mut tries = Vec::new();
    let got = s
        .oauth
        .authorize(
            "p",
            &s.provider,
            &s.reach,
            &s.grants,
            |page| {
                *side.challenge.lock().unwrap() =
                    page.query_pairs().find(|(k, _)| k == "code_challenge").map(|(_, v)| v.into_owned());
                tries.push(browse(&page, "code=good&state=forged"));
                tries.push(browse(&page, "code=good"));
                let page2 = page.clone();
                tries.push(tokio::spawn(async move {
                    // The real redirect comes after the stray ones.
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    browse(&page2, "code=good&state=STATE").await.unwrap()
                }));
                Ok(())
            },
            std::future::pending(),
        )
        .await;
    assert!(got.is_ok(), "{got:?}");
    let codes: Vec<u16> = futures_util::future::join_all(tries).await.into_iter().map(|r| r.unwrap().0).collect();
    assert_eq!(codes, [400, 400, 200]);
}

#[tokio::test]
async fn the_listener_answers_once() {
    let s = setup().await;
    let side = s.side.clone();
    let mut page_seen = None;
    s.oauth
        .authorize(
            "p",
            &s.provider,
            &s.reach,
            &s.grants,
            |page| {
                *side.challenge.lock().unwrap() =
                    page.query_pairs().find(|(k, _)| k == "code_challenge").map(|(_, v)| v.into_owned());
                page_seen = Some(page.clone());
                browse(&page, "code=good&state=STATE");
                Ok(())
            },
            std::future::pending(),
        )
        .await
        .unwrap();
    let at = redirect_of(&page_seen.unwrap());
    assert!(TcpStream::connect(at).await.is_err(), "the listener is closed once it answered");
}

#[tokio::test]
async fn a_person_who_says_no_is_denied() {
    let s = setup().await;
    let got = s
        .oauth
        .authorize(
            "p",
            &s.provider,
            &s.reach,
            &s.grants,
            |page| {
                browse(&page, "error=access_denied&state=STATE");
                Ok(())
            },
            std::future::pending(),
        )
        .await;
    assert_eq!(got, Err(OAuthRefusal::Denied));
    assert!(s.grants.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn sign_in_ends_at_its_deadline_or_when_aborted() {
    let s = setup().await;
    let oauth = OAuth { deadline: Duration::from_millis(100), ..s.oauth };
    let got = oauth.authorize("p", &s.provider, &s.reach, &s.grants, |_| Ok(()), std::future::pending()).await;
    assert_eq!(got, Err(OAuthRefusal::Timeout));
    let got = oauth.authorize("p", &s.provider, &s.reach, &s.grants, |_| Ok(()), std::future::ready(())).await;
    assert_eq!(got, Err(OAuthRefusal::Cancelled));
    let got = oauth
        .authorize("p", &s.provider, &s.reach, &s.grants, |_| Err(OAuthRefusal::NoClient), std::future::pending())
        .await;
    assert_eq!(got, Err(OAuthRefusal::NoClient), "nobody's browser to open it in");
}

#[tokio::test]
async fn one_sign_in_waits_per_plugin() {
    let s = setup().await;
    let oauth = OAuth { deadline: Duration::from_millis(300), ..s.oauth };
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let first = oauth.authorize("p", &s.provider, &s.reach, &s.grants, |_| Ok(()), async {
        let _ = rx.await;
    });
    let second = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let busy = oauth.authorize("p", &s.provider, &s.reach, &s.grants, |_| Ok(()), std::future::ready(())).await;
        let other = oauth.authorize("q", &s.provider, &s.reach, &s.grants, |_| Ok(()), std::future::ready(())).await;
        let _ = tx.send(());
        (busy, other)
    };
    let (first, (busy, other)) = tokio::join!(first, second);
    assert_eq!(
        (first, busy, other),
        (Err(OAuthRefusal::Cancelled), Err(OAuthRefusal::Busy), Err(OAuthRefusal::Cancelled))
    );
}

#[test]
fn an_endpoint_outside_the_net_grant_is_refused() {
    let reach = Reach {
        oauth_hosts: vec!["accounts.google.com".into()],
        net_hosts: vec!["accounts.google.com".into(), "oauth2.googleapis.com".into()],
        ..Reach::default()
    };
    let good = Provider {
        auth_url: "https://accounts.google.com/o/oauth2/auth".into(),
        token_url: "https://oauth2.googleapis.com/token".into(),
        client_id: "id".into(),
        client_secret: None,
        scopes: vec!["https://mail.google.com/".into()],
        params: vec![],
    };
    assert_eq!(check(&good, &reach), Ok(()));
    let refused = [
        Provider { token_url: "https://evil.example/token".into(), ..good.clone() },
        Provider { token_url: "http://oauth2.googleapis.com/token".into(), ..good.clone() },
        Provider { auth_url: "https://user:pw@accounts.google.com/".into(), ..good.clone() },
        Provider { client_id: String::new(), ..good.clone() },
        Provider { client_id: "a b".into(), ..good.clone() },
        Provider { scopes: vec!["has space".into()], ..good.clone() },
        Provider { params: vec![("redirect_uri".into(), "https://evil.example/".into())], ..good.clone() },
        Provider { params: vec![("Client_Secret".into(), "x".into())], ..good.clone() },
        Provider { auth_url: "https://accounts.google.com/auth?state=fixed".into(), ..good.clone() },
    ];
    for p in refused {
        assert_eq!(check(&p, &reach), Err(OAuthRefusal::NotAllowed), "{p:?}");
    }
}

#[test]
fn an_unlisted_authorization_host_is_refused() {
    let p = Provider {
        auth_url: "https://login.example/auth".into(),
        token_url: "https://login.example/token".into(),
        client_id: "id".into(),
        client_secret: None,
        scopes: vec![],
        params: vec![],
    };
    let only_net = Reach { oauth_hosts: vec![], net_hosts: vec!["login.example".into()], ..Reach::default() };
    assert_eq!(check(&p, &only_net), Err(OAuthRefusal::NotAllowed));
    let both = Reach { oauth_hosts: vec!["login.example".into()], ..only_net };
    assert_eq!(check(&p, &both), Ok(()));
    let ported = Reach { oauth_hosts: vec!["login.example:8443".into()], ..both };
    assert_eq!(check(&p, &ported), Err(OAuthRefusal::NotAllowed), "a host entry with a port names that port only");
}

#[test]
fn the_wire_provider_and_token() {
    let wire: agentloft_protocol::OAuthProvider = serde_json::from_value(serde_json::json!({
        "authUrl": "https://a.example/auth", "tokenUrl": "https://a.example/token", "clientId": "c",
        "scopes": ["s"], "params": {"prompt": "consent", "access_type": "offline"}
    }))
    .unwrap();
    let p = Provider::from(wire);
    assert_eq!(
        p.params,
        [("access_type".to_string(), "offline".to_string()), ("prompt".to_string(), "consent".to_string())]
    );
    let t = agentloft_protocol::OAuthToken::from(Authorized {
        grant: "g".into(),
        access_token: "AT".into(),
        expires_at: "t".into(),
        granted_scopes: vec!["s".into()],
    });
    let json = serde_json::to_value(&t).unwrap();
    assert_eq!(json, serde_json::json!({"grant": "g", "accessToken": "AT", "expiresAt": "t", "grantedScopes": ["s"]}));
    assert_eq!(OAuthRefusal::NoClient.wire().reason.as_deref(), Some(agentloft_protocol::reason::NO_CLIENT));
    assert_eq!(OAuthRefusal::Locked.wire().reason.as_deref(), Some(agentloft_protocol::reason::LOCKED));
}

/// A test daemon's `netNames`: `http` to a named local server counts as `https` only when its address is also in
/// `netAllow`; the name alone, or the address alone, does not.
#[test]
fn a_test_name_is_https_only_with_its_address_allowed() {
    let at: SocketAddr = "127.0.0.1:5000".parse().unwrap();
    let provider = Provider {
        auth_url: "http://provider.test/auth".into(),
        token_url: "http://provider.test/token".into(),
        client_id: "id".into(),
        client_secret: None,
        scopes: vec![],
        params: vec![],
    };
    let hosts = || vec!["provider.test".to_string()];
    let names = || [(("provider.test".to_string(), 80), at)].into_iter().collect();
    let both =
        Reach { oauth_hosts: hosts(), net_hosts: hosts(), also_https: [at].into_iter().collect(), names: names() };
    assert_eq!(check(&provider, &both), Ok(()));
    let name_only = Reach { also_https: Default::default(), ..both.clone() };
    assert_eq!(check(&provider, &name_only), Err(OAuthRefusal::NotAllowed));
    let address_only = Reach { names: Default::default(), ..both };
    assert_eq!(check(&provider, &address_only), Err(OAuthRefusal::NotAllowed));
}
