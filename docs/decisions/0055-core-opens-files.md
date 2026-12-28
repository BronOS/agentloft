# 0055. Core opens files, and the latest association wins

Status: accepted (2026-12-25; Oleg approved the Files design, `docs/design/020-files/`). Adds to ADR 0025 (the
manifest) and ADR 0030 (the approval).

## Context
Plugins for PDF, Markdown, languages and Git all start from an open file. In cc-cockpit the "open with" rules lived in
the Files plugin, so only a click in its tree followed them.

## Decision
- **`files.open` is core's**, for the tree, a path in a terminal, `aloft file open` and plugins alike. A file is a
  kind of pane beside terminal, view, page and room; its content changes in place, with a generation number that a
  late read or save of the file before must match. Core draws the bar over it.
- **An opener** is a plugin's view (`contributes.openers`, the view host `file`), a command of the person's as argv
  with `{file}` a word of its own (an ordinary terminal), or the system's app, run by the desktop app on the daemon's
  machine.
- **One ordered list of rules**, the latest usable one for the most specific type wins. An install puts its types on
  top, the person's choice after it goes above, an update never takes a type. A rule whose plugin is off or gone does
  not count, so the one below is back by itself. The approval names what is taken over, and it can be unticked.
- **A plugin gains nothing by opening**: its call never lands in its own view unless its file right covers the path,
  and starts no command unless it may open terminals. An agent never starts the system's app.

## Alternatives
- **Rules in the Files plugin** (v1): only its own clicks follow them.
- **A choice between plugins asked at install** (not chosen): the latest wins is what the owner asked for, and it is
  undone in one place.
- **A file as a plugin's view with parameters** (not chosen): each opener would build its own bar and conflict, and
  the preview tab would swap panes in the layout.

## Consequences
The layout, its guests' projection and its repair learn a new kind of pane. A guest sees that a file is open, no name.

Amended 2026-12-27 (the owner's decision): a file opened in a terminal program is never shown to guests, whatever their
scope; its terminal is left out for them as a panel's is.
