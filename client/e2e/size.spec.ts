import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn, watchSocket } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(0)
})
test.afterAll(() => daemon?.stop())

test('on a fresh page, a new shell tab gets the size of the pane', async ({ page }) => {
  const socket = await watchSocket(page)
  await signIn(page, daemon)
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: /Shell/ }).click()

  const screen = page.getByRole('main').locator('.xterm-screen')
  await expect(screen).toBeVisible()
  // The pane's size in cells, as the page measures it, is the size the terminal ends up with.
  await expect.poll(() => socket.size()?.cols ?? 0).toBeGreaterThan(40)
  await expect.poll(() => socket.size()?.rows ?? 0).toBeGreaterThan(10)
  const pane = (await page.getByRole('main').locator('.pane').boundingBox())!
  const box = (await screen.boundingBox())!
  // The terminal fills the pane's width to within a few cells, not a corner of it.
  expect(box.width).toBeGreaterThan(pane.width * 0.8)
  expect(box.height).toBeGreaterThan(pane.height * 0.7)
})
