---
worth: yes
added: 2026-12-30
---
# Inbox says "Marked read, in Jira too", and Jira knows nothing of it

Inbox's message after a mark is the same for every source (`agentloft-inbox`, `views/inbox/inbox.js:464`): "Marked read, in <name> too".
Jira has no read state, so `bronos.jira` keeps its marks itself, and Google Chat keeps some. The contract `inbox-feed` has no word for it:
`describe` could say whose the marks are (an optional field, allowed within 1.x), or the message leaves the second half out for everyone.

Of the same contract: `setRead` has only ids. A message that arrives between the row the person sees and the click is marked with it, a gap of
under a second. An optional `rev` per id would close it.
