# 0036. A draft bit for agent tabs: a send waits while the person is typing

Status: accepted (2026-12-20, Step 3.4 design; Oleg's D5, with the lead's D39 as amended by D44, D48 and D52). Replaces
the `typed` rule of foundations §4 for agent tabs, and amends ADR 0016: no send is dropped because the person typed.
Amended by ADR 0039: the `needsYou` rule and the person's own submit below are replaced there.

## Context
v1's `typed` mark was set by a person's keystroke and sticky for the terminal's life; plugin text to a typed
terminal was refused and its queue dropped. It kept a plugin from typing over the person, but it also meant that one
key pressed in an agent's tab ended every plugin's sends to it for good, and an agent tab is where the person types
all day. What has to be protected is narrower: the line the person is writing right now. A paste into a prompt that
holds half a sentence would merge with it and submit both.

## Decision
- **The draft bit** belongs to an agent tab's current run and starts clear at each run. The person's input sets or
  clears it, judged by the last key that counts in what they sent:
  - printable text and a paste set it;
  - Enter, Ctrl-C and Ctrl-U clear it (the line was submitted or emptied);
  - Esc, arrows, function keys, Backspace, Alt with a key and other keys that insert nothing leave it as it is (Esc
    interrupts a busy agent and leaves the line empty, so it must not hold queued texts);
  - the terminal's own replies (focus, mouse reports, cursor position, device attributes, OSC and DCS answers) change
    nothing, also when split across reads;
  - while the agent's status is `needsYou` (a permission prompt, a question), the person's keys answer it and leave
    the bit as it is: Claude answers a permission with a lone number key, which must not hold the next send.
- **The person's own submit makes the gate wait.** Their Enter, or a paste holding a newline, starts a turn before the
  adapter's busy hook arrives. From that key the gate delivers nothing until the adapter reports again. If the line held
  no draft at the submit (an Enter on an empty prompt, which may start no turn), the hold also ends after 3 s with no
  report; if it held one, only the adapter's report ends it, so a text the draft held goes in after the adapter's
  `waiting`, never on the Enter that cleared the draft.
- **A send waits while the bit is set** and goes in once it is clear and the agent is `waiting`; nothing is dropped
  for it. The tab says why to the owner (`TabAgent.why = waitingForDraft`). The gate's own paste never sets it.
- **One locked step**: the gate checks the bit and bracketed-paste mode and writes the paste under the terminal's
  viewers lock, and a person's input sets the bit and is written to the pty in one locked step too, so a key and a
  delivery cannot interleave.
- `typed` is still recorded, sticky for the terminal's life, but no rule reads it: plugin sends go only to agent tabs
  (any other is `notAnAgent`), and there the draft bit decides.

## Alternatives
- **`typed` sticky for the tab's life** (v1; not chosen): one key ends every plugin's sends to that agent.
- **The badge releases it** (not chosen): the person would have to find and press something to let queued texts in.
- **Every key but Enter and Ctrl-C sets it** (D39 as first written; changed by D44): Esc interrupts a busy agent and
  leaves its line empty, so a set bit would hold queued texts with nothing typed. Ctrl-U, which empties the line,
  clears it too.

## Consequences
A person who types a few letters and walks away holds the queue until they submit or clear the line; the tab shows it.
The bit is judged from bytes, not from the agent's screen: a prompt that clears its line by a key the rule does not know
keeps the texts waiting until the next Enter, Ctrl-C or Ctrl-U. Rooms (Step 3.5) deliver through the same gate, so the
room mark's paste also waits for an empty line (ADR 0016). Tests: the gate's property tests and
`reports_never_set_the_draft`, `only_text_and_paste_set_the_draft`, `a_draft_waits`,
`the_line_hears_when_the_agent_needs_you`, `enter_and_a_paste_with_a_newline_submit`,
`the_person_s_submit_makes_the_gate_wait` (`daemon/src/agents/gate_tests.rs`),
`a_text_right_after_the_person_s_enter_waits_for_their_turn` (`daemon/tests/agents_deliver.rs`),
`keys_that_answer_the_agent_make_no_draft` and the lock in `daemon/src/viewers.rs` (a key and a delivery never
interleave), and goal 24.
