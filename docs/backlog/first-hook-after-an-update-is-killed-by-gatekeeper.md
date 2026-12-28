---
worth: yes
where: aloft/src/package.rs
added: 2026-12-28
---
# after each update on a Mac, macOS kills the first run of `aloft`, so a resumed agent shows a failed hook

Seen on the owner's Mac after 0.2.0 (2026-12-26 00:28 UTC) and 0.3.0 (2026-12-28 05:38): Claude Code says
"SessionStart:resume hook failed … ended without an exit code". Homebrew marks the app as downloaded, and the copies in
`<data>/versions/<version>/` keep the mark. The kernel's log at that second: "Security policy would not allow process …
/aloft", twice, as two agents resumed at once; the daemon was stopped the same way 16 s earlier and launchd started it
again. Then macOS sets the mark to approved (`0181` becomes `01c1`) and every later run passes.

The cost: a red line in each resumed agent, and its first hook is lost. An idea: `aloft service install` runs the new
`aloft` once itself, before the daemon that resumes the agents starts. Not checked: whether that first run is stopped
without a dialog. Taking the mark off instead goes around Gatekeeper, and would be the owner's decision.
