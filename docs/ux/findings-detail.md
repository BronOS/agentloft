# Findings detail

## Method
- Read: the brief; foundations §3-§4; v1-invariants; all cc-cockpit memory notes that bear on UI; docs/feedback,
  backlog, design-mail-window, design-tab-groups, parts of features.md, design-overlay-views, design-terminal-panel;
  run records 001, 004, 005, 008, 009 (notes, retros, grep of verify and decisions files).
- Transcripts: 83 files across cc-cockpit and its worktrees, dated 11-19 to 12-15. Extracted by script only his
  messages (typed, queued, slash-command arguments, dialog answers): 438. Two sonnet readers went through them; the
  quotes used were then matched against the extracted text. None from before 11-19 were found on this machine; the work Mac's sessions are not covered.
- Limits: one user, so frequency means his occasions, not a population. No screen recordings or click counts: "used
  most" is inferred from what he talks about. Dialog answers that pick a recommended option are weak evidence of want.

## Smaller items (not in findings.md)
- Scrollbars: he asked for a restyle, then "i don't see changes" (t 11-20); v1 ended with faded edges, bars hidden at
  rest on Macs with a mouse. A visual change must be visible on his set-up.
- Dropping a file onto a Claude tab did not work (t 11-30); uploads and drop-paste were built later (v1-invariants §6).
- Download in a remote window did nothing (t 11-19; backlog remote-window-download-does-nothing): another silent
  failure.
- Per-tab mute for read-aloud (t 11-30): a tab switch a plugin places; its default is the person's (run 005, D18).
- Speak: playback stops when he sends a reply, "a very good feature" (t 11-30).
- Fired team members' tabs should close themselves (t 11-19).
- "Mark as read" and "Done" close the overlay, configurable, on by default (t 11-19). Mark read closing the window
  shipped with the mail window.
- Inbox: "im not using Done at all"; read items staying in Now is confusing (t 12-15). Plugin screen, Step 4.
- Listen's asks (search inside a meeting and across meetings, re-assign a speaker in place, t 12-13): Step 4. The
  pattern: correct a wrong automatic result where it is shown.
- Explanations he cannot follow stall him (t 11-19, 11-20; run 009 hand check): UI copy should be plain, with what
  happened first.
- Room "away" allowance so a team does not pause overnight (backlog room-away-allowance).

## For the engineering side (v1 rules that shape screens; see v1-invariants)
- Nothing done elsewhere moves a view's keys; a closed or moved tab leaves it "keys off". v1 had an open gap for a
  plain tab (backlog close-elsewhere-keeps-keys, dock-elsewhere-blanks-browser-view): the mock-ups need a visible
  keys-off state.
- Approval dialogs: no default Allow, Enter and Space blocked, armed after about a second, no focus taken from a
  terminal.
- Desktop-only actions (Allow, resume a room, widen access) must say so in browser views (finding 2).

## Open tension
- Quick terminal in an overlay versus v1's bottom Terminal panel: he asked for the overlay on 12-15 without saying
  whether the panel stays. Worth one question to him, with a mock-up of both.
