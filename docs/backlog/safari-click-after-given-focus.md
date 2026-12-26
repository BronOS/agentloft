---
worth: later
where: client/src/plugins/frameFocus.ts (`giveFrameFocus`), client/src/plugins/channel.ts (`focused`)
added: 2026-12-26
---
# In Safari a click in one plugin page counts for another after the window gave that one the keys

When the window moves the keys into a page with `iframe.focus()` (a tab opened, a file shown), `document.activeElement`
stays on that iframe, also when the person then clicks in another page and types there. WebKit and Chromium both do
this. A page's message counts as the person's click only while its iframe is the active element, so the click in the
second page does not count: a file or a link it opens is asked about first ("It asked without a click from you"). For
as long, a click there would count for the first page if that one sent a message at the same moment.

In Chromium and the desktop app this is fixed: `giveFrameFocus` uses the frame's own window (`contentWindow.focus()`),
which leaves no such trace. WebKit refuses that for a page of another origin that the person has not touched yet, so
there the old way is still used.

Found by the end-to-end test of the tree's API (`client/e2e/files-api.spec.ts`, `keysHere`). What works in WebKit, tried
by itself: the window blurs, and the page focuses itself after a message from the window. That needs a message in the
view SDK, and care for the guard (ADR 0032) and for keys typed in between.
