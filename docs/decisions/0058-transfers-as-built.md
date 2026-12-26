# 0058. Transfers: two kinds of token, one way for file bytes, and drops on terminals

Status: accepted (2026-12-25; Oleg approved the Files design, `docs/design/020-files/`). Completes ADR 0014. The rules
are those of `docs/v1-invariants.md`, section 6.

## Context
ADR 0014 gave the daemon `/d/<token>` and `/u/<token>` and left the details. A socket message holds about 1 MiB, and
an edited file up to 5 MB.

## Decision
- **The routes carry all file bytes**: a view's read, a save, a download, an upload. Tokens are made over the
  signed-in socket for one path and one direction, die with that connection and are in no log.
- **A read token** works once, within 60 s. **An upload's** lives while its pieces come, 60 s apart at most.
- **A folder** downloads as a `.zip`. **An upload** goes to a temporary file beside its target and is put in place at
  the end, over a file only when the person said Replace.
- **In the desktop app** the sessions that refuse every download get one exception: such an address, after a recent
  click, to the system's save dialog, with v1's limits for a daemon elsewhere. On the daemon's own machine: Reveal
  instead.
- **Files dropped on a terminal** become quoted paths without Enter. From elsewhere they are uploaded first, to a
  private temporary folder kept seven days. The daemon types them only while an agent waits for input, in one step;
  otherwise the person gets a button.

## Alternatives
- **Dropped files into the project** (v1 asked for a folder there): git sees them, and the question stands in the way.

## Consequences
Guests have none of it. `ctx.transfers.offer` works.
