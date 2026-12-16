import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { joinAsGuest, signIn } from './pages.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(2)
})
test.afterAll(() => daemon?.stop())

test('a guest window and an owner window in one browser keep their roles', async ({ context, page }) => {
  await signIn(page, daemon)
  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: 'Sam' }))

  const keys = (p: typeof page) => p.evaluate(() => [localStorage.getItem('agentloft.owner'), localStorage.getItem('agentloft.guest')])
  const [owner, guestKey] = await keys(page)
  expect(owner).toBeTruthy()
  expect(guestKey).toBeTruthy()
  expect(owner).not.toBe(guestKey)
  expect(await context.cookies()).toEqual([])

  // Each window reloads into its own role.
  await page.reload()
  await expect(page.getByRole('navigation', { name: 'Open projects' })).toBeVisible()
  await expect(page.getByText('Guest · read only')).toHaveCount(0)
  await guest.reload()
  await expect(guest.getByText('Guest · read only')).toBeVisible()
  await expect(guest.getByRole('button', { name: 'Settings' })).toHaveCount(0)

  // The owner sees the guest watching.
  await expect(page.getByText('Sam is watching')).toBeVisible()
})

test('a used link is refused with the one text for spent links', async ({ page }) => {
  const link = await daemon.ownerLink()
  await page.goto(link)
  await expect(page.getByRole('navigation', { name: 'Open projects' })).toBeVisible()
  await page.evaluate(() => localStorage.clear())
  await page.goto(link)
  await expect(page.getByText('This sign-in link has expired or was already used')).toBeVisible()
  await expect(page).toHaveURL(`${daemon.url}/open`)
})

test('the owner stays signed in across a daemon restart', async ({ page }) => {
  await signIn(page, daemon)
  await daemon.restart()
  await expect(page.getByRole('navigation', { name: 'Open projects' })).toBeVisible({ timeout: 20_000 })
  await page.reload()
  await expect(page.getByRole('button', { name: 'New tab' })).toBeVisible()
})
