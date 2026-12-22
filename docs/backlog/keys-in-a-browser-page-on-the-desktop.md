---
worth: later
where: desktop/src/main/pages.ts
added: 2026-12-22
---
# agentloft's shortcuts do nothing while a page of the Browser has the keys

In the desktop app a page is a `<webview>`: its keys go to the page alone, so on Linux a shortcut such as the next tab
does nothing until the person clicks outside it. On macOS the menu's shortcuts are the app's and should still work
(not checked). A browser's frame has the same limit, and there nothing can be done.

In the app the main process sees each key first (`before-input-event`) and could pass on the window's own shortcuts.
What would settle it: whether it is missed in use.
