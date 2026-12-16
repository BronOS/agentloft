import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(1)
})
test.afterAll(() => daemon?.stop())
// Headless Chromium hides scrollbars; a person's browser shows them, and that is when the page shifted.
// Chromium may draw overlay scrollbars, which take no room (as macOS does with no mouse attached); turned off, it draws
// the classic kind a Mac with a mouse shows.
test.use({
  launchOptions: {
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: ['--disable-features=OverlayScrollbar,OverlayScrollbars,FluentOverlayScrollbar'],
  },
})

test('Devices and guests holds still when its scrollbar comes or goes', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/access`)
  const head = page.locator('.settings .main .phead').first()
  await expect(head).toBeVisible()
  const main = page.locator('.settings .main')
  // The content is centred: a scrollbar that takes room moves it sideways by half its width.
  const left = async () => (await head.boundingBox())!.x
  await page.setViewportSize({ width: 1100, height: 2400 })
  expect(await main.evaluate((m) => m.scrollHeight > m.clientHeight)).toBe(false)
  const without = await left()
  await page.setViewportSize({ width: 1100, height: 300 })
  expect(await main.evaluate((m) => m.scrollHeight > m.clientHeight)).toBe(true)
  // The scrollbar really takes room here, or the check would prove nothing.
  expect(await main.evaluate((m) => (m as HTMLElement).offsetWidth - m.clientWidth)).toBeGreaterThan(0)
  expect(await left()).toBe(without)
})
