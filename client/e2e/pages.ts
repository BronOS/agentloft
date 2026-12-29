// What the specs do in the page: sign in, open a guest window, watch the socket.

import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test'
import type { ClientSettings } from '@agentloft/sdk/client-settings.ts'
import type { FileInfo, FilesOpened } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from './fixture.ts'

const ctrl = new WeakSet<Daemon>()

/** The same keys in every browser and on every CI host: whoever signs in to `daemon` from now on has the Ctrl scheme,
 * on Macs and elsewhere. Each spec that presses a core key calls this first. */
export function ctrlKeysEverywhere(daemon: Daemon): void {
  ctrl.add(daemon)
}

/** Sets this browser's own settings, as its Settings would: in the pages open now, and in those it opens later (once:
 * what a page changes after that stays). */
export async function ownSettings(context: BrowserContext, change: Partial<ClientSettings>): Promise<void> {
  const args = [change, `e2e-${Math.random()}`] as const
  await context.addInitScript(setInPage, args)
  for (const page of context.pages()) if (page.url().startsWith('http')) await page.evaluate(setInPage, args)
}

/** Runs in the page: `mark` says it was done there. */
function setInPage([change, mark]: readonly [Partial<ClientSettings>, string]): void {
  // Only the window itself: a sandboxed view's frame has no storage.
  if (window !== window.top || !location.origin.startsWith('http') || localStorage.getItem(mark)) return
  localStorage.setItem(mark, '1')
  localStorage.setItem('agentloft.client', JSON.stringify({ ...JSON.parse(localStorage.getItem('agentloft.client') ?? '{}'), ...change }))
  dispatchEvent(new StorageEvent('storage', { key: 'agentloft.client' }))
}

/** The scheme `ctrlKeysEverywhere` asked for, before the first page loads. */
export async function schemeFor(context: BrowserContext, daemon: Daemon): Promise<void> {
  if (ctrl.has(daemon)) await ownSettings(context, { preset: 'ctrl' })
}

/** Signs the browser in as the owner through a fresh link; ends on the main window. */
export async function signIn(page: Page, daemon: Daemon) {
  await schemeFor(page.context(), daemon)
  await page.goto(await daemon.ownerLink())
  await expect(page).toHaveURL(new RegExp(`^${daemon.url}/(p/.*)?$`))
  await expect(page.getByRole('banner')).toBeVisible()
  // Laid out in the app's fonts, not the fallbacks shown while they load: measurements follow from here.
  await page.evaluate(async () => void (await document.fonts.ready))
}

/** The terminal on show (the window's main card), or the pane or panel whose title is `title`. */
export function screen(page: Page, title?: string): Locator {
  if (title === undefined) return page.getByRole('main')
  return page
    .getByRole('group', { name: title, exact: true })
    .or(page.getByRole('main', { name: title, exact: true }))
    .or(page.getByRole('region', { name: title, exact: true }))
    .or(page.getByRole('complementary', { name: title, exact: true }))
}

/** Opens an invite in a new window of the same browser; ends on the guest view. */
export async function joinAsGuest(context: BrowserContext, link: string) {
  const page = await context.newPage()
  await page.goto(link)
  await expect(page).toHaveURL(/\/guest(\/t\/\d+)?$/)
  await expect(page.getByText('Guest · read only')).toBeVisible()
  return page
}

type Wire = { type?: string; id?: number; method?: string; topic?: string; result?: unknown; data?: unknown }
type Size = { terminal?: number; cols: number; rows: number; owner: number | null }

/** Watches the page's socket, passing everything through to the daemon: the requests it sends, by method, and the
 * size its shown terminal was last given (by an attach or a size event). */
export async function watchSocket(page: Page) {
  const sent: string[] = []
  const methods = new Map<number, string>()
  let size: Size | null = null
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      if (typeof m === 'string') {
        const msg = JSON.parse(m) as Wire
        if (msg.method) sent.push(msg.method)
        if (msg.method && msg.id !== undefined) methods.set(msg.id, msg.method)
      }
      server.send(m)
    })
    server.onMessage((m) => {
      if (typeof m === 'string') {
        const msg = JSON.parse(m) as Wire
        if (msg.type === 'response' && msg.id !== undefined && methods.get(msg.id) === 'terminal.attach') size = msg.result as Size
        if (msg.type === 'event' && msg.topic === 'terminal.size') size = msg.data as Size
      }
      ws.send(m)
    })
  })
  return { count: (method: string) => sent.filter((m) => m === method).length, size: () => size }
}

/** Records CSP violations in the page, from the first script on. */
export async function recordViolations(page: Page) {
  const seen: string[] = []
  await page.exposeFunction('reportViolation', (v: string) => seen.push(v))
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      ;(window as unknown as { reportViolation(v: string): void }).reportViolation(
        `${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`,
      )
    })
  })
  page.on('console', (m) => {
    if (/Content.Security.Policy|Trusted Type/i.test(m.text())) seen.push(m.text())
  })
  return seen
}

/** The pane a file opened in. */
export function paneOf(opened: FilesOpened): FileInfo {
  if (opened.kind !== 'file') throw new Error(`it opened in no pane: ${opened.kind}`)
  return opened.file
}
