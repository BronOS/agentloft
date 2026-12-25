// The Browser's pages in the app: a `<webview>` in a project window (ADR 0042). The window's page asks for one; main
// decides. It attaches only for an address the daemon holds for a page of that window's project, in the Browser's own
// session, with preferences main sets itself. What the page inside may do is ADR 0013's: web addresses only, new
// windows in the system's browser, no permission, a download only on the person's click and through the save dialog.

import type { Session, WebContents, WebPreferences } from 'electron'
import { BROWSER_PARTITION } from '@agentloft/sdk/bridge.ts'
import type { PageInfo } from '@agentloft/sdk/protocol.gen.ts'
import { linkTarget } from './ipc.ts'

/** A file's address: this machine, then the 32-digit key of the device it was given to. */
const FILE_PAGE = /^http:\/\/localhost:\d+\/[0-9a-f]{32}\//

export const isFilePage = (url: string): boolean => FILE_PAGE.test(url)

/** An address a page may be at: the web's, without a name and password in it. */
export function isWeb(url: string): boolean {
  try {
    const u = new URL(url)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === ''
  } catch {
    return false
  }
}

const href = (url: string): string | null => {
  try {
    return new URL(url).href
  } catch {
    return null
  }
}

/** Whether a `<webview>` asked for with these attributes is one of the pages: the Browser's session, and an address the
 * daemon holds (a file's is known by its form: main never sees another window's key). */
export function mayAttach(params: Record<string, string>, pages: readonly Pick<PageInfo, 'address'>[]): boolean {
  const { src = '', partition } = params
  if (partition !== BROWSER_PARTITION || !isWeb(src)) return false
  if (isFilePage(src)) return pages.some((p) => p.address !== '' && !isWeb(p.address))
  return pages.some((p) => isWeb(p.address) && href(p.address) === href(src))
}

/** Sets a page's preferences, whatever the window asked for. */
export function lockGuest(p: WebPreferences): void {
  delete p.preload
  delete p.additionalArguments
  Object.assign(p, {
    partition: BROWSER_PARTITION,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    plugins: false,
    spellcheck: false,
    safeDialogs: true,
  } satisfies WebPreferences)
}

/** How long after a press or a key what a page does is still the person's act. */
const ACT_MS = 1000
const acts = new WeakMap<object, number>()

/** Whether the person pressed or typed in this page a moment ago. */
export const acted = (wc: object, now = Date.now()): boolean => now - (acts.get(wc) ?? -Infinity) <= ACT_MS

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/** Whether a page at `from` may go to `to`. A file's page may hold what the person would not send anywhere: it leaves
 * for another address only on their act. `files` holds the origins that served this view a file: a page can rewrite the
 * rest of its own address, never its origin. */
export function mayGo(from: string, to: string, person: boolean, files: ReadonlySet<string>): boolean {
  if (!isWeb(to)) return false
  const at = originOf(from)
  return person || at === originOf(to) || !(isFilePage(from) || (at !== null && files.has(at)))
}

/** Keys that do nothing in a page by themselves. */
const MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'Meta'])
/** Ctrl+Tab is the window's, never an act in the page. */
const switches = (k: { key: string; control: boolean; alt: boolean; meta: boolean }) => k.key === 'Tab' && k.control && !k.alt && !k.meta

type Guest = Pick<WebContents, 'on' | 'setWindowOpenHandler' | 'getURL' | 'stop'>

/** Keeps a page to what it may do. `outside` opens a link in the system's browser. */
export function guardGuest(wc: Guest, outside: (url: string) => void, now: () => number = Date.now): void {
  const act = () => void acts.set(wc, now())
  const person = () => acted(wc, now())
  const files = new Set<string>()
  // As the daemon served it, before the page could rewrite its address.
  wc.on('did-navigate', (_e, url) => {
    const at = isFilePage(url) ? originOf(url) : null
    if (at !== null) files.add(at)
  })
  wc.on('before-mouse-event', (_e, m) => {
    if (m.type === 'mouseDown') act()
  })
  wc.on('before-input-event', (_e, k) => {
    if (k.type === 'keyDown' && !MODIFIERS.has(k.key) && !switches(k)) act()
  })
  const leave = (url: string) => {
    const target = person() ? linkTarget(url) : null
    if (target) outside(target)
  }
  wc.on('will-navigate', (e) => {
    if (mayGo(wc.getURL(), e.url, person(), files)) return
    e.preventDefault()
    // A mail link: the system's.
    if (!isWeb(e.url)) leave(e.url)
  })
  wc.on('will-redirect', (e) => {
    if (e.isMainFrame && !isWeb(e.url)) e.preventDefault()
  })
  // The window's own script can name any address (`loadURL`), past the event above.
  wc.on('did-start-navigation', (e) => {
    if (e.isMainFrame && !isWeb(e.url) && e.url !== 'about:blank') wc.stop()
  })
  wc.on('will-attach-webview', (e) => e.preventDefault())
  wc.setWindowOpenHandler(({ url }) => {
    leave(url)
    return { action: 'deny' }
  })
}

type Keys = Pick<WebContents, 'on'>

/** Tells the window of Ctrl+Tab pressed inside a page, which otherwise keeps every key: the switcher opens and takes the
 * keys. Ctrl may be let go before it has them, so that is told too. */
export function passSwitchKey(page: Keys, tell: (what: 'nextTab' | 'previousTab' | 'up') => void): void {
  let held = false
  page.on('before-input-event', (e, k) => {
    if (k.type === 'keyDown' && switches(k)) {
      e.preventDefault()
      held = true
      tell(k.shift ? 'previousTab' : 'nextTab')
    } else if (k.key === 'Control') {
      if (held && k.type === 'keyUp') tell('up')
      held = false
    }
  })
}

/** Whether a page's request may go out: never to agentloft itself, nor to this machine's files past the daemon. */
export function guestRequestAllowed(url: string, daemonPort: number | null): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol === 'file:') return false
  const here = u.hostname === 'localhost' || u.hostname.endsWith('.localhost') || u.hostname === '[::1]' || /^127\./.test(u.hostname) || u.hostname === '0.0.0.0'
  return !(here && daemonPort !== null && Number(u.port) === daemonPort)
}

/** Sets up the Browser's own session: no permission, no device, nothing of agentloft's or of the disk. */
export function guardSession(s: Session, daemonPort: () => number | null): void {
  s.setPermissionRequestHandler((_wc, _permission, cb) => cb(false))
  s.setPermissionCheckHandler(() => false)
  s.setDevicePermissionHandler(() => false)
  s.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !guestRequestAllowed(d.url, daemonPort()) }))
  // One the person asked for goes on to the system's save dialog, Electron's own default.
  s.on('will-download', (e, _item, wc) => {
    if (!wc || !acted(wc)) e.preventDefault()
  })
}
