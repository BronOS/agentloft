// The app's windows: one factory, the only `new BrowserWindow` in the source. Every window is sandboxed, isolated and
// has no Node; it stays on its own origin (the confirmed daemon, or the first-run page's private scheme) and opens no
// other window. No frame inside it loads content of the window's own origin (it would reach the bridge through
// `parent`): a frame shows only a plugin page, sandboxed and so opaque, and cannot navigate away from it. A link goes to
// the system only through the bridge's `openLink`, after a click.

import electron from 'electron'
import type { BrowserWindow, BrowserWindowConstructorOptions, Rectangle, WebContents, WebPreferences } from 'electron'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { mkdir, open, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { FIRST_RUN_ORIGIN, originOf } from './ipc.ts'
import { lockGuest } from './pages.ts'
import { watchPresses } from './presses.ts'

/** `terminal`: the project's tab it opens on. */
export type WindowKind = { kind: 'project'; project: ProjectId | null; port: number; terminal?: number; bounds?: Rectangle } | { kind: 'firstRun' }

/** What every window's page gets: the sandbox, isolation, no Node anywhere, web security on. `pages`: a project window,
 * whose Browser shows its pages in a `<webview>` that main vets (`pages.ts`). */
export function preferences(preload: string, args: string[] = [], pages = false): WebPreferences {
  return {
    preload,
    ...(args.length ? { additionalArguments: args } : {}),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webviewTag: pages,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    safeDialogs: true,
  }
}

/** The first page a window loads. */
export function startUrl(o: WindowKind): string {
  if (o.kind === 'firstRun') return `${FIRST_RUN_ORIGIN}/index.html`
  if (!o.project) return `http://localhost:${o.port}/`
  const tab = o.terminal === undefined ? '' : `/t/${o.terminal}`
  return `http://localhost:${o.port}/p/${encodeURIComponent(o.project)}${tab}`
}

/** Whether a window of this kind may show `url`: its own origin only, and never a sign-in or invite link (those
 * belong in the person's browser). */
export function mayShow(url: string, o: WindowKind): boolean {
  const origin = originOf(url)
  if (o.kind === 'firstRun') return origin === FIRST_RUN_ORIGIN
  if (origin !== `http://localhost:${o.port}`) return false
  const path = new URL(url).pathname
  return !/^\/(open|join)(\/|$)/.test(path)
}

/** A plugin page's address on the daemon: `/v/<ticket>/<plugin>@<version>/<file>`. The client frames it sandboxed
 * (`allow-scripts` only), so its origin is opaque, and the daemon serves it with a CSP that starts `sandbox`. */
export function isViewUrl(url: string, o: WindowKind): boolean {
  if (o.kind !== 'project') return false
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  return u.origin === `http://localhost:${o.port}` && /^\/v\/[^/.][^/]*\/[^/@.][^/@]*@[^/.][^/]*\/[^.]/.test(u.pathname)
}

/** What a frame inside a window may show. Blank; a plugin page of the daemon's (opaque in its sandbox, so it cannot
 * reach `parent.agentloft`); and inside a plugin page only, an inline `srcdoc` document (a mail's original), which
 * inherits the page's sandbox. A page of the daemon's own would share the window's origin: never. Every other address
 * is refused, so a plugin page cannot navigate itself away and carry what it shows with it. `parent`: the address of
 * the frame that holds this one (the window's page for a top-level frame). */
export function frameMayShow(url: string, o: WindowKind, parent: string | null = null): boolean {
  if (url === 'about:blank') return true
  if (url === 'about:srcdoc') return parent !== null && isViewUrl(parent, o)
  return isViewUrl(url, o)
}

/** Whether a request may leave the app: a page or a WebSocket only to the confirmed daemon, and to nothing while
 * there is none (its port is anyone's then). The first-run page's scheme and what a page makes itself (`data:`,
 * `blob:`) are not the network; the navigation guards cover them. */
export function requestAllowed(url: string, daemonOrigin: string | null): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  const web = { 'http:': 'http:', 'ws:': 'http:', 'https:': 'https:', 'wss:': 'https:' }[u.protocol]
  if (web === undefined) return true
  return daemonOrigin !== null && `${web}//${u.host}` === daemonOrigin
}

/** The one permission a page gets: the clipboard, for the confirmed daemon's own page. */
export function permitted(permission: string, requestingUrl: string, daemonOrigin: string | null): boolean {
  if (permission !== 'clipboard-read' && permission !== 'clipboard-sanitized-write') return false
  return daemonOrigin !== null && originOf(requestingUrl) === daemonOrigin
}

/** Keeps a window's page where it belongs: navigation, redirects and frames elsewhere and new windows are all refused,
 * and so is every webview that is not a page of the Browser (`mayAttach`). */
export function guard(wc: Pick<WebContents, 'on' | 'setWindowOpenHandler'>, o: WindowKind, attach: (params: Record<string, string>) => boolean = () => false): void {
  const stay = (e: { preventDefault(): void }, url: string) => {
    if (!mayShow(url, o)) e.preventDefault()
  }
  wc.on('will-navigate', stay)
  wc.on('will-redirect', stay)
  wc.on('will-frame-navigate', (e) => {
    if (e.isMainFrame ? !mayShow(e.url, o) : !frameMayShow(e.url, o, e.frame?.parent?.url ?? null)) e.preventDefault()
  })
  wc.on('will-attach-webview', (e, prefs, params) => {
    if (o.kind !== 'project' || !attach(params)) return e.preventDefault()
    lockGuest(prefs)
  })
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
}

/** The project a daemon page shows, from its URL. */
export function projectOf(url: string): ProjectId | null {
  try {
    const m = /^\/p\/([^/]+)/.exec(new URL(url).pathname)
    return m ? decodeURIComponent(m[1]!) : null
  } catch {
    return null
  }
}

/** A remembered window. */
export interface Saved {
  project: ProjectId | null
  bounds?: Rectangle
}

/** Whether a remembered window would be within reach: enough of it on one of the displays there are now (a work area
 * each), so that its title bar can be grabbed. A window last on an unplugged display opens where the system puts it.
 * Displays too small to be real (a headless run reports 1×1) say nothing: with none other, the place is kept. */
export function onScreen(b: Rectangle, areas: readonly Rectangle[]): boolean {
  if (b.width <= 0 || b.height <= 0) return false
  const real = areas.filter((a) => a.width >= 200 && a.height >= 200)
  if (real.length === 0) return true
  // Its top 50 px (where the title bar is) inside one work area, and 100 px of its width: its bottom on screen is not
  // enough, its title bar could be above the top edge.
  const top = Math.min(50, b.height)
  return real.some((a) => {
    const w = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x)
    return w >= Math.min(100, b.width) && b.y >= a.y && b.y + top <= a.y + a.height
  })
}

/** Writes the list whole: a temporary file beside it, then a rename, so a reader never sees half of one. */
export async function writeSaved(path: string, list: readonly Saved[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(list) + '\n', { mode: 0o600 })
  await rename(tmp, path)
}

/** `windows.json`'s one writer: a window moved or resized many times is one write of the last list, `delayMs` later,
 * and writes never overlap. `flush` writes what is pending (or `list`) now. */
export function windowSaver(path: string, write: (path: string, list: readonly Saved[]) => Promise<void> = writeSaved, delayMs = 300) {
  let timer: ReturnType<typeof setTimeout> | null = null
  let pending: readonly Saved[] | null = null
  let chain: Promise<void> = Promise.resolve()
  const run = (): Promise<void> => {
    if (timer) clearTimeout(timer)
    timer = null
    const list = pending
    pending = null
    if (list) chain = chain.then(() => write(path, list)).catch(() => {})
    return chain
  }
  return {
    save(list: readonly Saved[]): void {
      pending = list
      timer ??= setTimeout(() => void run(), delayMs)
    },
    flush(list?: readonly Saved[]): Promise<void> {
      if (list) pending = list
      return run()
    },
  }
}

/** `windows.json` from disk: only when it is small (32 windows fit in a few KB), else nothing is remembered. */
export async function readSaved(path: string, max = 64 * 1024): Promise<Saved[]> {
  let f
  try {
    f = await open(path, 'r')
  } catch {
    return []
  }
  try {
    if ((await f.stat()).size > max) return []
    const buf = Buffer.alloc(max + 1)
    const { bytesRead } = await f.read(buf, 0, buf.length, 0)
    return bytesRead > max ? [] : parseSaved(buf.subarray(0, bytesRead).toString('utf8'))
  } catch {
    return []
  } finally {
    await f.close()
  }
}

/** `windows.json`, read strictly: at most 32 windows; anything else is dropped. */
export function parseSaved(text: string): Saved[] {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(v)) return []
  const n = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && Math.abs(x) < 100_000
  const out: Saved[] = []
  for (const w of v.slice(0, 32)) {
    if (typeof w !== 'object' || w === null) continue
    const { project, bounds } = w as { project?: unknown; bounds?: Record<string, unknown> }
    if (project !== null && !(typeof project === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(project))) continue
    const size = (x: unknown) => n(x) && (x as number) > 0
    const b = bounds && n(bounds.x) && n(bounds.y) && size(bounds.width) && size(bounds.height) ? (bounds as unknown as Rectangle) : undefined
    out.push(b ? { project, bounds: { x: b.x, y: b.y, width: b.width, height: b.height } } : { project })
  }
  return out
}

export interface Made {
  window: BrowserWindow
  kind: WindowKind
}

/** How a window is framed. On macOS a project window hides the system's title bar and keeps its window buttons,
 * inset where the page's title row leaves them room (client/src/app.css): that row is the title bar, and it drags the
 * window. The first run keeps the system's, and so does Linux: Hyprland draws none, and GNOME or KDE keep their own
 * buttons. */
export function frameOf(o: WindowKind, platform: NodeJS.Platform): Partial<BrowserWindowConstructorOptions> {
  if (o.kind !== 'project' || platform !== 'darwin') return {}
  return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 13 } }
}

/** The one way a window is made. `preload` is the bridge for its kind; `args`, extra switches it reads from its
 * `process.argv`; `attach`, whether the window's page may have this webview. */
export function makeWindow(o: WindowKind, preload: string, args: string[] = [], attach?: (page: string, params: Record<string, string>) => boolean): BrowserWindow {
  // The first run shows its whole page at once (docs/ux/screens/desktop.html), each of its steps; it is a short form, so
  // it may not be made smaller than that.
  const first = o.kind === 'firstRun'
  const size = first ? { width: 760, height: 640 } : { width: 1280, height: 820 }
  const bounds = o.kind === 'project' ? o.bounds : undefined
  const w = new electron.BrowserWindow({
    ...size,
    ...(bounds ?? {}),
    minWidth: first ? 600 : 520,
    minHeight: first ? 600 : 360,
    show: false,
    title: 'agentloft',
    backgroundColor: '#16161a',
    autoHideMenuBar: true,
    ...frameOf(o, process.platform),
    webPreferences: preferences(preload, args, o.kind === 'project'),
  })
  guard(w.webContents, o, (params) => attach?.(w.webContents.getURL(), params) ?? false)
  w.webContents.on('did-attach-webview', (_e, guest) => watchPresses(guest, () => w.getContentBounds(), Date.now, w.webContents))
  watchPresses(w.webContents, () => w.getContentBounds())
  // Some window systems size a new window by its minimum: the remembered place is set again once it exists.
  if (bounds) w.setBounds(bounds)
  else w.setSize(size.width, size.height)
  w.once('ready-to-show', () => w.show())
  void w.loadURL(startUrl(o)).catch(() => {})
  return w
}
