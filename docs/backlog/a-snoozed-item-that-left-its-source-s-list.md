---
worth: later
where: agentloft-inbox, backend/state.js (bronos.inbox, a repository of its own beside this one)
added: 2026-12-29
---

# A snoozed item that left its source's list does not come back

A source lists only what its scope has: Gmail the last 7 days, or 3 as a setting. A mail of 6.5 days that is snoozed "until tomorrow
09:00" leaves that list before its time. At its time it is in no group of Inbox, and nothing says so. It would have left the list
without a snooze too, but here the person was promised a time.

Inbox cannot show it: it keeps ids and times only, on purpose. Ways out: the source keeps an item in its list for as long as a
reader has it snoozed (the contract `inbox-feed` would need a method for that); Inbox keeps the title and the sender of snoozed items;
or the screen says how many snoozed items their sources no longer list (`gone` is kept already).

What would settle it: whether it happens to the owner in daily use, and whether he would rather have Inbox keep a title or a source
hold the item longer.
