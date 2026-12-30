---
worth: later
where: client/src/terminal/xterm.ts:86, client/src/main/Centre.tsx (Pane, key 'lone')
added: 2026-12-29
---
# in the desktop app every terminal went black until the window made a new xterm view

Seen once by the owner, 2026-12-29 about 21:45, in the installed 0.8.0 on macOS 27.3 (window 2560x1317 at 2x, open for
70 minutes). The terminal area of every tab was black; the tab row, the panels, the notice over the terminal and
xterm's scrollbar were drawn. The same tabs were fine in a browser. Opening Settings and going back brought the text
back, with no restart: that disposes the xterm view and makes a new one, with a new WebGL context.

Switching tabs did not help then: a lone tab keeps one xterm view for all tabs, and with it one context. Since then a
tab switch makes a new context (`renew` in xterm.ts), so it should bring the text back; the cause is still not known.

Known: no crash report, `--gpu-recent-crash-count=0`, the same GPU process since the app's start, the renderer
answering. Not known: whether the context was lost, its texture atlas was empty, or the canvas was not composed.

Tried, in Chromium headless with `WEBGL_lose_context`: lost and restored within the addon's 3 s, lost and never
restored, lost twice, and lost during a tab switch. All draw again, so a plain loss does not explain it.

If it happens again: read `app.log` beside the daemon's log (`~/Library/Logs/agentloft/` on a Mac): a context lost,
restored, or found lost at a tab switch, and Chromium's processes that ended. With nothing there, the context lived and
its atlas or the canvas broke: does the text size key (a new atlas, the same context) bring the text back? Terminals on
screen together share an atlas, so a tab switch does not make a new one while a panel shows a terminal.
