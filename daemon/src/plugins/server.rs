//! `ctx.net.server` (ADR 0077): a request the daemon makes for a plugin to the one server whose address the person saved
//! in a `server` setting, also on their own network. The saved origin (scheme, host and port) is the whole reach: the
//! path stays under the saved one, a redirect is not followed, nothing but JSON and one bearer key is sent, and
//! agentloft's own ports on this computer are refused. The name is looked up once a request and that address is the one
//! connected to and checked.

use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::sync::Arc;
use std::time::Duration;

use agentloft_protocol::{ErrorCode, FieldType, Manifest, WireError};
use reqwest::Url;
use reqwest::header::{ACCEPT, ACCEPT_ENCODING, AUTHORIZATION, CONTENT_TYPE, HeaderValue};

use super::http_client::{HttpRefusal, Lookup, Response, check_url};

pub const ANSWER_MAX: u64 = 16 << 20;
/// The most a request's JSON holds.
pub const SENT_MAX: usize = 900 << 10;
/// A model may think for a while.
pub const DEADLINE_SECS: u64 = 120;
pub const IN_FLIGHT: usize = 4;

/// The keys of the `server` settings a manifest's `net` names.
pub fn settings_of(m: &Manifest) -> impl Iterator<Item = &str> {
    let fields = m.contributes.settings.as_ref().map_or(&[][..], |d| d.fields.as_slice());
    m.capabilities
        .net
        .iter()
        .filter_map(|n| n.strip_prefix("$setting:"))
        .filter(|key| fields.iter().any(|f| f.kind == FieldType::Server && f.key == *key))
}

/// A server's address as the person typed it, checked: `http` or `https`, a host, maybe a port and a path.
#[derive(Debug, Clone, PartialEq)]
pub struct Address(Url);

pub fn address(text: &str) -> Result<Address, &'static str> {
    let url = check_url(text.trim()).map_err(|e| match e {
        HttpRefusal::Scheme | HttpRefusal::BadUrl => "an address starts with http:// or https://",
        HttpRefusal::Credentials => "leave the user name and password out of the address",
        _ => "not an address",
    })?;
    if url.query().is_some() || text.contains('#') {
        return Err("leave out what follows ? or #");
    }
    if literal(&url).is_some_and(never) {
        return Err("no server has this address");
    }
    if hides_a_step(url.path()) {
        return Err("write the path without %2F, %5C, %2E or %25");
    }
    Ok(Address(url))
}

impl Address {
    /// What is granted and what the approval names: the scheme, the host and the port.
    pub fn origin(&self) -> String {
        self.0.origin().ascii_serialization()
    }

    /// How it is saved: without a slash at the end.
    pub fn shown(&self) -> String {
        self.0.as_str().trim_end_matches('/').to_string()
    }

    /// The address of `path` under this one, and nowhere else.
    fn under(&self, path: &str) -> Option<Url> {
        if hides_a_step(path.split('?').next().unwrap_or_default()) {
            return None;
        }
        let base = format!("{}/", self.shown());
        let url = check_url(&format!("{base}{path}")).ok()?;
        (url.origin() == self.0.origin() && url.as_str().starts_with(&base) && !path.contains(['#', '\\']))
            .then_some(url)
    }
}

/// Whether a path holds a slash, a backslash, a dot or a percent sign written as `%..`: a server that decodes it before it
/// looks may read a step out of the saved path that is not seen here.
fn hides_a_step(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    ["%2f", "%5c", "%2e", "%25"].iter().any(|hidden| path.contains(hidden))
}

fn literal(url: &Url) -> Option<IpAddr> {
    let host = url.host_str()?;
    host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host).parse().ok()
}

/// Addresses that are no server of a person: unspecified, multicast, broadcast, and link-local, where a cloud's
/// metadata service answers.
fn never(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => v4.octets()[0] == 0 || v4.is_multicast() || v4.is_broadcast() || v4.is_link_local(),
        IpAddr::V6(v6) => v6.is_unspecified() || v6.is_multicast() || v6.is_unicast_link_local(),
    }
}

/// Whether `ip` is this computer's own: only an own address can be bound.
fn here(ip: IpAddr) -> bool {
    ip.to_canonical().is_loopback() || UdpSocket::bind((ip, 0)).is_ok()
}

pub struct Ask {
    pub address: Address,
    pub path: String,
    /// JSON to `POST`; none is a `GET`.
    pub post: Option<String>,
    pub bearer: Option<String>,
    pub max_bytes: Option<u32>,
    /// agentloft's own ports on this computer, now.
    pub own_ports: Vec<u16>,
}

fn refused(reason: &str, message: &str) -> WireError {
    WireError::new(ErrorCode::Refused, message).because(reason)
}

pub async fn ask(lookup: &dyn Lookup, a: Ask) -> Result<Response, WireError> {
    let max = a.max_bytes.map_or(ANSWER_MAX, u64::from);
    if max > ANSWER_MAX {
        return Err(HttpRefusal::TooBig.wire());
    }
    if let Some(json) = &a.post {
        if json.len() > SENT_MAX {
            return Err(WireError::new(ErrorCode::BadParams, "a request to a server holds at most 900 KiB"));
        }
        if serde_json::from_str::<serde::de::IgnoredAny>(json).is_err() {
            return Err(WireError::new(ErrorCode::BadParams, "the body is JSON"));
        }
    }
    let url = a
        .address
        .under(&a.path)
        .ok_or_else(|| WireError::new(ErrorCode::BadParams, "not a path under the saved address").because("badPath"))?;
    let port = url.port_or_known_default().ok_or_else(|| HttpRefusal::Scheme.wire())?;
    let name = url.host_str().unwrap_or_default().to_string();
    let ip = match literal(&url) {
        Some(ip) => ip,
        None => {
            let found = lookup.lookup(name.clone()).await;
            // IPv4 first: a server at home that listens on one kind listens on that one.
            let found = found.map_err(|_| HttpRefusal::Failed.wire())?;
            *found.iter().find(|ip| ip.is_ipv4()).or(found.first()).ok_or_else(|| HttpRefusal::Failed.wire())?
        }
    };
    if never(ip) {
        return Err(refused("notAServer", "no server has this address"));
    }
    if a.own_ports.contains(&port) && here(ip) {
        return Err(refused("ownPort", "agentloft's own address is not a server for a plugin"));
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(0)
        .http1_only()
        .user_agent("agentloft")
        .connect_timeout(Duration::from_secs(10))
        .dns_resolver(Arc::new(super::http_client::NoLookup))
        .resolve(&name, SocketAddr::new(ip, port))
        .build()
        .map_err(|_| HttpRefusal::Failed.wire())?;
    let mut request = match a.post {
        Some(json) => client.post(url).header(CONTENT_TYPE, "application/json").body(json),
        None => client.get(url),
    };
    if let Some(key) = a.bearer {
        let mut value = HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| {
            WireError::new(ErrorCode::BadParams, "the key holds characters no key has").because("badKey")
        })?;
        value.set_sensitive(true);
        request = request.header(AUTHORIZATION, value);
    }
    let request = request.header(ACCEPT, "application/json").header(ACCEPT_ENCODING, "identity");
    super::http_client::read_all(request.send().await, max).await.map_err(HttpRefusal::wire)
}

#[cfg(test)]
#[path = "server_tests.rs"]
mod tests;
