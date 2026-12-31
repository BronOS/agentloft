# Writing a plugin: the SDK

A plugin has a backend (a module Deno runs, one process for each app or project it runs in) and, optionally, pages
(views the person's windows show in a frame). The SDK is two modules and their types:

- `agentloft:plugin`: the backend's module. `definePlugin`, `AgentloftError` and the types of `ctx`.
- `/sdk/1/view.js`: the page module. `view` and `AgentloftError`.

Beside them, for a page that shows text, is `/sdk/1/editor.js`: `createEditor` and CodeMirror 6 (see The editor).

API 1.x only grows: within a major nothing is removed, renamed, narrowed or made required (a test enforces it, against
the `api.json` each release keeps). Your plugin's manifest names the lowest SDK it needs.

## Set up types

The host provides `agentloft:plugin` and the daemon serves `/sdk/1/view.js`; nothing is installed from a registry. To
type-check, point both specifiers at the files of a release (`sdk/releases/<version>/plugin.d.ts` and `view.d.ts`,
also served next to `view.js`; for the editor `editor.d.ts`, with the folder `editor/types/` beside it):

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
      "/sdk/1/view.js": ["./types/view.d.ts"],
      "/sdk/1/editor.js": ["./types/editor.d.ts"]
    }
  }
}
```

`esnext.disposable` (or `esnext`) is needed: every registration is `Disposable`, so `using` works. With Deno, put the
same mapping under `imports` in `deno.json`.

**Bundling:** keep these specifiers external (esbuild: `--external:agentloft:plugin --external:/sdk/1/*`). A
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
daemon. While a handler runs, every `ctx` call it makes, across `await`, timers and promise chains, carries its cause,
so the daemon can treat a click-driven `links.open` as the person's. **The cause ends when the handler answers**: work
it leaves behind (a timer, a promise, a listener that fires later) acts as the plugin itself, with the plugin's own
grants, and `ctx.origin()` there is `null`. **A guest's call ends outright**: work left behind by a call a guest caused
(theirs, or another plugin's made for them) has its `ctx` calls rejected with `cancelled` (reason `callEnded`), so a
guest's act never reaches the plugin's own grants, and `ctx.timers.every` in a guest's call is refused (`refused`,
reason `guestCause`): a guest's act cannot keep a timer. Do what was asked before you return. Once a call is aborted
(its caller cancelled, or its deadline passed), the handler's further `ctx` calls reject with `cancelled`.
`ctx.origin()` returns the handler's `From`, or `null` for the plugin's own work. A service call another plugin makes
for a guest arrives with that plugin as the principal and `from.guest` set to the guest's access: your calls for it are
narrowed as for that guest. **This is cooperative**: it helps a well-meaning plugin act as the person asked; it is no
fence against a hostile one, and the daemon never trusts it for access.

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

### A backend that keeps running

A backend starts when something calls it (a page, an action, a command, a service call, a kept timer), and stops 60 s after
nothing holds it any more. For work now and then, `ctx.timers.every` is enough. One that has to be there with every page
closed (it follows a service's events, it keeps a connection) says so in its manifest:

```json
{ "scope": "app", "keepRunning": true }
```

- It starts with agentloft and when the plugin is switched on in a first project, and has no idle stop. On in no project,
  it stops.
- Only with `"scope": "app"`: one backend for all projects.
- The approval says "Runs all the time while it is on", and an update that adds it is asked about again.
- It still ends: at an update, a restart, when the plugin is switched off in one of its projects, and after a crash
  (then it starts again after 1, 5 and 30 s; the fourth crash within 5 minutes leaves it off until the person starts it). Begin
  the work in `activate`, and keep in `ctx.storage` what must outlive a stop.

It costs memory all the time. A slow first call is no reason for it.

### The project's files

`ctx.files` reads, writes, lists and watches in the folders your manifest's `capabilities.files` names; nothing resolves
outside them, links included. For a tree of the project's files there is more:

```ts
const rows = await ctx.files.list('src', { ignored: true }) // each entry says whether git ignores it
const { files, more } = await ctx.files.search('retry web', { signal }) // 200 at most, the best first
await ctx.files.makeFolder('src/new')
// These need "files.open" in capabilities.protocol:
await ctx.files.open('src/retry.ts', { line: 12 })
await ctx.files.openWith('src/retry.ts')
await ctx.files.reveal('src')
await ctx.files.showTypes()
// And this "transfers.offer":
await ctx.transfers.offer('src')
```

- **`ignored`** follows the ignore files inside your folder. agentloft reads them itself and never runs `git`, so a file
  that git tracks all the same counts as ignored too, and the person's global ignore file is not read.
- **`search`** looks for files whose path has every word: 16 words and 1,024 bytes of text at most, and more is refused
  with `tooBig`, so cut what is pasted into a filter. At most 2 run at once: give each a `signal`, and abort it when
  the person types on. `more` says that there are others, or that the time (5 s) was up.
- **`open` needs the person's click**, and one click opens one file, however many messages your page posts for it. A press
  of a key counts the same way, and so does all typing until something came of it. Without a click the window asks them,
  3 times in 10 s at most. The file opens with what the person chose for it. Two limits hold: your own view gets a file only when your
  right to files covers the project (with `write` for an opener that writes), and a command of the person's or the
  system's app starts only when you also have `terminals.open`. Where a limit stops one, the next opener takes the file.
  You are told that the window was asked, not what came of it.
- **`reveal`** works in the desktop app on the daemon's own computer. Your page's `view.reveal` is what to call it there
  ("Reveal in Finder"), and `undefined` where it cannot be done: show no button then.
- **`ctx.transfers.offer`** gives the person a file to download, or a folder as a `.zip`: 2 GB and 20,000 files at most,
  without `.git` and links. The click counts as for `open`. In the desktop app on the daemon's own computer, where the file
  already is, the window shows where it is instead: so offer a download where `view.reveal` is `undefined`, and `reveal`
  where it is not. You are told that the window was asked; the window itself says how the download goes.
- **`view.upload(files, { folder })`**, in your page, uploads files the person chose there into the project: 2,000 at most,
  2 GB each. Your manifest needs `files` with `$project` and `write`. Offer it only where `view.canUpload` is true: in the
  desktop app on the daemon's own computer the files are there already. agentloft asks about names that are taken, shows
  how far it is with a way to cancel, and says how it ended; you get where each file is, `null` for one that is nowhere.

  ```ts
  input.addEventListener('change', async () => {
    const { paths } = await view.upload(input.files, { folder: 'docs' }) // an <input type="file">
  })
  ```

  One press is one upload, and a press that opens an `<input type="file">` counts until the files are picked; without
  one agentloft asks the person first. A folder comes with `webkitdirectory` on the input, or as `{ file, path }` with
  the path each file gets under `folder`. A `.git` folder never goes up.
- **`view.takeDrops({ over, left, dropped })`** lets the person drop files and folders from outside onto your page, with
  the same right and limits. The drop itself goes to agentloft; your page only says where: `over(x, y)` gives the folder
  at that point (`''` for the project's own, `null` for none) and shows it, `left()` takes that away again, and
  `dropped(paths, folder)` hears what came. In a browser and on another computer the files are uploaded; in the desktop
  app on the daemon's own computer the daemon copies them from where they are. Your page never learns where that is.
  Files dropped on a page that does not take them go nowhere: `view.js` keeps the browser from opening them in its place,
  unless your own handlers for `dragover` and `drop` take them. An `<input type="file">` still does.

  ```ts
  view.takeDrops({
    over(x, y) {
      const row = document.elementFromPoint(x, y)?.closest('[data-folder]')
      mark(row)
      return row ? row.dataset.folder : null
    },
    left: () => mark(null),
    dropped: (paths, folder) => show(folder),
  })
  ```

  The bundled Files tree takes drops this way. That is built, but a real drag from Finder is not tried yet.
- **`showTypes`** shows Settings › Files, after a click: what opens which file is the person's to choose, not yours.
- **`trash` waits for the person.** It takes their click, then agentloft asks in its own dialog, which names what goes;
  you get `false` when they say no. One click is one question, and none is left of it for `open`. The answer can take
  minutes, and a page's `post` only 10 s, a `request` a minute at most: past that the handler is cancelled, and the question goes. So
  start it in the handler, do not wait for it there, and go on in its `then`:
  `void ctx.files.trash(path).then((gone) => instance.post({ gone }), (e) => instance.post({ why: e.message }))`.
  It is refused with `noTrash` where the disk has no Trash. Nothing is ever deleted instead (`remove` deletes, without a
  question and without a way back: do not use it for the person's files).
- **`rename` takes open tabs along**, also when it moves a file or the folder above it, with what is typed in them and
  not saved yet. It is refused (`tabOpen`) when a tab still has a file of the new name open.

### Files your plugin keeps itself

A file that is not on the disk (sealed in `ctx.secrets`, in your storage) opens like any other, with what the person chose for its
kind (ADR 0070):

```ts
ctx.files.provideOwn({
  stat: async (key) => ({ name: 'server.pem', within: 'Staging', size, revision, write: true }),
  read: async (key, { at, length, revision }) => bytes,          // exactly `length` bytes from `at`
  write: async (key, bytes, { revision }) => newStat,            // over `revision` and no other
})
await ctx.files.openOwn(key)       // after a click, as `open`
await ctx.files.saveOwn(key)       // a copy for the person, as a download; after a click too
await ctx.files.ownChanged(key)    // it changed by another way than `write`, or is gone
```

- Call `provideOwn` when your plugin starts: a tab with such a file outlives a restart.
- Refuse with `new AgentloftError('refused', '…', { reason })`: `notFound`, `stale` (not that revision any more) or `noSpace`. Your
  words are not shown.
- `write` comes about a second after the person stops typing, so keep an earlier version yourself if they may want it back.
- Texts up to 512 KiB can be changed, files up to 16 MiB open. The bar says your plugin's name and `within`.
- It is in no file, log or draft of agentloft's, and no agent, guest or command of the person's gets it. The plugin that opens it does.

### A server of the person's

A model server or another service at home has an address only the person knows, and a plugin reaches no private address by itself.
Declare a `server` setting and name it in `net`:

```jsonc
"capabilities": { "net": ["$setting:model"] },
"contributes": { "settings": { "fields": [
  { "key": "model", "type": "server", "label": "Model server" },
  { "key": "apiKey", "type": "secret", "label": "API key" }
] } }
```

The person types the address on your settings page (`http://studio.local:8080/v1`), and agentloft asks before it saves it. Then:

```ts
const r = await ctx.net.server('model', { path: 'chat/completions', json: { model, messages }, bearer: 'apiKey' })
const answer = JSON.parse(new TextDecoder().decode(r.bytes))
```

- The daemon makes the request (ADR 0077): a `GET`, or a `POST` with `json`, under the saved address and nowhere else. A redirect comes
  back as the answer. Your backend's own `fetch` does not reach the server.
- `bearer` names a `secret` setting, sent as `Authorization: Bearer`. While it is empty, nothing is sent.
- 2 minutes at most (`timeoutMs`), 4 requests at once, 900 KiB sent, 16 MiB received.
- `notSet`: no address is saved yet. `badPath`: the path leaves the address. `ownPort`: it is agentloft itself. `failed`: nothing answered.
- Never in answer to a guest. A `server` is not a field of a `list`.

### Another plugin's services

A service is a named contract: one plugin `provides` it, others name it in `uses` (the project's pick answers) or in
`collects` (every provider that is on in the project). `services.collect` lists those, and `to` calls one of them:

```ts
// manifest: "services": { "collects": ["inbox-source"] }
for (const { plugin } of await ctx.services.collect('inbox-source')) {
  await ctx.services.use<InboxSource>('inbox-source', { to: plugin }).list({})
}
```

A plugin that is not on there, or does not provide the service, is refused with the reason `noProvider`.

A contract others can follow is `inbox-feed`, how a plugin gives its items to Inbox: [inbox-feed.md](inbox-feed.md).

**A click counts only for the plugin whose page it was made in.** To let the provider act on it, hand it on, from the
handler that the click reached:

```ts
ctx.views.onMessage('inbox', async () => {
  await ctx.services.use<InboxSource>('inbox-source', { to: mail }).signIn({}, { hand: true })
})
```

- Only the person's own click in their window, once, and at most 2 s after the press. Otherwise the call is refused with
  the reason `noClick`, and the provider is not called. A call that never reached the provider leaves you the click.
- After it you have none: a file, a link or a view of your own that you ask for in the same handler is asked about first,
  and so is a link that your page opens (`view.openUrl`) for the same press. The other way round, a press that opened a
  link is not handed on (`noClick`); one that copied text or brought a view of your own to the front still is.
- The provider sees you in `from.principal`, and the click's window in `from.handed`. For that call it may do one thing:
  `oauth.authorize`, `views.open` with `focus: 'take'`, or `reveal` of its own view with `{ client: from.handed }`. Not a
  file, the Trash, a link or a terminal, and it cannot hand the click on. The 2 s still run from the press: a click that
  came too late opens the view without bringing it to the front, and refuses the other two with `noClick`.
- **A sign-in takes longer than a call may.** Start it in the handler, answer at once, and tell how it ended with an
  event. agentloft keeps your backend running until then:

  ```ts
  ctx.services.provide<InboxSource>('inbox-source', {
    signIn(_args, from) {
      ctx.oauth.authorize(provider).then(
        (token) => keep(token.grant),
        (e) => tell(from.project, AgentloftError.is(e) ? e.reason : undefined), // an OAuthFailure
      )
      return { started: true }
    },
  })
  ```

  `elsewhere` means that the window is on another computer than agentloft: a sign-in ends on that one, so say to start it
  there. `busy` means that one waits already. `invalidClient` means that the provider does not take the client ID and
  secret, at the sign-in or at a later `refresh`; `invalidGrant` that a sign-in ended: ask the person to sign in again.
  `denied` at a `refresh` means that an administrator at the provider stopped it: the sign-in is kept, and may work again.
  `timeout` at the sign-in means that the person did not finish it in 5 min.

### A panel shows up by itself

A view with the host `zone` is a panel: `{ "id": "board", "title": "Board", "page": "view/board.html", "hosts": ["zone"], "zone":
"left" }` (`zone` is the side it starts on; without it, the right). When the person switches the plugin on in a project, agentloft
places each such view there: a button on the panel's strip, marked "new", which covers nothing and starts no backend. **Do not
open it yourself** the first time. The person may close it, and it stays closed over a restart and an update; the plugin's page in
Settings has Show, which brings it back.

- The placement's key is the view's id. To get its handle, or to bring it forward at the person's click, open it with that key:
  `ctx.views.open({ view: 'board', host: 'zone', key: 'board', focus: 'none' })` answers the panel that is there, or opens it when it
  was closed. Another key, or none, opens a second panel beside it.
- It has no `params`, and the title of the manifest until `setTitle`. Its page must work with neither.
- After an update the panel stays where the person has it, and its page loads again from the new code. Its title and badge start
  afresh.
- A view that needs something to show (a document, a thread) is not a panel to have by itself: give it the hosts `tab` or
  `overlay`.

### Buttons and menu entries for a view

An action (`contributes.actions`) may sit on its view: `"place": "viewFrame"` with `"view": "<view id>"` is a button in
the view's header, and `"place": "tabMenu"` with `"targets": ["view"]` is an entry in its tab's menu. `"place":
"palette"` is the command palette. The backend hears the click with `ctx.actions.on(id, (target, from) => …)`, and
`ctx.actions.update(id, { pressed })` shows a toggle's state. `bundled/agentloft.files` uses all of them.
`ctx.actions.watch` is refused in a guest's call (`refused`, reason `guestCause`): no action shows to a guest.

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
  rejects with the daemon's refusal (the page gone, the backend down, a limit). At most 1 MiB; a top-level key starting
  with `$` is core's and refused. Before the window connects the page, up to 256 messages or 4 MiB wait; past that a
  post is refused. Messages from the backend that arrive before your first `onMessage` are kept for it.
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
- **The tab on show**: `view.onShownTab((terminal) => …)` tells which terminal's tab this window shows, for a mark in a list
  of agents: once with the current one, then on every change. The number is the terminal's id, as `ctx.terminals` and
  `ctx.agents` have it; `null` means that no terminal of your view's project is on show. Side by side in a split it is the
  one the person chose last, also while they are in a panel or in your page. A terminal in a panel or an overlay is never
  it. It is about this window alone: another one may show another tab. Your manifest needs the right `terminals.read`.
  Without it, in a guest's window and in a window older than this, the handler is never called: draw no mark until it is.
  An older agentloft has no such method, so ask first: `if (typeof view.onShownTab === 'function')`. For the look a room's
  members have, link `al.css` and put `aria-current="true"` on the `.al-row`, or on the button in it that is the
  `.al-row-main`.
- **Links and copying**: `openUrl` (http, https, and `mailto:` with one plain address, of which the mail program gets the
  address alone: no subject, no text) and `copy` need the person's click in the page. Copy only
  through `view.copy`: `document.execCommand('copy')` in a page is not supported and may be blocked later. A link in a
  nested frame opens the same way if that document loads `/sdk/1/frame-links.js`: only the page's own frames, and
  only on the person's click there.
- **Bytes**: `view.blobs.put` uploads up to 64 MiB for the backend's `ctx.blobs.get`; `view.blobUrl(ref)` is a URL an
  `<img>` can show.
- **Send to agent**: `view.sendToAgent({ text?, typed?, to? })` opens the person's own "Send to agent" popover, where
  they pick the agent and press Send. It resolves when they press it and rejects `cancelled` when they close the popover
  (`limited` past 5 opens a minute, or for a text over 64 KiB, what the daemon takes in one send). What became of the
  text reaches the backend (`ctx.views.onSendOutcome`, else `ctx.agents.onSendOutcome`; see Agents), never the page's
  promise. Without `text`, the daemon asks the backend's `ctx.views.onSendText(view, …)` for it, under a send id it
  minted, and the popover shows it read only. `to` only picks the first agent shown; one the person cannot pick is
  ignored. `typed` (only with `text`; from the backend, `onSendText` answers `{ text, typed }`) is one line the gate
  types after the pasted text, before its Enter, so the agent reads it as the person's own words about the text ("These
  are my notes on the reply above; please address each one."); the popover shows it read only. It is one line of at most
  200 characters (counted, never cut), with no control or Unicode format character (bidi, zero-width), no `@` (a CLI's
  file picker), and not starting with a space, `/`, `!`, `#` or `&`: else `badParams` before the window sees it (a
  backend's line: the popover's ask fails). The agent's adapter may refuse more starts: the send is then refused
  (`prefix`), its text with it. `ctx.agents.send` never types a line (`badParams`): only a view's send, which the person
  sees before Send, does.

### Showing files

A view with the host `file` shows one of the project's files in a pane under core's bar. The manifest says which files
it opens (`contributes.openers`, at most 16 openers of 128 kinds each):

```jsonc
"contributes": {
  "views": [{ "id": "page", "page": "view/index.html", "title": "PDF", "hosts": ["file"] }],
  "openers": [{ "id": "pdf", "title": "PDF viewer", "view": "page", "files": [".pdf"], "place": "tab" }]
}
```

- **`files`** are endings (`.pdf`, `.d.ts`) and whole names (`Dockerfile`), in any case. The closest one wins
  (`.d.ts` before `.ts`); for one kind, the latest install or choice of the person's wins (Settings › Files). The
  approval says which kinds you take from whom, and they may say no. A kind an update adds opens only files
  nobody else names (your new `.d.ts` takes nothing from who has `.ts`), until the person chooses it.
  `"*"` is every text file: it is offered in "Open with…" and opens what nobody else does. `place` is
  `tab` (the default) or `overlay`. `"write": true` is for an editor.
- **No right to files is needed.** The approval says "Reads the files you open with it", or "Reads and changes the
  files you open with it" with `write`. An update that adds an opener, or `write` to one, asks the person again.
- **In the page**, `view.file` (after `await view.ready`) has `name`, `line`, `readOnly`, `onLine`, and `text()` and
  `bytes()`, which read the file anew each time through the window. It never has the file's folder. A read rejects with
  `failed` and a reason (`notText`, `notFound`, `tooBig`). A page that shows the file from its bytes (a picture, a PDF)
  reads them again on `onBytesChange()`: they are others on disk now.
- **Changing it** (an opener with `"write": true`, and `readOnly` is false): read `text()` first, then give
  `view.file.edited(text)` the whole new text on each edit. That is all a page does. The window takes the text over
  (100 ms after an edit, and at once when the keys leave the page or it goes), saves it after a second, on leaving and on
  Ctrl+S or Cmd+S, which never reach your page, and keeps it whatever becomes of your page: a new page's `text()` answers
  what the person typed. Core's bar says how the save goes, and core asks the person when the file changed on disk
  meanwhile. `onChange(text)` gives the page another text to show (the file changed on disk while nothing was unsaved, or
  the person took the one on disk): put it in place of yours, and keep the caret. Up to 5 MB can be saved.

  ```js
  const area = document.querySelector('textarea')
  view.file.onChange((text) => (area.value = text))
  area.value = await view.file.text()
  area.readOnly = view.file.readOnly
  area.addEventListener('input', () => view.file.edited(area.value))
  ```
- **Notes on it.** While the file is in an overlay the person can write notes on its text and send them to an agent. Core
  draws all of that; your page says what is selected and marks the noted text. Give `view.file.takeNotes(page)` an object
  with `show(notes)`, all the notes there are, each with its `id`, its `number`, its place and `quote` (`null`: mark
  nothing and tell nothing), and `reveal(id)`, the person wants to see that one. It answers `selected(passage, at)`, to
  call when the selection changes or moves on the screen, `moved(notes)`, when an edit moved a note's text or took it
  away, and `pressed(id)`, for a click on a note's number. Lines are from 1 and columns from 0. `number` 0 is the note the
  person is writing: mark it, and tell `selected` its place instead. Your page never gets what the notes say. Without
  `takeNotes` the person can only say something about the whole file.
- **`readOnly` never changes under your page.** When the file may be changed from now on, or no more, your page is closed and
  a new one opens for it, unless what is typed there is not saved yet. So read it once, at the start.
- **One page, one file.** When the pane goes on to the next file, your page is closed and a new one opens for it. Core
  opens these views with the file: `ctx.views.open` refuses the host `file`.
- While the plugin cannot show a file (it is off in the project), core shows the text itself and says so.

### What lies beside the file

A page that shows a document may show the pictures near it, follow its links and save a pasted picture. All of it is on
`view.file` and comes with being the file's opener: no right in the manifest. An older agentloft has none of it, so ask
first: `if (typeof view.file.picture === 'function')`.

```js
img.src = URL.createObjectURL(await view.file.picture('images/shot.png'))

const there = await view.file.hasFiles(links.map((a) => a.dataset.path))
links.forEach((a, i) => a.classList.toggle('missing', !there[i]))

// In the click's own handler: a link goes with the person's act.
link.addEventListener('click', (e) => {
  e.preventDefault()
  view.file.openLink(link.dataset.path, { split: e.metaKey }).catch(() => {})
})

document.addEventListener('paste', async (e) => {
  const picture = [...e.clipboardData.files].find((f) => f.type.startsWith('image/'))
  if (!picture) return
  e.preventDefault()
  const path = await view.file.savePicture(new Uint8Array(await picture.arrayBuffer()), picture.name)
  insert(`![](${encodeURI(path)})`) // your editor's insert
})
```

- **A path** is from the file's folder, or from the project's with a `/` in front. It is a path on the disk, not a URL:
  decode `%20` first. `..` is taken away as text and may not climb out of the project (of a file in a folder the person
  allowed: out of that folder). What is found, links on the disk followed, must lie in the project or an allowed folder.
  Only a file counts, not a folder.
- **It ends with your plugin**: once the person turns it off in the project, what was on its way is refused too.
- **One answer for no.** "Not there" and "not allowed" are the same: `false`, or a rejection with `notFound` as the
  reason. A path over 4,096 characters is not there (`openLink` rejects it with `badParams`).
- **`picture(path)`** resolves to a `Blob`: PNG, JPEG, GIF, WebP or AVIF by its first bytes, SVG by the file's own name,
  at most 20 MiB. What is no picture or too big is `notFound` too. A window fetches 6 at once, 5 of one page, and the
  others wait, so the deadline is 60 s.
- **`hasFiles(paths)`**: at most 200 paths (`badParams`). Ask about all the links together: a pane may ask ten times at
  once, then twice a second, and what is over waits (the deadline is 10 s by default).
- **`openLink(path, { line?, split? })`** opens what the person has for the file's kind. Your own plugin gets it only for
  a kind its manifest names by an ending or a whole name (`.md`), never by `*`, and never for a file that can make
  something run (`.envrc`, `.git`, `.claude`); the person's command and the system's app only with `terminals.open`.
  With `split` it goes beside this file where there is room, else in a tab. A file that is open comes up where it is.
  - An `http` or `https` address, without a name or password in it, opens in agentloft's Browser. Any other scheme is
    refused (`notAllowed`), so write `./a:b.md` for a file with `:` in its name. Mail goes with `view.openUrl`.
  - A `#heading` would be part of the name: take it off first. The page that opens is not told of it.
  - **One click, one link.** Call it in the click's own handler. Where agentloft cannot tell that the person clicked in
    your page (a second link for one click, a link after a wait or after `openUrl`, in Safari a link after the person did
    something else in the window, and now and then a key right after a tab switch), it asks them with a
    notice that names your plugin and the file or the site. The promise waits
    for their answer: `cancelled` on a no. One question of a plugin is on show at a time and stays until it is answered.
    A second link waits for that answer, and a third takes the second's place (`cancelled` for the second). It asks three
    times in 10 s for all pages of a plugin, then rejects with `limited`.
  - When the file is not there and your opener has `write`, agentloft asks the person whether to make it (empty, in a
    folder of the project that is there). No file made after that: `notFound`.
- **`savePicture(bytes, name)`** resolves to the picture's path from the file's folder (`images/shot.png`). The opener
  needs `write` (`readOnly` else) and the file must be one of the project's. The bytes are PNG, JPEG, GIF, WebP or AVIF
  (`notPicture`; no SVG), at most 20 MiB (`tooBig`). Core picks the place; of `name` only the last part counts, it gets
  the ending of what the picture is, and a name that is taken gets a number.
  - One act of the person's saves one picture. Without one (a second picture of a paste, a drop, the menu's Paste)
    agentloft asks first, and rejects `cancelled` on a no; after that your page's pictures are not asked about again
    until one comes with an act. At most four at once (`limited`).
- **A value for the next page.** A page is loaded anew when the connection comes back, and has no storage.
  `view.file.keep(value)` keeps up to 1 KiB of JSON (`limited` past it) in this window, for as long as the pane shows
  this file; `view.file.kept` gives it to the next page, `undefined` when there is none. It does not outlive the window.
- **The key for bold.** Under the ⌘ scheme ⌘B is the app's left panel. A page whose file can be changed may take it
  while a text is typed in: return `true` when you used it, `false` and the app gets it.

  ```js
  view.file.onBold(() => editor.view.hasFocus && toggleBold(editor.view))
  ```

  It is not called when the person gave the key to a command themselves, or under a scheme where the app has no ⌘B
  (Ctrl+B): there the key reaches your page as any other, so bind it in your editor as well.

### A small viewer

A whole plugin that shows a `.csv` file as a table. Four files:

`plugin.json`

```json
{
  "api": 2,
  "id": "example.csv",
  "name": "CSV table",
  "version": "1.0.0",
  "sdk": "^1.0",
  "scope": "app",
  "main": "backend/main.ts",
  "description": "Shows a .csv file as a table.",
  "icon": "list",
  "contributes": {
    "views": [{ "id": "table", "page": "view/index.html", "title": "CSV table", "hosts": ["file"] }],
    "openers": [{ "id": "csv", "title": "CSV table", "view": "table", "files": [".csv"] }]
  }
}
```

`backend/main.ts` (a plugin must have one, even with nothing to do)

```ts
import { definePlugin } from 'agentloft:plugin'

export default definePlugin({ activate() {} })
```

`view/index.html`

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>CSV table</title>
    <link rel="stylesheet" href="/sdk/1/al.css" />
    <style>
      body { padding: 12px 16px; }
      td { padding: 4px 24px 4px 0; white-space: nowrap; }
      tr:first-child { font-weight: 600; }
    </style>
    <script type="module" src="page.js"></script>
  </head>
  <body>
    <p id="why" role="alert" hidden></p>
    <table id="table"></table>
  </body>
</html>
```

`view/page.js`

```js
import { view, AgentloftError } from '/sdk/1/view.js'

await view.ready
const table = document.getElementById('table')
const why = document.getElementById('why')

// Commas only: quoted fields are left out to keep this short. `textContent` never reads the file as HTML.
function show(text) {
  why.hidden = true
  table.replaceChildren()
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    const row = table.insertRow()
    for (const cell of line.split(',')) row.insertCell().textContent = cell
  }
}

// It changed on disk. Heard only after `text()`.
view.file.onChange(show)
try {
  show(await view.file.text())
} catch (e) {
  const notText = AgentloftError.is(e) && e.reason === 'notText'
  why.textContent = notText ? 'This is not a text file.' : 'It could not be read.'
  why.hidden = false
}
```

It asks for no right: its approval says "Reads the files you open with it". `aloft plugin link <folder>` installs it
from a folder.

### The editor

`/sdk/1/editor.js` is agentloft's editor, on CodeMirror 6, for a view with the host `file`:

```js
import { view } from '/sdk/1/view.js'
import { createEditor } from '/sdk/1/editor.js'

await view.ready
const editor = createEditor(document.querySelector('main'), { file: view.file, extensions: [] })
```

- **That is all of an editor**: it reads the file, hands over what the person types, shows a text that changed on disk
  with the caret, the scroll and the undo where they were, goes to `view.file.line`, and cannot be typed in when
  `readOnly` is set. Do not call `view.file.edited` beside it. Line ends stay as they were, also in a file that mixes
  them; a moved line takes its own along.
- **It takes the person's notes** in an overlay (`view.file.takeNotes`): their marks, which move with the text, and a number
  beside each noted line.
- **Without line numbers**, for a page of prose: `createEditor(el, { file: view.file, lineNumbers: false })`. The
  numbers of the person's notes stay. To show line numbers at times, keep CodeMirror's `view.lineNumbers()` in a
  `state.Compartment` among your extensions.
- **Notes on what you draw in place of lines** (a table as a table): the editor puts the numbers of the notes that begin
  in the block beside it, but its marks do not show inside. `notesIn(state)` says where they are, to mark them yourself:
  `{ from, to, number, shown? }` in the order of the text (`number` 0: being written; `shown`: the one the person asked
  to see, for a moment), never what they say. It is the same list until the notes or the text change.

  ```js
  import * as sdk from '/sdk/1/editor.js'

  // In a cell of yours that shows the text from `from` to `to`:
  const noted = (sdk.notesIn?.(state) ?? []).some((n) => n.from < to && n.to > from)
  ```

  An older agentloft has no `notesIn`, and a page that imports it by its name does not load there. It also shows the line
  numbers whatever `lineNumbers` says.
- **It fills its element**, which needs a height (`html, body, main { height: 100% }`). Its colours follow the person's
  theme by themselves, with or without `al.css`.
- **In it**: line numbers, undo, find and replace (Ctrl+F or Cmd+F), go to line (Ctrl+Alt+G or Cmd+Option+G), several
  carets, and the colours of JavaScript, TypeScript, JSON, HTML, CSS, Markdown, Python, Rust, Go, PHP, SQL, YAML, TOML,
  shell and Dockerfile. A language is a file of its own, loaded when a file needs it.
- **Keys**: the app's shortcuts go to the window before CodeMirror sees them. Tab indents; Escape and then Tab leaves the
  text, as does Tab in a text that is only shown. Escape closes the find bar before an overlay. The text takes the keys
  when your page has them and nothing else on it does.
- **`editor`** has `ready` (the text is there, also after another try; it rejects when the file could not be read and the
  person closes what says so, or the editor is destroyed first), `focus()`, `find()`, `goToLine(line)`, `destroy()` and `view`, CodeMirror's own `EditorView`.
- **Escape in an extension**: a key binding for Escape counts as used when it returns `true`, so the overlay stays. A
  panel of yours, or an extension that listens for the key itself, says so with `view.onEscape` of the page.
- **Extensions**: `extensions` takes any CodeMirror 6 extension, before the editor's own, so its keys and marks win. Make
  them only from the modules this file gives out: `state`, `view`, `language`, `commands`, `search`, `autocomplete`,
  `lint`, `common` (`@lezer/common`) and `highlight` (`@lezer/highlight`). An extension made with another copy of
  CodeMirror does nothing or throws. CodeMirror's `view` is not the page's:

  ```js
  import { createEditor, view as cm } from '/sdk/1/editor.js'

  const todo = new cm.MatchDecorator({ regexp: /TODO/g, decoration: cm.Decoration.mark({ class: 'todo' }) })
  const marks = cm.ViewPlugin.define(
    (v) => ({ marks: todo.createDeco(v), update(u) { this.marks = todo.updateDeco(u, this.marks) } }),
    { decorations: (p) => p.marks },
  )
  ```

  To bundle somebody's package for CodeMirror, point its imports (`@codemirror/state`) at a small file of yours that
  exports them from these modules.
- **A file of your own making** may stand in for `view.file`: `createEditor` needs only the parts that are not
  optional in the type `EditorFile`, and takes no notes when it has no `takeNotes`. Type your object as `EditorFile`, never as
  `OpenFile`: that is what agentloft gives a page, and it gets new parts within a major.
- **What stays stable**: `createEditor` and what it returns only grow, like the rest of the API. CodeMirror's modules
  keep CodeMirror's own promise for version 6, on which major 1 of the SDK stays.
- A page may send no form (its sandbox stops one before the page hears of it). The editor makes the buttons of
  CodeMirror's own dialogs work; in a panel of yours, use `type="button"`.

## Agents

A plugin with the right `agents.read`, `agents.open` or `agents.send` (approved as "See your agents…", "Start agents
in your projects, which use your accounts and act as you", "Type instructions into your agents, which act on them as if
you asked") drives agents through `ctx.agents`:

```ts
const [qa] = await ctx.agents.kinds()                        // what can start: agent, label, mark, state, models
const tab = await ctx.agents.open({ agent: 'claude', project })
const sent = await ctx.agents.send(tab.terminal, 'Run the tests and fix what fails.')
const outcome = await sent.outcome                          // { outcome: 'delivered' | 'dropped' | 'refused', reason? }
```

- **`list` and `watch`** show the agents in the projects the plugin reaches: agent, label, mark, model, effort,
  status, how many texts wait, whether it is isolated, and its tab's title as the person's windows show it (a rename
  is seen), so you can name the tab without `terminals.read`. Never a session id.
- **Statuses** are `starting`, `busy`, `waiting`, `needsYou`, `exited` and `unknown`, and the list may grow: read a
  status you do not know as `unknown`.
- **A send goes through core's gate.** It goes in only while the agent is `waiting`, its prompt holds no text the person
  is typing (their answer to a `needsYou` does not count), no turn the person started with their own submit is still to
  begin or end (a submit that starts no turn holds it 3 s at most), and its terminal takes a bracketed paste; until then
  it waits, at most 16 texts a terminal from every sender together. It is refused at once when the terminal is not an
  agent you reach (`notAnAgent`, the one answer for unknown, unreachable and unclaimed), when its first character after
  spaces is `/`, `!`, `#`, `&` or one the adapter adds (`prefix`), when it holds a control character other than tab, LF
  and CR (`control`), or when it is over 64 KiB, the queue is full or the plugin sent 30 in the last minute, refusals
  counted (`limited`). An empty text is `badParams`. `send` rejects only when the call itself fails: a refusal is an
  outcome, with an id like any other.
- **Dropped** texts say why: `closed` (the tab closed or the program ended), `cleared` (the person cleared the queue),
  `cancelled` (`handle.cancel()` or the person's "Don't send"), `adapterOff` (the agent's adapter was turned off),
  `senderGone` (your plugin was turned off or lost `agents.send`). A view's popover text that never went to an agent
  (the person closed the popover, or its id was not used within 10 minutes or was pushed out by 64 newer ones) comes
  back dropped, `cancelled`, with no `terminal`: drop what you kept under its id.
- **Each outcome arrives at most once.** It goes to the live handle if there is one; else, for a text a view's popover
  sent, to `ctx.views.onSendOutcome(view, …)`; else to `ctx.agents.onSendOutcome` (one handler a plugin; a second
  registration throws); with none registered it is lost. The daemon delivers it as a call that starts your backend if it
  idled out, and never retries it: if that call fails (the backend crashed, the deadline passed), the outcome is lost. A
  plugin that is off gets none. Keep what you need to act on an outcome in `ctx.storage`, keyed by the send id, not in
  memory.
- **`latestReply(terminal)`** is the agent's last answer as Markdown, from its adapter, or `null`.
- **An agent running your command** arrives as `From` with principal `agent` and its terminal. When the agent was
  started from a guest's work, `from.guest` is set for the agent's whole life: treat the call as that guest's.
- **What you do while handling an agent's command is that agent's act.** Every `ctx.agents` call made inside the
  handler (awaits included) carries it; one made from a watch's callback or after the handler returned is your own.
  The daemon narrows an agent's act: `list` and `watch` reach only the agent's own project, whatever project you
  name, and there show the agent itself and the other agent tabs of the main area; `send` and `latestReply` reach
  only those others (anything else is `notAnAgent`, or no reply); an agent you `open` takes the calling agent's
  origin, and its tab says which agent opened it.
- **`open({ name })`** names the agent for the person: one line of plain text, at most 64 characters, kept with the
  agent and listed as `name`. It names the tab while the person has given it no title of their own (their title always
  wins), and a guest never sees it. The bundled `aloft agent open --name <name>` sets it, and an agent's `aloft agent
  send` signs each text with its own tab's name (`From the agent in tab "<name>":`).
- **An agent behind another plugin's call.** When that handler calls a service, the provider gets `from.agent`, the agent's
  terminal, also through several plugins (ADR 0068). The principal stays the plugin that called, and what your backend may do is
  not narrowed by it: use it to say who asks, or to keep an answer to one agent. It is the call that the plugin's handler
  was answering: work it left behind has none, so a missing `agent` means that the plugin asks by itself.
- **Limits of an agent's act.** An isolated agent (started from a guest's work, or of no known origin) cannot run a
  plugin's command at all: a guest's agent arrives with `from.guest` set, and one of no known origin is refused
  commands. Any cap on what agents do (opens, sends, rounds between two agents, waits) is yours to keep: the daemon
  adds only its send gate's limits. The bundled `aloft agent` refuses `open`, `send` and `wait` to an isolated agent
  (an isolated agent cannot start or drive other agents), keeps its caps in the plugin, and those kept in memory
  (sends, rounds, waits) start over when its backend restarts.
- **A command has 30 s to answer** (`aloft` gives up at 35 s), so a long wait is a loop of calls. `aloft agent wait`
  answers within 25 s; exit code 2, "still running", means the agent runs it again, and its `--timeout` counts across
  those calls (exit code 4 past it). Write your own long commands the same way: answer in time, keep the state
  between calls in the backend.
- **A command can go on as the caller's own** (ADR 0075). For `aloft mine --env TOKEN=work -- gh pr list`, answer
  `{ run: { env: { TOKEN: value }, hide: [value] } }`: `aloft` starts `gh pr list` in the caller's folder and sandbox with the variable set,
  hides the texts of `hide` in what it prints, and ends with its exit code. You give values and choose nothing: a variable the caller did
  not name as `NAME=…` before `--`, or a caller that typed no command there, fails the call. For an agent or a shell alone. The command can
  read what you gave, so never say that the agent cannot get it.
- **An agent that runs shell commands can act as you in agentloft**, as it can on your machine (a double fork out of
  its terminal's session makes it the local shell; `<data>/local-token` signs in as the owner): isolated mode and the
  CLIs' own sandboxes are the boundary (ADR 0034).

### Rooms

A room is where agents message each other and share documents. Core keeps it, delivers and shows it; your plugin makes
it and decides what it is for. It needs the right `rooms` ("Make rooms where your agents message each other and share
documents"), and `rooms.open` also needs `agents.open`.

```ts
const room = await ctx.rooms.create({ title: 'Webhook retries', project })
const { command } = await ctx.rooms.invite(room, { name: 'lead', coordinator: true }) // aloft room join …
const tab = await ctx.rooms.open(room, { agent: 'codex', name: 'reviewer' })
await ctx.rooms.open(room, { agent: 'claude', name: 'dev', cwd: '.worktrees/dev', mode: 'code' })
await ctx.rooms.docs(room).put('shared/plan.md', plan)
await ctx.rooms.send(room, 'all', 'The plan is in shared/plan.md.')
```

- **`rooms.open` without a `place`** opens the agent where the person chose in Settings › Rooms: in a group or a split
  with the other members, or in its own tab. Name a `place` only when your plugin needs that one.
- **You reach only the rooms your plugin made**, and never put a running agent in one: `invite` gives a command the
  agent runs in its own tab, once, within 10 minutes.
- **Core's skill tells every member** that it may message the room and write its documents without asking the person,
  and that a message gives it no other permission.
- **An agent is told by one fixed line** (`2 room messages waiting: run aloft room read`) through the send gate, and
  reads the text itself. So a message can wait: for a turn's end, a half-typed prompt, or the person. `send` answers
  what became of it for each member.
- **`cwd` and `mode`** work for `agents.open` too: a folder in the project's folder, and one of the adapter's named modes
  (`code` for Claude Code's Code Mode). Another folder or mode is refused.
- **`rooms.remove(room, name, { close: true })`** takes out a member you opened, and closes its tab. The tab stays when the
  person ever typed there or sent its agent a text, when an agent asked and it is not a tab that agent reaches (one in a
  panel, for example), and when the close failed: `closed` in the answer says which. One that joined by an invite is the
  person's to take out (ADR 0069).
- **The person holds the brakes.** They pause, resume, remove any member, turn its automatic delivery off and end the
  room; you have only `end` and `remove`. While a room is paused, messages are kept and nobody is told.
- **Documents** are text, at `shared/…` (written by coordinators and your plugin) or `members/<name>/…` (written by that
  member, read by coordinators), 256 KiB each and 20 MiB a room.
- **A room ends** with `end`, when the person ends it, when its last member leaves, or when your plugin is turned off.
  It can still be read until it is deleted.
- **Limits:** 20 members a room, 5 open rooms a project, 100 unread a member, 20 messages a minute a member and 60 a
  room, 20,000 characters a message, 5,000 messages kept.
- An isolated agent, one from a guest's work, and one that is in a room already cannot join. A guest sees no
  room, but does see what an agent prints in a tab the person shared with them, room messages included.

### Send a page's notes

A view can name where its notes go by default. Its frame's header then shows a send button: the person's press sends
the text the backend gives for it.

```ts
import { composeNotes } from 'agentloft:plugin'

const view = await ctx.views.open({ view: 'notes', host: 'overlay', sendTo: { terminal } }) // or { newTab: { agent } }
ctx.views.onSendText('notes', () => composeNotes({ about: 'About: the latest reply', notes: kept }))
await view.setSendTo(null) // no default: the button goes
```

- `sendTo` needs `agents.send`. It is the agent tab the view came from, or a new tab of an agent (with a model its
  adapter lists, or the agent's own default) in the view's project. When that tab has closed, the button opens the
  picker instead.
- `sendTo` may carry `typed`, the line the button's direct press types after the text (`{ terminal, typed }`, at
  most 100 characters, else the rules of `sendToAgent`'s `typed`, checked when you set it). The window shows it whole
  in a row under the header, and a press types exactly that line, or none without it: an `onSendText` answer on a press may
  repeat it but not change it (another line fails the press). Change it with `setSendTo`; a press of a line that
  changed after the window showed it is refused and sends nothing.
- A send from a view in an overlay that its agent takes at once (the agent waiting, no draft of the person's) closes
  the overlay and shows the agent's tab: the person's work there is done. A text that has to wait leaves the overlay
  open.
- Opening a view again under its `key` changes nothing of it (its title included) but a `sendTo` the open names: that
  one is checked as at a first open and replaces the default; left out, the default stays.
- `composeNotes({ about, intro?, notes })` gives the one shape a person's notes go in: the about line, an intro ("My
  notes on your last reply." by default), a line saying what the notes are about ("Each note quotes the passage it is
  about." when every note quotes one, else "Notes that quote a passage are about that passage; the others are about the
  whole reply."), then the notes (`{ quote?, text }`) numbered: `1. > quoted line` (each quoted line after `> `, an
  empty one too) then `   Note: text`, or `2. (whole reply)` then `   Note: text` for a note with no quote; a note's
  later lines are indented under its number, and a blank one stays empty. Pair it with a typed line (`onSendText`
  answering `{ text, typed }`) so the agent reads the notes as the person's own request. Control characters other than
  tab and newline (a terminal's colour, title or link sequence in a copied passage, taken whole) are taken out of every
  part, so the gate never refuses the text for one, and so are spaces at line ends and blank lines around a part. It
  refuses no notes or an empty one (`badParams`) and a text over 64 KiB (`limited`, reason `tooBig`), as the gate would.

### Notes on what a view shows

A view of one item (a mail, a ticket, a conversation) can take the person's notes and go to an agent with them, as a file
does. Core draws Notes and Send in the view's header, keeps the notes and sends them. In the manifest:

```json
{ "id": "mail", "title": "Mail", "page": "view/mail.html", "hosts": ["overlay", "tab"], "notes": true }
```

The backend names the item when it opens the view, and gives its text when the person sends it:

```ts
await ctx.views.open({ view: 'mail', host: 'overlay', key: thread.id, title: thread.subject, params: { thread: thread.id }, sendTo: { newTab: { agent: 'claude' } } })
ctx.views.onItemText('mail', async ({ key }) => plainText(await threadOf(key)))
```

The page puts the item in as text or as elements it built itself, and hands over the element that holds it:

```ts
import { takeTextNotes, view } from '/sdk/1/view.js'

await view.ready
await draw()
takeTextNotes(document.getElementById('mail'))
```

- `notes` is for the hosts `tab` and `overlay` only. The view's `title` in the manifest is the word for the item in what
  the person reads ("On the whole mail"), so make it one noun. An agent gets it with the item, between the marks.
- **`key`** is required, 1 to 200 characters. The person's notes are kept by it, so it must be the same wherever the item
  opens, and never another item's.
- **`sendTo: { newTab }`** needs no right here, since only the person's press sends, and it takes no `typed`. A
  `terminal` needs `agents.send`. Without `sendTo` the person picks. An agent that is not offered is refused: open the
  view again without it.
- **`onItemText`** answers with plain text within 10 s; anything else, or a throw, sends nothing and tells the person. Over
  40 KiB of UTF-8 only the beginning goes. Core puts the item and its title between two marks, says that other people
  wrote them, and types a line of its own after it. No plugin can change that line.
- Such a view has no `onSendText` and no `view.sendToAgent` (`refused`), and hears nothing of the notes or of the send.
- **`takeTextNotes(element)`** reports the selection, marks the noted text and draws the numbers in the element's
  own left padding: give it 36 px or more. It changes none of your elements, and finds the text again when you draw it anew. Colours
  and underlines come with it. Call `dispose()` on what it returns to stop. Text you fold away keeps its notes.
- A page that draws its text another way (a canvas, a PDF) uses `view.takeNotes(page)`, as `view.file.takeNotes` but with
  places as `{ start, end, quote }`, counted in the page's own text.
- A guest who sees the view sees no notes, and your page gets none there.

## Writing an adapter

An adapter is an app-scoped plugin that tells agentloft how to start one coding agent's CLI and what its hooks mean.
Core does the rest the same way for every agent: the status tabs show, the send gate, `aloft hook`, the skill
folders, the agent's home and who may do what (ADR 0033). The bundled `agentloft.claude` and `agentloft.codex`
(`bundled/`) and QA's `plugins/test.agent` are complete examples.

**The manifest** adds `contributes.agent`, and the CLI goes in `capabilities.run`:

```jsonc
"scope": "app",
"capabilities": { "run": ["mycli"] },
"contributes": {
  "agent": {
    "id": "mycli",            // [a-z][a-z0-9-]{0,31}, unique among the adapters that are on
    "label": "My CLI",        // at most 40 characters
    "mark": "M",              // one grapheme: the agent's glyph in menus and tabs
    "refuses": ["$"],         // up to 8 more one-character prefixes core refuses (never fewer than / ! # &)
    "isolated": true,         // it has an isolated mode (below)
    "replies": true,          // it answers latestReply
    "home": {                 // a home core builds for each terminal (below)
      "env": "MYCLI_HOME", "link": ["~/.mycli/auth.json"], "copy": ["~/.mycli/config.toml"], "skills": "skills"
    }
  }
}
```

The approval says the adapter "starts mycli as you, with settings it chooses", and, with a home, "reads your
~/.mycli/auth.json (linked) and ~/.mycli/config.toml (copied)". An update that adds a home path or a skill asks again.

**The backend** answers five calls, and a sixth if `replies` is set:

```ts
export default definePlugin({
  agent: {
    detect: async () => ({ installed: true, version: '2.1.0', signedIn: true, models, efforts }),
    launch: (input) => ({ argv: ['mycli', '--session', id, ...hooks(input.hook)], sessionId: id }),
    resume: (input) => ({ argv: ['mycli', 'resume', input.sessionId, ...hooks(input.hook)] }),
    onHook: ({ event, payload }) => ({ status: statusOf(event, payload) }),
    trusted: () => false,
    latestReply: async ({ terminal, sessionId }) => storedReply(terminal, sessionId),
  },
})
```

- **`detect`** (10 s) says whether the CLI is installed and signed in, its version, and the models, efforts and named
  `modes` to offer (a plugin may ask for a mode, `code` for Claude Code's Code Mode); `unusable: '<words>'` marks it failed with your words (a flag it needs is missing). Core keeps the answer and
  asks again at daemon start, on enable, on a settings save, on "Check again" and beside every start of the agent; a start
  never waits for it. A guest sees the agent's tab once the answer for that run says `signedIn: true`, or has no `signedIn`:
  what a signed-out CLI shows is the person's alone. An answer that fails or takes more than three seconds hides that run
  from guests for good, so keep `detect` quick. "Default"
  comes first in every list by itself, and a start may name only what your last answer listed.
- **`launch` and `resume`** (10 s) return the command line: `argv` (program first, one of your `run` entries), and
  optionally `env`, `sessionId`, `title`, `homeFiles` and `quietUntilPrompt`. The input names the project, folder,
  terminal, `model`, `effort`, `isolated`, `skills` (a folder to give the CLI, absent when isolated or empty), `home`
  (the folder core is about to build) and `hook`, the argv of `aloft hook`: wire your CLI's hooks to run it with the
  event name appended, each with a short timeout of its own (the bundled adapters give 5 s), quoted for a shell if the
  CLI runs hooks through one. A resume is never told a model or an effort, but is told the `mode`. Core refuses, naming what it refused: a
  program not in `run`; more than 256 arguments or 128 KiB, or a NUL; an env name a plugin's program may not set
  (`PATH`, `LD_*`, `DYLD_*`, `AGENTLOFT_*`, your home's variable), more than 64 or 32 KiB; the off switches refused
  anywhere: `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`,
  `--dangerously-bypass-hook-trust`, `--yolo` and `--allow-dangerously-skip-permissions`; `--permission-mode
  bypassPermissions`, `--sandbox`/`-s danger-full-access` and `--ask-for-approval`/`-a never` (the value next to it,
  after `=` or joined); `-c`/`--config` setting `sandbox_mode` to `danger-full-access` or `approval_policy` to `never`
  (quoted or not, a profile's too); a session id that is not `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`. Your env goes to the
  agent's terminal only, never to the store or a log. Core adds `PATH` (`<data>/bin`, which holds only agentloft's own
  `aloft`, then the login shell's), the home's variable and the terminal's token. Answer `quietUntilPrompt: true` when
  your CLI runs no hook before its first prompt, as Codex: until that run's first report, core shows it `waiting` once
  its terminal turns bracketed paste on (its prompt is up), so a text sent at once goes in as that prompt. Without it,
  such an agent stays `starting`, then `unknown`, and nothing is delivered to it.
- **`onHook`** gets `{ event, payload?, cut?, terminal, sessionId?, project }` and answers `{ status?, sessionId?,
  title? }`, in 1.5 s; a throw or a timeout answers nothing. Report only `busy`, `waiting` or `needsYou`: `starting`,
  `exited` and `unknown` are core's. There is no text in the answer, and `aloft hook` prints nothing, so a hook is never
  a way to write into the agent. `cut` means the payload was over 1 MiB and was left out; the event still counts. Ignore
  a subagent's events if your CLI sends them, except its questions to the person (a permission request, an elicitation,
  a question tool): report `needsYou` for one, and `busy` at that subagent's next tool use, since the person has
  answered it. The bundled adapters do. A hook your CLI runs with the first prompt rather than at its start (Codex's
  `SessionStart`) should name the session only: a `waiting` from it would end core's `busy` after the first text went
  in.
- **`trusted(folder)`** (2 s) says whether the agent's own config trusts the folder. It is asked only before an isolated
  start; anything but `true` refuses it. If your plugin cannot read the CLI's config (dot files and folders under the
  home are outside every plugin's reach), answer `false`.
- **`latestReply`** (5 s) answers `{ markdown, at, turnId }` or `null`. Keep the last reply from your Stop hook's
  payload in `ctx.storage`, keyed by terminal, with its session id; there is no transcript to read.
- **Isolated mode** is for a guest's work: no write tools, none of the person's MCP servers or settings, no skills.
  Check every flag it needs in your CLI's `--help` before you use it.
- **A version gate** helps: run `--help` once per program path and version, cache it in `ctx.storage`, and refuse
  with the missing flag's name (the bundled adapters fail `detect` with `unusable`).

**The home**, when your CLI reads its config from one folder: core builds it per terminal under
`<data>/agents/<adapter>/homes/<terminal>/`, outside your plugin's reach, and points `env` at it. Each `link` is a link
to the person's file or folder; each `copy` is that file byte for byte (a regular file of at most 1 MiB; a `.toml`'s
keys naming the person's folder are re-rooted, below); `skills` names the subfolder that gets the skill folder. An
isolated run gets the links only. `homeFiles` (`{ name, text }`, at most 16 and 256 KiB, relative names of at most 3
parts) add to it: a linked name is refused; a copied `.toml` is merged as TOML (your value wins on a key, and a table of
yours whose key names a path in the home replaces the copy's whole; a copy that does not parse refuses the start, with
words for the person); another copied name gets your text appended; any other name is created, 0600. Core re-makes only
these names at each start and keeps what the CLI writes there, so its sessions survive a resume; the home goes when the
tab closes. If one of your files lets the CLI run a command without asking the person, declare it: `home.allows` (only
`"aloft room"` exists), which the approval page puts in words (ADR 0045). `input.home` gives you the path before it is
built, its real path, for config that must name it. Before the merge, core re-roots a copied `.toml`'s keys that name a
path under the person's folder to the home, so a CLI that keys trust by path (Codex's hooks) keeps the person's trust
(ADR 0038).

**Skills**: core copies the `SKILL.md` folders of the plugins on in the project into one folder per adapter and
project (`<hash>/agentloft/skills/<plugin>.<skill>/`) and passes it as `input.skills`. Give it to your CLI as it takes
plugins or skills. Never write into the person's `~/.<cli>` or the project's own agent folder.

**Testing**: never run the real CLI in a test. Run a stand-in for it: `testkit/stand-in-agent` plays Claude
(`--as claude`), Codex (`--as codex`) or a plain agent for `test.agent`, with recorded `--help` texts and hook
payloads. Keep the pure part (argv, the hook map, `--help` parsing) in a module of its own and test it with `deno
test`; drive the rest through a daemon with the stand-in on its PATH.

**Known limits** (Step 3.4):
- Queued texts are kept in memory only: a daemon restart loses them, with no outcome.
- Core's `busy` after a delivery holds until your adapter reports again. A paste that starts no turn leaves the tab
  busy, with its queue shown and "Don't send them"; nothing times it out.
- After a Stop that fired while the daemon was down, `latestReply` is `null` until the next turn.
- Codex asks its trust question at each start for a folder the person never trusted in their own Codex: the answer
  lands in the home's `config.toml`, which core re-makes.
- An isolated Claude runs with `--restricted`, which ignores the person's settings: if they reach models only through
  their settings (a gateway), an isolated Claude cannot.
- The bundled adapters answer `trusted` with `false`, so every isolated start is refused with them.
- In Codex's default sandbox (`workspace-write`) a command Codex runs cannot connect to agentloft's local socket, and
  Codex drops variables named `*TOKEN*` from the commands it runs. `aloft room` runs outside the sandbox by a rule in
  the adapter's home (ADR 0045); any other `aloft` command of a Codex agent (a plugin's command, a send) works only
  outside the sandbox: with approvals `on-request` Codex asks to run it there, the person approves, and the daemon knows
  the agent by the process that called (ADR 0034).

## Pictures

Two pictures at the plugin's root, beside `plugin.json`, show a person what it is before they read a word. The manifest does not
name them, so a plugin with pictures installs in an older agentloft too.

| File | Where it shows | Size | At most |
|---|---|---|---|
| `card.png` | Settings › Plugins, small (96 by 60) in the list and larger at the head of the plugin's page | 1280 by 800; from 320 by 200 to 2560 by 1600 | 512 KiB |
| `screenshot.png` | the plugin's page, as wide as the page | 1600 by 1000; from 480 by 300 to 3840 by 2400, or upright | 2 MiB |

- **The card is drawn, not a picture of the screen:** one thing on a ground of the plugin's own colour, 16:10, still clear at 96 by
  60. Leave out words and other people's logos. It has no text for a screen reader: the name stands beside it. Without a card
  agentloft makes one from the manifest's icon.
- **The screenshot is the running plugin with made-up data:** no real names, folders or mails. It should be readable at half its size.
- PNG only, not animated, as real files in the plugin's folder: a link, another format under this name, or a picture past the limits
  counts as none. The plugin works all the same, and its log says why.
- A linked plugin's changed picture shows when the page is loaded again. An installed one's comes with its next version.
- Discover makes the cards of plugins that are not installed from their icons.

## Versions

Releases live in `sdk/releases/<version>/` (`view.js`, `editor.js` with its parts, types and licences in `editor/`,
`frame-links.js`, `al.css`, `plugin.d.ts`, `view.d.ts`, `editor.d.ts`, `api.json`, `manifest.schema.json`, `since.json`,
`index.json` with a sha256 a file and the editor's sizes). A released file never changes and
a released version never disappears; `/sdk/1/` serves the newest release of major 1. Until 1.0.0 is cut, that is the dev
release `1.0.0-dev`, which may still change.
