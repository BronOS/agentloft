# 0043. The Browser's file server, and folders outside the project

Status: accepted (2026-12-22, Step 3.5; Oleg approved the Browser's design). Amends ADR 0013, which refused every file
outside the project.

## Context
Agents often write a mock-up outside the project (`/tmp/x/`). ADR 0013 refused it, and the person had to have it moved.
A page also loads other files by itself, so what it may load must not include the project's secrets.

## Decision
- **One listener per root** (the project folder, or a folder the person allowed), on a remembered `localhost` port, so
  two roots never share storage. `Host` must be exactly that address, methods GET and HEAD.
- **A key in the address**: random, per root and device; it dies with the device's sign-in or the folder's grant.
  Without it the answer is 404. Never logged.
- **Never served:** anything under `.git`, at any depth; a file whose own name starts with a dot. A hidden folder is
  served only to a page opened inside it, and only that folder: such a page gets a port and a key of its own, so no
  other page of the project shares its origin. The rule reads the resolved path, and lookups go
  through the plugins' fence (ADR 0026), so no link leads around it.
- **Pages load nothing from the internet** (CSP: their own root, `data:`, `blob:`, inline script and style).
- **A folder outside the project is asked for once** and kept until taken back. Only the person can say yes, in the
  desktop app through the system's dialog (ADR 0023). `/`, the home folder, `/tmp` itself, agentloft's data folder and
  hidden folders are refused without asking.

## Alternatives
- **Ask per file** (not chosen): a page's own images and styles would each ask.
- **The files on the daemon's own port** (not chosen): the page would share agentloft's origin, and its sign-in.

## Consequences
A page can still navigate itself to an address holding data it read; the desktop app blocks that without a click, a
browser cannot. A page can also send data out by a peer connection (WebRTC), in both: no engine has a policy against it
(probed on Linux, 2026-12-22; `docs/backlog/webrtc-from-a-file-s-page.md`). So "nothing from the internet" holds for
what a page loads, not against a page written to leak. What it can leak is what it can read: its own root, never
`.env`, `.git` or another root. A link from the root (`/style.css`) does not resolve, because of the key.
