# 0060. The folders allowed outside the project are core's

Status: accepted (2026-12-25; Oleg approved the Files design, `docs/design/020-files/`). Changes ADR 0043.

## Context
The Browser asks once for a folder outside the project, to show its files. Files needs the same question, but it can
also change them, and the person was asked about showing only.

## Decision
The list and its methods move from `browser.*` to `folders.*`, one list per project for both. Each folder is allowed
for showing or also for changing. What was allowed before stays for showing; the first edit there asks in its own
words. Who may say yes, and the folders refused without a question, stay as in ADR 0043.

## Consequences
The Browser's ⋯ menu and Settings show the same list. The system's dialog names which of the two is asked.
