# 0025. Plugin API 1.0: what it holds, and the freeze as code

Status: accepted (2026-12-17, Step 3.3 design). Adds to foundations
§3 and §5. Added to by ADR 0032 (a page never takes the keyboard by itself), ADR
0033 (the agent adapter API and `ctx.agents`) and ADR 0073 (`terminals.read` also tells a page which tab its window shows).

## Context
Foundations listed the plugin API in a few lines. Before the design, the four largest v1 plugins (Team, Inbox with
Gmail, the editor with its language servers, the Reviewer) were written out against it on paper. They found needs the
list did not cover: bytes too large for a message, links and the clipboard from a sandboxed page, a way to stay
running without a view, a stop hook, files of a folder the person names, and more. Step 4's plugins are written
against this API, so a change after them is expensive.

## Decision
The public API is three things: the manifest (`plugin.json`, `api: 2`), the backend's `ctx`, and the page module
(`view.js`). It is versioned as the SDK, `MAJOR.MINOR`, and frozen at 1.0.

Beyond foundations' first list, 1.0 holds:
- **Lifecycle:** `definePlugin({ activate, deactivate(reason, signal), check, setup })`, an explicit hold with a reason,
  kept timers (`timers.every`, 60 s or more), the plugin's log.
- **Data:** storage in two stores, `app` and per project, with revisions and caps (1 MiB a value, 1,000 keys a store, 64
  MiB a plugin); secrets per app or per project, kept apart from the plugin's secret settings and from the daemon's
  sign-in grants, which no plugin call reads; settings from a closed list of field types (`string`, `integer`,
  `number`, `boolean`, `choice`, `secret`, `folder`, `program`, `host`, `argv`, `list`), each marked per project or not.
- **Reach:** `files` (read, write by revision, list, stat, watch, remove, rename, and one read outside the grants) and
  `net.fetchPublic`, both done by the daemon (ADR 0026); `blobs` for bytes above 1 MiB to a page or to another plugin (a
  `BlobRef` in a service call, result or event lets its receiver read that blob, and no other plugin), while a host and
  the daemon pass larger bytes as a stream on the link; `links.open`; `oauth` run by the daemon, which keeps the refresh
  token: the provider is passed per call, its authorization host must be in the manifest's `capabilities.oauth` and both
  hosts in `net`, and the provider's page opens in the person's browser, never in a plugin frame (core has no sign-in
  dialog in 3.3).
- **UI:** a view handle (close, raise, reveal, title, badge, frame buttons, the outcome of its close); view instances
  with `From`; the `settings` host; the `viewFrame` action place; actions on another plugin's typed overlay
  (`overlayType`, `overlayTypes`); a plugin opens as typed overlays only its own views, the type being core's `file`,
  its own, or one of a service it provides, uses or collects (another plugin's view is reached through a service); a
  plugin keeps at most 16 tabs, zones or slots open per project and place and opens at most 30 a minute, and 10
  overlays a minute; action state per target; setup steps (a step's button runs the plugin's `setup(step, from)`) and
  an "it works" check; `terminals.reveal`. The `terminals.read` right is names, list, watch and reveal, never a
  terminal's content, and its approval words say so.
- **In a page:** `setDirty`, `onKey`, `onEscape`, `openUrl`, `copy`, `blobUrl`, `request`, the theme, reconnect
  without a reload. What a page may not do with the keyboard is ADR 0032.
- **Conventions:** plural namespaces; `watch` is state (a snapshot, then changes) and `on` is happenings; ids are
  opaque; every call has a deadline (10 s by default, 60 s at most; a sign-in up to 5 min) and takes an abort signal; a
  call that creates something returns a handle; caps refuse, never cut. Errors carry one of seven codes, closed per
  major: `refused`, `badParams`, `limited`, `failed`, `timeout`, `cancelled`, `unavailable`.

In the API but not built in Step 3.3: `transfers.offer` answers `unavailable` (ADR 0014's routes are not
built); `sendToAgent` and `onSendText` are frozen, the popover and the gate come with agents in Step 3.4;
`agents` and `rooms` are reserved names. Slots inside another plugin's view are a reserved manifest field. Local
ports are not in 1.0.

Two behaviours decided with it: in a **view** overlay the page gets Esc first and, unhandled, Esc closes the overlay (a
terminal overlay keeps Esc for its program); the command palette is core's and is built in Step 3.3: it opens with ⇧⌘P
or Ctrl+Shift+P (⌥⇧⌘P in a browser), and the tab switcher shows a plugin's tab-switch action as a button that names the
plugin.

**The freeze is code.** The public types of `ctx` and of the page module are extracted into a committed file
(`sdk/plugin-api/api.json`) compared byte for byte, and a second test fails any change that is not an addition unless
the major changed. Additive, so a minor: a new namespace, call, optional option, result field, event, manifest
field, capability, place, host, field type, `reason` value or value of an open enum; a cap raised. Breaking, so a
major: a removal or rename, a new required option, a changed default or meaning, a narrowed type, a new error code, a
cap lowered. A manifest field newer than a plugin's
declared `sdk` is refused when it is linked or installed. **The wire between a host and the daemon is not frozen**:
both ship with the daemon.

## Alternatives
- **Freeze after Step 4's plugins** (not chosen): they would be written against a moving API, and the paper ports
  already played their part.
- **JSON Schema for settings** (not chosen): "no regex", "no `$ref`" and "a secret has no default" then hold only by a
  validator; a closed list of field types makes them true by construction.
- **Chunked messages for large bytes** (not chosen): every byte would cross the WebSocket beside the terminals, and
  services would still need another way.
- **Building transfers now** (not chosen): a new route class and a save gate that no goal of this step needs.

## Consequences
A plugin written for 1.0 runs on every later 1.x. Adding to the API is cheap and visible in one diff; taking away
needs a major, which the daemon then serves beside the previous one (ADR 0029). Three names in the API answer
`unavailable` until their step builds them. Foundations §3, §5.
