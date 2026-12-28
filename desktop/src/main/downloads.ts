// The one download each kind of project window has: a file, or a folder as a .zip, that its own daemon gives it
// (`/d/<token>`), right after the person pressed something in that window. It goes to the system's save dialog and is
// never opened. What a daemon elsewhere sends is not trusted: only so much, only so often, under a name made plain.
// Every other download of these sessions is refused (ADR 0058; docs/design/020-files/design.md, section 8).

import { join } from 'node:path'
import type { BrowserWindow, DownloadItem, Session, WebContents } from 'electron'
import { webOrigin } from './daemons.ts'
import { EVENTS } from './ipc.ts'

/** How long a press explains a download. The page asks again for one that took longer to get ready. */
export const ACT_MS = 5000
export const RATE = 3
export const RATE_MS = 10_000
export const MOST = 4 * 1024 ** 3
const NAME_BYTES = 200

const acts = new WeakMap<object, number>()

/** Keeps when the person last pressed in this window: the mouse, or a key that presses a button. Main sees both before
 * the page does, a plugin's frame included, so no page can say it for them. */
export function watchActs(wc: Pick<WebContents, 'on'>, now: () => number = Date.now): void {
  const act = () => void acts.set(wc, now())
  wc.on('before-mouse-event', (_e, m) => {
    if (m.type === 'mouseDown') act()
  })
  wc.on('before-input-event', (_e, k) => {
    if (k.type === 'keyDown' && !k.isAutoRepeat && (k.key === 'Enter' || k.key === ' ')) act()
  })
}

/** The name the save dialog starts with: one plain line, no folder, not hidden, with its ending kept. */
export function safeName(given: string): string {
  const plain = given
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '')
    .replace(/[/\\:]/g, '_')
    .trim()
    .replace(/^\.+/, '')
  const dot = plain.lastIndexOf('.')
  const end = dot > 0 && plain.length - dot <= 16 ? plain.slice(dot) : ''
  let body = [...plain.slice(0, plain.length - end.length)]
  if (Buffer.byteLength(plain) > NAME_BYTES) {
    let room = NAME_BYTES - Buffer.byteLength(end)
    body = body.filter((c) => (room -= Buffer.byteLength(c)) >= 0)
  }
  return body.join('') + end || 'download'
}

/** Whether this is the address of a download of the daemon at `origin`, asked for by its own page. */
export function isOwn(item: Pick<DownloadItem, 'getURL' | 'getURLChain' | 'getInitiatorOrigin'>, origin: string | null): boolean {
  const url = item.getURL()
  // A redirect makes the chain longer; a plugin's frame, or a site framed there, has an origin of its own.
  if (origin === null || webOrigin(url) !== origin || item.getInitiatorOrigin() !== origin || item.getURLChain().length > 1) return false
  return url.startsWith(`${origin}/d/`) && /^[A-Za-z0-9_-]{43}$/.test(url.slice(origin.length + 3))
}

export interface DownloadDeps {
  /** The daemon this session is for; null while it is not known to be there. */
  origin: () => string | null
  /** The project window on that daemon that these contents are, if the person can see it. */
  window: (wc: WebContents) => BrowserWindow | null
  /** On another computer: the limits hold. */
  elsewhere: boolean
  /** The person's folder for downloads. */
  folder: () => string
  say: (w: BrowserWindow, message: string, detail: string) => Promise<unknown>
  now?: () => number
}

/** The session's rule for downloads. */
export function guardDownloads(s: Pick<Session, 'on'>, d: DownloadDeps): void {
  const now = d.now ?? Date.now
  let running = false
  let started: number[] = []
  let saying = false
  s.on('will-download', (e, item, wc) => {
    const w = wc && isOwn(item, d.origin()) ? d.window(wc) : null
    if (!w) return e.preventDefault()
    if (now() - (acts.get(wc) ?? -Infinity) > ACT_MS) {
      e.preventDefault()
      // The person may have pressed in a way the app does not see. Its page says so: a page cannot make the app talk.
      return wc.send(EVENTS.downloadRefused, new URL(item.getURL()).pathname.slice(3))
    }
    // One press, one download, or one word on why not.
    acts.delete(wc)
    const name = safeName(item.getFilename())
    const refuse = (why: string) => {
      if (saying || w.isDestroyed()) return
      saying = true
      void d
        .say(w, `“${name}” was not downloaded`, why)
        .catch(() => {})
        .finally(() => (saying = false))
    }
    if (d.elsewhere) {
      started = started.filter((t) => now() - t < RATE_MS)
      const why = running
        ? 'Another download from that computer is still running. Wait for it, or cancel it.'
        : started.length >= RATE
          ? 'That computer sent several downloads in a few seconds. Wait a moment, then try again.'
          : item.getTotalBytes() > MOST
            ? TOO_BIG
            : null
      if (why) {
        e.preventDefault()
        return refuse(why)
      }
      started.push(now())
      running = true
    }
    // No path is set, so the system's dialog asks for one.
    item.setSaveDialogOptions({ defaultPath: join(d.folder(), name) })
    item.on('updated', (_e, state) => {
      // Its token is spent, so it cannot go on.
      if (state === 'interrupted') return item.cancel()
      // What it said of its size may not be so.
      if (!d.elsewhere || item.getReceivedBytes() <= MOST) return
      item.cancel()
      refuse(TOO_BIG)
    })
    item.once('done', () => (running = false))
  })
}

const TOO_BIG = 'It is over 4 GB, the most a window on another computer may download.'
