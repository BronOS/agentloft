---
worth: later
added: 2026-12-30
---
# A message that arrives just as a mark is pressed can be marked read unseen

In the contract `inbox-feed`, `setRead` has only ids. What arrives between the row the person sees and the click is marked with it, a gap
of under a second. An optional `rev` per id would close it. `until` (Mails about an item) does it for a mail's issue only. Worth it once
somebody misses a message that way: Gmail's own list has the same gap.
