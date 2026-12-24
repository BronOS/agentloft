import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { joinAsGuest, recordViolations, signIn } from './pages.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(2)
})
test.afterAll(() => daemon?.stop())

test('no CSP violation on any page', async ({ context, page }) => {
  const seen = await recordViolations(page)
  await page.goto(`${daemon.url}/`)
  await expect(page.getByText(/aloft open/).first()).toBeVisible()
  await page.goto(`${daemon.url}/open#not-a-real-secret-at-all`)
  await expect(page.getByText(/expired or was already used/)).toBeVisible()

  await signIn(page, daemon)
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()
  for (const section of ['appearance', 'keyboard', 'new-tab', 'access', 'projects']) {
    await page.goto(`${daemon.url}/settings/${section}`)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  }
  await page.goto(`${daemon.url}/settings/access`)
  await page.getByRole('button', { name: 'Invite a guest…' }).first().click()
  await expect(page.getByRole('dialog')).toBeVisible()

  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project }))
  const guestSeen = await recordViolations(guest)
  await guest.reload()
  await expect(guest.getByRole('main').locator('.xterm')).toBeVisible()

  expect(seen).toEqual([])
  expect(guestSeen).toEqual([])
})
