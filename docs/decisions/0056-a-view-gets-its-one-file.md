# 0056. A view gets its one file from core, and the window saves it

Status: accepted (2026-12-25; Oleg approved the Files design, `docs/design/020-files/`). Adds to ADR 0028.

## Context
Every view of a file needs its bytes, and every editor needs saving that never loses an agent's change (v1 invariant
259). A plugin's page is thrown away when the connection is lost or many are hidden, and a page that may write could
write what nobody typed.

## Decision
- **`view.file`** gives a page the one file it was opened for, with no permission in the manifest beyond its opener's
  `write`. The window loads it and hands it over the page's port.
- **The window holds what was typed**, with the revision it was read at, gets it from the page 100 ms after an edit,
  saves after 1 s, on leaving and on Cmd+S, and gives it back to a page that is loaded again. What is unsaved is also
  a draft in IndexedDB. The desktop app gives a window up to 2 s to save before it closes.
- **The daemon writes only over the revision named**, through a temporary file and a rename, keeping mode, line ends
  and byte order mark. Both changed: core shows the two versions, and nothing is saved until the person chooses.
- **Files that can run something** (the plugins' deny list) are read-only in views that are not bundled.

## Alternatives
- **Each plugin reads and saves by `ctx.files`** (v1's editor): needs a right to the whole project, and each author
  writes the conflict again.
- **Merging edits in different places by itself** (v1): left for later; it changes text without asking.

## Consequences
A PDF viewer needs no file right at all. A page still can leak the one file it shows (ADR 0028's known limit).
