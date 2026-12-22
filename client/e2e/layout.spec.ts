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

const middle = (b: { y: number; height: number }) => b.y + b.height / 2

for (const [scale, colorScheme] of [[1, 'light'], [2, 'light'], [1, 'dark'], [2, 'dark']] as const) {
  test.describe(`at ${scale}x, ${colorScheme}`, () => {
    test.use({ viewport: { width: 1288, height: 800 }, deviceScaleFactor: scale, colorScheme })

    test('two rows: the project, Share and the panel buttons share the title row’s middle; the tabs and + the tab row’s', async ({ page }) => {
      await signIn(page, daemon)
      const bar = (await page.getByRole('banner').boundingBox())!
      const title = (await page.locator('.titlerow').boundingBox())!
      const row = (await page.locator('.tabline').boundingBox())!
      const tabs = page.getByRole('tablist', { name: 'Tabs' })
      await expect(tabs.getByRole('tab')).toHaveCount(1)
      // The title row on top, the tab row right under it, both the bar's width.
      expect(title.y).toBe(bar.y)
      expect(Math.abs(row.y - (title.y + title.height))).toBeLessThanOrEqual(1)
      expect(Math.abs(row.y + row.height - (bar.y + bar.height))).toBeLessThanOrEqual(1)
      const rows = [
        [title, [
          ['the project', page.getByRole('button', { name: /^Project:/ })],
          ['Share', page.getByRole('button', { name: 'Share' })],
          ['the bottom panel button', page.getByRole('button', { name: 'Bottom panel', exact: true })],
        ]],
        [row, [
          ['the tab', tabs.getByRole('tab').first()],
          ['+', page.getByRole('button', { name: 'New tab' })],
        ]],
      ] as const
      for (const [box0, items] of rows) {
        for (const [what, el] of items) {
          const box = (await el.boundingBox())!
          expect(box.y, `${what} is inside its row`).toBeGreaterThanOrEqual(box0.y)
          expect(box.y + box.height, `${what} is inside its row`).toBeLessThanOrEqual(box0.y + box0.height)
          // The tab row keeps 2 px under its tabs for the raised tab's shadow.
          expect(Math.abs(middle(box) - middle(box0)), `${what} is on its row's middle`).toBeLessThanOrEqual(box0 === row ? 1.5 : 1)
        }
      }
      // The project's name and Share's label share one baseline.
      const name = await line(page, '.proj .name')
      const share = await line(page, '.titlerow .tb.wide-only')
      expect(Math.abs(name.middle - share.middle)).toBeLessThanOrEqual(1)
      // Nothing in the bar is cut or wraps: the project's name stays whole.
      const cut = await page.locator('.proj .name').evaluate((el) => {
        const range = document.createRange()
        range.selectNodeContents(el)
        return range.getBoundingClientRect().width > el.getBoundingClientRect().width + 0.5
      })
      expect(cut, 'the name is cut').toBe(false)
    })

    test('the terminal card starts under the bar and fills the window to its edges', async ({ page }) => {
      await signIn(page, daemon)
      await expect(page.getByRole('main').locator('.xterm')).toBeVisible()
      const bar = (await page.getByRole('banner').boundingBox())!
      const card = (await page.getByRole('main').boundingBox())!
      expect(Math.abs(card.y - (bar.y + bar.height))).toBeLessThanOrEqual(1)
      expect(card.x).toBeLessThanOrEqual(10)
      expect(card.x + card.width).toBeGreaterThanOrEqual(1288 - 10)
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
