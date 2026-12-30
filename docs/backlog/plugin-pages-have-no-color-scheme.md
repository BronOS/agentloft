---
worth: soon
where: sdk/view/src/theme.ts:21, the source of /sdk/1/al.css
added: 2026-12-29
---
# a plugin's page in dark has the browser's own parts in light

The page gets `data-scheme` and the theme's colours, but nothing sets `color-scheme` in its document. So what the browser draws
itself stays light in dark: a plain checkbox or radio is white, and likely also a select's list and scrollbars.

Seen by the owner in the SSH plugin's form, 2026-12-29. That plugin sets it itself now:
`:root[data-scheme='dark'] { color-scheme: dark; }` and the same for light. Vault, Gmail and Team do not.

Fix: set it once for all, where `theme.ts` sets `data-scheme`, or in `al.css` by that attribute. Look at the frame's background
after it, in Chromium and WebKit: a frame whose scheme differs from its page's is given an opaque one.
