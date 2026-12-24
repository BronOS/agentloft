---
worth: later
where: client/src/main/TabRow.tsx
added: 2026-12-24
---
# a page an agent opens as a tab has no "new" mark in the tab row

A page that comes to a side panel while the person types there is marked "new" until it is shown (`unseen` in
`client/src/main/Panels.tsx`). The tab row has no such mark: `aloft browser open <file> --tab` adds a grey tab named
after its file (it has no title until it is shown), and nothing says that it came. On the Mac's try-out of the Browser
(0.1.1) the owner did not find the tab, with two tabs in the row. `aloft browser url` rightly said `waiting`.

What would settle it: whether the owner wants the panels' mark in the tab row too. If so, for any tab the person did
not open, or only for pages.
