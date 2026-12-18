# 0028. A plugin's page is served under a ticket; `/v/`, `/sdk/` and `/theme/` are the routes any origin may read

Status: accepted (2026-12-17, Step 3.3 design; decisions D18, D20, D28, D36, D48). Refines ADR 0020: one more way a
route is authenticated, and one more static route.

## Context
ADR 0020 gave every HTTP route one of three classes: `Static` (the client's files, before any principal), `Redeem`
and `Socket`. Everything with data goes through the socket.

A plugin's view is an iframe with `sandbox="allow-scripts"` and no `allow-same-origin`: its origin is opaque. Such a
page sends no cookie and cannot read the client's credential, which is the point. But its files are the plugin's,
not the same bytes for everyone, and a guest must not load the pages of a plugin hidden from them. And an opaque
origin makes every module script, `import()` and fetch a cross-origin request, which the daemon's headers refuse
today (`Cross-Origin-Resource-Policy: same-origin` everywhere).

## Decision
- **A fourth class, `Ticket`:** `/v/<ticket>/…` serves one plugin's page files and blobs. A ticket is per (owner
  device or guest, plugin), and is checked live on every request. It dies with the device or guest, when the plugin
  is disabled or uninstalled, and when a guest's closure shrinks (ADR 0031).
- **A ticket is a capability for one plugin's package files and blobs, not a sign-in secret.** It opens no socket and
  names no principal for the router. It is the one thing in a path that is not public: it is never logged, the
  responses say `no-referrer`, and the "no secret in a path" rule of ADR 0020 keeps holding for every sign-in secret.
- **Files** come only from the view folders the manifest declares, by real path inside the package, no dotfiles. The
  routes: the page files of one plugin version, a blob by id (GET), and a blob upload from the page (POST, the caps
  of `ctx.blobs`).
- **A ticket route checks the Host and takes any Origin.** An opaque page sends `Origin: null`, so the front door's
  exact-Origin rule cannot apply to `/v/`; the ticket is the gate. Only the daemon's canonical Host is served, and an
  alias is refused, never redirected. The upload is a plain POST of the bytes that needs no preflight, and there is
  no OPTIONS route. A guest's ticket may not upload.
- **`/sdk/…` is `Static`:** the released SDK files, the same bytes for everyone (ADR 0029). `/sdk/<M.m.p>/…` is
  immutable; `/sdk/<major>/…`, which pages import, serves the newest kept release of that major and is revalidated
  on each load (`no-cache`, an ETag) (D36).
- **Headers.** `/v/`, `/sdk/` and `/theme/` are the only routes with `Access-Control-Allow-Origin: *` and CORP
  `cross-origin`: the ticket gates `/v/`, and `/sdk/` and `/theme/` hold nothing private. `/theme/` is the client's
  own stylesheet and fonts, which a view links; nothing else about that route changes (D48). `/v/` and `/sdk/` carry
  a CSP that begins `sandbox allow-scripts`, so a page opened as a top-level URL is still opaque. `/v/` is `no-store`
  and never redirects.
- **The page's CSP** names explicit origins and paths, never `'self'`: `default-src 'none'`; scripts from that plugin
  version's path and the SDK; styles from the same plus `'unsafe-inline'` and `/theme/`; images, media and fonts
  from the same plus `data:`, `blob:` and the ticket's blob path, fonts also from `/theme/` (D28: the theme's
  stylesheet and fonts are the client's static files); `connect-src` only the ticket's blob path; `worker-src blob:`;
  no forms, no `<base>`; `frame-ancestors` the daemon's own origin.
- **The channel is not HTTP.** A page talks to its backend over a `MessagePort` the client hands over once, checked
  by the frame it came from and a nonce, never by `event.origin`. Those messages are methods through the router, under
  the client's own connection.
- **Known limit (D18).** A page can send what its backend gave it anywhere by navigating itself; a CSP cannot stop
  that in a browser. The desktop app blocks a plugin frame's navigation. So `net` fences the backend only, and the
  install words of a plugin with views say its page can send what it shows to the internet.

## Alternatives
- **`allow-same-origin` with a cookie or the client's token** (not chosen): the page would be the daemon's origin and
  could read the client's credential and call anything.
- **An origin per plugin** (a port or a host name each; not chosen): certificates and ports per plugin on a daemon
  that is one loopback listener; the Browser's proxy needs that (ADR 0002), a plugin page does not.
- **Page files over the socket, as blob URLs** (not chosen): relative imports, workers and pdf.js-style loaders break.
- **CORS limited to the daemon's origin** (not possible): an opaque origin sends `Origin: null`.

## Consequences
The route table has four classes and `only_static_and_redeem_routes_are_pre_auth` gains the ticket class. A ticket in
a URL can leak through a copied link; it then reads one plugin's page files and current blobs until it dies, and
nothing else. The transfer routes of ADR 0014 are still to come, with their own class. Foundations §2, §3.
