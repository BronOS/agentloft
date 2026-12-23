# Design: reaching agentloft from elsewhere

Draft of 2026-12-23, to approve with the mock-up (`docs/ux/screens/reach.html`). Follows `brief.md`.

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
- `ufw` is active on the owner's Linux machine: a port may be closed to other machines however agentloft listens.

Not probed: Safari itself, above all on an iPhone, with agentloft's own certificate; cloudflared and Tailscale; macOS's
firewall; a phone's own keyboard, which has no Esc, Ctrl or arrows.

## 1. One address, two ways in

There is one outside address, or none. Off is the default and is what exists today.

- **Through a proxy or tunnel on this computer.** agentloft keeps its one listener, `http://localhost:7433`, and also
  answers there to the outside address's name. Whatever stands in front does HTTPS.
- **Directly.** A second listener, HTTPS only, on all networks or one interface, port 7443 unless changed. The plain one
  stays on this machine. A proxy on *another* machine is this way too: it forwards to this listener, and the address is
  the proxy's.

The address is a host and an optional port, always HTTPS. It is required in both ways, because every link and every
check is made from it; for "directly" it is filled in with this machine's own address on the network. An interface is
kept by name, so a new address from DHCP does not break it; if the outside address was that number, Settings says that
it changed.

If the listener cannot start (the port is taken, the interface is gone, the certificate cannot be read), agentloft
starts all the same, on this machine only, and Settings says why. It tries again when the network changes.

## 2. The front door

- It accepts exactly two origins: `http://localhost:<port>`, and `https://<address>` when one is set. The HTTPS listener
  accepts only the second. Nothing else changes in the Host and Origin checks, and an unknown name is still refused.
- Each connection is **here** or **elsewhere**, told by the listener and the name it asked for, never by its peer
  address. A request that names `localhost` but carries a forwarding header (`Forwarded`, `Via`, `X-Forwarded-*`) is
  refused: it is a proxy that changed the name.
- "Here" gives no right by itself. As today, every caller signs in.
- A plugin page's policy is written for the origin that asked for it, so plugin views work from elsewhere.
- Limits for elsewhere, separate from this machine's so nobody outside can use up the owner's: 256 connections, 32 from
  one peer when listening directly, 32 that have not signed in, 10 seconds for the handshake and the request's head.
  The plain listener gets the same time limit.
- Guessing a link stays as it is: 256-bit secrets, misses slowed in one bucket, and a right link always works. No
  lockout.

## 3. The certificate

- **agentloft's own:** made for the address when first needed, valid 825 days (Apple's limit for one trusted by hand),
  made again when the address changes or 30 days before its end. The key is in the data folder, readable only by the
  owner. Its SHA-256 fingerprint is in Settings and in `aloft remote`, as browsers show it. Browsers warn about it; the
  invite says so and gives the fingerprint.
- **Your own files:** a certificate chain and a key, by path. Read again when they change, so a renewal needs no
  restart. A pair that does not match, has ended or is for another name is refused when set, with the reason.
- TLS 1.2 and 1.3 only. No HSTS: it would outlast turning this off.

## 4. Who may change it

- Setting it up or changing it widens access: the trusted device or a terminal on this machine only. In the desktop app
  the system's own dialog says the address, the way in and what it means, and the approval covers exactly that.
- **A browser on this machine is not the trusted device.** There the same form ends with a command to run in an ordinary
  terminal: `aloft remote on --address …`. It says what it is about to do and asks. Adding a device works the same way.
- From elsewhere the form is not offered; it says where to go.
- Turning it off only narrows, so any of the owner's devices may.
- `aloft remote` prints the state; `on`, `off` and `add-device` do the rest. An agent's terminal is refused.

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

## 6. Does it work?

Saving runs a check: the daemon opens a WebSocket to its own outside address with a random mark, and looks for it at its
own front door. No secret is sent. That tests the name, the certificate, the proxy and the upgrade at once. It ends as:
- **Works.**
- **The proxy changes the name** (or drops the upgrade), with the lines to add for nginx and Caddy.
- **Another server answers there**, or its certificate is not valid.
- **Could not check from here.** Many routers do not let a machine reach its own public address, so this is not called
  a failure; Settings then shows "Not reached from elsewhere yet", and later when it last was. For a direct listener it
  names the port that the firewall must let through. agentloft never changes a firewall.

## 7. What does not work from elsewhere yet

- A page of this machine's `localhost`, or a file: a notice in its place. Its address would mean the *other* computer
  there, so neither the address nor a file page's key is sent to that window.
- A site on plain `http`: browsers do not frame it in an HTTPS page. A notice, with Open in a new tab.
- A plugin's sign-in with a provider: it returns to this machine, so it says to do it here.
- The desktop app connecting to another machine: the second half of Step 3.6.

## 8. The screens

All in Settings › Devices and guests, as in the mock-up:
- a first group, "From other computers": the address and its state, Change, Turn off; or Set up;
- one dialog to set it up, with only the fields of the way chosen;
- Add a device; Disconnect in a device's row;
- Share: the link uses the address; with none, the notice says that the link works only on this computer and leads to
  Set up. With agentloft's own certificate it says what the guest will see.

## Not doing

Let's Encrypt; more than one outside address; plain HTTP on a network, not even behind a confirmation (v1 had one);
trusting forwarding headers for a caller's address; a password.

## Order of work

1. The front door by origin: here and elsewhere, the limits, the plugin pages' policy. Property test: only the two
   origins ever pass.
2. The setting, its approval, the listener and the certificates, started and stopped while running.
3. `aloft remote`, the check of the address.
4. Devices: links for elsewhere with the QR code, the announcement, Disconnect.
5. The screens, the desktop dialog, the notices of §7.
6. Goal 30 in Chromium and WebKit, over HTTPS on `127.0.0.1` under another name; a proxy test with a small one of our
   own that behaves as nginx and as Caddy did. A security review by a fresh reader and by Codex.
7. ADRs (one address and two ways in; ADR 0021's end), foundations §1 and §2, a page for people on setting up a proxy,
   the report.

By hand, on the owner's machines: a phone, a second computer, Safari with agentloft's own certificate, a real proxy or
tunnel, a firewall.
