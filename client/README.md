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

The page hooks the specs read, and the client keeps:

- `data-placement="<n>"` on a view's box: the placement's number.
- `data-view-state` on the same box: `loading`, `ready`, `restarting`, `stopped` or `left` (the page navigated away).
- `data-plugin="<id>"` on what a plugin contributes (a view's box, a tab, a caption).
- `data-action="<plugin>/<action>"` on an action's button, wherever it is drawn.

The clipboard's contents are read back in Chromium only; in WebKit the specs check the notice and its button.
