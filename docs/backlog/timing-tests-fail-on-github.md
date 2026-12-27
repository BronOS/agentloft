---
worth: yes
where: .github/workflows/ci.yml
added: 2026-12-25
---
# tests that measure time fail on GitHub's machines, so no `ci` run is green

Seen in the runs 51788206850, 51789094514 (0.2.0) and 52153708901 (files). What the later one showed was found and
changed on 2026-12-27; the next run has to prove it. Left, each seen before and not looked into:

- macOS, in both runs for 0.2.0: `a_child_finds_the_daemons_socket`, `a_commands_output_up_to_its_cap_comes_back` (no
  frame within 10 s).
- macOS, once: the SDK's "stalls neither the pty nor the other viewer".
- Linux, once each: `a_key_and_a_delivery_never_interleave` (the gate got no turn), `close.spec.ts:128` (the command
  ended before its tab was shown).
- macOS, once: `files-api.spec.ts:245`, a click that waited 60 s for a button to be "stable". Its trace shows Chromium
  drawing no frame of the page for those 58 s, after clicks and typing in the same frame had worked: the browser's or
  the machine's, so nothing was changed.
- The e2e step has 60 minutes now (it was cut at 25, with 528 of 919 tests done on macOS and 608 on Linux). If macOS
  does not fit in them either, split it in two jobs.

Wait for a state instead of a time where possible.
