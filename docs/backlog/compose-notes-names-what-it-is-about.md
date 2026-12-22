# composeNotes says "reply" whatever the notes are about

`composeNotes` (`sdk/src/plugin/notes.ts`) labels a note with no quote "(whole reply)", and its mixed header line says
"the others are about the whole reply". That fits Annotate, the bundled plugin that notes an agent's reply. A plugin
that notes something else (a mail, an issue, a file, a page) would want its own word there: "(whole mail)", "about the
whole issue".

Later option: an optional input (for example `whole: 'mail'`) that names the thing, defaulting to "reply". It is an
addition to the plugin API, so it fits any 1.x minor release.

Found: 2026-12-21, by dev-omar while building D64 of run 014 (the notes format after Oleg's Annotate try-out).
