---
worth: soon
where: client/src/plugins/FrameLayer.tsx, client/src/plugins/plugins.css
added: 2026-12-29
---
# the wheel does not scroll Settings while the pointer is over a plugin's page

In Settings › (plugin), the wheel or a trackpad does nothing over the part the plugin draws; beside it the page scrolls. Seen in 0.6.0 with
Vault, whose part is most of the page, in Chromium and WebKit. It is older, and shows more since the page got its picture and Panels.

The page's frame is in the frame layer with `position: fixed` (`.frame-layer .vframe`), so what its page does not scroll goes on to the window,
which has nothing to scroll, and never to the settings page's `main`. A bare page with the same sandboxed iframe in the flow scrolls.

A fix needs a spec that turns the wheel over a plugin's settings page; Vault's specs (`pressBelow`) can then
drop their way around it.
