// The app's windows: one factory, the only `new BrowserWindow` in the source. Every window is sandboxed, isolated and
// has no Node; it stays on its own origin (the confirmed daemon, or the first-run page's private scheme), opens no
// other window, and hands only web and mail links to the system.

import electron from 'electron'
import type { BrowserWindow, Rectangle, WebPreferences } from 'electron'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { FIRST_RUN_ORIGIN, originOf } from './ipc.ts'

export type WindowKind = { kind: 'project'; project: ProjectId | null; port: number; bounds?: Rectangle } | { kind: 'firstRun' }

/** What every window's page gets: the sandbox, isolation, no Node anywhere, no webview, web security on. */
export function preferences(preload: string): WebPreferences {
  return {
    preload,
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

/** A subframe may load nothing but blank and inline documents of the window's own page. */
export function frameMayShow(url: string, o: WindowKind): boolean {
  return url === 'about:blank' || url === 'about:srcdoc' || mayShow(url, o)
}

/** Links the system may open: web and mail, nothing that runs or reaches files (`file:`, `smb:`, `javascript:`). */
export function external(url: string): boolean {
  try {
    return ['https:', 'http:', 'mailto:'].includes(new URL(url).protocol)
  } catch {
    return false
  }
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

/** The one way a window is made. `preload` is the bridge for its kind. */
export function makeWindow(o: WindowKind, preload: string): BrowserWindow {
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
    webPreferences: preferences(preload),
  })
  const wc = w.webContents
  const guard = (e: { preventDefault(): void }, url: string) => {
    if (!mayShow(url, o)) e.preventDefault()
  }
  wc.on('will-navigate', guard)
  wc.on('will-redirect', guard)
  wc.on('will-frame-navigate', (e) => {
    if (e.isMainFrame ? !mayShow(e.url, o) : !frameMayShow(e.url, o)) e.preventDefault()
  })
  wc.on('will-attach-webview', (e) => e.preventDefault())
  wc.setWindowOpenHandler(({ url }) => {
    if (o.kind === 'project' && external(url)) void electron.shell.openExternal(url)
    return { action: 'deny' }
  })
  // Some window systems size a new window by its minimum: the remembered place is set again once it exists.
  if (bounds) w.setBounds(bounds)
  w.once('ready-to-show', () => w.show())
  void w.loadURL(startUrl(o)).catch(() => {})
  return w
}
