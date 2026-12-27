# Design: the Browser

Approved by Oleg on 2026-12-22, with the mock-up (`docs/ux/screens/browser.html`). Follows `brief.md`. Three
parts of it change earlier decisions and get ADRs once approved (last section).

## What was probed

On Linux, 2026-12-22, with throwaway pages, in Playwright's Chromium and WebKit and in Electron 45.8.1:
- A framed page on another `localhost` port has storage of its own, cannot read agentloft's page or move its window
  (a sandboxed frame), and keeps cookies. Cookies are shared by all `localhost` ports, as in any browser.
- A framed page on `<name>.localhost` gets no cookies in either engine: a dev server's login would not work.
- Electron's `<webview>` draws under the window's own menus and dialogs, shows a site that forbids framing, has a
  session of its own, gives title, address, back and forward, and did not take the keyboard from a focused field. A
  plain frame cannot show that site. A `WebContentsView` always lies on top of the window.

Not probed: Safari and the desktop app on macOS.

## 1. Core, not a plugin

A plugin page is a sandboxed frame with no origin of its own, and a plugin cannot listen on a port or show a
`<webview>`. The Browser needs all three, so it is core, with a skill core contributes to agents.

## 2. A page is a kind of pane

The layout gains a pane kind `page` beside `terminal` and `view`: `{ id, address, title, openedBy }`, in a tab, a panel
or an overlay, moved with the layout's own moves. The daemon keeps the address, so pages come back after a restart.
Back and forward, scroll and what is typed in the page belong to each window. At most 16 pages a project.

`aloft browser open <url|file> [--tab|--overlay]` with no place given uses the setting (default: right panel). An agent
that opens again reuses the page it opened last, unless `--new`: twenty tries at a mock-up are one page, not twenty.
`aloft browser reload`, `url` (address, title, loaded or why not) and `close` act on the agent's own pages. Opening
never moves the person's keyboard.

## 3. Where a page's bytes come from

| What | How the client loads it |
|---|---|
| A web site | its own address |
| A port on this machine | its own address, `http://localhost:<port>` |
| A file | a small file server in the daemon, one `localhost` port per folder |

**Dev servers load directly, not through a proxy, in this step.** Every client is on the daemon's own machine until
Step 3.6 (the daemon listens on loopback only), so a proxy would only put a second address between the page and its
server. That breaks things: an API on another port that allows `http://localhost:5173` refuses a page that arrives from
the proxy's port. Direct, live reload, logins and such APIs work as in any browser. The proxy, and sharing a port with
a guest, are built in Step 3.6, where there is another machine to test them from.

## 4. The file server

- **One listener per root**, on a `localhost` port the daemon picks and remembers, so a page's storage survives a
  restart. A root is the project folder, or a folder the person allowed. Two roots never share storage.
- **The address holds a key**: `http://localhost:<port>/<key>/mockups/a.html`. The key is random, per root and per
  device, and dies with the device's sign-in or the folder's grant. Without it: 404. It keeps web sites and other users
  of the machine out. Responses say `no-referrer` and `no-store`; keys are never logged. The Browser's address field
  shows the file's path, not this address.
- **Known limit:** a page linking to `/style.css` (from the root) finds nothing; `style.css` and `../shared/a.css` work.
- **Never served:** anything under `.git`; a file whose own name starts with a dot (`.env`, `.npmrc`). A hidden folder
  is served only when the page opened is inside it, and then only that folder. Links are resolved first, with the
  plugins' file fence (`daemon/src/plugins/fence.rs`), so none leads out of the root.
- **What a page may load** (its CSP): its own root, `data:`, `blob:` and inline script and style. Nothing from the
  internet, as in cc-cockpit, so a page cannot quietly send files out. Known limit: it can still navigate itself to an
  address with data in it; the desktop app blocks that unless the person clicked, a browser cannot.
- `Range` requests and the audio and video types, so media plays and seeks.
- GET and HEAD only; `Host` must be exactly `localhost:<port>`.

## 5. Folders outside the project

A file outside the project makes the page show the question, in the page's place, never as a dialog over the
person's typing. Saying yes calls `folders.allow`, a widening method: from the desktop app it needs the system's
dialog (ADR 0023); an agent, a plugin and a guest can never call it. The grant is the file's own folder with what is
below it, per project, kept until taken back in the Browser's ⋯ menu or in Settings › Projects.
The list is core's since ADR 0060: an open file may be in such a folder too, and changing files there is a yes of its own.

Refused with a reason and no question, because each holds far more than a mock-up: `/`, the home folder itself, `/tmp`
itself, agentloft's data folder, and any hidden folder outside the project. The way out is to put the page in a folder
of its own.

## 6. In the desktop app

A `<webview>` in the page's place. The main process decides everything about it: only for a pane the daemon says is a
page, no preload, no Node, sandboxed, a session of its own (`persist:browser`), so agentloft's sign-in is out of reach.
ADR 0013's rules hold: certificate errors refused, `http`, `https` and nothing else, new windows to the system
browser, permissions refused, downloads only after the save dialog. A page in a `<webview>` cannot take the window's keys
by itself (tested on Linux).

Turning on `webviewTag` lets the window's own page ask for a `<webview>`. The main process refuses any whose
address and session are not the ones above, so a script in the window gains no more than showing a web page. A page's
requests never reach agentloft's own port, nor `file:`.

## 7. In the web client

Two frames. The outer one is the daemon's own empty page, `/page-frame`; the inner one is the page, an `iframe` with
`allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads` and never
`allow-top-navigation`. `allow-same-origin` gives the page its own origin, never agentloft's, since the port differs;
agentloft's own address is refused as a page.

- Why two: a window's policy (CSP) covers every frame in it, plugins' included. Opened to the web for the Browser, it
  would let a plugin's page go to another site with what it shows. So the window's policy stays on its own origin, and
  only `/page-frame`, which runs no script, may hold a frame of the web.
- The keyboard: Chromium and WebKit refuse a page the focus until the person has clicked in it. After that the rule of
  ADR 0032 stands: a grab is taken back, and the second one pauses the page.
- A page's title is not visible to agentloft here: its tab is named by the file or the site. The desktop app shows it.

- A site that forbids framing cannot be seen from the page, so the daemon asks the site once for its headers and the
  Browser offers a new tab instead. The daemon sends no cookies, and does not ask private or loopback addresses other
  than an opened port.
- Back and forward cover what was opened from the address field or by an agent; a click inside a page of another
  origin is not visible to agentloft.

## 8. Guests

A guest sees that a page is open, with a notice in place of its content. Sharing it comes with the proxy in Step 3.6.

## 9. Tests

- The file server's rules as a property test beside the fence's: nothing outside the root, no `.git`, no dot file.
- The router's: only the person widens, and from a window only with an approval (the existing test catches a new
  widening method that forgets it).
- End to end in Chromium and WebKit for the web client, and in Electron: the brief's seven checks, plus a page that
  grabs the keyboard, one that tries to move the window, and one that asks for `.env`.
- On the Mac: Safari with the web client, and the desktop app. Not covered by anything here.

## ADRs this needs

1. Dev servers load directly on the daemon's own machine; the proxy comes with remote access (ADR 0041; changes 0002, 0013).
2. The desktop shows pages in a `<webview>` (ADR 0042; changes 0022).
3. Folders outside the project, asked once each; what the file server never serves (ADR 0043; changes 0013).

## Order of work

1. The file server and its fence rules. 2. The page pane, its methods and `aloft browser`. 3. The web client.
4. The desktop app. 5. Folders outside the project, with the system dialog. 6. The skill, the settings, the end-to-end
checks, then Oleg's try-out.
