//! oauth in the daemon (ADR 0025, ADR 0026): a plugin signs the person in to a provider without ever holding a
//! refresh token. Authorization code with PKCE (S256) and `state`; the redirect comes back to a one-shot listener on
//! `127.0.0.1` (RFC 8252) that only the daemon opens (a plugin may not listen). The provider's page opens in the
//! person's browser, on a click (the caller opens it; there is no sign-in dialog of core's in this version). The code
//! is exchanged through the daemon's HTTP client, `https` only, never to a private address. The plugin gets an access
//! token, when it expires, the scopes granted, and an opaque grant id; the refresh token, the token URL, the client id
//! and secret stay in the daemon's secret store under the grant, so `refresh` needs only the grant.
//!
//! Neither the code, the verifier, a token nor the client secret is ever logged.

use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::http_client::{HttpClient, HttpRefusal, Limits, Method, Request};
use crate::ports::{Clock, Time};

/// How long a sign-in waits for the person.
pub const SIGN_IN_DEADLINE: Duration = Duration::from_secs(5 * 60);
/// A token request's caps.
const TOKEN_LIMITS: Limits = Limits { max_bytes: 64 * 1024, deadline: Duration::from_secs(30), redirects: 0 };
/// What the call that waits for a sign-in gets: the wait for the person, the exchange after it, and some more. So it is
/// always the sign-in that ends first, and says why.
pub const SIGN_IN_CALL: Duration =
    Duration::from_secs(SIGN_IN_DEADLINE.as_secs() + TOKEN_LIMITS.deadline.as_secs() + 10);
/// The longest request head the listener reads.
const HEAD_MAX: usize = 8 * 1024;
/// Parameters the daemon sets itself; a provider's `params` may not name them.
const OWN_PARAMS: [&str; 9] = [
    "response_type",
    "client_id",
    "redirect_uri",
    "state",
    "code_challenge",
    "code_challenge_method",
    "scope",
    "client_secret",
    "code_verifier",
];

/// The provider, as the plugin passes it per call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub auth_url: String,
    pub token_url: String,
    pub client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    #[serde(default)]
    pub scopes: Vec<String>,
    /// The provider's own authorization parameters (Google's `access_type=offline`).
    #[serde(default)]
    pub params: Vec<(String, String)>,
}

/// Why a sign-in or a refresh did not give a token: the reasons the plugin sees.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OAuthRefusal {
    /// The provider is not one the plugin may use: a URL not `https`, a host outside `capabilities.oauth` or `net`,
    /// a bad client id, scope or parameter.
    NotAllowed,
    /// The person said no on the provider's page, or the provider's administrator does not let this program in.
    Denied,
    /// The provider no longer honours the grant (revoked, expired): sign in again.
    InvalidGrant,
    /// The provider does not know the client ID, or its secret is wrong.
    InvalidClient,
    /// Nobody finished the sign-in in time; at a refresh, the provider did not answer in time.
    Timeout,
    Cancelled,
    /// The secret store is locked.
    Locked,
    /// The provider answered something that is not a usable token.
    BadResponse,
    /// Nobody's browser to open the page in (no owner click behind the call).
    NoClient,
    /// Another sign-in of this plugin is still waiting.
    Busy,
    /// No such grant.
    NotFound,
}

impl OAuthRefusal {
    pub fn reason(self) -> &'static str {
        match self {
            OAuthRefusal::NotAllowed => "notAllowed",
            OAuthRefusal::Denied => "denied",
            OAuthRefusal::InvalidGrant => "invalidGrant",
            OAuthRefusal::InvalidClient => "invalidClient",
            OAuthRefusal::Timeout => "timeout",
            OAuthRefusal::Cancelled => "cancelled",
            OAuthRefusal::Locked => "locked",
            OAuthRefusal::BadResponse => "badResponse",
            OAuthRefusal::NoClient => "noClient",
            OAuthRefusal::Busy => "busy",
            OAuthRefusal::NotFound => "notFound",
        }
    }
}

/// What the plugin gets: never a refresh token (the type has no field for one).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Authorized {
    pub grant: String,
    pub access_token: String,
    pub expires_at: String,
    pub granted_scopes: Vec<String>,
}

/// What the daemon keeps under `oauth:<grant>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub token_url: String,
    pub client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    pub refresh_token: String,
    pub scopes: Vec<String>,
}

/// Where grants live: the secret store's `oauth:` namespace for one plugin and scope, which no plugin call can name.
pub trait Grants: Send + Sync {
    fn get(&self, grant: &str) -> Result<Option<Grant>, OAuthRefusal>;
    fn put(&self, grant: &str, value: &Grant) -> Result<(), OAuthRefusal>;
    fn delete(&self, grant: &str) -> Result<(), OAuthRefusal>;
}

/// What the plugin may reach, from its approved grants.
#[derive(Debug, Clone, Default)]
pub struct Reach {
    /// `capabilities.oauth`: the authorization hosts.
    pub oauth_hosts: Vec<String>,
    /// `capabilities.net` (with hosts saved in its settings).
    pub net_hosts: Vec<String>,
    /// The debug builds' test knob: `http` to these addresses counts as `https`. Release builds pass none.
    pub also_https: HashSet<SocketAddr>,
    /// A test daemon's `netNames`: `http` to one of these, at an address in `also_https`, counts as `https`.
    pub names: std::collections::HashMap<(String, u16), SocketAddr>,
}

impl Reach {
    /// `https`, or `http` to an address the test knob names.
    fn secure(&self, url: &Url) -> bool {
        if url.scheme() == "https" {
            return true;
        }
        let host = url.host_str().unwrap_or_default();
        let ip = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host).parse().ok();
        let port = url.port_or_known_default();
        let at = match ip {
            Some(ip) => port.map(|port| SocketAddr::new(ip, port)),
            None => port.and_then(|port| self.names.get(&(host.to_ascii_lowercase(), port)).copied()),
        };
        url.scheme() == "http" && at.is_some_and(|at| self.also_https.contains(&at))
    }
}

/// The sign-ins of the daemon: one waiting per plugin.
pub struct OAuth {
    http: Arc<HttpClient>,
    clock: Arc<dyn Clock>,
    pending: Arc<Mutex<HashSet<String>>>,
    deadline: Duration,
    token_limits: Limits,
}

/// Held while a plugin's sign-in waits.
struct Pending<'a> {
    oauth: &'a OAuth,
    plugin: String,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.oauth.pending.lock().remove(&self.plugin);
    }
}

impl OAuth {
    pub fn new(http: Arc<HttpClient>, clock: Arc<dyn Clock>) -> OAuth {
        OAuth { http, clock, pending: Arc::default(), deadline: SIGN_IN_DEADLINE, token_limits: TOKEN_LIMITS }
    }

    /// One built per call (its client follows the daemon's knobs), the waiting sign-ins shared between them.
    pub fn sharing(http: Arc<HttpClient>, clock: Arc<dyn Clock>, pending: Arc<Mutex<HashSet<String>>>) -> OAuth {
        OAuth { http, clock, pending, deadline: SIGN_IN_DEADLINE, token_limits: TOKEN_LIMITS }
    }

    /// A shorter wait, for tests.
    pub fn with_deadline(mut self, deadline: Duration) -> OAuth {
        self.deadline = deadline;
        self
    }

    /// Signs the person in: checks the provider against `reach`, opens the listener, hands the provider's page to
    /// `open` (which shows it in the browser of the click behind the call, or refuses), waits for the redirect (the
    /// deadline, or `cancel` resolving, ends the wait), exchanges the code and keeps the grant.
    pub async fn authorize(
        &self,
        plugin: &str,
        provider: &Provider,
        reach: &Reach,
        grants: &dyn Grants,
        open: impl FnOnce(Url) -> Result<(), OAuthRefusal>,
        cancel: impl std::future::Future<Output = ()>,
    ) -> Result<Authorized, OAuthRefusal> {
        check(provider, reach)?;
        if !self.pending.lock().insert(plugin.to_string()) {
            return Err(OAuthRefusal::Busy);
        }
        let _pending = Pending { oauth: self, plugin: plugin.to_string() };
        let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|_| OAuthRefusal::BadResponse)?;
        let redirect = format!(
            "http://127.0.0.1:{}/callback",
            listener.local_addr().map_err(|_| OAuthRefusal::BadResponse)?.port()
        );
        let verifier = random_token();
        let state = random_token();
        let page = auth_page(provider, &redirect, &state, &challenge(&verifier))?;
        open(page)?;
        let code = tokio::select! {
            code = wait_for_code(&listener, &state) => code?,
            () = tokio::time::sleep(self.deadline) => return Err(OAuthRefusal::Timeout),
            () = cancel => return Err(OAuthRefusal::Cancelled),
        };
        drop(listener);
        let mut form = vec![
            ("grant_type".to_string(), "authorization_code".to_string()),
            ("code".to_string(), code),
            ("redirect_uri".to_string(), redirect),
            ("client_id".to_string(), provider.client_id.clone()),
            ("code_verifier".to_string(), verifier),
        ];
        if let Some(secret) = &provider.client_secret {
            form.push(("client_secret".to_string(), secret.clone()));
        }
        // `Timeout` is the person's: a provider that is slow now is as one that cannot be reached.
        let tokens = self.token_request(&provider.token_url, form).await.map_err(|r| match r {
            OAuthRefusal::Timeout => OAuthRefusal::BadResponse,
            r => r,
        })?;
        let refresh = tokens.refresh_token.clone().ok_or(OAuthRefusal::BadResponse)?;
        let grant = random_token();
        let kept = Grant {
            token_url: provider.token_url.clone(),
            client_id: provider.client_id.clone(),
            client_secret: provider.client_secret.clone(),
            refresh_token: refresh,
            scopes: provider.scopes.clone(),
        };
        grants.put(&grant, &kept)?;
        Ok(self.authorized(grant, tokens, &provider.scopes))
    }

    /// A fresh access token for a grant. A provider that rotates refresh tokens gets the new one kept. The token URL
    /// is checked again against today's `net` (a narrowed update takes effect at once).
    pub async fn refresh(&self, grant: &str, reach: &Reach, grants: &dyn Grants) -> Result<Authorized, OAuthRefusal> {
        let mut kept = grants.get(grant)?.ok_or(OAuthRefusal::NotFound)?;
        let token = Url::parse(&kept.token_url).map_err(|_| OAuthRefusal::NotAllowed)?;
        if !reach.secure(&token) || !listed(&token, &reach.net_hosts) {
            return Err(OAuthRefusal::NotAllowed);
        }
        let mut form = vec![
            ("grant_type".to_string(), "refresh_token".to_string()),
            ("refresh_token".to_string(), kept.refresh_token.clone()),
            ("client_id".to_string(), kept.client_id.clone()),
        ];
        if let Some(secret) = &kept.client_secret {
            form.push(("client_secret".to_string(), secret.clone()));
        }
        let tokens = self.token_request(&kept.token_url, form).await?;
        if let Some(rotated) = &tokens.refresh_token
            && *rotated != kept.refresh_token
        {
            kept.refresh_token = rotated.clone();
            grants.put(grant, &kept)?;
        }
        let scopes = kept.scopes.clone();
        Ok(self.authorized(grant.to_string(), tokens, &scopes))
    }

    /// Forgets a grant here (the provider is not told).
    pub fn forget(&self, grant: &str, grants: &dyn Grants) -> Result<(), OAuthRefusal> {
        grants.delete(grant)
    }

    fn authorized(&self, grant: String, tokens: Tokens, asked: &[String]) -> Authorized {
        let expires_at = Time(self.clock.now().0 + i64::from(tokens.expires_in.unwrap_or(3600)) * 1000).rfc3339();
        let granted_scopes = match tokens.scope {
            Some(s) => s.split_whitespace().map(str::to_string).collect(),
            None => asked.to_vec(),
        };
        Authorized { grant, access_token: tokens.access_token, expires_at, granted_scopes }
    }

    async fn token_request(&self, url: &str, form: Vec<(String, String)>) -> Result<Tokens, OAuthRefusal> {
        let request = Request {
            method: Method::PostForm(form),
            url: url.to_string(),
            limits: self.token_limits,
            https_only: true,
        };
        let response = self.http.send(request).await.map_err(|r| match r {
            HttpRefusal::Timeout => OAuthRefusal::Timeout,
            HttpRefusal::NotPublic | HttpRefusal::LocalName | HttpRefusal::Scheme => OAuthRefusal::NotAllowed,
            _ => OAuthRefusal::BadResponse,
        })?;
        let body: serde_json::Value = serde_json::from_slice(&response.body).map_err(|_| OAuthRefusal::BadResponse)?;
        if !(200..300).contains(&response.status) {
            return Err(match body.get("error").and_then(|e| e.as_str()) {
                Some("invalid_grant") => OAuthRefusal::InvalidGrant,
                // RFC 6749 §5.2; `deleted_client` is Google's own.
                Some("invalid_client" | "unauthorized_client" | "deleted_client") => OAuthRefusal::InvalidClient,
                // Google's own, for a work or school account whose administrator does not allow the program. It names the error
                // but not where it is sent (https://developers.google.com/identity/protocols/oauth2#expiration): that it comes
                // here, in this field, only Google can show.
                Some("admin_policy_enforced") => OAuthRefusal::Denied,
                _ => OAuthRefusal::BadResponse,
            });
        }
        let tokens: Tokens = serde_json::from_value(body).map_err(|_| OAuthRefusal::BadResponse)?;
        if !tokens.token_type.eq_ignore_ascii_case("bearer")
            || tokens.access_token.is_empty()
            || tokens.access_token.len() > 16 * 1024
        {
            return Err(OAuthRefusal::BadResponse);
        }
        Ok(tokens)
    }
}

/// A token endpoint's answer (RFC 6749 §5.1).
#[derive(Deserialize)]
struct Tokens {
    access_token: String,
    token_type: String,
    #[serde(default)]
    expires_in: Option<u32>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    scope: Option<String>,
}

/// The provider is one the plugin may use: both URLs `https` with no user or password, the authorization host in
/// `capabilities.oauth`, both hosts in `net`; a sane client id, secret, scopes and parameters.
pub fn check(p: &Provider, reach: &Reach) -> Result<(), OAuthRefusal> {
    let url = |s: &str| -> Result<Url, OAuthRefusal> {
        let u = Url::parse(s).map_err(|_| OAuthRefusal::NotAllowed)?;
        let plain = reach.secure(&u) && u.username().is_empty() && u.password().is_none() && u.host_str().is_some();
        if plain && s.len() <= 2048 { Ok(u) } else { Err(OAuthRefusal::NotAllowed) }
    };
    let (auth, token) = (url(&p.auth_url)?, url(&p.token_url)?);
    if !listed(&auth, &reach.oauth_hosts) || !listed(&auth, &reach.net_hosts) || !listed(&token, &reach.net_hosts) {
        return Err(OAuthRefusal::NotAllowed);
    }
    let printable = |s: &str| s.bytes().all(|b| (0x21..0x7f).contains(&b) && b != b'"' && b != b'\\');
    let ok = (1..=500).contains(&p.client_id.len())
        && printable(&p.client_id)
        && p.client_secret.as_ref().is_none_or(|s| s.len() <= 4096)
        && p.scopes.len() <= 50
        && p.scopes.iter().all(|s| (1..=256).contains(&s.len()) && printable(s))
        && p.params.len() <= 20
        && p.params.iter().all(|(k, v)| {
            (1..=64).contains(&k.len()) && v.len() <= 512 && !OWN_PARAMS.contains(&k.to_ascii_lowercase().as_str())
        })
        && !auth.query_pairs().any(|(k, _)| OWN_PARAMS.contains(&k.to_ascii_lowercase().as_str()));
    if ok { Ok(()) } else { Err(OAuthRefusal::NotAllowed) }
}

/// Whether a URL's host (and port, when the entry names one) is in a list of hosts.
fn listed(url: &Url, hosts: &[String]) -> bool {
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let port = url.port_or_known_default();
    hosts.iter().any(|h| {
        let h = h.to_ascii_lowercase();
        match h.rsplit_once(':') {
            Some((name, p)) if !name.contains(':') || name.ends_with(']') => {
                name == host && p.parse::<u16>().ok() == port
            }
            _ => h == host,
        }
    })
}

/// The provider's page: its URL with the daemon's parameters set (replacing any of the same name) and its own added.
fn auth_page(p: &Provider, redirect: &str, state: &str, challenge: &str) -> Result<Url, OAuthRefusal> {
    let mut url = Url::parse(&p.auth_url).map_err(|_| OAuthRefusal::NotAllowed)?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("response_type", "code")
            .append_pair("client_id", &p.client_id)
            .append_pair("redirect_uri", redirect)
            .append_pair("state", state)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256");
        if !p.scopes.is_empty() {
            q.append_pair("scope", &p.scopes.join(" "));
        }
        for (k, v) in &p.params {
            q.append_pair(k, v);
        }
    }
    Ok(url)
}

/// 32 random bytes, base64url: a PKCE verifier (43 characters, RFC 7636 §4.1), a `state`, a grant id.
fn random_token() -> String {
    base64url(&rand::random::<[u8; 32]>())
}

/// The S256 challenge of a verifier.
pub fn challenge(verifier: &str) -> String {
    base64url(&Sha256::digest(verifier.as_bytes()))
}

/// Base64url without padding (RFC 4648 §5).
pub fn base64url(bytes: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, &b)| n | u32::from(b) << (16 - 8 * i));
        for i in 0..=chunk.len() {
            out.push(ABC[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}

/// Answers the listener's requests until one carries this sign-in's `state`: its code, or the provider's refusal. A
/// request without the state (a stray tab, a prefetch, a guess) gets a 400 and the wait goes on.
async fn wait_for_code(listener: &TcpListener, state: &str) -> Result<String, OAuthRefusal> {
    loop {
        let Ok((mut stream, _)) = listener.accept().await else { continue };
        let Some(query) = read_callback(&mut stream).await else {
            let _ = answer(&mut stream, 404, "Not found.").await;
            continue;
        };
        let get = |name: &str| query.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone());
        if !get("state").is_some_and(|s| same(s.as_bytes(), state.as_bytes())) {
            let _ = answer(&mut stream, 400, "This sign-in link is not the one agentloft is waiting for.").await;
            continue;
        }
        if let Some(code) = get("code").filter(|c| !c.is_empty() && c.len() <= 4096) {
            let _ = answer(&mut stream, 200, "Signed in. You can close this tab and go back to agentloft.").await;
            return Ok(code);
        }
        let _ = answer(&mut stream, 200, "Sign-in was not completed. You can close this tab.").await;
        return Err(match get("error").as_deref() {
            Some("access_denied") => OAuthRefusal::Denied,
            _ => OAuthRefusal::BadResponse,
        });
    }
}

/// Compares in time that does not depend on where the bytes differ.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// Reads a request head (at most 8 KiB, 10 seconds) and answers the query of a `GET /callback`; `None` for anything
/// else.
async fn read_callback(stream: &mut TcpStream) -> Option<Vec<(String, String)>> {
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    let read = async {
        while !head.windows(4).any(|w| w == b"\r\n\r\n") && head.len() < HEAD_MAX {
            let n = stream.read(&mut buf).await.ok()?;
            if n == 0 {
                return None;
            }
            head.extend_from_slice(&buf[..n]);
        }
        Some(())
    };
    tokio::time::timeout(Duration::from_secs(10), read).await.ok()??;
    let line = head.split(|&b| b == b'\r').next()?;
    let line = std::str::from_utf8(line).ok()?;
    let mut parts = line.split(' ');
    let (method, target) = (parts.next()?, parts.next()?);
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if method != "GET" || path != "/callback" {
        return None;
    }
    Some(
        query
            .split('&')
            .filter_map(|pair| {
                let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
                Some((decode(k)?, decode(v)?))
            })
            .collect(),
    )
}

/// Percent-decodes a query component (`+` is a space).
fn decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' => {
                let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                i += 2;
            }
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8(out).ok()
}

async fn answer(stream: &mut TcpStream, status: u16, text: &str) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        _ => "Not Found",
    };
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{text}",
        text.len()
    );
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await
}

impl OAuthRefusal {
    /// How a refusal reaches the plugin.
    pub fn wire(self) -> agentloft_protocol::WireError {
        use agentloft_protocol::ErrorCode as C;
        let (code, message) = match self {
            OAuthRefusal::NotAllowed => (C::Refused, "not a provider this plugin may use"),
            OAuthRefusal::Denied => (C::Refused, "the person said no"),
            OAuthRefusal::InvalidGrant => (C::Failed, "the provider no longer honours the grant: sign in again"),
            OAuthRefusal::InvalidClient => (C::Failed, "the provider does not take this client ID and secret"),
            OAuthRefusal::Timeout => (C::Timeout, "the sign-in was not finished in time"),
            OAuthRefusal::Cancelled => (C::Cancelled, "the sign-in was given up"),
            OAuthRefusal::Locked => (C::Unavailable, "the secret store is locked"),
            OAuthRefusal::BadResponse => (C::Failed, "the provider's answer is not a usable token"),
            OAuthRefusal::NoClient => (C::Unavailable, "no person's browser to sign in with"),
            OAuthRefusal::Busy => (C::Limited, "another sign-in of this plugin is waiting"),
            OAuthRefusal::NotFound => (C::Refused, "no such grant"),
        };
        agentloft_protocol::WireError::new(code, message).because(self.reason())
    }
}

impl From<agentloft_protocol::OAuthProvider> for Provider {
    fn from(p: agentloft_protocol::OAuthProvider) -> Provider {
        Provider {
            auth_url: p.auth_url,
            token_url: p.token_url,
            client_id: p.client_id,
            client_secret: p.client_secret,
            scopes: p.scopes,
            params: p.params.unwrap_or_default().into_iter().collect(),
        }
    }
}

impl From<Authorized> for agentloft_protocol::OAuthToken {
    fn from(a: Authorized) -> agentloft_protocol::OAuthToken {
        agentloft_protocol::OAuthToken {
            grant: agentloft_protocol::GrantId(a.grant),
            access_token: a.access_token,
            expires_at: a.expires_at,
            granted_scopes: a.granted_scopes,
        }
    }
}

/// The listener's address of a redirect URI, for tests.
#[cfg(test)]
fn redirect_of(page: &Url) -> SocketAddr {
    let uri = page.query_pairs().find(|(k, _)| k == "redirect_uri").unwrap().1.into_owned();
    Url::parse(&uri).unwrap().socket_addrs(|| None).unwrap()[0]
}

#[cfg(test)]
#[path = "oauth_tests.rs"]
mod tests;
