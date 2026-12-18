# Writing a plugin: the SDK

A plugin has a backend (a module Deno runs, one process for each app or project it runs in) and, optionally, pages
(views the person's windows show in a frame). The SDK is two modules and their types:

- `agentloft:plugin`: the backend's module. `definePlugin`, `AgentloftError` and the types of `ctx`.
- `/sdk/1/view.js`: the page module. `view` and `AgentloftError`.

API 1.x only grows: within a major nothing is removed, renamed, narrowed or made required (a test enforces it, against
the `api.json` each release keeps). Your plugin's manifest names the lowest SDK it needs.

## Set up types

The host provides `agentloft:plugin` and the daemon serves `/sdk/1/view.js`; nothing is installed from a registry. To
type-check, point both specifiers at the files of a release (`sdk/releases/<version>/plugin.d.ts` and `view.d.ts`,
also served next to `view.js`):

```jsonc
// tsconfig.json
{
  "compilerOptions": {
    "target": "es2024",
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "lib": ["es2024", "esnext.disposable", "dom"],
    "paths": {
      "agentloft:plugin": ["./types/plugin.d.ts"],
      "/sdk/1/view.js": ["./types/view.d.ts"]
    }
  }
}
```

`esnext.disposable` (or `esnext`) is needed: every registration is `Disposable`, so `using` works. With Deno, put the
same mapping under `imports` in `deno.json`.

**Bundling:** keep both specifiers external (esbuild: `--external:agentloft:plugin --external:/sdk/1/view.js`). A
bundled copy of the backend module breaks `instanceof` and `AgentloftError.is` across the boundary, and a bundled copy
of `view.js` misses the fixes a newer daemon serves.

## The backend

```ts
import { definePlugin, AgentloftError } from 'agentloft:plugin'

export default definePlugin({
  async activate(ctx) {
    ctx.actions.on('count', async (target, from) => {
      const store = ctx.storage.project()
      const entry = await store.get('count')
      const n = typeof entry?.value === 'number' ? entry.value : 0
      await store.set('count', n + 1, { ifRevision: entry?.revision ?? null })
      await ctx.notify(`Counted ${n + 1}`)
    })
  },
  async deactivate(reason, signal) {
    // 5 s, then the plugin's processes are ended. Registrations end by themselves.
  },
})
```

The conventions of `ctx`:

- **Namespaces are plural nouns** (`ctx.views`, `ctx.files`), except `lifecycle`, `net` and `notify`.
- **Every call is async** and takes `{ signal?, timeoutMs? }` last. The deadline is 10 s by default and at most 60 s
  (`oauth.authorize`: 5 min); more is refused with `badParams`.
- **Errors** are `AgentloftError` with a `code`: `refused`, `badParams`, `limited`, `failed`, `timeout`,
  `cancelled`, `unavailable`; `reason` says more, `retryMs` when waiting helps. A code this SDK does not know
  arrives as `failed` with the code as its `reason`. Test with `AgentloftError.is(e)`.
- **Caps refuse, never cut.** A message over 1 MiB, a file over `maxBytes`, a fifth command at once: the call rejects
  with `limited`, nothing is truncated (the one exception is `processes.exec`'s `maxOutputBytes`, which says
  `truncated`).
- **A write grant is trust to put code there.** A plugin that may write a folder (a project, a setting folder) can
  already change what runs from it, such as its build scripts; the daemon's fence does not look for programs planted
  there.
- **`watch` is state, `on` is happenings.** A watch calls back with the current state first (a store's entries, a
  folder's listing, the list of projects), then each change. `on` hears events from the moment it is registered.
- **Creating calls return handles** whose promises (`closed`, `ended`, `status`) settle once and never reject. A
  refusal rejects the call itself; there is no handle to clean up.
- **Everything you register ends at stop**: handlers, watches, holds and handles. Dispose a registration earlier to end
  it sooner.
- **Ids are opaque**: compare, store and pass them back; never parse or build one. Timestamps are ISO 8601.

**Who asked.** Every handler gets a `From` (the person, a guest, an agent's `aloft`, another plugin), set by the
daemon. While a handler runs, every `ctx` call it makes, across `await`, timers and promise chains, carries its
cause, so the daemon can treat a click-driven `links.open` as the person's. **The cause ends when the handler
answers**: work it leaves behind (a timer, a promise, a listener that fires later) acts as the plugin itself, with
the plugin's own grants, and `ctx.origin()` there is `null`. **A guest's call ends outright**: work left behind by a
call a guest caused (theirs, or another plugin's made for them) has its `ctx` calls rejected with `cancelled` (reason
`callEnded`), so a guest's act never reaches the plugin's own grants, and `ctx.timers.every` in a guest's call is refused
(`refused`, reason `guestCause`): a guest's act cannot keep a timer. Do what was asked before you return. Once a
call is aborted (its caller cancelled, or its deadline passed), the handler's further `ctx` calls reject with
`cancelled`. `ctx.origin()` returns the handler's `From`, or `null` for the plugin's own work. A service call another plugin makes for a guest arrives with that plugin as the
principal and `from.guest` set to the guest's access: your calls for it are narrowed as for that guest. **This is cooperative**: it helps a well-meaning plugin act as the person asked; it
is no fence against a hostile one, and the daemon never trusts it for access.

**Open enums.** Types marked `@open` (`Principal`, `StopReason`, `ActionTarget`, `CloseHow`, …) may gain members in a
minor version. Always handle the unknown case:

```ts
switch (from.principal.kind) {
  case 'owner': …; break
  case 'guest': …; break
  default: // a kind this plugin does not know: treat it as the least trusted
}
```

**No rule rests on the SDK.** The SDK checks what it can early (a `$` key, a cap, a bad option) for a clear error,
but the daemon checks every call again: a host that skips the SDK and writes its own frames gets the same refusals.

## Pages

```ts
import { view } from '/sdk/1/view.js'

await view.ready
view.onMessage((m) => render(m))
const state = await view.request({ q: 'state' })
```

- **Load the module from `/sdk/1/view.js`**, the daemon's newest 1.x.
- **Scripts are files.** A view's CSP runs scripts only from files in the plugin's package and the SDK's path. An
  inline `<script>`, an `onclick="…"` attribute, a `javascript:` URL, `eval` and a CDN are all blocked. Put the code in
  a file beside the page and load it with `<script type="module" src="./page.js"></script>`. Inline styles are
  allowed.
- **No storage in the page.** The page runs sandboxed, with no origin of its own: reading `localStorage`,
  `sessionStorage`, `indexedDB` or `document.cookie` throws. Keep state in the backend (`ctx.storage`) and ask for it
  with `view.request`. The page fetches only its own blobs, never another site.
- **Messages**: `post` and `request` go to the backend's `ctx.views.onMessage`, each with a deadline (10 s by default,
  60 s at most). What the handler returns answers the `request`; a `post` resolves once the message is delivered and
  rejects with the daemon's refusal (the page gone, the backend down, a limit). At most 1 MiB; a top-level key starting with `$` is core's and refused. Before the
  window connects the page, up to 256 messages or 4 MiB wait; past that a post is refused. Messages from the backend
  that arrive before your first `onMessage` are kept for it.
- **Backend down**: while it restarts, `view.backend` is `down` and posts reject with `unavailable`; `onReconnect`
  fires when it is back. The page is not reloaded: its state is its own.
- **Guests**: `view.params` is `undefined` in a guest's window, always. Have the backend tell the page what it needs,
  checking `instance.from` in `onMessage`. **A guest's page shows whatever the backend sends it**: before sending a
  page anything private (a folder path, a setting, a terminal's text), check that instance's `from` (in `onMessage`,
  or the list `ctx.views.watch` gives) and send a guest only what it may see. The page's own `view.from.access` tells
  it what to show or ask for, but by then the data has arrived: the check that keeps it private is the backend's.
- **A settings page fits its content**: in Settings the card takes the page's height (from 48 to 800 px; past that the
  page scrolls inside), measured from the body's content, so `html, body { height: 100% }` is fine. Do not size the
  content by the frame (`vh` units, an element fixed to the bottom): the card would grow to its largest.
- **Theme without a flash**: the URL's fragment carries the theme and scheme, applied before the first paint; the
  `--al-*` CSS variables follow `onTheme`. Link `/sdk/1/al.css` for the app's own look.
- **Keys**: the page gets the keys it declared in the manifest (`onKey`); the app's own shortcuts are forwarded to the
  window, so they work with focus in the frame. **Escape** goes to the page first: return `true` from `onEscape` when
  the page used it (closed its own popup), else the window closes the overlay.
- **Links and copying**: `openUrl` (http and https only) and `copy` need the person's click in the page. Copy only
  through `view.copy`: `document.execCommand('copy')` in a page is not supported and may be blocked later. A link in a
  nested frame opens the same way if that document loads `/sdk/1/frame-links.js`: only the page's own frames, and
  only on the person's click there.
- **Bytes**: `view.blobs.put` uploads up to 64 MiB for the backend's `ctx.blobs.get`; `view.blobUrl(ref)` is a URL an
  `<img>` can show.
- `view.sendToAgent` exists and answers `unavailable`: agents come in a later version.

## Versions

Releases live in `sdk/releases/<version>/` (`view.js`, `frame-links.js`, `al.css`, `plugin.d.ts`, `view.d.ts`,
`api.json`, `manifest.schema.json`, `since.json`, `index.json` with a sha256 a file). A released file never changes and a released version never
disappears; `/sdk/1/` serves the newest release of major 1. Until 1.0.0 is cut, that is the dev release `1.0.0-dev`,
which may still change.
