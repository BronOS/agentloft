//! The checks every HTTP request and WebSocket upgrade on the TCP listener passes before routing, as pure functions
//! (the HTTP layer applies them). They stop the two attacks a daemon on localhost invites:
//! - **DNS rebinding:** a page on `evil.example` whose name later resolves to 127.0.0.1 sends `Host: evil.example`;
//!   only our own names and port are accepted.
//! - **Cross-site requests and WebSocket hijacking:** any page the person visits can aim a request at localhost; a
//!   POST must carry our exact origin, and an upgrade from a browser (which always sends `Origin`) must too. There
//!   are no cookies at all, so nothing ambient rides along.
//!
//! One origin is canonical, `http://localhost:<port>`, because `localStorage` (where a browser keeps its credential)
//! is per origin. A static page asked for through `127.0.0.1` or `[::1]` is redirected there; a POST or upgrade
//! carrying another origin is refused.

use tokio::time::Instant;

/// What a request is, for the checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A GET or HEAD of a static file.
    Static,
    /// A state-changing request (`POST /auth/redeem`).
    Post,
    /// A WebSocket upgrade (`GET /ws`).
    Upgrade,
    /// A request under `/v/` (a view's files and blobs, a page's blob upload): its ticket is the capability, so any
    /// Origin passes (a sandboxed page's is `null`); the canonical Host only, and never a redirect.
    Ticket,
}

/// What the HTTP layer does with a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Route it.
    Pass,
    /// Answer 308 with this `Location` (same path and query, on the canonical origin; the browser keeps the
    /// fragment).
    Redirect(String),
    /// Answer 403 with no body; nothing is routed.
    Refuse(Why),
}

/// Why a request was refused, for `access.log`. Never sent to the client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    Host,
    Origin,
}

/// The origin a browser page of this daemon has.
pub fn canonical_origin(port: u16) -> String {
    format!("http://localhost:{port}")
}

/// Which of our names a `Host` header is: the canonical one, a loopback alias, or none of ours.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Host {
    Canonical,
    Alias,
    Foreign,
}

fn host(header: Option<&str>, port: u16) -> Host {
    let Some(h) = header else { return Host::Foreign };
    // `name:port`, with the port required and exactly ours. Names are compared without case; nothing is parsed with
    // a pattern.
    let Some((name, p)) = h.rsplit_once(':') else { return Host::Foreign };
    if p != port.to_string() {
        return Host::Foreign;
    }
    if name.eq_ignore_ascii_case("localhost") {
        Host::Canonical
    } else if name == "127.0.0.1" || name == "[::1]" {
        Host::Alias
    } else {
        Host::Foreign
    }
}

/// The one decision for a request on the TCP listener. `path_and_query` is the request target's path and query (a
/// redirect keeps them); `host` and `origin` are the headers as sent (`None` when absent or not text).
pub fn decide(
    kind: Kind,
    host_header: Option<&str>,
    origin: Option<&str>,
    path_and_query: &str,
    port: u16,
) -> Decision {
    let h = host(host_header, port);
    if h == Host::Foreign {
        return Decision::Refuse(Why::Host);
    }
    let ours = canonical_origin(port);
    match kind {
        Kind::Static => {
            if h == Host::Alias {
                let path = if path_and_query.starts_with('/') { path_and_query } else { "/" };
                return Decision::Redirect(format!("{ours}{path}"));
            }
            Decision::Pass
        }
        // A browser always sends Origin on a POST; a request without one is not a page of ours.
        Kind::Post => {
            if origin == Some(ours.as_str()) {
                Decision::Pass
            } else {
                Decision::Refuse(Why::Origin)
            }
        }
        // Browsers always send Origin on an upgrade, so a missing one is a non-browser client (`aloft`, tests,
        // Tauri), which proves itself at hello. A present one must be ours exactly.
        Kind::Upgrade => match origin {
            None => Decision::Pass,
            Some(o) if o == ours => Decision::Pass,
            Some(_) => Decision::Refuse(Why::Origin),
        },
        // A frame's address is always the canonical origin's; an alias is no page of ours and gets no redirect.
        Kind::Ticket => {
            if h == Host::Canonical {
                Decision::Pass
            } else {
                Decision::Refuse(Why::Host)
            }
        }
    }
}

/// Which header set a response gets, by its path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    /// The web client's pages and routes: [`security_headers`].
    App,
    /// `/sdk/` and `/theme/`: files a view's sandboxed frame loads (an opaque origin), so readable cross-origin.
    Shared,
    /// `/v/`: a view's pages and blobs. As `Shared`, and never stored.
    View,
    /// [`PAGE_FRAME`]: the empty page the client frames the Browser's pages in.
    PageFrame,
}

/// An empty page of our origin that the client puts one frame in: a page of the Browser, sandboxed. Only this page may
/// frame the web; it runs no script, so a plugin's frame that goes to it gets a blank page and no way on.
pub const PAGE_FRAME: &str = "/page-frame";

pub fn class(path: &str) -> Class {
    if path == PAGE_FRAME {
        Class::PageFrame
    } else if path.starts_with("/v/") {
        Class::View
    } else if path.starts_with("/sdk/") || path.starts_with("/theme/") {
        Class::Shared
    } else {
        Class::App
    }
}

/// The paths one view page may load from: its plugin version's folder under its ticket, and the ticket's blobs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PagePaths {
    /// `/v/<ticket>/<plugin>@<version>/`.
    pub package: String,
    /// `/v/<ticket>/blob`.
    pub blobs: String,
}

/// The CSP of a `/v/` or `/sdk/` response. It begins `sandbox allow-scripts`, so a file opened as a top-level page
/// is still an opaque origin that cannot read the client's credential. A view page's (`page`) names exact origins
/// and paths, never `'self'`: scripts from its own folder and the SDK, styles the same plus inline ones, images,
/// media and fonts the same plus `data:`, `blob:` and its blobs (fonts also the theme's, which the SDK's stylesheet
/// loads: D48), `connect-src` its blobs only. Anything else
/// (an SDK file, a theme file, a miss) loads nothing.
pub fn view_csp(origin: &str, page: Option<&PagePaths>) -> String {
    let tail = format!("form-action 'none'; base-uri 'none'; frame-ancestors {origin}");
    let Some(p) = page else {
        return format!("sandbox allow-scripts; default-src 'none'; {tail}");
    };
    let code = format!("{origin}{} {origin}/sdk/", p.package);
    let media = format!("{code} data: blob: {origin}{}/", p.blobs);
    format!(
        "sandbox allow-scripts; default-src 'none'; script-src {code}; style-src {code} 'unsafe-inline'; \
         img-src {media}; media-src {media}; font-src {media} {origin}/theme/fonts/; connect-src {origin}{b} {origin}{b}/; \
         worker-src blob:; {tail}",
        b = p.blobs
    )
}

/// The headers of the `Shared` and `View` classes besides the CSP: readable from a sandboxed frame (CORP
/// `cross-origin`, `Access-Control-Allow-Origin: *`, since a module script, an `import()` and a blob read from an
/// opaque origin are CORS requests), framed only by our origin (the CSP's `frame-ancestors`, so no
/// `X-Frame-Options`). No cookie ever. A `View` response is never stored.
pub fn shared_headers(class: Class) -> Vec<(&'static str, &'static str)> {
    let mut headers = vec![
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("cross-origin-resource-policy", "cross-origin"),
        ("access-control-allow-origin", "*"),
    ];
    if class == Class::View {
        headers.push(("cache-control", "no-store"));
    }
    headers
}

/// The headers of [`PAGE_FRAME`]: framed by our origin only, and it loads nothing but frames of the web.
pub fn page_frame_headers() -> Vec<(&'static str, &'static str)> {
    vec![
        (
            "content-security-policy",
            "default-src 'none'; frame-src http: https:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
        ),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("cross-origin-resource-policy", "same-origin"),
    ]
}

/// The headers on every response, refusals and redirects included. `no_store` is for the pages and routes that see
/// a secret (`/open`, `/join`, `/auth/*`). No `Set-Cookie` and no `Access-Control-*`, ever.
pub fn security_headers(no_store: bool) -> Vec<(&'static str, &'static str)> {
    let mut headers = vec![
        (
            "content-security-policy",
            // Inline styles are allowed because the terminal library injects its styles at run time from the theme
            // (no hash or nonce fits), and its DOM renderer, the fallback when WebGL fails, is unusable without
            // them. Scripts stay strict, and Trusted Types are enforced for them. Frames stay on our
            // origin: this is what stops a plugin's page from taking what it shows to another site. The Browser's
            // pages are framed inside `/page-frame`, which has a policy of its own.
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; \
             frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; \
             require-trusted-types-for 'script'",
        ),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("cross-origin-opener-policy", "same-origin"),
        ("cross-origin-resource-policy", "same-origin"),
    ];
    if no_store {
        headers.push(("cache-control", "no-store"));
    }
    headers
}

/// A token bucket: `capacity` at once, refilled at `per_second`. Time is a tokio instant passed in, so tests drive
/// it without a runtime and a paused runtime drives it in integration tests.
#[derive(Debug)]
pub struct Bucket {
    capacity: f64,
    per_second: f64,
    tokens: f64,
    last: Option<Instant>,
}

impl Bucket {
    pub fn new(capacity: u32, per_second: u32) -> Bucket {
        Bucket {
            capacity: f64::from(capacity),
            per_second: f64::from(per_second),
            tokens: f64::from(capacity),
            last: None,
        }
    }

    fn refill(&mut self, now: Instant) {
        if let Some(last) = self.last {
            let elapsed = now.saturating_duration_since(last).as_secs_f64();
            self.tokens = (self.tokens + elapsed * self.per_second).min(self.capacity);
        }
        self.last = Some(now);
    }

    /// Whether a token is there, without taking it.
    pub fn has_room(&mut self, now: Instant) -> bool {
        self.refill(now);
        self.tokens >= 1.0
    }

    /// Takes one token, or answers how many milliseconds until one is there.
    pub fn take(&mut self, now: Instant) -> Result<(), u32> {
        self.refill(now);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            Ok(())
        } else {
            let wait = (1.0 - self.tokens) / self.per_second * 1000.0;
            Err(wait.ceil().clamp(1.0, f64::from(u32::MAX)) as u32)
        }
    }
}

/// The TCP listeners of the front door: `127.0.0.1:P` and, when this machine has an IPv6 loopback, `[::1]:P` on the
/// same port. Binding both matters: `localhost` resolves to both, a browser may try `::1` first, and a process
/// holding `[::1]:P` would otherwise receive the pairing link's page and read its fragment.
#[derive(Debug)]
pub struct Loopback {
    pub v4: std::net::TcpListener,
    /// `None` only when the machine has no IPv6 loopback, so nothing else can hold it either.
    pub v6: Option<std::net::TcpListener>,
    pub port: u16,
}

/// How many fresh ports `--port 0` tries when another process already holds the chosen port on `::1`.
const PORT_ZERO_TRIES: u32 = 5;

/// Binds both loopbacks on `port`. A fixed port taken on either address is an error (the daemon exits and says so;
/// it never moves to another port). With port 0 (tests), the v4 bind picks P, then `::1` must bind P too; if it is
/// taken, a new P is tried, a few times.
pub fn bind_loopback(port: u16) -> Result<Loopback, String> {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener};
    let tries = if port == 0 { PORT_ZERO_TRIES } else { 1 };
    let mut last = String::new();
    for _ in 0..tries {
        let v4 = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port)))
            .map_err(|e| format!("cannot listen on 127.0.0.1:{port}: {e}"))?;
        let bound = v4.local_addr().map_err(|e| e.to_string())?.port();
        match TcpListener::bind(SocketAddr::from((Ipv6Addr::LOCALHOST, bound))) {
            Ok(v6) => return Ok(Loopback { v4, v6: Some(v6), port: bound }),
            Err(e) if e.kind() == std::io::ErrorKind::AddrNotAvailable => {
                return Ok(Loopback { v4, v6: None, port: bound });
            }
            Err(e) => last = format!("cannot listen on [::1]:{bound}: {e}; another program holds it"),
        }
    }
    Err(last)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    const P: u16 = 7433;

    #[test]
    fn a_foreign_host_is_refused() {
        for kind in [Kind::Static, Kind::Post, Kind::Upgrade] {
            for host in [
                Some("evil.example:7433"),
                Some("evil.example"),
                Some("localhost"),
                Some("localhost:7434"),
                Some("localhost:7433.evil.example"),
                Some("127.0.0.2:7433"),
                Some("0.0.0.0:7433"),
                Some("[::]:7433"),
                Some("localhost.:7433"),
                Some(""),
                None,
            ] {
                let origin = Some("http://localhost:7433");
                assert_eq!(decide(kind, host, origin, "/", P), Decision::Refuse(Why::Host), "{kind:?} {host:?}");
            }
        }
    }

    #[test]
    fn our_names_pass() {
        for host in ["localhost:7433", "LOCALHOST:7433"] {
            assert_eq!(decide(Kind::Static, Some(host), None, "/", P), Decision::Pass);
            assert_eq!(decide(Kind::Upgrade, Some(host), None, "/ws", P), Decision::Pass);
        }
        for host in ["127.0.0.1:7433", "[::1]:7433"] {
            assert_eq!(decide(Kind::Upgrade, Some(host), None, "/ws", P), Decision::Pass, "non-browser clients");
        }
    }

    #[test]
    fn a_non_canonical_host_is_redirected_to_localhost() {
        for host in ["127.0.0.1:7433", "[::1]:7433"] {
            assert_eq!(
                decide(Kind::Static, Some(host), None, "/open?x=1", P),
                Decision::Redirect("http://localhost:7433/open?x=1".into())
            );
        }
        // A target that is not a path cannot steer the redirect anywhere but our origin.
        assert_eq!(
            decide(Kind::Static, Some("127.0.0.1:7433"), None, "http://evil.example/", P),
            Decision::Redirect("http://localhost:7433/".into())
        );
        // A POST from the alias origin is refused, never redirected.
        assert_eq!(
            decide(Kind::Post, Some("127.0.0.1:7433"), Some("http://127.0.0.1:7433"), "/auth/redeem", P),
            Decision::Refuse(Why::Origin)
        );
    }

    #[test]
    fn upgrade_from_another_origin_is_refused() {
        for origin in [
            "http://evil.example",
            "http://localhost:3000",
            "http://127.0.0.1:7433",
            "https://localhost:7433",
            "http://localhost:7433/",
            "null",
            "",
        ] {
            assert_eq!(
                decide(Kind::Upgrade, Some("localhost:7433"), Some(origin), "/ws", P),
                Decision::Refuse(Why::Origin),
                "{origin}"
            );
        }
        assert_eq!(
            decide(Kind::Upgrade, Some("localhost:7433"), Some("http://localhost:7433"), "/ws", P),
            Decision::Pass
        );
    }

    #[test]
    fn a_post_needs_our_exact_origin() {
        let post = |origin| decide(Kind::Post, Some("localhost:7433"), origin, "/auth/redeem", P);
        assert_eq!(post(Some("http://localhost:7433")), Decision::Pass);
        for origin in [None, Some("http://localhost:3000"), Some("http://evil.example"), Some("null")] {
            assert_eq!(post(origin), Decision::Refuse(Why::Origin), "{origin:?}");
        }
    }

    #[test]
    fn the_port_in_the_checks_is_the_bound_one() {
        assert_eq!(decide(Kind::Static, Some("localhost:50123"), None, "/", 50123), Decision::Pass);
        assert_eq!(decide(Kind::Static, Some("localhost:7433"), None, "/", 50123), Decision::Refuse(Why::Host));
        assert_eq!(canonical_origin(50123), "http://localhost:50123");
    }

    #[test]
    fn a_ticket_request_takes_any_origin_and_only_the_canonical_host() {
        for origin in [None, Some("null"), Some("http://evil.example"), Some("http://localhost:7433")] {
            assert_eq!(decide(Kind::Ticket, Some("localhost:7433"), origin, "/v/t/blob", P), Decision::Pass);
            for alias in ["127.0.0.1:7433", "[::1]:7433"] {
                assert_eq!(
                    decide(Kind::Ticket, Some(alias), origin, "/v/t/a@1.0.0/index.html", P),
                    Decision::Refuse(Why::Host),
                    "no redirect from {alias}"
                );
            }
            assert_eq!(
                decide(Kind::Ticket, Some("evil.example:7433"), origin, "/v/t/x", P),
                Decision::Refuse(Why::Host)
            );
        }
    }

    #[test]
    fn view_routes_have_their_own_headers() {
        assert_eq!(class("/v/t/a@1.0.0/index.html"), Class::View);
        assert_eq!(class("/sdk/1/view.js"), Class::Shared);
        assert_eq!(class("/theme/dark.css"), Class::Shared);
        for app in ["/", "/v", "/sdk", "/p/x", "/assets/a.js", "/ws", "/auth/redeem", "/vx/"] {
            assert_eq!(class(app), Class::App, "{app}");
        }
        let o = "http://localhost:7433";
        let page = PagePaths { package: "/v/T/a@1.2.3/".into(), blobs: "/v/T/blob".into() };
        assert_eq!(
            view_csp(o, Some(&page)),
            "sandbox allow-scripts; default-src 'none'; \
             script-src http://localhost:7433/v/T/a@1.2.3/ http://localhost:7433/sdk/; \
             style-src http://localhost:7433/v/T/a@1.2.3/ http://localhost:7433/sdk/ 'unsafe-inline'; \
             img-src http://localhost:7433/v/T/a@1.2.3/ http://localhost:7433/sdk/ data: blob: http://localhost:7433/v/T/blob/; \
             media-src http://localhost:7433/v/T/a@1.2.3/ http://localhost:7433/sdk/ data: blob: http://localhost:7433/v/T/blob/; \
             font-src http://localhost:7433/v/T/a@1.2.3/ http://localhost:7433/sdk/ data: blob: http://localhost:7433/v/T/blob/ \
             http://localhost:7433/theme/fonts/; \
             connect-src http://localhost:7433/v/T/blob http://localhost:7433/v/T/blob/; worker-src blob:; \
             form-action 'none'; base-uri 'none'; frame-ancestors http://localhost:7433"
        );
        assert_eq!(
            view_csp(o, None),
            "sandbox allow-scripts; default-src 'none'; form-action 'none'; base-uri 'none'; \
             frame-ancestors http://localhost:7433"
        );
        for csp in [view_csp(o, Some(&page)), view_csp(o, None)] {
            assert!(!csp.contains("'self'") && !csp.contains("unsafe-eval") && !csp.contains("allow-same-origin"));
        }
        let shared = shared_headers(Class::Shared);
        assert!(shared.contains(&("cross-origin-resource-policy", "cross-origin")));
        assert!(shared.contains(&("access-control-allow-origin", "*")));
        assert!(shared.iter().all(|(k, _)| *k != "set-cookie" && *k != "x-frame-options" && *k != "cache-control"));
        assert!(shared_headers(Class::View).contains(&("cache-control", "no-store")));
    }

    /// A plugin's page is in a frame of the client's: were other origins allowed there, it could go to one with what
    /// it shows in the address.
    #[test]
    fn only_the_page_frame_may_frame_the_web() {
        let csp = |h: Vec<(&str, &'static str)>| h.iter().find(|(n, _)| *n == "content-security-policy").unwrap().1;
        for no_store in [true, false] {
            let app = csp(security_headers(no_store));
            assert!(app.starts_with("default-src 'self';") && !app.contains("frame-src"), "{app}");
        }
        let frame = csp(page_frame_headers());
        assert!(frame.contains("default-src 'none'") && !frame.contains("script-src"), "{frame}");
        assert!(frame.contains("frame-src http: https:") && frame.contains("frame-ancestors 'self'"), "{frame}");
        assert_eq!(class("/page-frame"), Class::PageFrame);
        assert_eq!(class("/page-frame/x"), Class::App);
    }

    #[test]
    fn the_security_headers_never_include_a_cookie_or_cors() {
        for no_store in [false, true] {
            let headers = security_headers(no_store);
            assert!(headers.iter().all(|(k, _)| *k != "set-cookie" && !k.starts_with("access-control-")));
            let csp = headers.iter().find(|(k, _)| *k == "content-security-policy").unwrap().1;
            for part in [
                "frame-ancestors 'none'",
                "script-src 'self';",
                "base-uri 'none'",
                "require-trusted-types-for 'script'",
                "connect-src 'self';",
            ] {
                assert!(csp.contains(part), "{part}");
            }
            // Only styles may be inline; never scripts.
            let script = csp.split(';').find(|d| d.trim().starts_with("script-src")).unwrap();
            assert!(!script.contains("unsafe"), "{script}");
            assert!(!csp.contains("unsafe-eval"));
            assert_eq!(csp.matches("unsafe-inline").count(), 1);
            assert!(csp.contains("style-src 'self' 'unsafe-inline'"));
            assert_eq!(headers.iter().any(|(k, v)| *k == "cache-control" && *v == "no-store"), no_store);
        }
    }

    #[test]
    fn both_loopbacks_are_bound_on_one_port() {
        let l = bind_loopback(0).unwrap();
        assert_eq!(l.v4.local_addr().unwrap().port(), l.port);
        if let Some(v6) = &l.v6 {
            assert_eq!(v6.local_addr().unwrap().port(), l.port);
            assert!(v6.local_addr().unwrap().ip().is_loopback());
        }
        assert!(l.v4.local_addr().unwrap().ip().is_loopback());
    }

    #[test]
    fn a_taken_port_is_an_error_not_another_port() {
        let first = bind_loopback(0).unwrap();
        let err = bind_loopback(first.port).unwrap_err();
        assert!(err.contains(&first.port.to_string()), "{err}");
    }

    #[test]
    fn a_squatted_v6_loopback_is_an_error() {
        // Another program holds [::1]:P while 127.0.0.1:P is free.
        let Ok(squatter) = std::net::TcpListener::bind("[::1]:0") else {
            return; // No IPv6 loopback on this machine: nothing can be squatted.
        };
        let port = squatter.local_addr().unwrap().port();
        let err = bind_loopback(port).unwrap_err();
        assert!(err.contains("[::1]"), "{err}");
        assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_ok(), "the v4 port was let go again");
    }

    #[test]
    fn the_bucket_allows_its_burst_then_its_rate() {
        let t0 = Instant::now();
        let mut b = Bucket::new(10, 1);
        for i in 0..10 {
            assert!(b.take(t0).is_ok(), "burst {i}");
        }
        let wait = b.take(t0).unwrap_err();
        assert!((1..=1000).contains(&wait), "{wait}");
        assert!(b.take(t0 + Duration::from_millis(500)).is_err());
        assert!(b.take(t0 + Duration::from_millis(1001)).is_ok(), "refilled");
        assert!(b.take(t0 + Duration::from_millis(1001)).is_err());
        // It never fills past its capacity.
        let later = t0 + Duration::from_secs(3600);
        for _ in 0..10 {
            assert!(b.take(later).is_ok());
        }
        assert!(b.take(later).is_err());
    }
}
