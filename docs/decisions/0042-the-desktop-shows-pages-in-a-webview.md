# 0042. The desktop app shows the Browser's pages in a `<webview>`

Status: accepted (2026-12-22, Step 3.5; Oleg approved the Browser's design). Amends ADR 0022: `<webview>` in place of
`WebContentsView`. ADR 0013's rules for page content are unchanged.

## Context
A `WebContentsView` lies above everything the window draws: a menu, a dialog or an overlay opens under the page. Probed
on Linux with Electron 45.8.1 (2026-12-22): a `<webview>` draws under the window's menus, shows a site that forbids
framing, has a session of its own, and did not take the keyboard from a focused field. macOS is not checked yet.

## Decision
- The main process vets every `<webview>` before it attaches and sets its preferences itself: no preload, no Node,
  sandboxed, context isolation, the Browser's own session (`persist:browser`), and only an address the daemon holds
  for a page. Anything else is refused.
- ADR 0013's rules hold: certificate errors refused, no `file://`, new windows in the system browser, permissions
  refused, downloads only through the save dialog.
- The keyboard rule of ADR 0032 applies to it.

## Alternatives
- **`WebContentsView`, hidden while a menu is open** (not chosen): the page blinks, and every new menu must remember it.
- **An iframe, as in the web client** (not chosen): a site that forbids framing cannot show.

## Consequences
`webviewTag` is on in project windows, so a script in the window could ask for a `<webview>`; the vetting above is what
stops it, and a test covers it.
