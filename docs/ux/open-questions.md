# Open questions: my recommendations

The brief leaves three questions open. Each one below has my recommendation, the reason for it, and what it would
change. The mock-ups already show these answers.

## 1. Files: a plugin or part of the foundation?

**Recommendation: keep Files a plugin, as foundations.md and ADR 0008 already say. It should ship installed and on in
every project, and the foundation should give it three things so it feels built in.**

Why it should be a plugin:
- Files is what the plugin model was built for. It is a `scope: "project"` view that reads `$project` only, and the
  fence around that folder (symlinks checked, `.git` refused) already exists for the Browser. Moving Files into the
  foundation would put a UI into core, and core has no UI of its own besides the hosts.
- It is the best paper port: if a file tree cannot be built well on `views`, `services` and `files`, the API has a
  hole, and Step 3.3 should find it.
- What Oleg wants from "foundation" is that it is always there and reliable. Shipping it installed and on in every
  project, by agentloft, gives him that. The mock shows it this way: the left panel's Files section says "plugin", and
  its Settings page says it is by agentloft.

What the foundation should provide (none of it changes a decision):
1. **A standard tree in `al.css`** (rows, indent, a modified mark, a selected row), so every tree-shaped plugin looks
   the same.
2. **A `files.reveal(path)` service** that any plugin or overlay can call. The latest-reply overlay links file names,
   and the Browser's "file outside the project" refusal offers "Reveal in Finder", which is the same request.
3. **Watch events for the project folder**, so the plugin does not poll.

If Oleg still wants it in core, that is a change to ADR 0008 and needs a new ADR. I would not do it.

## 2. The latest reply for the terminal button

**Recommendation: the adapter provides the text, through one new adapter method. The button and the overlay stay in
a plugin (Reply notes).**

```
latestReply(sessionId) → { markdown, at, turnId } | null
```

Why the adapter:
- Only the adapter knows where and how its agent keeps the conversation. A transcript reader in the foundation would
  name agents in core, which foundations §4 rules out.
- Reading the terminal screen loses everything above the visible area and turns Markdown into box drawing. The
  overlay is for long replies with several questions, exactly what screen-scraping gets wrong.
- A plugin reading the agent's files itself would need `files` access to `~/.claude` and similar folders, outside the
  project. That is wider than any plugin should get.

How it fits together:
- Reply notes calls `ctx.agents.latestReply(terminal)`. The daemon routes the call to the adapter that claimed that
  terminal, the same way statuses are trusted only from that adapter.
- No adapter, or `null` (a shell, a down adapter): the plugin shows no button on that terminal, and the button is
  missing from ⌘. (terminal actions) too.
- Sending the notes back is one message through the send gate (ADR 0016). It settles once, as delivered, dropped or
  refused. The mock shows the wait while the agent is busy and a "Don't send" that drops it.

**This widens the adapter contract.** Today `onHook` returns only `{ status, sessionId, title }`, and the adapter API
has no read method. That needs an ADR. The cost is small: one optional method, and an adapter without it simply has
no button.

## 3. Project vs global plugin settings

**Recommendation: choose the scope per setting, on the setting's own row. The pick should never be a separate page, a
filter or a gear.**

How it works (Settings › Mail in the mock):
- Settings opens from a window, so it knows the project. There is no project picker. The left menu is the app's pages,
  then a separator, then a page for each installed plugin, as Oleg proposed.
- At the top of each plugin page is **"On in harbor-api"** (a switch) and a line for the other projects. On or off
  for this project is a setting like any other, not a mode of the page.
- Every row shows the value in effect here. A row the plugin marks as able to differ per project has a quiet link,
  **"Set for harbor-api only"**. Once the row is set that way, it has an accent bar, a chip "harbor-api only" and
  **"Use the all-projects value (…)"**.
- A plugin that is the same everywhere (Quick picks, which stands for Jev) says so in its header: "the same in every
  project". It has no project links at all.

Why:
- Both shapes that failed in v1 (a gear per card plus a "This Project" page; a merged list with filters) made him
  find the scope before the setting. On the row, the scope sits next to the value he came to change.
- It fits what the foundation already has. `ctx.settings` is a global value plus a per-project override, and that is
  this UI.

What it needs: a field in the plugin's settings schema that marks each setting as allowed to differ per project
(default: no). It is a small addition to the manifest, not a new decision.

## Smaller choices I made (tell me if any is wrong)

- **Terminal buttons** appear on hover in the corner the plugin chose, with no cap on their number. They hide while you
  type, the terminal keeps padding under its last row so they cover no text, and ⌘. lists them from the keyboard.
- **The quick terminal** belongs to the window and keeps running when hidden (a chip in the bar, a dot on the rail).
  Ctrl+D ends it.
- **Stuck states** are shown in a strip above the terminal, never over its text, each with its way out.
- **With the tab list hidden (⌘B)**, a "20 tabs" button in the bar, ⇧⌘A and ⌃Tab still reach every tab.
