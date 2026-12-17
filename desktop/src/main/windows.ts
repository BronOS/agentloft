// The app's windows: one factory, the only `new BrowserWindow` in the source. Every window is sandboxed, isolated and
// has no Node; it stays on its own origin (the confirmed daemon, or the first-run page's private scheme) and opens no
// other window. No frame inside it loads content of its own (it would share the page's origin and reach the bridge
// through `parent`). A link goes to the system only through the bridge's `openLink`, after a click.

import electron from 'electron'
import type { BrowserWindow, Rectangle, WebContents, WebPreferences } from 'electron'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { open } from 'node:fs/promises'
import { FIRST_RUN_ORIGIN, originOf } from './ipc.ts'

export type WindowKind = { kind: 'project'; project: ProjectId | null; port: number; bounds?: Rectangle } | { kind: 'firstRun' }

/** What every window's page gets: the sandbox, isolation, no Node anywhere, no webview, web security on. */
export function preferences(preload: string, args: string[] = []): WebPreferences {
  return {
    preload,
    ...(args.length ? { additionalArguments: args } : {}),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webviewTag: false,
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
  return o.project ? `http://localhost:${o.port}/p/${encodeURIComponent(o.project)}` : `http://localhost:${o.port}/`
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

/** A subframe may stay blank and nothing more: a page of the daemon's would be same-origin with the window's page, and
 * so could call `parent.agentloft` (an inline `srcdoc` loads with no navigation to refuse; the preload covers it).
 * Plugin views, a later step, come from another origin, sandboxed. The parameter is the window, for when that changes. */
export function frameMayShow(url: string, _o: WindowKind): boolean {
  return url === 'about:blank'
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

/** Keeps a window's page where it belongs: navigation, redirects and frames elsewhere, webviews and new windows are
 * all refused. */
export function guard(wc: Pick<WebContents, 'on' | 'setWindowOpenHandler'>, o: WindowKind): void {
  const stay = (e: { preventDefault(): void }, url: string) => {
    if (!mayShow(url, o)) e.preventDefault()
  }
  wc.on('will-navigate', stay)
  wc.on('will-redirect', stay)
  wc.on('will-frame-navigate', (e) => {
    if (e.isMainFrame ? !mayShow(e.url, o) : !frameMayShow(e.url, o)) e.preventDefault()
  })
  wc.on('will-attach-webview', (e) => e.preventDefault())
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
    const b = bounds && n(bounds.x) && n(bounds.y) && n(bounds.width) && n(bounds.height) ? (bounds as unknown as Rectangle) : undefined
    out.push(b ? { project, bounds: { x: b.x, y: b.y, width: b.width, height: b.height } } : { project })
  }
  return out
}

export interface Made {
  window: BrowserWindow
  kind: WindowKind
}

/** The one way a window is made. `preload` is the bridge for its kind; `args`, extra switches it reads from its
 * `process.argv`. */
export function makeWindow(o: WindowKind, preload: string, args: string[] = []): BrowserWindow {
  const size = o.kind === 'firstRun' ? { width: 760, height: 620 } : { width: 1280, height: 820 }
  const bounds = o.kind === 'project' ? o.bounds : undefined
  const w = new electron.BrowserWindow({
    ...size,
    ...(bounds ?? {}),
    minWidth: 520,
    minHeight: 360,
    show: false,
    title: 'agentloft',
    backgroundColor: '#16161a',
    autoHideMenuBar: true,
    webPreferences: preferences(preload, args),
  })
  guard(w.webContents, o)
  // Some window systems size a new window by its minimum: the remembered place is set again once it exists.
  if (bounds) w.setBounds(bounds)
  w.once('ready-to-show', () => w.show())
  void w.loadURL(startUrl(o)).catch(() => {})
  return w
}
