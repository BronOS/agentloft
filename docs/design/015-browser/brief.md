# Brief: the Browser

Shaped with Oleg on 2026-12-22. Not a design: what and why, never how. Step 3.5 is two pieces of work, built one after
the other without a team: this one, then rooms' core, which gets a brief of its own.

## Problem

An agent makes something to look at (a mock-up, a report, a dev server) and the person has to leave agentloft to see
it. cc-cockpit's Browser solves this and Oleg uses it to review mock-ups and pages, but:
- it refuses files under `/tmp` and dot-folders, where agents often put them;
- linked audio and video do not play;
- there is one panel and one page;
- on a server it streams pictures of the page, with no sound, uploads or downloads.

## Who it is for

- The person at their machine, in the desktop app or the web client, looking at what an agent made.
- An agent that wants to show something.
- A guest, only for what the person shares with them.

## Goals

- An agent (`aloft browser open <url|file>`) or the person opens a web page, a local file or a dev server.
- It opens in a panel, in a tab or in an overlay window, and several can be open at once. (The overlay: Oleg,
  2026-12-22.)
- Back, forward, reload, open in your browser, the address, and an optional home page.
- It works in the desktop app and in the web client. In the web client a site that refuses to be framed opens in a new
  browser tab, and the Browser says so.
- Dev servers work as in a normal browser, live reload included.
- Images, audio and video of a local page load and play.
- Files outside the project: agentloft asks once per folder ("Show files from /tmp/mockups in this project?"). A yes
  covers that folder until the person takes it back. Dot-folders inside the project work; `.git` never.
- Every refusal says why and what to do next.
- A skill tells agents the Browser is there and when to use it.
- An agent can ask for the address and title of what it opened, whether it loaded, and reload it.

## Non-goals

- Agents reading or driving a page (its content, screenshots, clicks).
- Notes on a page sent to an agent. A later plugin; the design should not block it.
- Streamed pages, or Chromium on the server (ADR 0002).
- A general port forwarder: loopback HTTP and WebSocket only, never the LAN or the daemon's own port (ADR 0013).
- A daily web browser: no bookmarks, history list, password manager or extensions.
- Reaching the Browser from another machine. That is Step 3.6; the design should not block it.

## Constraints

- ADRs 0002, 0013 and 0022, and the approved mock-ups (`docs/ux/screens/browser.html`). Asking per folder changes
  ADR 0013's "files only inside the project folder": a new ADR. The mock-up gains the ask, the overlay and the panel.
- Only the person says yes to a folder, never an agent. Access widens, so in the desktop app the yes goes through the
  system dialog (ADR 0023).
- Guests never see files from outside the project, and only the ports shared with them.
- A page is not trusted: it can send out whatever it can load. A page must not get secrets such as `.env` just because
  it was opened from the project. How is for the design.
- An agent opening a page never takes the person's keyboard.
- macOS and Linux; the web client in Chromium and WebKit.

## Open questions

For the design, not for Oleg unless one turns out to cost him something:
- Core or a bundled plugin, and what a plugin page would lack.
- How each port gets an origin of its own in a plain browser, and how a page's own files are kept apart from others.
- Where a page opens by default. Proposed: the right panel, as in cc-cockpit, with a setting and `--tab` or `--overlay`.

## Done looks like

On his own machines, Oleg:
1. asks an agent for a mock-up, and it appears beside the terminal without his doing anything;
2. opens one from `/tmp`, says yes once, and is not asked again for that folder;
3. opens a dev server, edits a file, and sees the page change;
4. plays a page's audio;
5. moves a page to a tab and to an overlay;
6. does the same in the web client;
7. opens something refused, and knows from the message what to do.
