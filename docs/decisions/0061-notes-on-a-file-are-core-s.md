# 0061. Notes on a file are core's, and its page only marks them

Status: accepted (2026-12-28, from Oleg's approved mock-up). Adds to ADR 0056 (a view gets its one file) and amends ADR
0040 (a typed line goes only with a view's send).

## Context
Latest reply keeps its notes in its own page. A file is shown by whichever plugin opens it: were notes each opener's own,
each would build them again, and they would differ. The window cannot see into a plugin's page either: only the page knows
what is selected there and where a text is drawn.

## Decision
- **Core keeps the notes, draws their panel and sends them.** A page is asked for two things: what is selected, and marks
  for the notes. It gets them through `view.file.takeNotes`, and only while the file is in an overlay. `createEditor`
  does it by itself.
- **A page cannot add a note or send one.** It reports a selection; the person writes the note in core's own field and
  presses core's Send. A key pressed in the page counts only with the person's own gesture there. The quote is the page's
  word: it is shown whole in the note's card and in the picker, and cleaned like any text that is sent.
- **`agents.send` takes `file`.** With an open file of the agent's own project it may carry a typed line, as with a view's
  placement. The words are the window's own, so no plugin hears the outcome. A backend still cannot type a line.
- **Notes live in the browser's storage**, as drafts of a file do (ADR 0056), by project and path. The daemon keeps none.

## Consequences
A Markdown or PDF opener gets notes by reporting its selection. Notes do not follow the person to another device.
