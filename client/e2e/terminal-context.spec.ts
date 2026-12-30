// A terminal's WebGL context that stops drawing without a word: seen once in the desktop app (every tab black, all else
// drawn). Here the page is kept from hearing that the context is lost, so nothing in it can tell; a tab switch heals it.

import { expect, test, type Page } from '@playwright/test'
import { DRAWING } from '@agentloft/sdk/drawing.ts'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(2)
})
test.afterAll(() => daemon?.stop())

/** How much is drawn: a picture of an empty terminal is a small file. */
const drawn = async (page: Page) => (await page.locator('.xterm-screen').first().screenshot()).length
const tab = (page: Page, name: string) => page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name, exact: true })

/** Loses the context of the terminal on screen. `quiet`: nobody on the page hears it. */
const lose = (page: Page, quiet: boolean) =>
  page.evaluate((q) => {
    if (q) window.addEventListener('webglcontextlost', (e) => e.stopImmediatePropagation(), { capture: true, once: true })
    for (const c of document.querySelectorAll<HTMLCanvasElement>('.xterm canvas')) c.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
  }, quiet)

async function withText(page: Page): Promise<{ full: number; lines: string[] }> {
  const lines: string[] = []
  page.on('console', (m) => {
    if (m.text().startsWith('agentloft: a terminal')) lines.push(m.text())
  })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${seeded.tabs[0]}`)
  const empty = await drawn(page)
  await page.locator('.xterm').click()
  await page.keyboard.type('clear; seq 1000 1200')
  await page.keyboard.press('Enter')
  await expect.poll(() => drawn(page)).toBeGreaterThan(empty * 2)
  return { full: await drawn(page), lines }
}

test('a tab switch brings back terminals whose context broke unheard', async ({ page }) => {
  const { full, lines } = await withText(page)
  await lose(page, true)
  await expect.poll(() => drawn(page)).toBeLessThan(full / 2)
  // Past the time the renderer waits for a lost context: nothing heals it by itself.
  await page.waitForTimeout(3500)
  expect(await drawn(page)).toBeLessThan(full / 2)
  expect(lines).toEqual([])

  await tab(page, 't2').click()
  await expect(page.getByRole('main', { name: 't2' })).toBeVisible()
  await expect.poll(() => lines).toEqual([DRAWING.unheard])
  await tab(page, 't1').click()
  await expect.poll(() => drawn(page)).toBeGreaterThan(full / 2)
  // The keys are still the terminal's.
  await page.keyboard.type('clear; seq 5 9')
  await page.keyboard.press('Enter')
  await expect.poll(() => drawn(page)).toBeLessThan(full / 2)
  expect(lines).toHaveLength(1)
})

test('a lost context is told on the console, and tab switches say nothing', async ({ page }) => {
  const { full, lines } = await withText(page)
  for (const t of ['t2', 't1', 't2', 't1']) {
    await tab(page, t).click()
    await expect(page.getByRole('main', { name: t })).toBeVisible()
    await page.waitForTimeout(250)
  }
  expect(lines).toEqual([])
  await lose(page, false)
  await expect.poll(() => lines, { timeout: 8000 }).toEqual([DRAWING.lost, DRAWING.fell])
  await expect.poll(() => drawn(page)).toBeGreaterThan(full / 2)
})
