import { expect, test, type Locator, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { ownSettings, signIn } from './pages.ts'

// Settings › Appearance › Close button: Left (the default) or Right. It moves the ✕ on every tab and in every frame's
// header; the keyboard and a screen reader meet it where they always did, after what it closes, and a middle click
// still closes a tab.

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
})
test.afterAll(() => daemon?.stop())

const list = (page: Page) => page.getByRole('tablist', { name: 'Tabs' })
/** The overlay mark: an overlay another connection opens waits under it until shown. */
const showOverlays = (page: Page) => page.getByRole('button', { name: /running out of sight/ }).click()
/** Which side of `of` the ✕ is drawn on. */
async function sideOf(x: Locator, of: Locator): Promise<'left' | 'right'> {
  const a = (await x.boundingBox())!
  const b = (await of.boundingBox())!
  return a.x + a.width / 2 < b.x + b.width / 2 ? 'left' : 'right'
}
/** The ✕ comes after what it closes in the page, whichever side it is drawn on. */
const after = async (x: Locator, of: Locator) =>
  x.evaluate((el, other) => !!(other.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING), await of.elementHandle())

test('the ✕ on the left by default, on the right once set, on a tab and on an overlay; a middle click still closes', async ({ page }) => {
  const { project } = await daemon.seed(1)
  const owner = await daemon.owner()
  const open = (title: string) => owner.call('terminal.open', { project, launch: { kind: 'shell' }, title, cols: 100, rows: 30 })
  await open('second')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  const tab = list(page).getByRole('tab', { name: 'second', exact: true })
  const label = tab.locator('.lbl')
  const x = page.getByRole('button', { name: 'Close second' })
  await tab.hover()

  // Left, by default: before the title, and still after the tab in the page.
  expect(await sideOf(x, label)).toBe('left')
  expect(await after(x, tab)).toBe(true)

  await owner.call('overlay.open', { project, launch: { kind: 'shell' }, title: 'Over', cols: 100, rows: 30 })
  await showOverlays(page)
  const head = page.locator('dialog.ovl .fh')
  const fx = head.getByRole('button', { name: 'Close Over (ends it)' })
  await expect(fx).toBeVisible()
  expect(await sideOf(fx, head.locator('.t'))).toBe('left')
  expect(await after(fx, head.locator('.t'))).toBe(true)
  await fx.click()
  await expect(page.locator('dialog.ovl[open]')).toHaveCount(0)

  // Right: after the title, on the tab and on the overlay.
  await ownSettings(page.context(), { closeButton: 'right' })
  await expect(page.locator('html')).toHaveAttribute('data-close', 'right')
  await tab.hover()
  expect(await sideOf(x, label)).toBe('right')
  await owner.call('overlay.open', { project, launch: { kind: 'shell' }, title: 'Over', cols: 100, rows: 30 })
  await showOverlays(page)
  await expect(fx).toBeVisible()
  expect(await sideOf(fx, head.locator('.t'))).toBe('right')
  await fx.click()
  await expect(page.locator('dialog.ovl[open]')).toHaveCount(0)

  // Back to the left, from Settings, the way a person does.
  await page.goto(`${daemon.url}/settings/appearance`)
  await page.getByRole('combobox', { name: 'Close button' }).selectOption('left')
  await expect(page.locator('html')).toHaveAttribute('data-close', 'left')
  await page.goto(`${daemon.url}/p/${project}`)
  await tab.hover()
  expect(await sideOf(x, label)).toBe('left')

  // A middle click closes the tab, whichever side its ✕ is on.
  await tab.click({ button: 'middle' })
  await expect(list(page).getByRole('tab', { name: 'second', exact: true })).toHaveCount(0)
})
