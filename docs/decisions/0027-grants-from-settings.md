# 0027. A folder, program or host chosen in a plugin's settings becomes a grant when the owner saves it

Status: accepted (2026-12-17, Step 3.3 design). Changes foundations §5's "approved at install".

## Context
Foundations had every capability approved at install. The paper ports found reach that cannot be known then: Team
writes an export into a folder the person picks; the editor runs the language servers the person configures; a mail
plugin connects to the IMAP and SMTP servers the person types. Declaring "any folder" or "any program" at install
would make the approval meaningless, and letting the setting widen the plugin's reach by itself would let anything
that can change a setting widen it: a prompt-injected agent passing `--export ~/.ssh`.

## Decision
- A manifest may name a setting as a capability: `files: $setting:<key>` for a `folder` field (read or write),
  `run: $setting:<key>` for a `program` field or the first element of an `argv` field (list items included),
  `net: $setting:<key>` for a `host` field.
- The value becomes a grant **only when an owner saves it**, in core's own dialog, which names the folder, program or
  host in plain words. It is an audited widening. A changed value drops the old grant and asks again. From a desktop
  window the save also needs the system's own dialog, after core's, worded by the app's main process from its own
  read of the daemon, never from the page (as ADR 0023 does for pairing and invites).
- An agent or a guest setting it grants nothing.
- A saved grant restarts the plugin's running backends, whichever kind it is, so the new grant reaches Deno's flags
  and the runtime at once; the restart follows the save. A host joins the allow list, which Deno fixes at start;
  loopback and private addresses stay denied whatever is typed. A folder is reached through `ctx.files` like the
  project's (ADR 0026). A program is checked when it is started: until an owner has saved one, the entry lists nothing
  and a start is refused.
- The install approval says so: "may reach folders, and run programs, that you choose in its settings".

## Alternatives
- **Everything at install** (foundations' rule; not chosen): the folder is the person's own and unknown to the
  author.
- **A setting widens by itself** (not chosen): whoever can write a setting can widen a fence.
- **A pending value approved in a separate step** (not chosen): two states for one setting; saving in core's dialog
  is the approval.

## Consequences
The stored approval of a plugin is its install grants plus the grants its settings hold; both feed the one function
that decides what it may reach. The settings screen has a dialog that widens, with the rules of the install approval.
Foundations §5, §2.
