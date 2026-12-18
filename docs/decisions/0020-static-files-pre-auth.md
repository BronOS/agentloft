# 0020. Static files are the one route class served before a principal

Status: proposed (2026-12-15, Step 3.1 daemon core design). Refines ADR 0012. Refined by ADR 0028: a fourth class,
`Ticket`, for a plugin's page files and blobs, and `/sdk/` as a static route.

## Context
ADR 0012 put every transport under one permission table: methods, events, a view's messages and every HTTP route,
each declared in Rust with its capability. Step 3.1 serves the web client from the daemon over HTTP, on one origin
with the WebSocket. A browser must load the client's files before it can say `hello`, and a person following a
pairing link or an invite must reach the page that redeems it. Those requests come before any principal exists, so
no capability can be checked for them.

## Decision
- Every HTTP route is declared once, in `protocol/src/routes.rs`, with how it is authenticated: `Static`, `Redeem` or
  `Socket`. A route without one does not compile, and the daemon's router is compared with the list in a test. The
  generated capability table lists the routes.
- **`Static`** is the one class served before a principal: the web client's code and assets (`/`, `/p/*`,
  `/settings/*`, `/guest`, `/guest/*`, `/open`, `/join`, `/assets/*`, `/boot.js`, `/theme/*`), `GET` only. They carry
  no data: no project, terminal, setting or person is in them, and the same bytes go to everyone.
- **`Redeem`** is one route, `POST /auth/redeem`, authenticated by the one-time secret in its body (a pairing link's or
  an invite's), with an exact `Origin`. Secrets travel in a link's fragment and the POST body, never in a path, so they
  never reach a server log or a `Referer`.
- **`Socket`** is `GET /ws`: everything with data goes through it, after `hello`, under the one enforcement point.

## Alternatives
- **Authenticating static files too** (not chosen): the browser has no credential before the first page loads (the
  credential lives in `localStorage`, not a cookie), and the files hold nothing to protect.
- **Data routes over HTTP** (not chosen): every read would need its own check beside the method table; the socket
  already has one.

## Consequences
A new route must say how it is authenticated, and a pre-auth route that is not `Static` or the redeem route fails
`only_static_and_redeem_routes_are_pre_auth`. The transfer routes of ADR 0014 join the list when they are built, with
their own auth class. Foundations §2.
