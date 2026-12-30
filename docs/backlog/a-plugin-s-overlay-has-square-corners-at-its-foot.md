---
worth: later
where: client/src/plugins/FrameLayer.tsx (place), client/src/plugins/plugins.css
added: 2026-12-29
---
# a plugin's overlay has square corners at its foot

Vault's request (an overlay of size 60, light theme, Chromium): the window is rounded, and the plugin's page inside it is not, so its two lower
corners stick out. `place()` gives the frame the `border-radius` of its place, which has none here. Seen in Vault's `screenshot.png` on 0.7.0; in
Gmail's reader, a bigger overlay, the corners are round, and why was not looked up.
