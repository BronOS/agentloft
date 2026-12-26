---
worth: yes
where: client/src/plugins/plugins.css:36
added: 2026-12-25
---
# the Latest reply button sits right on the line of Claude's prompt box

Seen by the owner in 0.2.0 with the real Claude Code: the button's bottom edge is right on the prompt box's line. It
should be a couple of pixels higher. Very minor, his words: for a later release. The place is counted in terminal lines,
so add a small fixed gap to it, and look at it again with the real Claude: the stand-in draws no such box.
