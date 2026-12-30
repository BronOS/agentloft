//! The daemon's one HTTP client (ADR 0026), for `ctx.net.fetchPublic` and oauth's token requests: public addresses
//! only, the address pinned, redirects rechecked, size and time caps. Nothing a plugin sends travels but the URL (and
//! oauth's form): no cookies are kept, no proxy is used (a proxy would resolve the name itself, past the check), and
//! no compression is asked for (the size cap counts the bytes that arrive).
//!
//! Every hop resolves its host once through [`Lookup`] and checks every answer: one address that is not public
//! refuses the hop, so a list mixing a public and a private address cannot pick its way past. The address checked is
//! the address connected to: the request's client knows that one address for that one name and has no other resolver
//! (a name it was not told fails). A host met again after a redirect keeps its first answer.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use futures_util::future::BoxFuture;
use reqwest::Url;
use reqwest::header::{ACCEPT_ENCODING, CONTENT_TYPE, LOCATION};

use super::address;

/// The longest URL taken.
pub const URL_MAX: usize = 8 * 1024;

/// How a name becomes addresses: the system's resolver, or a table in tests.
pub trait Lookup: Send + Sync {
    fn lookup(&self, host: String) -> BoxFuture<'static, std::io::Result<Vec<IpAddr>>>;
}

/// The system's resolver.
pub struct SystemLookup;

impl Lookup for SystemLookup {
    fn lookup(&self, host: String) -> BoxFuture<'static, std::io::Result<Vec<IpAddr>>> {
        Box::pin(async move { Ok(tokio::net::lookup_host((host.as_str(), 0)).await?.map(|a| a.ip()).collect()) })
    }
}

/// Why a request was refused or failed: one fixed word each.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpRefusal {
    /// Not a URL, too long, or with spaces or control characters.
    BadUrl,
    /// Not `http` or `https` (or not `https` where only that is allowed).
    Scheme,
    /// A user name or password in the URL.
    Credentials,
    /// A name that only means something on this machine or the person's network (`localhost`, `printer`, `nas.local`).
    LocalName,
    /// An address that is not provably public.
    NotPublic,
    /// A redirect from `https` to `http`.
    Downgrade,
    /// More redirects than allowed.
    Redirects,
    /// The body is bigger than allowed (caps refuse, never cut).
    TooBig,
    Timeout,
    /// The name did not resolve, the connection or TLS failed.
    Failed,
}

impl HttpRefusal {
    pub fn reason(self) -> &'static str {
        match self {
            HttpRefusal::BadUrl => "badUrl",
            HttpRefusal::Scheme => "scheme",
            HttpRefusal::Credentials => "credentials",
            HttpRefusal::LocalName => "localName",
            HttpRefusal::NotPublic => "notPublic",
            HttpRefusal::Downgrade => "downgrade",
            HttpRefusal::Redirects => "redirects",
            HttpRefusal::TooBig => "tooBig",
            HttpRefusal::Timeout => "timeout",
            HttpRefusal::Failed => "failed",
        }
    }
}

/// A request's caps.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_bytes: u64,
    /// For the whole request, redirects included.
    pub deadline: Duration,
    pub redirects: u8,
}

#[derive(Debug, Clone)]
pub enum Method {
    Get,
    /// A GET whose answer is read for its headers alone.
    Peek,
    /// A form POST (oauth's token request); its redirects are not followed.
    PostForm(Vec<(String, String)>),
}

#[derive(Debug, Clone)]
pub struct Request {
    pub method: Method,
    pub url: String,
    pub limits: Limits,
    /// Only `https` (oauth's endpoints).
    pub https_only: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Response {
    pub status: u16,
    /// The `Content-Type`, when it is text.
    pub kind: Option<String>,
    pub body: Vec<u8>,
    /// Only a [`Method::Peek`]'s: nothing a plugin gets.
    pub headers: reqwest::header::HeaderMap,
}

/// The client. `also_public` is the debug builds' test knob: these addresses (with their ports) count as public, and
/// `http` to them as `https`. Release builds pass none.
pub struct HttpClient {
    lookup: Arc<dyn Lookup>,
    also_public: HashSet<SocketAddr>,
    /// A test daemon's names for its local servers, by name and port.
    names: HashMap<(String, u16), SocketAddr>,
}

impl HttpClient {
    pub fn new(lookup: Arc<dyn Lookup>, also_public: HashSet<SocketAddr>) -> HttpClient {
        HttpClient { lookup, also_public, names: HashMap::new() }
    }

    /// With a test daemon's `netNames`: each answered before any lookup, then checked as any address is.
    pub fn with_names(mut self, names: HashMap<(String, u16), SocketAddr>) -> HttpClient {
        self.names = names;
        self
    }

    /// Sends `request`, following redirects as its limits allow, every hop checked again.
    pub async fn send(&self, request: Request) -> Result<Response, HttpRefusal> {
        let deadline = request.limits.deadline;
        tokio::time::timeout(deadline, self.hops(request)).await.unwrap_or(Err(HttpRefusal::Timeout))
    }

    async fn hops(&self, request: Request) -> Result<Response, HttpRefusal> {
        let mut url = check_url(&request.url)?;
        let mut pinned: HashMap<String, IpAddr> = HashMap::new();
        let mut hop = 0;
        loop {
            let (host, at) = self.pin(&url, request.https_only, &mut pinned).await?;
            let mut builder = reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .pool_max_idle_per_host(0)
                .http1_only()
                .user_agent("agentloft")
                .connect_timeout(request.limits.deadline)
                .dns_resolver(Arc::new(NoLookup));
            if let Some(name) = &host {
                builder = builder.resolve(name, at);
            }
            let client = builder.build().map_err(|_| HttpRefusal::Failed)?;
            let sent = match &request.method {
                Method::Get | Method::Peek => client.get(url.clone()),
                Method::PostForm(form) => client
                    .post(url.clone())
                    .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
                    .body(form_body(form)),
            };
            let mut response = sent.header(ACCEPT_ENCODING, "identity").send().await.map_err(failure)?;
            let status = response.status();
            if status.is_redirection()
                && matches!(request.method, Method::Get | Method::Peek)
                && let Some(location) = response.headers().get(LOCATION)
            {
                if hop >= request.limits.redirects {
                    return Err(HttpRefusal::Redirects);
                }
                let location = location.to_str().map_err(|_| HttpRefusal::BadUrl)?;
                url = next_url(&url, location)?;
                hop += 1;
                continue;
            }
            if matches!(request.method, Method::Peek) {
                let headers = std::mem::take(response.headers_mut());
                return Ok(Response { status: status.as_u16(), kind: None, body: Vec::new(), headers });
            }
            return read_all(Ok(response), request.limits.max_bytes).await;
        }
    }

    /// The one address this hop connects to, checked; the name the client must know it by (none for an IP literal).
    async fn pin(
        &self,
        url: &Url,
        https_only: bool,
        pinned: &mut HashMap<String, IpAddr>,
    ) -> Result<(Option<String>, SocketAddr), HttpRefusal> {
        let port = url.port_or_known_default().ok_or(HttpRefusal::Scheme)?;
        let host = url.host_str().ok_or(HttpRefusal::BadUrl)?;
        // The URL parser has already turned every spelling of an address (`2130706433`, `0x7f.1`) into its plain form.
        let literal = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host).parse::<IpAddr>().ok();
        let (name, at) = match literal {
            Some(ip) => (None, SocketAddr::new(ip, port)),
            None => {
                let name = host.trim_end_matches('.').to_ascii_lowercase();
                if local_name(&name) {
                    return Err(HttpRefusal::LocalName);
                }
                if let Some(at) = self.names.get(&(name.clone(), port)) {
                    return self.checked(url, https_only, Some(host.to_string()), *at);
                }
                let ip = match pinned.get(&name) {
                    Some(ip) => *ip,
                    None => {
                        let answers = self.lookup.lookup(name.clone()).await.map_err(|_| HttpRefusal::Failed)?;
                        let first = *answers.first().ok_or(HttpRefusal::Failed)?;
                        if !answers.iter().all(|&ip| self.allowed(SocketAddr::new(ip, port))) {
                            return Err(HttpRefusal::NotPublic);
                        }
                        pinned.insert(name.clone(), first);
                        first
                    }
                };
                (Some(host.to_string()), SocketAddr::new(ip, port))
            }
        };
        self.checked(url, https_only, name, at)
    }

    /// The last checks of a hop's address, however it was found.
    fn checked(
        &self,
        url: &Url,
        https_only: bool,
        name: Option<String>,
        at: SocketAddr,
    ) -> Result<(Option<String>, SocketAddr), HttpRefusal> {
        if !self.allowed(at) {
            return Err(HttpRefusal::NotPublic);
        }
        if https_only && url.scheme() != "https" && !self.also_public.contains(&at) {
            return Err(HttpRefusal::Scheme);
        }
        Ok((name, at))
    }

    fn allowed(&self, at: SocketAddr) -> bool {
        address::public(at.ip()) || self.also_public.contains(&at)
    }
}

/// The resolver behind every request's one known name: it knows no other.
pub(super) struct NoLookup;

impl reqwest::dns::Resolve for NoLookup {
    fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async { Err("no lookup outside the pinned address".into()) })
    }
}

/// An answer's status, type and body, refused when the body is above `max`.
pub(super) async fn read_all(answer: reqwest::Result<reqwest::Response>, max: u64) -> Result<Response, HttpRefusal> {
    let mut response = answer.map_err(failure)?;
    if response.content_length().is_some_and(|n| n > max) {
        return Err(HttpRefusal::TooBig);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failure)? {
        if body.len() as u64 + chunk.len() as u64 > max {
            return Err(HttpRefusal::TooBig);
        }
        body.extend_from_slice(&chunk);
    }
    let kind = response.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string);
    Ok(Response { status: response.status().as_u16(), kind, body, headers: Default::default() })
}

fn failure(e: reqwest::Error) -> HttpRefusal {
    if e.is_timeout() { HttpRefusal::Timeout } else { HttpRefusal::Failed }
}

/// A URL a request may start from: `http` or `https`, a host, no user or password, no space or control character,
/// at most [`URL_MAX`] long. The fragment is dropped (it never leaves the client anyway).
pub fn check_url(text: &str) -> Result<Url, HttpRefusal> {
    if text.is_empty() || text.len() > URL_MAX || text.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(HttpRefusal::BadUrl);
    }
    let mut url = Url::parse(text).map_err(|_| HttpRefusal::BadUrl)?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(HttpRefusal::Scheme);
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(HttpRefusal::Credentials);
    }
    if url.host().is_none() {
        return Err(HttpRefusal::BadUrl);
    }
    url.set_fragment(None);
    Ok(url)
}

/// Where a redirect leads, checked as a first URL is; never from `https` down to `http`.
pub fn next_url(from: &Url, location: &str) -> Result<Url, HttpRefusal> {
    let next = from.join(location).map_err(|_| HttpRefusal::BadUrl)?;
    let next = check_url(next.as_str())?;
    if from.scheme() == "https" && next.scheme() == "http" {
        return Err(HttpRefusal::Downgrade);
    }
    Ok(next)
}

/// A name that only means something on this machine or the person's own network, refused without asking DNS.
pub fn local_name(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty() || h == "localhost" {
        return true;
    }
    const LOCAL: [&str; 7] = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".intranet", ".corp"];
    LOCAL.iter().any(|s| h.ends_with(s)) || !h.contains('.')
}

/// `application/x-www-form-urlencoded`: unreserved bytes as they are, a space as `+`, everything else `%XX`.
pub fn form_body(form: &[(String, String)]) -> String {
    let encode = |s: &str| -> String {
        s.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'*' => (b as char).to_string(),
                b' ' => "+".to_string(),
                _ => format!("%{b:02X}"),
            })
            .collect()
    };
    form.iter().map(|(k, v)| format!("{}={}", encode(k), encode(v))).collect::<Vec<_>>().join("&")
}

impl HttpRefusal {
    /// How a refusal reaches the plugin.
    pub fn wire(self) -> agentloft_protocol::WireError {
        use agentloft_protocol::ErrorCode as C;
        let (code, message) = match self {
            HttpRefusal::BadUrl | HttpRefusal::Scheme | HttpRefusal::Credentials => {
                (C::BadParams, "not a URL a plugin may fetch")
            }
            HttpRefusal::LocalName | HttpRefusal::NotPublic | HttpRefusal::Downgrade => {
                (C::Refused, "not a public address")
            }
            HttpRefusal::Redirects => (C::Failed, "too many redirects"),
            HttpRefusal::TooBig => (C::Refused, "above the cap"),
            HttpRefusal::Timeout => (C::Timeout, "no answer in time"),
            HttpRefusal::Failed => (C::Failed, "the request failed"),
        };
        agentloft_protocol::WireError::new(code, message).because(self.reason())
    }
}

#[cfg(test)]
#[path = "http_client_tests.rs"]
mod tests;
