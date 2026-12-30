---
worth: yes
where: sdk/view
added: 2026-12-30
---
# The numbers of notes stand at the left of the whole page, also for a page with two columns

`takeTextNotes` puts every number at the left edge of the one element it was given. The Jira plugin shows an issue and its comments side by
side, so the number of a note on a comment would stand beside the description. The plugin moves them itself (`agentloft-jira`,
`views/issue/place.js`, `numbers`), with the class `al-note-numbers` and the highlight `al-note`, which are inner names of the SDK: a change
of those puts the numbers back at the left, without an error. Without CSS highlights they are there today.

The fix is an option of `takeTextNotes`, additive within the API's major: the elements whose left edge a number may stand at, each number at
the nearest one around its text. Then Jira drops its own code.
