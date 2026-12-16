import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  await daemon.seed(1)
})
test.afterAll(() => daemon?.stop())

/** Where a line of text sits: its box's middle, and its baseline (the top of a zero-height inline box put on it). */
async function line(page: Page, selector: string) {
  return page.locator(selector).first().evaluate((el) => {
    const box = el.getBoundingClientRect()
    const probe = document.createElement('span')
    probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline'
    el.append(probe)
    const baseline = probe.getBoundingClientRect().top
    probe.remove()
    return { middle: box.top + box.height / 2, baseline }
  })
}

for (const scale of [1, 2]) {
  test.describe(`at ${scale}x`, () => {
    test.use({ viewport: { width: 1288, height: 800 }, deviceScaleFactor: scale })

    test('the side panel head and the top bar are one bar: same top and height, text on one line', async ({ page }) => {
      await signIn(page, daemon)
      const head = (await page.locator('.side-head').boundingBox())!
      const bar = (await page.locator('header.bar').boundingBox())!
      expect(head.y).toBe(bar.y)
      expect(head.height).toBe(bar.height)

      const name = await line(page, '.proj-btn .name')
      const crumb = await line(page, '.crumb-p')
      const folder = await line(page, '.proj-btn .path')
      expect(Math.abs(name.middle - crumb.middle)).toBeLessThanOrEqual(1)
      expect(Math.abs(folder.baseline - crumb.baseline)).toBeLessThanOrEqual(1)
    })
  })
}
