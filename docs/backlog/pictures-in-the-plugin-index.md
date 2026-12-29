---
worth: later
where: daemon/src/plugins/index.rs
added: 2026-12-29
---

# Discover does not show the card of a plugin that is not installed

A plugin has a card (`card.png`, ADR 0074), but the index is one JSON file of at most 1 MiB, fetched from a git repo. So Discover makes a
card from the icon until the plugin is installed, and its first look is the plainest one.

A way: `cards/<id>.png` beside `index.json` in the same repo, put there by its CI from the listed tag. The daemon would fetch the
folder with the index, check each as an installed plugin's (`daemon/src/plugins/pictures.rs`), keep the good ones with the index it
last read, name them in `plugin.index.list`, and let `plugin.picture` answer for an entry of the index. The client must still load
nothing from the internet. To settle: a limit for all cards together, since 2,000 entries of 512 KiB would be a gigabyte (cards of
640 by 400 in the index would do).
