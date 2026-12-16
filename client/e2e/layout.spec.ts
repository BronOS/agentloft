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

for (const [scale, colorScheme] of [[1, 'light'], [2, 'light'], [1, 'dark'], [2, 'dark']] as const) {
  test.describe(`at ${scale}x, ${colorScheme}`, () => {
    test.use({ viewport: { width: 1288, height: 800 }, deviceScaleFactor: scale, colorScheme })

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

      // The test's folder is long (a temporary home): it is cut inside the panel, and the name stays whole.
      const side = (await page.locator('.side').boundingBox())!
      for (const part of ['.proj-btn .name', '.proj-btn .path']) {
        const r = await page.locator(part).evaluate((el) => {
          const b = el.getBoundingClientRect()
          // A cut name ends in an ellipsis: its text is wider than its box.
          const range = document.createRange()
          range.selectNodeContents(el)
          return { right: b.right, cut: range.getBoundingClientRect().width > b.width + 0.5 }
        })
        expect(r.right, part).toBeLessThanOrEqual(side.x + side.width)
        if (part.endsWith('.name')) expect(r.cut, 'the name is cut').toBe(false)
      }
    })

    test("the New tab button and the terminal's header are one row: same top and height, one middle", async ({ page }) => {
      await signIn(page, daemon)
      await expect(page.getByRole('main').locator('.ch')).toBeVisible()
      const button = (await page.getByRole('button', { name: 'New tab' }).boundingBox())!
      const head = (await page.getByRole('main').locator('.ch').boundingBox())!
      expect(Math.abs(button.y - head.y)).toBeLessThanOrEqual(1)
      expect(Math.abs(button.height - head.height)).toBeLessThanOrEqual(1)
    })
  })
}

for (const [scale, colorScheme] of [[1, 'light'], [2, 'light'], [1, 'dark'], [2, 'dark']] as const) {
  test.describe(`Settings, at ${scale}x, ${colorScheme}`, () => {
    test.use({ viewport: { width: 1288, height: 800 }, deviceScaleFactor: scale, colorScheme })

    test('a trusted device: the chip is centred on the name, and the row is as tall as the others', async ({ page }) => {
      await signIn(page, daemon)
      await page.goto(`${daemon.url}/settings/access`)
      const mac = page.locator('.dev-row').filter({ has: page.locator('.al-chip', { hasText: 'Trusted' }) }).first()
      const browser = page.locator('.dev-row').filter({ hasText: 'this browser' }).first()
      await expect(mac).toBeVisible()
      await expect(mac.getByText('where agentloft runs')).toBeVisible()
      const name = (await mac.locator('.dev-name .nm').boundingBox())!
      const chip = (await mac.locator('.dev-name .al-chip').boundingBox())!
      expect(Math.abs(name.y + name.height / 2 - (chip.y + chip.height / 2))).toBeLessThanOrEqual(1)
      const macRow = (await mac.boundingBox())!
      const browserRow = (await browser.boundingBox())!
      expect(Math.abs(macRow.height - browserRow.height)).toBeLessThanOrEqual(1)
    })
  })
}
