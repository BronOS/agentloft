# 0032. A plugin page never takes the keyboard by itself: taken back once, then paused

Status: accepted (2026-12-18, Step 3.3 verification; the owner chose the aim, "block fully"). Adds to ADR 0025
(what a page may do) and to foundations §3. How a press is told is changed by ADR 0067.

## Context
A plugin's page is a sandboxed frame from another origin (ADR 0028). Nothing in the sandbox stops its script from
calling `focus()`, and a frame that has the focus gets every key: a page that focuses itself on a timer took the
keys a person was typing into a terminal beside it, a password at a `sudo` prompt included. QA's verification of
Step 3.3 showed it with the test plugin. The window that holds the frame cannot see inside it: no key, no press,
only that its own focus left for that frame and where the pointer is.

## Decision
- **Focus enters a plugin's frame only by the person's move:** a press with the pointer on that frame, a Tab that
  moved the focus, or the window's own move (a view opened with the keys, a panel command, an overlay's page). The
  desktop app reads the mouse itself, so there a press its main process saw inside the frame's box counts where the
  window sees no pointer.
- **Any other entry is the page's, and the window takes the focus back** to where the person was.
- **The first is forgiven, the second pauses the page.** A page that focuses its own field as it loads is common and
  is only undone. On the second in one load the frame is unloaded, and its place says the page took the keyboard
  without a click and was paused, with "Show it again", which loads it anew under the same rule.
- **A chord a page forwards** (an app key it does not use) acts only right after a key the person pressed in that
  frame, once per entry into it, and only as a command that moves around or opens core's own dialog or menu: never
  one that starts or ends a program or presses a plugin's action. The keys typed into the window in the second
  after it are dropped, so a page cannot aim what the person types next at another pane.
- A page's own `execCommand('copy')` is outside this rule and outside the gesture rule of ADR 0025: an engine's
  limit, kept in the backlog; the guide tells authors to use the SDK's `copy`.

## Alternatives
- **Make the frame inert whenever it may not have the focus** (the owner's first choice; not possible): in Chromium
  and in WebKit an inert frame does not stop the page inside from taking the keys, checked before building it.
- **Only take the focus back, never pause** (not chosen): a page that asks every few milliseconds wins each race,
  and every win is keys in the wrong place.
- **Pause at the first** (not chosen): it punishes the ordinary page that focuses its search field on load.
- **Ask the person each time** (not chosen): a dialog in the middle of typing takes the same keys.

## Consequences
What a hostile page can get is bounded: the keys typed between a grab and the window taking it back, twice in one
load. Known gaps, each an item in `docs/backlog/`: a pointer left resting on a frame lets one entry stand
(`page-focus-hover-gap.md`); a Tab between the window's own controls leaves one task open
(`page-focus-tab-between-window-controls.md`). Accepted cost: assistive technology that moves the focus into a
page by itself is read as a grab (`page-focus-pause-and-assistive-tech.md`); Tab and the panel commands reach a
page. The rule is the client's (`client/src/plugins/frameFocus.ts`), with unit tests beside it and a spec against a
real daemon and the test plugin's grabbing page (`client/e2e/qa-plugins-verify.spec.ts`). Typing into a plugin page
in the real desktop app is a check for the Mac, where the press is read by the main process.
