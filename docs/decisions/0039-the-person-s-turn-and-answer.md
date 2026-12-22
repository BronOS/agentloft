# 0039. The person's turn holds the gate until a turn of theirs has begun and ended; only the answer is exempt

Status: accepted (2026-12-21, Step 3.4 review; the lead's D55 and D56, from security-chloe's and reviewer-uma's first
round; D61, from a dry run). Amends ADR 0036: its `needsYou` rule and its "person's own submit" rule are replaced by
the two below, and Ctrl-U no longer clears the draft bit. A delivery may type one line after its paste: ADR 0040.

## Context
ADR 0036 held the gate from the person's submit until the adapter's next report (3 s with none when no draft was on
the line), and let every key typed while the agent was `needsYou` leave the draft bit alone. Both were too loose or too
tight in use:
- The person types a follow-up while the agent is busy; the CLI keeps it and starts it when the turn ends. That turn's
  Stop arrives after their Enter, counted as "the adapter's next report", ended the hold, and the gate pasted into
  their follow-up. A replayed Stop, stamped when the replay drained, did the same.
- A submit with a draft on the line that starts no turn (a command the CLI runs itself, a pasted newline the CLI only
  inserts) held every text until a report that never came, and the tab said nothing.
- Claude's next report after an allowed permission is the tool's end. Text the person typed ahead during a long
  approved command was not a draft, so a queued text was pasted onto it.

## Decision
- **The person's turn.** After their submit (Enter, or a paste holding a newline) the gate delivers nothing until a
  turn begun after the submit has ended: an adapter `busy` that starts a turn (the run's first, or one after a
  `waiting`; a tool's busy mid-turn is the same turn) whose hook reached the daemon after the submit, then a `waiting`
  reported after that busy. The person's turn is the first such turn: a later one means theirs ended, so its own
  run never holds the gate. While no such turn has begun, the hold ends 3 s after the submit or after a
  later `waiting`, whichever came last. A report of an earlier turn (its Stop, late or replayed) never ends it. Whether
  a draft was on the line at the submit no longer matters.
- **Reports count from their hook's arrival.** Each hook keeps when it reached the daemon; the gate reads a report's
  time from it, also when the answer is slow or a replay drains it later. Which of a busy and a waiting came last is
  read from the order they were reported (hooks are reported in the order they arrived), not from their times.
- **The tab says so.** While the person's turn alone holds a text, `TabAgent.why` is `waitingForTurn` ("waiting for your
  turn to start"); while the draft alone holds it, `waitingForDraft` as before.
- **Only the answer is exempt from the draft.** While the agent is `needsYou`, the first burst of the person's keys
  (until its Enter, or 500 ms with no key) answers it and leaves the draft bit as it is. Keys after that set the bit as
  usual. A burst that ends without its Enter after more than one text key (a `1`, then a phrase not sent) left text on
  the line: it sets the bit once a pause ends it or the agent no longer needs the person. Keys after the answer's Enter in the same input (a paste of `1`, Enter, `next`) are typed ahead and set
  the bit. A terminal's reply starts no answer, and the same prompt reported again opens no second one; an adapter
  restarting while the agent needs the person leaves the answer as it was (only `busy` or `waiting` ends it).

- **Ctrl-U clears nothing.** A CLI's Ctrl-U deletes only to the start of the cursor's line, so text may be left on
  the line: it leaves the draft bit as it is, like the other keys that insert nothing. Only Enter and Ctrl-C clear it.

## Alternatives
- **A pasted newline is not a submit** (not chosen): a paste the CLI does submit would then let a text in during the
  turn it starts. The 3 s hold covers the paste that only inserts.
- **Keep the draft-only hold, with a notice** (not chosen): the person would have to find out what holds the text and
  send an empty Enter to free it.
- **Every key while `needsYou` is exempt** (ADR 0036): text typed ahead during an approved command is unguarded.

## Consequences
A submit that starts no turn holds texts at most 3 s after the agent's next `waiting`. A hook slower than 3 s after
an Enter on an idle prompt can still let a text in at the start of that turn, as before. Tests: `delivery_property`
(its model follows the person's turn on its own), `an_earlier_turn_s_end_never_ends_the_person_s_turn`,
`a_replayed_turn_counts_from_its_hooks_arrival`, `a_submit_that_starts_no_turn_holds_3_s_after_the_next_waiting`,
`the_person_s_submit_makes_the_gate_wait`, `a_mid_turn_busy_is_no_turn_of_the_person_s`, `a_restart_while_the_agent_needs_you_keeps_the_answer` (`daemon/src/agents/gate_tests.rs`), `a_tool_s_hooks_after_the_person_s_enter_are_not_their_turn` (`daemon/tests/agents_deliver.rs`), `reports_carry_their_hook_s_arrival`
(`hook_tests.rs`), `keys_after_the_answer_make_a_draft`, `an_answer_with_text_after_it_and_no_enter_is_a_draft` (`daemon/src/viewers.rs`), and in
`daemon/tests/agents_deliver.rs` `a_text_waits_for_the_follow_up_the_person_typed_during_a_turn` and
`a_submit_that_starts_no_turn_holds_a_text_only_a_moment`.
