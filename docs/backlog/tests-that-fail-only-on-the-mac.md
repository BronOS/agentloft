---
worth: yes
where: daemon/tests/qa_plugins.rs:544, daemon/src/conns.rs:320
added: 2026-12-25
---
# three tests fail on the Mac, or inside agentloft, for reasons of their own

Found running every suite on macOS for the first time since Step 3.6.

- `daemon/tests/qa_plugins.rs` `aloft_plugin_link_asks_and_yes_answers` and `aloft_reads_stdin_only_when_asked`: run
  from an agentloft tab they take that tab's `AGENTLOFT_TOKEN`. The tests should clear it for the `aloft` they start.
- `conns.rs` `a_head_that_never_comes_ends_the_connection`: failed in 2 of 4 whole runs, passes alone. Its time is
  paused but its socket is real, so the clock may pass the test's own limit before the kernel says the socket closed.
