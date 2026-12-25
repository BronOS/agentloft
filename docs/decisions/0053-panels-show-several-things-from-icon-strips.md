# 0053. A panel shows several things at once, each from an icon on the panel's strip

Status: accepted (2026-12-25; Oleg approved the mock-up, `docs/ux/screens/side-strip.html`). Replaces his pick of
2026-12-23, a header that names one thing and opens a list (`docs/ux/screens/panel-tabs.html`, B).

## Context
A side panel showed one thing at a time, and the rest sat behind "1 of 2" in its header. On the Mac's try-out Oleg hid
the panel by mistake, it came back on another thing, and he took his room for lost. He asked for several things at
once and a fast way to show and hide each, as cc-cockpit's icon strips had.

## Decision
- **Each panel (left, right, bottom) has a strip** at the window's edge, with a button for each thing in it. The strip
  stays while the panel is hidden. A panel with nothing in it has no strip.
- **Left and right: icons only.** A click shows a thing or hides it; what is shown is stacked, with a splitter between
  each two. **Bottom: for terminals.** Names with a ✕, a + with the tab row's choices, and a click switches; Shift and
  a click, or the menu, shows one beside the others.
- **At most three at once in a panel.** One more takes the place of the one shown longest.
- **The header has no hide button and no list**: the icon, the name, the thing's own buttons and its ··· menu. A
  terminal alone at the bottom has no header.
- **An icon is dragged** along its strip or to another panel (an empty one shows its place during a drag). Its menu and
  ⌥⇧ with an arrow do the same.
- **The three buttons at the window's top right** hide a whole panel and bring back what it showed. With nothing at the
  bottom, its button starts a shell there.
- **The strip says what a hidden thing wants**: its status, "needs you", a badge, or that it is new.
- **Kept where it was kept before:** a thing's panel and place are the project's layout, in the daemon. What is shown
  and the sizes are each window's own, in the browser's storage.

## Alternatives
- **Only remember what a hidden panel showed** (not chosen): it still shows one thing at a time.
- **Tabs in the panel's header** (not chosen on 2026-12-23, nor now): they show one thing, and go with the panel.
- **Names on every strip** (offered, not chosen): easier to tell rooms apart, for about 30 px of width.
- **A + on every panel** (not chosen): the side panels hold rooms, pages and plugin views, which open by themselves.

## Consequences
The strips take 44 px at each side that holds something, and 42 px at the bottom. Two rooms at the side have the same
icon: the tooltip names them. The protocol and the daemon do not change.
