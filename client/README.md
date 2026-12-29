# client: the web client

The React single-page app the daemon serves (foundations §1). It is built to a static `dist/`, which the daemon embeds
at compile time, so a client always matches its daemon.

- `theme/`: the design system.
  - `al.css` is the component stylesheet, verbatim from `docs/ux/system`; plugins load the same file later.
  - `themes.json` holds the themes as data, light and dark, terminal palette included.
  - `theme-css.ts` compiles `themes.json` to `theme.css` with `light-dark()`.
  - `contrast.test.ts` holds every theme to the contrast rule.
- `public/boot.js` puts the stored theme and scheme on `<html>` before anything paints. It is the only classic
  script; the daemon's CSP allows scripts from files only.
- `src/` is the app. The terminal pieces it shares with `desktop/` are in `sdk/src/xterm/`.
- `src/browser/` is the Browser: `PageFrame.tsx` is a page and its controls, `WebFrame.tsx` a browser's frame for it
  (inside the daemon's `/page-frame`), `WebView.tsx` the desktop app's `<webview>`, `PageHost.tsx` the places a page is
  drawn over. Pages and plugin views are drawn by the same layer (`plugins/FrameLayer.tsx`), each kind its own.
- `src/files/` is a project's open file: `FilePane.tsx` the pane, `FileBar.tsx` core's bar over it, `bytes.ts` the reading
  (a token once, asked for anew when the file changed on the way), `PlainText.tsx` the text until a plugin's view shows
  it, `news.ts` the "new" mark on tabs an agent opened out of sight, `OpenWith.tsx` the question what opens it, and
  `system.ts` the system's app and Reveal, in the desktop app on this computer alone. What a person types is the window's, not the page's:
  `documents.ts` keeps it per file and saves it (`saving.ts`), by the rules of `typed.ts` (what is known of a text and of
  its file, and when there is a conflict; `documents.property.test.ts` tries them in random orders, `FILES_RUNS` and
  `FILES_SEED` say how many and from which), `drafts.ts` keeps what is not saved in IndexedDB, also when the file gets
  another name, `Unsaved.tsx` and `Compare.tsx` show the choice. `Trash.tsx` is the question before a plugin's
  `ctx.files.trash`. All of it is a chunk of its own; `held.ts` is its door for
  the main one.
- `src/main/` is the main window. A panel shows up to three things at once, each from its icon on the panel's strip (ADR
  0053): `shown.ts` holds the rules as plain functions, `panelStore.ts` what this window shows (kept in the browser's
  storage beside the sizes, `sizes.ts`; which panel holds what, and in which order, is the daemon's layout),
  `PanelStrip.tsx` and `stripDrag.ts` the icons and their drag, `things.tsx` a thing's name, marks and menu, `Panels.tsx`
  the panels. A plugin's view that came since this browser last looked opens nothing and is marked new (ADR 0072). The tabs are the head of the centre's card (ADR 0066): `TabLine.tsx` is the row with + and the count, `TabRow.tsx`
  the tabs in it. `Centre.tsx` draws it at every width; on a phone the card is only what is under it. There a panel covers all of
  the centre: `covered.ts` puts it away for a tab the person puts on show, and keeps the keys from a terminal under it. The agent keeps a minimum size (ADR 0054): `room.ts` works out from the window's size whether each open
  panel is beside the centre, over it or away, and how far its line may go. Nothing of that is stored; the pins are, with
  the rest. A panel over the centre is out of the grid's flow (`frame.css`), so the centre's terminal is not resized, and
  its pages are raised over the centre's in the frame layer, never moved in the page.
- `e2e/` runs the real daemon in a browser (Playwright): `fixture.ts` starts one on throwaway data, serving the client
  it embeds, and signs in through `aloft open --print`. Axe runs in both schemes; the CSP check in WebKit too.
- `test/` checks the dependency allowlist and the built `dist/`: no inline script, the stable theme paths, and the
  300 kB gzip budget of the main chunk.

From the repo root, after `pnpm install`:

```sh
pnpm -C client build       # dist/
pnpm -C client dev         # rebuild on save; run a debug daemon with --client-dir client/dist
pnpm -C client typecheck
pnpm -C client lint        # oxlint
pnpm -C client test        # builds, then Vitest
pnpm -C client e2e         # builds the client, then the daemon embedding it, then Playwright
```

Once, for the e2e run: `pnpm -C client exec playwright install chromium webkit`.

The Chromium project uses Playwright's `Desktop Chrome`, which sends a Windows user agent on every system, while
`navigator.platform` stays the real one (`MacIntel` on a Mac). A spec that needs to know the platform must not read one
signal and expect the app to have read the other: on CI's Mac runner they disagree.


## Plugin views in the e2e goals

Goals 13 to 20 (`e2e/goals/1[3-9]-*.spec.ts`, `20-plugin-screens.spec.ts`) drive the test plugins in `plugins/`
(see its README) through the real daemon. `e2e/goals/plugin-helpers.ts` starts a debug daemon with `--plugin-test`
(short idle, backoff and grace times), links the plugins as the trusted device (the data folder's `local-token`, the
way this machine's own window signs in), and runs the plugin's `probe` command to ask its backend what it saw. Only a
debug daemon takes `--plugin-test` and `file://` sources, so these goals run against `cargo build -p
agentloft-daemon`, never the release build.

The specs select by the hooks below. The clipboard's contents are read back in Chromium only; in WebKit the specs check
the notice and its button.

## Test hooks for plugins

Stable attributes a spec may select by; each is set by core, never by a plugin's page.

- A view's frame: `data-placement` (its placement id) on the element around it, and `data-view-state` (`loading`,
  `ready`, `restarting`, `stopped`, `left`) on its body. `data-plugin` comes with the view hosts.
- A plugin's button, wherever core draws it (a terminal's hover corner, a tab's menu, the switcher's row, a frame's
  header, an overlay's toolbar): `data-action="<plugin>/<action>"`. A group of them is named "From <plugin>".
- The palette's rows (role `option`): a plugin's reads "<Plugin> › <label>".
- Settings: `/settings/plugins`, `/settings/plugins/discover`, `/settings/plugin/<id>` (an installed plugin's page, or
  the index's entry); Settings › Keyboard › From plugins is `#kb-plugins`.
- The dialogs (install, update, grant, uninstall, the index) by their roles and the names the mock-ups give them; a
  plugin's notice is a toast reading "<Plugin>: <text>".
