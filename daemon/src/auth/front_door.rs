//! The checks every HTTP request and WebSocket upgrade on the TCP listener passes before routing, as pure functions
//! (the HTTP layer applies them). They stop the two attacks a daemon on localhost invites:
//! - **DNS rebinding:** a page on `evil.example` whose name later resolves to 127.0.0.1 sends `Host: evil.example`;
//!   only our own names and port are accepted.
//! - **Cross-site requests and WebSocket hijacking:** any page the person visits can aim a request at localhost; a
//!   POST must carry our exact origin, and an upgrade from a browser (which always sends `Origin`) must too. There
//!   are no cookies at all, so nothing ambient rides along.
//!
//! The origins that are ours ([`Doors`]): `http://localhost:<port>`; the public URL, when one is set; the address
//! the connection arrived at, as a number, over `http`; and a tunnel's name, `http://<name>.localhost:<any port>`, on a
//! connection that arrived at loopback (the desktop app's SSH tunnels: ADR 0049). The last two need no setting to be
//! safe: a hostile site can point its own name at this computer, but the browser then sends that name, and nobody can
//! own a name under `localhost`. On loopback the canonical origin is
//! `http://localhost:<port>`, because `localStorage` (where a browser keeps its credential) is per origin: a page asked
//! for through `127.0.0.1` or `[::1]` is redirected there, and a POST or upgrade from another origin is refused.
//!
//! Each request is [`Place::Here`] or [`Place::Elsewhere`]. Here is a connection that arrived at loopback and asked for
//! `localhost`; it gives no right by itself.

use std::net::IpAddr;

use tokio::time::Instant;

/// What a request is, for the checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A GET or HEAD of a static file.
    Static,
    /// A state-changing request (`POST /auth/redeem`, `PUT /u/<token>`).
    Post,
    /// A WebSocket upgrade (`GET /ws`).
    Upgrade,
    /// A request under `/v/` (a view's files and blobs, a page's blob upload): its ticket is the capability, so any
    /// Origin passes (a sandboxed page's is `null`); a Host of ours only, and never a redirect.
    Ticket,
    /// A file's bytes under `/d/`: its token is the capability. Never redirected, as `Ticket`; but only our own pages
    /// fetch it, so an Origin, when there is one, must be ours.
    Token,
}

/// What the HTTP layer does with a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Route it: it asked for `origin`, one of ours, from `place`.
    Pass { origin: String, place: Place },
    /// Answer 308 with this `Location` (same path and query, on the canonical origin; the browser keeps the
    /// fragment).
    Redirect(String),
    /// Answer 403 with no body; nothing is routed.
    Refuse(Why),
}

impl Decision {
    pub fn passed(&self) -> bool {
        matches!(self, Decision::Pass { .. })
    }
}

/// Why a request was refused, for `access.log`. Never sent to the client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Why {
    Host,
    Origin,
    /// It names `localhost` and carries a forwarding header: a proxy that changed the name.
    Forwarded,
}

impl Why {
    pub fn word(self) -> &'static str {
        match self {
            Why::Host => "host",
            Why::Origin => "origin",
            Why::Forwarded => "forwarded as localhost",
        }
    }
}

/// Where a caller is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Place {
    /// On this computer: it arrived at loopback and asked for `localhost`.
    Here,
    /// Through the public URL, a tunnel, or at one of this computer's other addresses.
    Elsewhere,
}

/// An origin as a browser writes it: the host in lower case (IPv6 in brackets), the scheme's own port left out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Origin {
    https: bool,
    host: String,
    port: u16,
}

impl Origin {
    /// `http://<ip>:<port>`.
    pub fn of_address(ip: IpAddr, port: u16) -> Origin {
        let host = match ip {
            IpAddr::V4(ip) => ip.to_string(),
            IpAddr::V6(ip) => format!("[{ip}]"),
        };
        Origin { https: false, host, port }
    }

    /// A tunnel's origin, from a `Host` header `<name>.localhost:<port>`: one label before `localhost`, and whatever
    /// port the other computer's end has.
    fn of_tunnel(header: &str) -> Option<Origin> {
        let (host, port) = header.split_once(':').unwrap_or((header, "80"));
        let host = host.to_ascii_lowercase();
        let name = host.strip_suffix(".localhost")?;
        let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-';
        if name.is_empty() || name.len() > 63 || !name.chars().all(plain) {
            return None;
        }
        // As a browser writes it: digits only, no zero in front.
        let number: u16 = port.parse().ok().filter(|n: &u16| *n > 0 && n.to_string() == port)?;
        Some(Origin { https: false, host, port: number })
    }

    /// `http://localhost:<port>`.
    pub fn localhost(port: u16) -> Origin {
        Origin { https: false, host: "localhost".into(), port }
    }

    /// A public URL as a person types it: `http` or `https`, a host and maybe a port, and nothing else. `Err` says what
    /// is wrong with it.
    pub fn public(text: &str) -> Result<Origin, &'static str> {
        const SHAPE: &str = "a public URL looks like https://example.com";
        let url = reqwest::Url::parse(text.trim()).map_err(|_| SHAPE)?;
        let https = match url.scheme() {
            "https" => true,
            "http" => false,
            _ => return Err("a public URL starts with http:// or https://"),
        };
        if !url.username().is_empty() || url.password().is_some() {
            return Err("a public URL has no user name or password");
        }
        if url.path() != "/" {
            return Err("a public URL has no path: agentloft needs a host name of its own");
        }
        if url.query().is_some() || url.fragment().is_some() {
            return Err("a public URL ends after the host name and port");
        }
        let host = url.host_str().ok_or(SHAPE)?;
        // The host goes into a policy header: only what a name or an address is made of.
        let plain = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || "-._[]:".contains(c);
        if host.is_empty() || !host.chars().all(plain) {
            return Err(SHAPE);
        }
        Ok(Origin { https, host: host.into(), port: url.port_or_known_default().ok_or(SHAPE)? })
    }

    fn own_port(&self) -> bool {
        self.port == if self.https { 443 } else { 80 }
    }

    /// Whether a `Host` header names this origin. Compared whole and without case; nothing is parsed.
    fn is_host(&self, header: &str) -> bool {
        header.eq_ignore_ascii_case(&format!("{}:{}", self.host, self.port))
            || (self.own_port() && header.eq_ignore_ascii_case(&self.host))
    }
}

impl std::fmt::Display for Origin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}://{}", if self.https { "https" } else { "http" }, self.host)?;
        if self.own_port() { Ok(()) } else { write!(f, ":{}", self.port) }
    }
}

/// What the checks go by: the port the daemon listens on, and the public URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Doors {
    pub port: u16,
    pub public: Option<Origin>,
}

/// A request, as the checks see it.
#[derive(Debug, Clone, Copy)]
pub struct Asked<'a> {
    pub kind: Kind,
    /// The headers as sent; `None` when absent or not text.
    pub host: Option<&'a str>,
    pub origin: Option<&'a str>,
    /// Whether it carries a forwarding header ([`is_forwarding`]).
    pub forwarded: bool,
    /// The request target's path and query, which a redirect keeps.
    pub path_and_query: &'a str,
    /// The address of this computer the connection arrived at.
    pub arrived: IpAddr,
}

/// Whether a header (its name in lower case) is one a proxy adds. They are never believed; one on a request for
/// `localhost` tells that a proxy changed the name.
pub fn is_forwarding(name: &str) -> bool {
    name == "forwarded" || name == "via" || name.starts_with("x-forwarded-")
}

/// The origin a browser page on this computer has.
pub fn canonical_origin(port: u16) -> String {
    Origin::localhost(port).to_string()
}

/// The one decision for a request on the TCP listener.
pub fn decide(asked: &Asked<'_>, doors: &Doors) -> Decision {
    let Some(host) = asked.host else { return Decision::Refuse(Why::Host) };
    let arrived = asked.arrived.to_canonical();
    let localhost = Origin::localhost(doors.port);
    let loopback = |ip: &str| ip.parse().is_ok_and(|ip| Origin::of_address(ip, doors.port).is_host(host));
    // Which of our origins it asked for, from where, and whether by a loopback address in place of the name.
    let (ours, place, alias) = if arrived.is_loopback() && localhost.is_host(host) {
        (localhost, Place::Here, false)
    } else if let Some(public) = doors.public.as_ref().filter(|p| p.is_host(host)) {
        (public.clone(), Place::Elsewhere, false)
    } else if arrived.is_loopback() && (loopback("127.0.0.1") || loopback("::1")) {
        (localhost, Place::Here, true)
    } else if let Some(tunnel) = Origin::of_tunnel(host).filter(|_| arrived.is_loopback()) {
        (tunnel, Place::Elsewhere, false)
    } else {
        let address = Origin::of_address(arrived, doors.port);
        if arrived.is_loopback() || !address.is_host(host) {
            return Decision::Refuse(Why::Host);
        }
        (address, Place::Elsewhere, false)
    };
    if place == Place::Here && asked.forwarded {
        return Decision::Refuse(Why::Forwarded);
    }
    let ours = ours.to_string();
    match asked.kind {
        Kind::Static if alias => {
            let path = if asked.path_and_query.starts_with('/') { asked.path_and_query } else { "/" };
            return Decision::Redirect(format!("{ours}{path}"));
        }
        Kind::Static => {}
        // A browser always sends Origin on a POST; a request without one is not a page of ours.
        Kind::Post if asked.origin != Some(ours.as_str()) => return Decision::Refuse(Why::Origin),
        Kind::Post => {}
        // Browsers always send Origin on an upgrade, so a missing one is a non-browser client (`aloft`, tests), which
        // proves itself at hello. A present one must be ours exactly.
        Kind::Upgrade if asked.origin.is_some_and(|o| o != ours) => return Decision::Refuse(Why::Origin),
        Kind::Upgrade => {}
        // A frame's address is always its page's origin; an alias is no page of ours and gets no redirect.
        Kind::Ticket | Kind::Token if alias => return Decision::Refuse(Why::Host),
        Kind::Token if asked.origin.is_some_and(|o| o != ours) => return Decision::Refuse(Why::Origin),
        Kind::Ticket | Kind::Token => {}
    }
    Decision::Pass { origin: ours, place }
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
    /// `/d/` and `/u/`: a file's bytes: [`token_headers`].
    Bytes,
}

/// An empty page of our origin that the client puts one frame in: a page of the Browser, sandboxed. Only this page may
/// frame the web; it runs no script, so a plugin's frame that goes to it gets a blank page and no way on.
pub const PAGE_FRAME: &str = "/page-frame";

pub fn class(path: &str) -> Class {
    if path == PAGE_FRAME {
        Class::PageFrame
    } else if path.starts_with("/v/") {
        Class::View
    } else if path.starts_with("/d/") || path.starts_with("/u/") {
        Class::Bytes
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

/// The headers of a file's bytes. They are on our own origin and anybody's: an HTML file of a project opened as a page
/// there would be the client itself. So nothing may show them (sandboxed, no type guessed, framed by nobody), no other
/// origin may read them, and nothing stores them. The route adds that they are a download.
pub fn token_headers() -> Vec<(&'static str, &'static str)> {
    vec![
        (
            "content-security-policy",
            "sandbox; default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
        ),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("cross-origin-opener-policy", "same-origin"),
        ("cross-origin-resource-policy", "same-origin"),
        ("cache-control", "no-store"),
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
        self.take_all(1, now)
    }

    /// Takes `n` tokens (at most the capacity) or none, and then answers how many milliseconds until they are there.
    pub fn take_all(&mut self, n: usize, now: Instant) -> Result<(), u32> {
        self.refill(now);
        let n = n as f64;
        if self.tokens >= n {
            self.tokens -= n;
            Ok(())
        } else {
            let wait = (n - self.tokens) / self.per_second * 1000.0;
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

    /// A request on this computer, with no public URL set.
    fn decide(kind: Kind, host: Option<&str>, origin: Option<&str>, path_and_query: &str, port: u16) -> Decision {
        let arrived = IpAddr::from([127, 0, 0, 1]);
        super::decide(
            &Asked { kind, host, origin, forwarded: false, path_and_query, arrived },
            &Doors { port, public: None },
        )
    }

    fn here(port: u16) -> Decision {
        Decision::Pass { origin: format!("http://localhost:{port}"), place: Place::Here }
    }

    /// A request as the property and the tables below build it.
    #[derive(Debug, Clone)]
    struct Ask {
        kind: Kind,
        host: Option<String>,
        origin: Option<String>,
        forwarded: bool,
        arrived: IpAddr,
    }

    impl Ask {
        fn at(&self, doors: &Doors) -> Decision {
            let asked = Asked {
                kind: self.kind,
                host: self.host.as_deref(),
                origin: self.origin.as_deref(),
                forwarded: self.forwarded,
                path_and_query: "/x",
                arrived: self.arrived,
            };
            super::decide(&asked, doors)
        }
    }

    fn doors(public: &str) -> Doors {
        Doors { port: P, public: Some(Origin::public(public).unwrap()) }
    }

    #[test]
    fn a_public_url_is_a_scheme_a_host_and_maybe_a_port() {
        for (typed, kept) in [
            ("https://example.com", "https://example.com"),
            (" https://Example.com/ ", "https://example.com"),
            ("https://example.com:443", "https://example.com"),
            ("http://example.com:8080", "http://example.com:8080"),
            ("http://192.168.1.20:7433", "http://192.168.1.20:7433"),
            ("http://[fd00::1]:7433", "http://[fd00::1]:7433"),
            ("https://büro.example", "https://xn--bro-hoa.example"),
        ] {
            assert_eq!(Origin::public(typed).map(|o| o.to_string()), Ok(kept.into()), "{typed}");
        }
        for refused in [
            "",
            "example.com",
            "ftp://example.com",
            "https://",
            "https://example.com/loft",
            "https://example.com/?a=1",
            "https://example.com/#a",
            "https://me@example.com",
            "https://me:pw@example.com",
            "https://a;b.example",
            "https://*.example.com",
        ] {
            assert!(Origin::public(refused).is_err(), "{refused}");
        }
    }

    #[test]
    fn the_public_url_and_the_address_arrived_at_are_elsewhere() {
        let lan: IpAddr = "192.168.1.20".parse().unwrap();
        let local: IpAddr = "127.0.0.1".parse().unwrap();
        let ask = |host: &str, origin: Option<&str>, arrived| Ask {
            kind: Kind::Upgrade,
            host: Some(host.into()),
            origin: origin.map(Into::into),
            forwarded: true,
            arrived,
        };
        let pass = |origin: &str| Decision::Pass { origin: origin.into(), place: Place::Elsewhere };
        let d = doors("https://example.com");
        for arrived in [lan, local] {
            assert_eq!(ask("example.com", Some("https://example.com"), arrived).at(&d), pass("https://example.com"));
            assert_eq!(ask("EXAMPLE.com:443", None, arrived).at(&d), pass("https://example.com"));
            for (host, origin, why) in [
                ("example.com", Some("http://example.com"), Why::Origin),
                ("example.com", Some("http://localhost:7433"), Why::Origin),
                ("example.com:7433", None, Why::Host),
                ("example.com.evil.example", None, Why::Host),
            ] {
                assert_eq!(ask(host, origin, arrived).at(&d), Decision::Refuse(why), "{host} {origin:?}");
            }
        }
        let address = "http://192.168.1.20:7433";
        assert_eq!(ask("192.168.1.20:7433", Some(address), lan).at(&d), pass(address));
        let mapped = "::ffff:192.168.1.20".parse().unwrap();
        assert_eq!(ask("192.168.1.20:7433", Some(address), mapped).at(&d), pass(address), "a v4 caller on a v6 socket");
        assert_eq!(ask("192.168.1.21:7433", None, lan).at(&d), Decision::Refuse(Why::Host), "another address");
        assert_eq!(ask("192.168.1.20:7433", None, local).at(&d), Decision::Refuse(Why::Host), "not where it arrived");
        for host in ["localhost:7433", "127.0.0.1:7433", "[::1]:7433"] {
            assert_eq!(ask(host, None, lan).at(&d), Decision::Refuse(Why::Host), "{host} from the network");
            assert_eq!(ask(host, None, local).at(&d), Decision::Refuse(Why::Forwarded), "{host} through a proxy");
        }
    }

    #[test]
    fn the_headers_a_proxy_adds() {
        for name in ["forwarded", "via", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host"] {
            assert!(is_forwarding(name), "{name}");
        }
        for name in ["host", "origin", "x-real", "forwarded-for"] {
            assert!(!is_forwarding(name), "{name}");
        }
    }

    proptest::proptest! {
        /// Whatever is asked, what passes asked for one of our origins, and a browser's page was of that origin.
        #[test]
        fn only_our_origins_ever_pass(
            kind in proptest::sample::select(vec![Kind::Static, Kind::Post, Kind::Upgrade, Kind::Ticket, Kind::Token]),
            name in proptest::sample::select(vec![
                "localhost", "LOCALHOST", "127.0.0.1", "[::1]", "192.168.1.20", "192.168.1.21", "0.0.0.0", "example.com",
                "evil.example", "localhost.evil.example", "[fd00::1]", "", "box.localhost", "a.b.localhost", ".localhost",
            ]),
            port in proptest::sample::select(vec!["", ":7433", ":443", ":80", ":7434", ":07433"]),
            origin in proptest::option::of(proptest::sample::select(vec![
                "http://localhost:7433", "https://localhost:7433", "https://example.com", "http://example.com",
                "http://192.168.1.20:7433", "http://127.0.0.1:7433", "http://[fd00::1]:7433", "http://evil.example",
                "null", "", "http://box.localhost:7434", "http://box.localhost",
            ])),
            forwarded in proptest::bool::ANY,
            arrived in proptest::sample::select(vec!["127.0.0.1", "::1", "192.168.1.20", "fd00::1"]),
            public in proptest::option::of(proptest::sample::select(vec!["https://example.com", "http://example.com:7433"])),
        ) {
            let arrived: IpAddr = arrived.parse().unwrap();
            let doors = Doors { port: P, public: public.map(|p| Origin::public(p).unwrap()) };
            let ask = Ask {
                kind,
                host: Some(format!("{name}{port}")),
                origin: origin.map(Into::into),
                forwarded,
                arrived,
            };
            let host = ask.host.clone().unwrap().to_lowercase();
            if let Decision::Pass { origin: ours, place } = ask.at(&doors) {
                let address = Origin::of_address(arrived, P).to_string();
                let here = ours == "http://localhost:7433";
                assert_eq!(place, if here { Place::Here } else { Place::Elsewhere });
                if here {
                    assert!(arrived.is_loopback() && !forwarded, "{ask:?}");
                    assert!(["localhost:7433", "127.0.0.1:7433", "[::1]:7433"].contains(&host.as_str()), "{ask:?}");
                } else if Some(ours.as_str()) == public {
                    assert!(host.starts_with("example.com"), "{ask:?}");
                } else if ours.starts_with("http://box.localhost") {
                    assert!(arrived.is_loopback() && host.starts_with("box.localhost"), "{ask:?}");
                } else {
                    assert!(ours == address && !arrived.is_loopback() && ours == format!("http://{host}"), "{ask:?}");
                }
                match kind {
                    Kind::Post => assert_eq!(ask.origin.as_deref(), Some(ours.as_str())),
                    Kind::Upgrade | Kind::Token => {
                        assert!(ask.origin.as_ref().is_none_or(|o| *o == ours), "{ask:?}");
                    }
                    Kind::Static | Kind::Ticket => {}
                }
            }
        }
    }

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
    fn a_tunnel_s_name_passes_at_loopback_only() {
        let tunnel = |o: &str| Decision::Pass { origin: o.into(), place: Place::Elsewhere };
        let at = |arrived: &str, host: &str, origin: Option<&str>, kind| {
            let doors = Doors { port: P, public: None };
            let ask = Ask {
                kind,
                host: Some(host.into()),
                origin: origin.map(Into::into),
                forwarded: false,
                arrived: arrived.parse().unwrap(),
            };
            ask.at(&doors)
        };
        let own = "http://my-server.localhost:21500";
        for arrived in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            assert_eq!(at(arrived, "My-Server.localhost:21500", None, Kind::Static), tunnel(own));
            assert_eq!(at(arrived, "my-server.localhost:21500", Some(own), Kind::Post), tunnel(own));
        }
        assert_eq!(at("127.0.0.1", "a.localhost", None, Kind::Static), tunnel("http://a.localhost"));
        assert_eq!(at("192.168.1.20", "my-server.localhost:21500", None, Kind::Static), Decision::Refuse(Why::Host));
        for host in [
            ".localhost:1",
            "a.b.localhost:1",
            "a_b.localhost:1",
            "a.localhost:01",
            "a.localhost:0",
            "a.localhost:+1",
            "a.localhost:",
            "a.localhost:70000",
            "a.localhost.:1",
            "a.localhost.evil.example:1",
            "evil.example:80.localhost",
        ] {
            assert_eq!(at("127.0.0.1", host, None, Kind::Static), Decision::Refuse(Why::Host), "{host}");
        }
        // Another tunnel's page, or one of a server on this computer, is no page of ours.
        for origin in ["http://localhost:7433", "http://other.localhost:21500", "http://my-server.localhost:3000"] {
            for kind in [Kind::Post, Kind::Upgrade] {
                let got = at("127.0.0.1", "my-server.localhost:21500", Some(origin), kind);
                assert_eq!(got, Decision::Refuse(Why::Origin), "{origin}");
            }
        }
    }

    #[test]
    fn our_names_pass() {
        for host in ["localhost:7433", "LOCALHOST:7433"] {
            assert_eq!(decide(Kind::Static, Some(host), None, "/", P), here(P));
            assert_eq!(decide(Kind::Upgrade, Some(host), None, "/ws", P), here(P));
        }
        for host in ["127.0.0.1:7433", "[::1]:7433"] {
            assert_eq!(decide(Kind::Upgrade, Some(host), None, "/ws", P), here(P), "non-browser clients");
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
        assert_eq!(decide(Kind::Upgrade, Some("localhost:7433"), Some("http://localhost:7433"), "/ws", P), here(P));
    }

    #[test]
    fn a_post_needs_our_exact_origin() {
        let post = |origin| decide(Kind::Post, Some("localhost:7433"), origin, "/auth/redeem", P);
        assert_eq!(post(Some("http://localhost:7433")), here(P));
        for origin in [None, Some("http://localhost:3000"), Some("http://evil.example"), Some("null")] {
            assert_eq!(post(origin), Decision::Refuse(Why::Origin), "{origin:?}");
        }
    }

    #[test]
    fn the_port_in_the_checks_is_the_bound_one() {
        assert_eq!(decide(Kind::Static, Some("localhost:50123"), None, "/", 50123), here(50123));
        assert_eq!(decide(Kind::Static, Some("localhost:7433"), None, "/", 50123), Decision::Refuse(Why::Host));
        assert_eq!(canonical_origin(50123), "http://localhost:50123");
    }

    #[test]
    fn a_ticket_request_takes_any_origin_and_only_the_canonical_host() {
        for origin in [None, Some("null"), Some("http://evil.example"), Some("http://localhost:7433")] {
            assert_eq!(decide(Kind::Ticket, Some("localhost:7433"), origin, "/v/t/blob", P), here(P));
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
    fn a_token_request_is_our_own_page_s_and_never_redirected() {
        let at = |host: &str, origin| decide(Kind::Token, Some(host), origin, "/d/t", P);
        for origin in [None, Some("http://localhost:7433")] {
            assert_eq!(at("localhost:7433", origin), here(P));
            assert_eq!(at("127.0.0.1:7433", origin), Decision::Refuse(Why::Host), "a redirect would show the token");
        }
        // A plugin's page has the origin `null`.
        for origin in ["null", "http://evil.example", "http://localhost:3000"] {
            assert_eq!(at("localhost:7433", Some(origin)), Decision::Refuse(Why::Origin), "{origin}");
        }
    }

    #[test]
    fn a_file_s_bytes_are_never_a_page_of_ours() {
        assert_eq!((class("/d/token"), class("/u/token")), (Class::Bytes, Class::Bytes));
        let headers = token_headers();
        let csp = headers.iter().find(|(n, _)| *n == "content-security-policy").unwrap().1;
        assert!(csp.starts_with("sandbox; default-src 'none'") && !csp.contains("allow-"), "{csp}");
        for header in [
            ("x-content-type-options", "nosniff"),
            ("cross-origin-resource-policy", "same-origin"),
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
        ] {
            assert!(headers.contains(&header), "{header:?}");
        }
        assert!(headers.iter().all(|(n, _)| *n != "set-cookie" && !n.starts_with("access-control-")));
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
