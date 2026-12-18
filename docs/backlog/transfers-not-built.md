---
worth: yes
where: docs/decisions/0014-transfers-in-the-daemon.md
added: 2026-12-17
---
# transfers are designed and not built; `ctx.transfers.offer` answers `unavailable`

ADR 0014 gives the daemon the downloads and uploads to the person's device: the routes `/d/<token>` and `/u/<token>`,
the tokens, the temp-then-link writer, the name checks, the paste of uploaded paths into a terminal, and the save
gate for remote windows. None of it is built after Step 3.2.

`ctx.transfers.offer(path)` is in plugin API 1.0, with its capability `transfers.offer`, and answers `unavailable`
in Step 3.3 (D25). Building it adds a route class beside the view ticket's (ADR 0028), a download in the client and
the desktop's Reveal in Finder. Foundations §6 leaves the token, writer and gate rules to the Step 3.1 and 3.6
designs, from the rows of `docs/v1-invariants.md` section 6. 3.1 did not take them; which step builds them is not
decided.
