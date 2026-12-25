---
worth: later
where: client/src/main/panelStore.ts:move
added: 2026-12-25
---
# a panel move that is refused leaves the target panel changed

Moving a shown thing into a panel that shows three already puts one of them away. When the daemon then refuses the move
(another window removed the place it was dropped at), the thing goes back, but the one it put away stays hidden and the
moved thing's size is forgotten. From the review of 0.2.0. Whether it is worth a snapshot to go back to depends on
whether anyone ever meets a refusal: it needs two windows changing the same strip at once.
