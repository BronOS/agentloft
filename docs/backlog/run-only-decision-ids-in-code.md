---
worth: yes
where: client lint, cargo clippy has no hook for it; a script beside the lint
added: 2026-12-18
---
# nothing stops run-only decision numbers from landing in code

During Step 3.3 a team's working decision numbers ("(D59)", "D98") went into 47 comments and test names; a reader
outside the run cannot look them up, and they were removed by hand at the end. The decision records in
`docs/decisions/` are the only numbers a comment should cite ("ADR 0024").

To do: a check in `pnpm -C client lint` (or a script the lint runs) that fails on
`git grep -n -E '\(D[0-9]{2,3}\)|\bD[0-9]{2,3}\b' -- ':!docs' ':!daemon/migrations'`, with an allow list for false
hits.
