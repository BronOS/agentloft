---
worth: later
where: client/src/plugins/ViewFrame.tsx
added: 2026-12-18
---
# a plugin page can write the clipboard with `document.execCommand('copy')`, without a click

A page's links and clipboard go through the daemon, which wants a person's gesture and holds a budget per plugin
(ADR 0025). Chromium still lets a sandboxed frame call `document.execCommand('copy')` with a selection of its own,
with no gesture and outside that budget: it writes the clipboard. Seen in Chromium by QA's pass of Step 3.3.

It is the engine's behaviour, and the frame's sandbox has no flag for it. The plugin guide tells authors to use the
SDK's `copy`. What would settle it: whether anything stops it in both engines (a guess, untested: a
`Permissions-Policy` for `clipboard-write`, which is written for the async clipboard API), or the desktop app
refusing the command for plugin frames in its main process.
