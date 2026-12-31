---
worth: later
where: client/e2e/files-beside.spec.ts:288 (project `isolated`), client/src/plugins/channel.ts, client/src/plugins/frameFocus.ts
added: 2026-12-31
---
# A page that follows its link each time it gets the keys leaves a question beside the opened file

"the click on a tab that gives a page the keys follows no link" fails in one of four or five runs in full Chromium: 8 of 40 on 0.12.1, 10 of
40 on 0.13.0. The person's click opens the file, as it should, and then `.pask` still asks for the same link. The test's page asks for it
each time the keys come to it, so probably they come once more as the file opens. Nothing opens without the person, and a page that asks
once is not touched. To decide: whether a page's question about a link that the person just followed there should be left out.
