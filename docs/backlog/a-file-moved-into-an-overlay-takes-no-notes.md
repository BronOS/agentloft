---
worth: soon
where: client/src/files/OwnersFile.tsx (usePageFile), sdk/view/src
added: 2026-12-31
---
# a file moved from a tab into an overlay takes no notes

Seen while the Markdown plugin was built, on 0.12.0: a file opened in an overlay has "Add note" on a selection; the same file opened in a tab
and then moved into an overlay has none, until it is closed and opened again.

By reading the code: `notes` is added to what the page is given only when the file is in an overlay (`desk`), and a page hears that once,
when it opens. A move keeps the page. Not tried yet with agentloft's own editor, where it should be the same.
