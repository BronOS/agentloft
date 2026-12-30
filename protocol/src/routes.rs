//! Every HTTP route the daemon serves, declared once with how it is authenticated (ADR 0012: one table for every
//! transport; ADR 0020: static files are the one pre-auth route class). The daemon's HTTP router is compared with
//! this list in a test, and the generated capability table lists it.
//!
//! A route that does not say how it is authenticated does not compile:
//!
//! ```compile_fail,E0063
//! use agentloft_protocol::routes::{HttpMethod, Route};
//! const OPEN: Route = Route { method: HttpMethod::Get, path: "/secret", doc: "No auth declared." };
//! ```

/// How a route's caller is authenticated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Auth {
    /// Public code with no data: the web client's files. The one class served before any principal (ADR 0020).
    Static,
    /// Authenticated by the one-time secret in its body (a pairing link or an invite), with an exact Origin.
    Redeem,
    /// The WebSocket: the principal comes from the credential in its first frame, `hello`.
    Socket,
    /// A view ticket in the path: a capability for one plugin's page files and blobs, held by one owner device or
    /// guest and checked live at each request. Not a sign-in secret: it reaches no socket and no other plugin.
    Ticket,
    /// A transfer token in the path (ADR 0058): a capability for one file in one direction, made over a signed-in
    /// socket and dead with that connection. One works once, within 60 s; that of an upload's
    /// file lives while its pieces come. Not a sign-in secret either.
    Token,
}

impl Auth {
    pub fn name(self) -> &'static str {
        match self {
            Auth::Static => "static",
            Auth::Redeem => "redeem",
            Auth::Socket => "socket",
            Auth::Ticket => "ticket",
            Auth::Token => "token",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpMethod {
    Get,
    Post,
    Put,
}

impl HttpMethod {
    pub fn name(self) -> &'static str {
        match self {
            HttpMethod::Get => "GET",
            HttpMethod::Post => "POST",
            HttpMethod::Put => "PUT",
        }
    }
}

/// One route. Paths use axum 0.8's syntax (`/p/{*rest}`), so the daemon's router compares as strings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Route {
    pub method: HttpMethod,
    pub path: &'static str,
    pub auth: Auth,
    pub doc: &'static str,
}

const fn page(path: &'static str, doc: &'static str) -> Route {
    Route { method: HttpMethod::Get, path, auth: Auth::Static, doc }
}

/// Every route, in the order the table lists them. `/guest` is the guest view, which reads only the guest's
/// credential; every other app route reads only the owner's.
pub const ROUTES: &[Route] = &[
    page("/", "The web client (owner)."),
    page("/p/{*rest}", "The web client at a project or tab (owner)."),
    page("/settings", "The web client's settings (owner)."),
    page("/settings/{*rest}", "A settings page (owner)."),
    page("/guest", "The guest view."),
    page("/guest/{*rest}", "The guest view at a tab."),
    page("/open", "Redeems a pairing link from its fragment (the page; the secret never reaches the server here)."),
    page("/join", "Redeems an invite from its fragment (the page; the secret never reaches the server here)."),
    page("/assets/{*rest}", "The client's hashed, immutable files."),
    page("/page-frame", "An empty page the client frames the Browser's pages in: the one page that may frame the web."),
    page("/boot.js", "Sets the theme before the first paint."),
    page("/theme/{*rest}", "The component stylesheet and theme files (readable cross-origin, like `/sdk/`)."),
    page(
        "/sdk/{*rest}",
        "The plugin SDK's released files: `/sdk/<M.m.p>/…` (immutable) or `/sdk/<major>/…`, the newest release of that \
         major this daemon carries (`no-cache`, an ETag). Readable cross-origin, sandboxed when opened.",
    ),
    Route {
        method: HttpMethod::Get,
        path: "/v/{ticket}/{*rest}",
        auth: Auth::Ticket,
        doc: "A view's page files (`<plugin>@<version>/<path>`, only from its declared view folders) and its blobs \
              (`blob/<id>`), while the ticket's holder may see the plugin; anything else is 404. Sandboxed, `no-store`.",
    },
    Route {
        method: HttpMethod::Post,
        path: "/v/{ticket}/blob",
        auth: Auth::Ticket,
        doc: "A page puts a blob for its plugin: the bytes in, the type in `?type=`, a `BlobRef` out (or \
              `{ error }`). Any Origin (a page's is opaque), the canonical Host; refused for a guest's ticket.",
    },
    Route {
        method: HttpMethod::Post,
        path: "/auth/redeem",
        auth: Auth::Redeem,
        doc: "Exchanges a one-time secret (pairing or invite) for a credential: `RedeemRequest` in, `RedeemResponse` out; errors are bare HTTP statuses (see `RedeemRequest`).",
    },
    Route {
        method: HttpMethod::Get,
        path: "/d/{token}",
        auth: Auth::Token,
        doc: "The bytes `files.read` or `files.picture` answered a token for, once, or a plugin's picture \
              (`plugin.picture`), as `image/png`. Anything else, a used or late token included, is an empty 204. Never shown as a page: a \
              download, sandboxed, `no-store`; all but the picture of no type.",
    },
    Route {
        method: HttpMethod::Put,
        path: "/u/{token}",
        auth: Auth::Token,
        doc: "The text of a save, once, for the token `files.save` answered: `FileSaved` out. Or a piece of an upload, for \
              the token `files.uploadFile` answered, from the byte `?at=` on: `UploadPiece` out. Or a whole \
              picture, once, for the token `files.addPicture` answered: `PictureAdded` out. Else `{ error }` with a \
              status that fits, and with `received` where a piece begins at the wrong byte. Only from our own page (an \
              exact Origin); any other token is an empty 204. `no-store`.",
    },
    Route { method: HttpMethod::Get, path: "/ws", auth: Auth::Socket, doc: "The WebSocket; `hello` authenticates." },
];

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR 0020: before a principal, only static files and the redeem route are served; everything with data sits
    /// behind `hello`.
    #[test]
    fn only_static_and_redeem_routes_are_pre_auth() {
        for r in ROUTES {
            match r.auth {
                Auth::Static => assert_eq!(r.method, HttpMethod::Get, "{}: static files are GET only", r.path),
                Auth::Redeem => assert_eq!((r.method, r.path), (HttpMethod::Post, "/auth/redeem")),
                Auth::Socket => assert_eq!((r.method, r.path), (HttpMethod::Get, "/ws")),
                Auth::Ticket => {
                    assert!(r.path.starts_with("/v/{ticket}/"), "{}: a ticket is the path's first segment", r.path)
                }
                Auth::Token => {
                    let known = [(HttpMethod::Get, "/d/{token}"), (HttpMethod::Put, "/u/{token}")];
                    assert!(known.contains(&(r.method, r.path)), "{}", r.path);
                }
            }
        }
        assert_eq!(ROUTES.iter().filter(|r| r.auth == Auth::Redeem).count(), 1);
        assert_eq!(ROUTES.iter().filter(|r| r.auth == Auth::Socket).count(), 1);
    }

    /// A secret travels only in a fragment or a POST body, never in a path: no route captures a segment after
    /// `/open` or `/join`. A view ticket is in a path, and is not a sign-in secret: it reaches one plugin's files and
    /// blobs for one holder, never the socket (`/ws` reads only `hello`). Nor is a transfer token: it is for one file,
    /// once.
    #[test]
    fn no_route_takes_a_secret_in_its_path() {
        for r in ROUTES {
            assert!(!r.path.starts_with("/open/") && !r.path.starts_with("/join/"), "{}", r.path);
            assert!(!r.path.starts_with("/auth/") || r.path == "/auth/redeem", "{}", r.path);
        }
    }

    #[test]
    fn routes_are_unique() {
        let mut seen: Vec<_> = ROUTES.iter().map(|r| (r.method, r.path)).collect();
        let n = seen.len();
        seen.sort_by_key(|(m, p)| (m.name(), *p));
        seen.dedup();
        assert_eq!(n, seen.len());
    }
}
