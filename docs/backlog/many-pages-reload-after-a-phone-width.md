---
worth: later
where: client/src/plugins/FrameLayer.tsx:83
added: 2026-12-25
---
# with seven pages in panels, making the window phone-wide and back reloads one

Under 600 px the panels' pages are all out of sight at once, and at most six are kept loaded: the seventh loads again
when it is back, and loses what was typed in it. From the review of 0.2.0. Settle with the phone's own design: how many
pages a phone should keep.
