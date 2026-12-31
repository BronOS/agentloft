# agentloft UX (Step 3 mock-ups)

Clickable mock-ups of every screen Step 3 builds, and the design system they share with plugins. Plain HTML, CSS and
JS: no build step, no network, no fonts. All projects, people, mail and text in them are made up.

## How to view
The pages load `../system` and `../shared`, so serve this folder with any static server instead of opening files
directly:

```
cd docs/ux && python3 -m http.server 8765
```

Then open http://localhost:8765/. Every page has a strip at the top (not part of the app) to switch the theme
(Hearth, Ink and sage) and the scheme (system, light, dark), with links to the other screens.

## What is here
- `index.html`: start here. It links every screen and Oleg's flows, one click each.
- `system/`: the design system. `themes.js` holds the themes as data, `al.css` is the component stylesheet, and
  `plugin-view.js` passes the colours into a plugin iframe. `index.html` shows every component once.
- `screens/`: `main.html` (the window: a split or a tab group as one tab with a ▾ list, the panels, the
  overlay stack), `settings.html` (settings and plugins), `access.html` (machines, devices, sign-in, guests),
  `browser.html` and `desktop.html` (the desktop app's first run and the system's confirmation), `annotate.html` (notes
  on a page and core's Send to: the split button and its picker, for the Latest reply and a made-up mail page),
  `room.html` (agents messaging each other), `side-strip.html` (the panels with their icon strips, ADR 0053;
  it replaces `panel-tabs.html`, where B was picked), `panels-room.html` (the same panels making room for the agent, over
  it or pinned beside it, and on a phone, ADR 0054; built so), `tabs-centre.html` (the place of the tabs: B, the head of the
  centre's card, with the side panels starting right under the title row, ADR 0066; it replaces the second row of the bar in
  `titlebar.html` and `main.html`, and every other screen here that draws the tabs above the panels), `panel-badge.html` (the number on a panel's icon: B, filled with the accent's colour), `reach.html` (reaching agentloft from other computers:
  daemons, network settings, clients, links; it replaces `access.html`'s pairing by code),
  `files.html` (the tree, the default editor and what opens which file; approved 2026-12-25, `docs/design/020-files/`),
  `file-notes.html` (notes on a file open in an overlay, a comment on the whole file, and Send; approved 2026-12-28),
  `markdown.html` (the Markdown plugin, `docs/design/023-markdown/`; approved 2026-12-30),
  `markdown-properties.html` (the properties at the top of a Markdown document as rows of a name and a value, with the file's text
  beside it as each act changes it; not approved yet),
  `agents-install.html` (a computer with no coding agent yet: the question in the empty project, the maker's own command before it
  runs, the install in a tab, the hint beside the agent's sign-in, and Install in the + menu, the start dialog and Settings;
  approved 2026-12-31, `docs/design/024-agents-install/`),
  `inbox.html` (Step 4: Inbox with its feed plugins and Secretary, and their settings pages; approved 2026-12-28),
  `jira-issue.html`, `gmail-mail.html`, `chat-talk.html` (how those plugins draw an opened item) and `mail-issue.html` (a mail from
  Jira opens as its issue, with a switch to the mail; all four approved 2026-12-30),
  `plugin-previews.html` (a plugin's card and screenshot in Settings › Plugins, ADR 0074; B, cards and screenshots both, approved
  2026-12-29; it replaces the small icon in `settings.html`'s lists and at the head of a plugin's page).
- `shared/`: made-up data (`data.js`), the small page kit the screens use (`kit.js`) and the review strip. Step 3.3
  adds `manifests.js` (the mock plugins' manifests and the permission words generated from them) and `view.html` (a
  mock plugin page, one variant per `?v=`, loaded in every view frame).
- Step 3.3's plugin screens are in `main.html` (views, frames, overlays, the palette, the bar slot) and `settings.html`
  (adding, approving, updating, the plugin page); `index.html` links each one. Their pages have their own strip of
  links.
- `open-questions.md`: the three questions, now answered (D-3 to D-5). `directions.md` and `directions/`: the Step 5
  directions, kept as the record of why C was chosen.
- `brief.md`, `findings.md`, `findings-detail.md`: the run's brief and the v1 findings it designed against. The ADR
  for D-4 is `docs/decisions/0018-adapter-latest-reply.md`.

## What Step 3 must follow
- **One stylesheet, themes as data.** The daemon serves `al.css` and the theme values. A theme is colour only and
  comes as a light and dark pair, including the terminal colours. Plugin views get resolved values, never
  `light-dark()`, because WebKit does not pass the scheme into iframes. Sizes, spacing, type and radii are fixed.
- **Components come from `al.css`**, used the way `system/index.html` shows them: a switch for every on/off, always on
  the right; one primary button per view; tabs marked by an underline; native `<dialog>` and popover menus.
- **Status is a shape, not only a colour:** ● waiting, a turning ring for busy, ▲ needs you, ■ exited, a dashed ring
  for starting, an empty ring for unknown.
- **Nothing is silently off.** Every off, held, blocked or refused state shows a notice where it happens: what, why,
  and a button that fixes it. Notices sit beside the terminal's text, never over it.
- **Keyboard first, but no chord is required.** Every key has a button. Nothing binds bare Space or hold-Space
  (dictation). The quick terminal is Ctrl+` and the bottom panel ⌘J (D-2). Split right is ⇧⌘D, never ⌘D.
- **Settings:** a page per installed plugin after the app's pages. The project-or-all-projects choice is made on each
  setting's own row (D-5), never through a gear per card, a "This Project" page or a filter.
- **Plugins:** Installed and Discover are separate places. Install shows the permissions in plain words, turns the
  plugin on in the current project, and gives a next step and an "it works" check.
- **Plugin views** sit in a frame core draws: its header names the plugin first, then the plugin's title, badge and
  meta, then the plugin's buttons in their own group, core's ✕ last. Loading, restarting, stopped and "left its page"
  are core's, in the frame; the page stays in place while the backend is down. Approval words are generated from the
  manifest, never written per plugin.
- **Terminal buttons** from plugins show on hover in its top-right corner (2026-12-26: at the bottom they covered an
  agent's messages), icons alone, with no cap, and ⌘. lists them from the keyboard. The latest reply comes from the adapter (D-4).
- **Contrast:** text at least 4.5:1 on every surface and marks at least 3:1, in both themes and both schemes. A new
  theme is checked the same way.
