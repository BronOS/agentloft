# 0057. CodeMirror 6 is the SDK's editor, and plugins may use all of it

Status: accepted (2026-12-25; Oleg approved the Files design, `docs/design/020-files/`). Adds to ADRs 0025 and 0029.

## Context
The owner wants Markdown seen and edited as in Obsidian, by a plugin. That needs an editor whose lines can be drawn
differently, and one that every plugin does not ship again.

## Decision
`/sdk/<version>/editor.js` holds `createEditor(element, { file, extensions })` with our colours, keys and search, and
gives out CodeMirror 6's own modules. Languages are files loaded when needed. The SDK's major 1 stays on CodeMirror 6.
Our additions-only test covers `createEditor`; CodeMirror's modules rest on CodeMirror's own promise for its major.

## Alternatives
- **A wrapper of our own that hides it** (not chosen): every plugin that needs more would wait for us.
- **Monaco** (not chosen): several times larger, weak on phones, and its lines cannot become widgets as easily.

## Consequences
A CodeMirror 7 means an SDK major. A plugin must take the modules from the SDK, never its own copy: two do not mix.
The plugin API stays unfrozen until the Markdown plugin has been written on this.
