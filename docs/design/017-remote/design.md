# Design: reaching agentloft from elsewhere

Draft of 2026-12-24, to approve with the mock-up (`docs/ux/screens/reach.html`). Follows `brief.md`.

The first draft asked "through a proxy, or directly?" in a dialog. Oleg found it harder to follow than the settings it
stood for: the people who need this know what a listen address is. So it is now those settings, by their own names.

## What was probed

On Linux, 2026-12-23, with throwaway servers on this machine only:
- **nginx** (`nginx:alpine`, a bare `proxy_pass`) replaces `Host` with the upstream's, drops the WebSocket upgrade and
  adds no forwarding header. **Caddy** (`caddy:alpine`, a bare `reverse_proxy`) keeps `Host` and the upgrade, and adds
  `Via` and `X-Forwarded-*`. So nginx needs three lines of its own, and a wrong proxy has to be recognised.
- A listener on all networks cannot take the port that `127.0.0.1` already holds ("Address already in use").
- **A certificate made by `rcgen`, served with `tokio-rustls` under axum:** Chromium and Playwright's WebKit refuse the
  page until it is accepted; then the page, a WebSocket and the clipboard work. A client that sends half a request is
  cut at the set time.
- The client at 390 px, as a phone with touch, in Chromium: opening a project, a tab and typing work.
- One listener on `0.0.0.0` tells a connection to `127.0.0.1` from one to the network's address by the socket's own
  local address. Swapping the listener between the two while a connection is open works, and that connection lives on
  (2026-12-24).
- `ufw` is active on the owner's Linux machine: a port may be closed to other machines however agentloft listens.

Not probed: Safari itself, above all on an iPhone, with agentloft's own certificate; cloudflared and Tailscale; macOS's
firewall; a phone's own keyboard, which has no Esc, Ctrl or arrows.

## 1. The settings

| Setting | Default | What it does |
|---|---|---|
| Listen address | `127.0.0.1` | The address of this computer to bind: loopback, all interfaces (`0.0.0.0`), or one of its own |
| Port | `7433` | One port, for `localhost` too |
| Allowed IPs | any | The callers let in: addresses and CIDR ranges, comma separated (`10.0.0.0/8`) |
| Public URL | none | Scheme, host and optional port, `http` or `https`: links start with it, and its name is let in |
| TLS | off | Off, a self-signed certificate, or your own certificate and key files |

What stands in front (a proxy, a tunnel, a router's port forwarding) is not agentloft's business, and it does not ask.
- A proxy on this computer: set the public URL only.
- A proxy on another computer: the listen address too; TLS off is fine if the proxy does HTTPS.
- No proxy: the listen address, TLS if wanted, and the public URL if there is a name.

Rules:
- **`localhost` always works**, over plain HTTP, whatever is set: the desktop app needs it. With `0.0.0.0` it is the
  same listener, and a connection whose local address is loopback is never TLS. With one of the other addresses it is a
  second listener on the same port.
- **Allowed IPs** is checked against the connection's peer address, before anything is read. Loopback is always allowed.
  Behind a proxy the peer is the proxy, so callers are filtered there; the field says so. Forwarding headers are never
  believed. Narrowing it ends the connections it no longer allows.
- **Links** start with the public URL; without one, with the listen address, or for `0.0.0.0` with this computer's
  address on its main network. While agentloft listens on `127.0.0.1` with no public URL, they start with
  `http://localhost`.
- **Plain HTTP is allowed, with a warning** beside the field whenever links would start with `http://` and not
  localhost: others on the network could read the sign-in and what is typed. A VPN is a good reason to use it all the
  same.
- A public URL with a path, a query or a user name is refused, with the reason.
- **Changing the port** moves `localhost` too. Browsers keep their sign-in per origin, so those on this computer sign in
  again; the form says so once the port is changed. The desktop app learns the port from the daemon's socket. A `--port`
  given on the daemon's command line wins, and the field then says so and cannot be edited.
- Everything applies without a restart. If the address cannot be bound, agentloft goes on with `localhost`, Settings
  says why, and it tries again when the network changes. If the port itself is taken for `localhost` too, the change is
  refused and the old port stays.

## 2. The front door

- It accepts these origins and no other: `http://localhost:<port>`; the public URL; and the address the connection
  arrived at, as a number, with the scheme that is in use. The last is safe without a setting: a hostile site can point
  its own *name* at this computer, but the browser then sends that name. An unknown name is refused, as today.
- Each connection is **here** or **elsewhere**. Here means that it arrived at loopback and asked for `localhost`. A
  request that names `localhost` but carries a forwarding header (`Forwarded`, `Via`, `X-Forwarded-*`) is refused: it is
  a proxy that changed the name.
- "Here" gives no right by itself. As today, every caller signs in.
- A plugin page's policy is written for the origin that asked for it, so plugin views work from elsewhere.
- Limits for elsewhere, separate from this computer's so nobody outside can use up the owner's: 256 connections, 32 from
  one peer unless the peer is loopback, 32 that have not signed in, 10 seconds for the handshake and the request's head.
  Connections from here get the same time limit.
- Guessing a link stays as it is: 256-bit secrets, misses slowed in one bucket, and a right link always works. No
  lockout.
- Over plain HTTP a browser has no `crypto.randomUUID` and no `navigator.clipboard`. The client makes its ids another
  way (three places today), and Copy selects the text when it cannot copy it.

## 3. The certificate

- **Self-signed:** made by agentloft for the public URL's host and the address it listens on, valid 825 days (Apple's
  limit for one trusted by hand), made again when those change or 30 days before its end. The key is in the data folder,
  readable only by the owner. Its SHA-256 fingerprint is in Settings and in `aloft remote`, as browsers show it.
  Browsers warn about it; the invite says so and gives the fingerprint.
- **Your own files:** a certificate chain and a key, by path. Read again when they change, so a renewal needs no
  restart. A pair that does not match, has ended or is for another name is refused when set, with the reason.
- TLS 1.2 and 1.3 only. No HSTS: it would outlast turning this off.

## 4. Who may change it

- Changing a setting can widen access: the trusted device or a terminal on this computer only. In the desktop app the
  system's own dialog lists the values that change, and the approval covers exactly those.
- **A browser on this computer is not the trusted device.** There Save ends with a command to run in an ordinary
  terminal, such as `aloft remote set --public-url https://example.com`. It lists what changes and asks. Adding a device
  works the same way.
- From elsewhere the values are shown and cannot be edited; the page says where to go.
- **Reset to localhost only** clears the listen address and the public URL, and ends every connection from elsewhere. It
  only narrows, so any of the owner's devices may do it.
- `aloft remote` prints the settings and their state; `set`, `reset`, `test` and `add-device` do the rest. An agent's
  terminal is refused.

## 5. A paired device is the owner

This settles ADR 0021 by its last option. A paired device can open a terminal, and a terminal can do anything the owner
can. The trusted-device rule stays as a guard against a mistake or a script in a page, and the documents say that it is
no wall against the owner's own devices. The access log stays a record for the person, not proof against them.

What makes that fair:
- **Adding a device** gives a one-time link, with a QR code for a phone, good for 10 minutes and once. The words above
  it say that the device can do everything the person can on this computer. A link made for this machine (`aloft open`)
  works only here.
- **Every new device is announced** in each connected owner window until dismissed, with Remove beside it, and by a
  system notification from the desktop app. A device added while no window was open is announced in the next one.
- **Disconnect** ends a device's connections and keeps it paired; it can reconnect when its person says so. **Remove**
  ends them and the pairing.
- The list says how a device was last seen: on this computer or from elsewhere.

The one-time link is kept over the mock-up of a code shown on both devices: a code needs a place where anybody may ask
to pair, open to the whole internet.

Guests are unchanged: one project, chosen tabs, watching only.

## 6. Test

**Test** beside the public URL, also run after a save: the daemon opens a WebSocket to the public URL with a random
mark, and looks for it at its own front door. No secret is sent. It ends as:
- **Works.**
- **The proxy changes the host name**, or drops the WebSocket upgrade, with the header that is missing.
- **Another server answers there**, or its certificate is not valid.
- **Could not reach it from here.** Many routers do not let a computer reach its own public address, so this is not
  called a failure.

agentloft never changes a firewall. The page for people has the lines for nginx and Caddy.

## 7. What does not work from elsewhere yet

- A page of this machine's `localhost`, or a file: a notice in its place. Its address would mean the *other* computer
  there, so neither the address nor a file page's key is sent to that window.
- A site on plain `http`: browsers do not frame it in an HTTPS page. A notice, with Open in a new tab.
- A plugin's sign-in with a provider: it returns to this machine, so it says to do it here.
- The desktop app connecting to another machine: the second half of Step 3.6.

## 8. The screens

All in Settings › Devices and guests, as in the mock-up:
- a first group, "Network": the five settings as one plain form in the page, with Save and Reset to localhost only, and
  one line saying what it listens on now;
- Add a device; Disconnect in a device's row;
- Share: the link starts as §1 says. If it starts with `localhost`, a notice says that it works only on this computer.
  With a self-signed certificate it says what the guest will see, with the fingerprint.

## Not doing

Let's Encrypt; more than one listen address or public URL; a public URL with a path; trusting forwarding headers for a
caller's address; a password.

## Order of work

1. The front door by origin: here and elsewhere, the limits, the plugin pages' policy. Property test: only the origins
   of §2 ever pass.
2. The settings, their approval, the listener, the allowed IPs and the certificates, changed while running.
3. `aloft remote`, the test of the public URL.
4. Devices: links for elsewhere with the QR code, the announcement, Disconnect.
5. The screens, the desktop dialog, the notices of §7.
6. Goal 30 in Chromium and WebKit, on `127.0.0.1` under another name, over HTTPS and over plain HTTP; a proxy test with
   a small one of our own that behaves as nginx and as Caddy did. A security review by a fresh reader and by Codex.
7. ADRs (the network settings, plain HTTP allowed; ADR 0021's end), foundations §1 and §2, a page for people on setting
   up a proxy, the report.

By hand, on the owner's machines: a phone, a second computer, Safari with agentloft's own certificate, a real proxy or
tunnel, a firewall.
