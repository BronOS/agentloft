import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { joinAsGuest } from './pages.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(2)
})
test.afterAll(() => daemon?.stop())

test('typing shows the read-only notice; no + menu; no other project; no settings', async ({ context }) => {
  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project }))
  const terminal = guest.getByRole('main')
  await expect(terminal.locator('.xterm')).toBeVisible()

  await terminal.click()
  await guest.keyboard.type('ls')
  await expect(guest.getByText('Read only', { exact: true })).toBeVisible()
  await expect(guest.getByText(/lets you watch, not type/)).toBeVisible()

  await expect(guest.getByRole('button', { name: 'New tab' })).toHaveCount(0)
  await expect(guest.getByRole('button', { name: 'Settings' })).toHaveCount(0)
  await expect(guest.getByText('tidepool')).toHaveCount(0)

  // Settings is the owner's: a guest who goes there finds the sign-in page, not settings.
  await guest.goto(`${daemon.url}/settings`)
  await expect(guest.getByText('Sign in to agentloft')).toBeVisible()
  await expect(guest.getByRole('heading', { name: 'Appearance' })).toHaveCount(0)
  await expect(guest.getByRole('link', { name: 'Devices and guests' })).toHaveCount(0)
})

test('an "only these tabs" guest sees just those tabs', async ({ context }) => {
  const guest = await joinAsGuest(
    context,
    await daemon.invite({ project: seeded.project, scope: 'only', tabs: [seeded.tabs[1]!] }),
  )
  await expect(guest.getByRole('main', { name: 't2' })).toBeVisible()
  await expect(guest.getByText('t1', { exact: true })).toHaveCount(0)
})
