# Design: notes on a file

Approved by Oleg on 2026-12-28 as the clickable mock-up `docs/ux/screens/file-notes.html`. His words: notes "only in
overlay", "we also need a global comment" for the whole file, and "send to agent has to close overlay". Whether files
open in an overlay by default is not decided. The decision about the parts is ADR 0061.

## What it does

A file open in an overlay can be discussed with an agent. Select text, add a note (the button over the selection, or
⌥⌘M; Ctrl+Alt+M elsewhere). The notes stand in a panel beside the text, each with its number beside its line; under them
is one comment on the whole file. **Send to <tab>** in the file's bar sends all of it, closes the overlay and shows that
agent's tab. In a tab, a split or a panel a file has none of this.

## The parts

| Part | Where |
|---|---|
| The notes, their panel, the note box, Send | core, `client/src/notes/`, for any subject (`subject.ts`) |
| What is a file's in them: its key, its words, saving first, closing after | core, `client/src/files/notes/` |
| What is selected, and the marks in the text | the page that shows the file, through `view.file.takeNotes` |
| The editor's side of that | `createEditor` in the SDK, so every plugin that uses it has it |
| The line typed after the notes | the send gate: `agents.send` with `file` |

A page that does not take notes (a picture, another plugin's view), and core's own plain text, still have the comment on
the whole file.

## The rules

- **Where it goes.** The agent tab the file was opened from; else the agent tab behind the overlay; else the one this
  window sent to last; else the only one there is. With none of them the button says "Send to…" and opens the picker. ▾
  always does.
- **What it sends.** The file's path, the comment on the whole file, then each note with its lines, the text it is on and
  what the person wrote, pasted; then one typed line, so the agent reads it as the person's request (ADR 0040). A quote
  over 40 lines or 2,000 characters is cut: the agent has the file and the line numbers. What is typed in the file and not
  saved is saved first; when it cannot be, nothing is sent and the notice over the file says why.
- **After Send.** Taken at once or waiting for a busy agent, the overlay closes, the file with it, and the agent's tab is
  shown; a text that waits is in the notice over its terminal, as any other. Refused, the overlay and the notes stay, and
  a notice says why. A text that waited and was never typed in gives its notes back to the file, as long as the window that sent it is open. After a lost
  connection the window asks the daemon what became of its texts (`agents.queue` tells the last ones that ended).
- One window at a time sends a file's notes, so two windows do not send the same ones. When the connection goes away
  just as they are sent, agentloft cannot tell: it keeps the notes and says to look at the agent first.
- **Closing.** Notes that are not sent stay with the file, in this browser's own storage, until they are sent or removed;
  every window of it shows the same ones. They go along when an open file gets another
  name. A file that is renamed while it is closed leaves them behind.
- **Editing.** A note moves with its text while the person types. When the file changed while it was closed, the page finds
  the text again, the nearest one to where it was. Text that is gone leaves its note, which says so.
- **Guests** have none of it, as they see nothing of a file.
