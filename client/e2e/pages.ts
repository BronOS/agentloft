// What the specs do in the page: sign in, open a guest window, watch the socket.

import { expect, type BrowserContext, type Page } from '@playwright/test'
import type { Daemon } from './fixture.ts'

/** Signs the browser in as the owner through a fresh link; ends on the main window. */
export async function signIn(page: Page, daemon: Daemon) {
  await page.goto(await daemon.ownerLink())
  await expect(page).toHaveURL(new RegExp(`^${daemon.url}/(p/.*)?$`))
  await expect(page.getByRole('navigation', { name: 'Open projects' })).toBeVisible()
}

/** Opens an invite in a new window of the same browser; ends on the guest view. */
export async function joinAsGuest(context: BrowserContext, link: string) {
  const page = await context.newPage()
  await page.goto(link)
  await expect(page).toHaveURL(/\/guest(\/t\/\d+)?$/)
  await expect(page.getByText('Guest · read only')).toBeVisible()
  return page
}

/** Counts the requests the page sends on its socket, by method, passing everything through to the daemon. */
export async function watchSocket(page: Page) {
  const sent: string[] = []
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      if (typeof m === 'string') {
        const method = (JSON.parse(m) as { method?: string }).method
        if (method) sent.push(method)
      }
      server.send(m)
    })
  })
  return { count: (method: string) => sent.filter((m) => m === method).length }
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
