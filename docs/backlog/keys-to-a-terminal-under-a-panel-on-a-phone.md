---
worth: yes
where: client/src/main/TabRow.tsx:230
added: 2026-12-28
---
# on a phone four more places may give the keys to a terminal under a panel

When a panel covers the centre on a phone, hiding or ending an overlay now gives the keys to what is in sight
(`client/src/main/covered.ts`, 88e8bcb0). Four other places still give them to the focused terminal without asking
whether it is covered: the end of a tab's rename (`TabRow.tsx:230`), the end of a group's dialog (`TabMenu.tsx:73`), the
list of a group's members closed without a pick (`MemberList.tsx:74`), and a file's pane that closes
(`actions.ts:491`). What is typed next would go to a terminal the person does not see.

Found by reading only, not reproduced: some may be out of reach while a panel covers the tabs' content. Reproduce each at
a phone's width first, then use the same rule as the overlay's.
