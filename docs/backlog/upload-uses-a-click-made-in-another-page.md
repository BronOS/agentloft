---
worth: soon
where: client/src/plugins/channel.ts
added: 2026-12-30
---
# a page's upload can use a click made in another page

`view.upload` (since 37482580) goes at once when the window saw an act of the person's within about 5 seconds, wherever it was made. So a
page in the background whose plugin has a `write` right can use a click made in another page to put a file into the project without the
question. A followed link and a saved picture had the same gap; there it is closed (ADR 0079): at once only with evidence that the act was
made in that very page, else core asks. From reading the code; not tried.

What to do: take the same rule for `upload` (`actedIn`, and the browser's word on the message in Chromium). See whether `download`,
`copy` and `openUrl` need it too.
