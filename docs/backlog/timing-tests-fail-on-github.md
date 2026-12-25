---
worth: yes
where: .github/workflows/ci.yml
added: 2026-12-25
---
# tests that measure time fail on GitHub's machines, so no `ci` run is green

Seen in the runs for 0.2.0 (51788206850, 51789094514). Each measures time or needs a thread to get its turn:

- macOS, in both runs: `a_child_finds_the_daemons_socket`, `a_commands_output_up_to_its_cap_comes_back` (no frame
  within 10 s), `hostile_output_holds_up_no_request` (120 ms against 50), and
  `the_next_part_waits_for_the_program_to_read_and_settle`.
- macOS, once: `a_text_waits_for_the_follow_up_the_person_typed_during_a_turn`, and the SDK's "stalls neither the pty
  nor the other viewer".
- Linux, once each: `a_key_and_a_delivery_never_interleave` (the gate got no turn), `close.spec.ts:128` (the command
  ended before its tab was shown). `a_hook_is_cut_at_its_timeout` failed on the release branch and on `main` before it.
- The macOS e2e step does not fit in its 25 minutes: 543 of 621 tests had passed when it was cut.

The causes are read from the messages, not proven. Wait for a state instead of a time where possible, and split the
macOS e2e in two jobs.
