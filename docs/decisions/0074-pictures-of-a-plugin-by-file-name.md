# 0074. Pictures of a plugin, by file name, over the byte tokens

Status: accepted (2026-12-29; Oleg picked B in `docs/ux/screens/plugin-previews.html`, with cards and screenshots both).

## Context
Settings showed a plugin as a small icon out of a closed set, so most plugins looked alike and none showed what it does. A picture is a
file a stranger made, shown in the window that holds the owner's rights. A manifest refuses unknown fields: with a new field,
agentloft 0.5.0 would refuse the plugin.

## Decision
- **Two files at the plugin's root, no manifest field:** `card.png`, drawn, 16:10, shown wherever the plugin is listed, and
  `screenshot.png`, on the plugin's page only.
- **A wrong picture is as if there were none**, with one line in the plugin's log. It never stops an install, an update or a start.
- **What is checked:** the file is opened under the plugin's fence and must be a regular file of that name (no link, not even to a
  file inside); its size is read before its bytes; the bytes must be one whole PNG, each part with its checksum, not animated, with
  nothing after its end; and its pixels within limits. A card has at most 512 KiB and 2560 by 1600, a screenshot 2 MiB and 3840 by
  2400: the pixels bound what a browser unpacks, 4 bytes each. The bytes that go out are the ones just checked, read again.
- **`plugin.list` and `plugin.bundled` say which pictures there are**, with their size and a revision (of the content). So the page
  keeps their place from the start, and asks for a changed one only.
- **The bytes go over `/d/<token>` (ADR 0058):** `plugin.picture` (`plugin.read`, so the owner's alone) answers a token for one request,
  bound to its connection, and an `<img>` of the page's own origin spends it. That route has the headers already: `nosniff`, a
  sandboxing CSP, same-origin only, never stored. A plugin waiting for approval has its card this way too.
- **Without a card the client makes one** from the plugin's icon, or its agent's letter, on one of eight calm colours chosen by the id.
- The bundled plugins' cards are drawn as SVG in `scripts/plugin-cards/` and rendered by `scripts/render-plugin-cards`; their
  screenshots are taken from the running app by `client/e2e/screenshots/`. Neither ships.

## Alternatives
- **A manifest field** (not chosen): 0.5.0 would refuse the plugin, for something that is only decoration.
- **A route of its own for pictures**, open or with a cookie (not chosen): one more door for a stranger's files, with its own rules
  about who may come. The address of a picture would also be kept in caches past an update.
- **The bytes in the protocol's answer** (not chosen): megabytes on the socket the terminals use, and a page can show them only from
  `blob:` or `data:`, which its CSP does not allow and would have to.
- **SVG, JPEG or WebP** (not chosen): SVG is a document, not a picture. One format is one check.
- **Pictures in Discover from the index** (left out): the index is one JSON file; they would have to be fetched, checked and kept apart
  from it (`docs/backlog/pictures-in-the-plugin-index.md`).

## Consequences
A picture is asked for again at each load of the page, over loopback or the person's own network. The six cards and three screenshots
make a release about 2.2 MB larger. In Discover a plugin that is not installed shows a made card, also when it has one.
