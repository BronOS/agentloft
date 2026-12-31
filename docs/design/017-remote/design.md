# Design: reaching agentloft from elsewhere

Approved by Oleg on 2026-12-24, with the mock-up (`docs/ux/screens/reach.html`). Follows `brief.md`.

Gone through with Oleg one screen at a time: the first start, Connect to another computer, the Network page, Access,
Settings in two parts with the place of each setting, and the project menu with other computers.

## What was probed

On Linux, 2026-12-23, with throwaway servers on this machine only:
- **nginx** (`nginx:alpine`, a bare `proxy_pass`) replaces `Host` with the upstream's, drops the WebSocket upgrade and
  adds no forwarding header. **Caddy** (`caddy:alpine`, a bare `reverse_proxy`) keeps `Host` and the upgrade, and adds
  `Via` and `X-Forwarded-*`. So nginx needs three lines of its own, and a wrong proxy has to be recognised.
- A listener on all networks cannot take the port that `127.0.0.1` already holds ("Address already in use").
- The client at 390 px, as a phone with touch, in Chromium: opening a project, a tab and typing work.
- One listener on `0.0.0.0` tells a connection to `127.0.0.1` from one to the network's address by the socket's own
  local address. Swapping the listener between the two while a connection is open works, and that connection lives on
  (2026-12-24).
- `ufw` is active on the owner's Linux machine: a port may be closed to other machines however agentloft listens.

Not probed: Safari itself, above all on an iPhone; cloudflared and Tailscale; macOS's
firewall; a phone's own keyboard, which has no Esc, Ctrl or arrows.

## 0. A daemon and a client

| | Lives on | Holds |
|---|---|---|
| **Daemon** | the computer where the terminals and agents run | its network settings, the clients and guests it lets in |
| **Client** | where the person sits: the desktop app, or a browser | which daemons it connects to; never a listen address |

A client reaches a daemon by a URL and is signed in by a one-time link. Everything else follows:
- **All on one computer:** one connection, `localhost`. As today.
- **A server and a thin client:** one connection, the server's. No daemon runs here, and none is installed.
- **Both:** two connections, each with its own windows.
- **A phone, or somebody else's computer:** the browser is the client, and its address bar is the list.

**The client is what a person sees and types with; the daemon is what runs, and who may use it** (agreed 2026-12-24). A
project lives on one daemon and has its own window, so that daemon goes on serving the window's page, and one app may
have windows on several daemons at once. Settings follow the same line, in two named parts:
- **This app** (or "This browser"): the daemons it connects to (the app only), appearance, keyboard. The app keeps these
  itself and hands them to every window; a browser keeps its own.
- **The computer's name**, for the daemon of the window's project: network, access, projects, the New tab menu, agents,
  rooms, plugins, general. The app says "This computer" for its own; a browser always uses the name, as it may be
  anywhere.

Each window is a project, so it is one daemon, so its Settings are that daemon's. There is no switch between daemons
there. Today every setting is in the daemon. They are sorted so:

| Setting | Belongs to |
|---|---|
| Theme, light or dark, terminal font and size, cursor blink, close button's side, overlay size | the client |
| Keyboard scheme, the person's keys for plugins' actions | the client |
| New tab menu with its entries' shortcuts, New tab starts, Switch to a tab I open | the daemon |
| Ask before closing a tab (and a project's own) | the daemon, shown on the Appearance page |
| When a program exits | the daemon |
| Open pages in, Home page | the daemon |
| Rooms, agents, plugins and the plugin index, projects | the daemon |
| Start when I log in, When the app quits | the daemon on this computer, shown in the desktop app only |

An app or a browser that has no client settings yet starts with the ones its daemon holds today, so nothing changes on
the update.

## 1. The daemon's network settings

| Setting | Default | What it does |
|---|---|---|
| Listen address | `127.0.0.1` | The address of this computer to bind: loopback, all interfaces (`0.0.0.0`), or one of its own |
| Port | `7433` | One port, for `localhost` too |
| Allowed IPs | any | The callers let in: addresses and CIDR ranges, comma separated (`10.0.0.0/8`) |
| Public URL | none | Scheme, host and optional port, `http` or `https`: links start with it, and its name is let in |

What stands in front (a proxy, a tunnel, a router's port forwarding) is not agentloft's business, and it does not ask.
- A proxy on this computer: set the public URL only.
- A proxy on another computer: the listen address too.
- No proxy: the listen address, and the public URL if there is a name.

Rules:
- **The daemon speaks plain HTTP and knows nothing of TLS.** HTTPS is what stands in front: a proxy or a tunnel. An
  `https` public URL says how the outside looks, and that is all. TLS of its own may come later (backlog). (Oleg,
  2026-12-24.)
- **`localhost` always works**, over plain HTTP, whatever is set: the desktop app needs it. With `0.0.0.0` it is the
  same listener. With one of the other addresses it is a second listener on the same port.
- **The listen address is typed or picked:** a text field with a list of the addresses this computer has now. An address
  it does not have now (a VPN that is down) is accepted. The daemon listens on it as soon as it appears, goes on with
  `localhost` until then, and does the same each time it goes and comes back. The page says "Waiting for ...", which is
  not an error. Only something that is no IP address is refused.
- **Allowed IPs** is checked against the connection's peer address, before anything is read. Loopback is always allowed.
  Behind a proxy the peer is the proxy, so callers are filtered there; the field says so. Forwarding headers are never
  believed. Narrowing it ends the connections it no longer allows.
- **Links** start with the public URL; without one, with the listen address, or for `0.0.0.0` with this computer's
  address on its main network. While agentloft listens on `127.0.0.1` with no public URL, they start with
  `http://localhost`.
- **How somebody reaches the daemon is the owner's to decide**, and so is how safe that is. agentloft sets what the
  daemon listens on and does it, `0.0.0.0` over plain HTTP included: a home network behind a proxy that does HTTPS is a
  sound setup. The page states facts (what it listens on, what links start with) and does not warn. (Oleg, 2026-12-24.)
- A public URL with a path, a query or a user name is refused, with the reason.
- **Changing the port** moves `localhost` too. Browsers keep their sign-in per origin, so those on this computer sign in
  again; the form says so once the port is changed. The desktop app learns the port from the daemon's socket. A `--port`
  given on the daemon's command line wins, and the field then says so and cannot be edited.
- Everything applies without a restart. If the address cannot be bound, agentloft goes on with `localhost`, Settings
  says why, and it tries again when the network changes. If the port itself is taken for `localhost` too, the change is
  refused and the old port stays.

## 2. The front door

- It accepts these origins and no other: `http://localhost:<port>`; the public URL; and the address the connection
  arrived at, as a number, over `http`. The last is safe without a setting: a hostile site can point
  its own *name* at this computer, but the browser then sends that name. An unknown name is refused, as today.
- Each connection is **here** or **elsewhere**. Here means that it arrived at loopback and asked for `localhost`. A
  request that names `localhost` but carries a forwarding header (`Forwarded`, `Via`, `X-Forwarded-*`) is refused: it is
  a proxy that changed the name.
- "Here" gives no right by itself. As today, every caller signs in.
- A plugin page's policy is written for the origin that asked for it, so plugin views work from elsewhere.
- Limits for elsewhere, separate from this computer's so nobody outside can use up the owner's: 256 connections, 32 from
  one peer unless the peer is loopback, 32 that have not signed in, 10 seconds for the request's head.
  Connections from here get the same time limit.
- Guessing a link stays as it is: 256-bit secrets, misses slowed in one bucket, and a right link always works. No
  lockout.
- Over plain HTTP a browser has no `crypto.randomUUID` and no `navigator.clipboard`. The client makes its ids another
  way (three places today), and Copy selects the text when it cannot copy it.

## 3. Who may change it

Two things are done only on the daemon's own computer: changing the network settings, and allowing a client.
- **In the desktop app there**, the system's own dialog lists the values that change, and the approval covers exactly
  those.
- **In a terminal there** (over SSH for a server): `aloft remote set --public-url https://example.com` and
  `aloft link`. Each says what it is about to do and asks. `aloft remote` prints the settings and their
  state; `reset` and `test` do the rest. An agent's terminal is refused.
- **Anywhere else** (a browser, or the desktop app connected from another computer), the same form is there and is
  checked, and Save ends with the command to run on the daemon's computer. Besides the guard, a wrong value there would
  cut off the very connection it was typed on.

**Reset to localhost only** clears the listen address and the public URL, and ends every connection from elsewhere. It
only narrows, so any of the owner's clients may do it; one that is elsewhere is told first that it loses its own
connection.

Inviting a guest stays open to any of the owner's clients, as today, so a thin client can share.

## 4. A client is the owner

This settles ADR 0021 by its last option. An allowed client can open a terminal, and a terminal can do anything the
owner can. The trusted-device rule stays as a guard against a mistake or a script in a page, and the documents say that
it is no wall against the owner's own clients. The access log stays a record for the person, not proof against them.

- **Allow a client** gives a one-time link, with a QR code for a phone, good for 10 minutes and once. It is opened in a
  browser or pasted into the desktop app, and that browser or app may connect from then on. It is one browser or one
  app, not a whole computer: the word "device" is not used.
- The link can always be made. While the daemon is on localhost only, the dialog says that it works on that computer
  only.
- **A new client is announced** in each open window of the owner until dismissed, with Remove beside it, and by a system
  notification from the desktop app. One that came while no window was open is announced in the next one.
- **Remove** ends a client's connections and its access at once. To come back it needs a new link. There is no separate
  Disconnect.

The one-time link is kept over the mock-up of a code shown on both sides: a code needs a place where anybody may ask to
connect, open to the whole internet.

Guests are unchanged: one project, chosen tabs, watching only.

## 5. Test

**Test** beside the public URL, also run after a save: the daemon opens a WebSocket to the public URL with a random
mark, and looks for it at its own front door. No secret is sent. It ends as:
- **Works.**
- **The proxy changes the host name**, or drops the WebSocket upgrade, with the header that is missing.
- **Another server answers there**, or its certificate is not valid.
- **Could not reach it from here.** Many routers do not let a computer reach its own public address, so this is not
  called a failure.

agentloft never changes a firewall. The page for people has the lines for nginx and Caddy.

## 6. What does not work from elsewhere yet

- A page of this machine's `localhost`, or a file: a notice in its place. Its address would mean the *other* computer
  there, so the page is not loaded and a file page's key is not sent to that window. The address itself shows in the
  pane, as every page's does.
- A site on plain `http`: browsers do not frame it in an HTTPS page. A notice, with Open in a new tab.
- A plugin's sign-in with a provider: it returns to this machine, so it says to do it here.
- A folder of the client's computer dropped on a window, or picked in the system's dialog: the page's own folder picker
  shows the daemon's folders instead.

## 7. The desktop app and its daemons

- **The list of daemons** is the app's own, in its own folder: a name (the daemon's host name) and a URL each. It holds
  no secret. It is Settings › This app › Daemons.
- **The first start asks** "Run agentloft on this computer" or "Connect to another computer". The second asks for a link
  and nothing else: no daemon is installed or started. Either can be added later: with no daemon on this computer, the
  app offers Install in Daemons and under the server's Network page. Both lead to the app's own page,
  which installs only when the person presses Install there; the server's page can only open it.
- **Connecting** takes the one-time link from `aloft link`. The page behind it signs in as in a browser and
  keeps its credential in storage that belongs to that connection only.
- **HTTPS** is checked as a browser checks it, by the certificates this computer trusts. There is no "continue anyway".
- **With no window to show it in** (no daemon that answers), the same list opens as the app's own page, so the app works
  with no daemon at all.
- **Which daemon a window is on** is always visible: a window on another computer has that computer's name before the
  project's in the title bar. The project menu lists that daemon's projects, and has the other computers below them,
  each with how many of its tabs need the person. A click brings that computer's window forward, or opens its last
  project.
- **At a start** the windows that were open come back, each on its own daemon. One that does not answer says so in
  its window and tries again by itself.
- **A project's window keeps its place**, per daemon: its bounds, and full screen or maximised. It comes back there at a
  start and whenever it is opened again, if a screen still has that place; else at the default size. A second window on
  the same project takes the default. Removing a daemon forgets its places.
- **A window on another computer gets a smaller bridge:** windows, links, menu commands and full screen. Not tickets,
  approvals, the login item, stopping a daemon or this computer's folders: the page comes from another computer, and
  those are about this one. What changes the app (quit, client settings) needs a click or a key there (ADR 0048). Browser pages show there as they do in a browser, not in a `<webview>`.
- Removing a daemon from the list forgets it here, and removes this app's access there when it can be reached.
- The daemon's version may differ from the app's. The page always comes from the daemon, so it always matches it; the
  bridge is checked part by part, and Daemons says when one side is older.

## 8. The screens

As in the mock-up (`docs/ux/screens/reach.html`):
- **Settings** in the two parts of §0. Drawn in full: Daemons, Network, Access. The other pages keep today's content.
- **Network:** the four settings as one plain form, with Save and Reset to localhost only, and one line saying what it
  listens on now.
- **Access:** the clients, with Allow a client and Remove; the guests of the window's project, with Invite a guest and
  Remove.
- **Share:** the link starts as §1 says. If it starts with `localhost`, it says that it works only on that computer.
- **The desktop app:** the first start, Connect, Install, the computer's name in the title bar, other computers in the
  project menu.

## Not doing

In the second half of Step 3.6: connecting through SSH, and installing or updating the daemon on a server from the app.
Until then the daemon is put on a server by hand.

TLS in the daemon, and with it certificates; more than one listen address or public URL; a public URL with a path;
trusting forwarding headers for a caller's address; a password.

## Order of work

1. The front door by origin: here and elsewhere, the limits, the plugin pages' policy. Property test: only the origins
   of §2 ever pass.
2. The settings, their approval, the listener and the allowed IPs, changed while running.
3. `aloft remote`, the test of the public URL.
4. Clients: links with the QR code, `aloft link`, the announcement, Remove. Appearance and keyboard move to the client.
5. The daemon's screens, the desktop dialog, the notices of §6.
6. The desktop app's daemons: the first start, the list, windows on another daemon, the smaller bridge.
7. Goal 30 in Chromium and WebKit, on `127.0.0.1` under another name, over plain HTTP; a proxy test, HTTPS in front,
   with a small one of our own that behaves as nginx and as Caddy did; the desktop app with no daemon of its own against
   one it is given a link to. A security review by a fresh reader and by Codex.
8. ADRs (the network settings, plain HTTP allowed; settings of the client and of the daemon; ADR 0021's end),
   foundations §1 and §2, a page for people on setting up a proxy, the report.

By hand, on the owner's machines: a phone, a second computer, Safari, a real proxy or
tunnel, a firewall.
