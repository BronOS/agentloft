# 0048. The desktop app's daemons, and a smaller bridge for their windows

Status: accepted (2026-12-24, Step 3.6; approved by Oleg). Amends ADRs 0022 and 0023: they hold for windows on this
computer's daemon.

## Context
A window's page is served by its daemon. On another computer's daemon that page is that computer's code, inside an app
that can sign in, approve and stop things here.

## Decision
- **The app keeps a list of daemons** (name and address, no secret) and connects with a one-time link. No daemon has to
  be installed on this computer.
- **Each has storage of its own** (an Electron partition), where its page keeps the sign-in. Remove gives up the access
  there when it can be reached, and clears that storage and its cache.
- **The smaller bridge**: windows, links, menu commands, full screen, the client's settings and the list of daemons. No
  tickets, approvals, login item, folders or stopping a daemon. What changes the app (quit, client settings, opening
  windows) needs a click or a key in that window.
- **Such a page is not trusted with the app's surface**: no JavaScript dialogs, no holding its window open, a name that
  cannot be this computer's or another daemon's, a few notifications a run.
- **Installing** a daemon here happens on the app's own page only; a server's page can only open it.
- **A daemon without a window is watched by one hidden page**, so the project menu can say who needs the person.

## Alternatives
- **Main connects to each daemon itself** (not chosen): main would hold credentials, and speak every version's protocol.
- **Browser pages in a `<webview>` there** (not chosen): they show as in a browser, in the daemon's `/page-frame`.

## Consequences
Each listed daemon without a window costs one page's memory. The app must work with a page older or newer than itself:
the bridge is checked part by part.
