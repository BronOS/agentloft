//! Whether a site lets another page frame it: what the web client must know before it shows an empty frame. Read from
//! the answer's headers, once, with no cookies.

use std::time::Duration;

use reqwest::header::HeaderMap;

/// How long a site has to answer before its framing is left unknown.
pub const DEADLINE: Duration = Duration::from_secs(4);

/// Whether an answer's headers refuse a frame in `client` (agentloft's origin, never the site's own).
pub fn refuses(headers: &HeaderMap, client: &str) -> bool {
    let policies = headers.get_all("content-security-policy").iter().filter_map(|v| v.to_str().ok());
    let mut ancestors = policies.flat_map(|v| v.split([';', ','])).filter_map(|d| {
        let mut words = d.split_ascii_whitespace();
        words.next().filter(|w| w.eq_ignore_ascii_case("frame-ancestors"))?;
        Some(words.map(str::to_ascii_lowercase).collect::<Vec<_>>())
    });
    let lets = |list: &Vec<String>| list.iter().any(|s| s == "*" || s == "http:" || s == client);
    match ancestors.next() {
        // With one, `X-Frame-Options` is ignored; every policy must allow.
        Some(first) => !lets(&first) || ancestors.any(|l| !lets(&l)),
        None => headers
            .get_all("x-frame-options")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .any(|v| v.split(',').any(|w| matches!(w.trim().to_ascii_lowercase().as_str(), "deny" | "sameorigin"))),
    }
}

/// A server on this machine: `None` when nothing answers there, else whether it refuses frames.
pub async fn of_this_machine(url: &str, client: &str) -> Option<bool> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let port = parsed.port_or_known_default()?;
    let mut answers = false;
    for host in ["127.0.0.1", "::1"] {
        let connect = tokio::net::TcpStream::connect((host, port));
        answers = answers || matches!(tokio::time::timeout(Duration::from_secs(2), connect).await, Ok(Ok(_)));
    }
    if !answers {
        return None;
    }
    // Redirects are followed only on this machine.
    let near = reqwest::redirect::Policy::custom(|a| {
        let here = a.url().host_str().is_some_and(super::address::loopback);
        if here && a.previous().len() < 4 { a.follow() } else { a.stop() }
    });
    let http = reqwest::Client::builder().no_proxy().redirect(near).timeout(DEADLINE).build().ok()?;
    Some(http.get(parsed).send().await.is_ok_and(|r| refuses(r.headers(), client)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers_say_who_may_frame() {
        let me = "http://localhost:7433";
        for (list, want) in [
            (&[][..], false),
            (&[("x-frame-options", "DENY")], true),
            (&[("x-frame-options", "SameOrigin")], true),
            (&[("x-frame-options", "ALLOWALL")], false),
            (&[("content-security-policy", "default-src 'self'")], false),
            (&[("content-security-policy", "default-src 'self'; frame-ancestors 'none'")], true),
            (&[("content-security-policy", "frame-ancestors 'self' https://a.test")], true),
            (&[("content-security-policy", "frame-ancestors *"), ("x-frame-options", "DENY")], false),
            (&[("content-security-policy", "frame-ancestors http://localhost:7433")], false),
            (&[("content-security-policy", "frame-ancestors *, frame-ancestors 'none'")], true),
        ] {
            let mut h = HeaderMap::new();
            for (k, v) in list {
                h.append(*k, v.parse().unwrap());
            }
            assert_eq!(refuses(&h, me), want, "{list:?}");
        }
    }
}
