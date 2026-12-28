// The tabs are the head of the centre's card (ADR 0066; docs/ux/screens/tabs-centre.html, B): the title row is across the
// window, and the centre, the side panels and their strips all start right under it. Measured, with the panels on and off,
// since pages are drawn over places that move with all of this.
import { writeFileSync } from 'node:fs'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { inStrip, panelButton, strip, tabRow, topTab, type Side } from './goals/layout-helpers.ts'
import { ctrlKeysEverywhere, joinAsGuest, signIn } from './pages.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let first: TerminalId
let mine: number
let beside: number
test.beforeEach(async () => {
  daemon = await startDaemon()
  ctrlKeysEverywhere(daemon)
  owner = await daemon.owner()
  const seeded = await daemon.seed(2)
  project = seeded.project
  first = seeded.tabs[0]!
  await shell('west', 'left')
  await shell('low', 'bottom')
  mine = await webPage('mine', 'tab')
  beside = await webPage('beside', 'panel')
})
test.afterEach(() => daemon?.stop())

const shell = (title: string, where?: Side) =>
  owner.call('terminal.open', { project, launch: { kind: 'shell' }, title, cols: 80, rows: 24, ...(where ? { place: { kind: 'dock' as const, where } } : {}) })
const webPage = async (name: string, place: 'panel' | 'tab') => {
  const file = `${daemon.home}/harbor/${name}.html`
  writeFileSync(file, `<!doctype html><title>${name}</title><body>${name}`)
  return (await owner.call('browser.open', { project, address: file, place, new: true })).page.id
}

const WIDE = { width: 1700, height: 860 }
async function open(page: Page, size: { width: number; height: number }, at: string) {
  await page.setViewportSize(size)
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/${at}`)
  await expect(tabRow(page)).toBeVisible()
}

const card = (page: Page) => page.getByRole('main')
const line = (page: Page) => card(page).locator('.tabline')
const panel = (page: Page, side: Side) => page.locator(`.panel.${side}`)
const frame = (page: Page, id: number) => page.locator(`.vframe[data-page="${id}"]`)
const edges = async (l: Locator) => l.evaluate((e) => (({ left, top, right, bottom }) => ({ left, top, right, bottom }))(e.getBoundingClientRect()))
const corners = (l: Locator) => l.evaluate((e) => (({ borderTopLeftRadius: a, borderTopRightRadius: b, borderBottomRightRadius: c, borderBottomLeftRadius: d }) => [a, b, c, d].map(parseFloat))(getComputedStyle(e)))
/** The page lies exactly over its host's place. */
async function exact(page: Page, id: number, host: Locator) {
  await expect.poll(async () => [await edges(frame(page, id))]).toEqual([await edges(host.locator('.vplace'))])
}

test('the tabs are the head of the centre’s card, and all three zones start under the title row, with every panel on and off', async ({ page }) => {
  await open(page, WIDE, `w/${mine}`)
  const on = { left: true, bottom: true, right: true }
  const check = async (what: string) => {
    for (const side of ['left', 'bottom', 'right'] as const) await expect(panel(page, side), what).toHaveCount(on[side] ? 1 : 0)
    const [title, c, l] = [await edges(page.locator('.titlerow')), await edges(card(page)), await edges(line(page))]
    expect([title.left, title.right], what).toEqual([0, page.viewportSize()!.width])
    expect(c.top, what).toBe(title.bottom)
    // The row is the card's, from edge to edge inside its border.
    expect(l, what).toEqual({ left: c.left + 1, top: c.top + 1, right: c.right - 1, bottom: l.bottom })
    for (const el of [tabRow(page), page.getByRole('button', { name: 'New tab' })]) {
      const b = await edges(el)
      expect(b.left >= l.left && b.right <= l.right && b.top >= l.top && b.bottom <= l.bottom, what).toBe(true)
    }
    for (const side of ['left', 'right'] as const) {
      expect((await edges(strip(page, side))).top, what).toBe(title.bottom)
      if (!on[side]) continue
      expect((await edges(panel(page, side))).top, what).toBe(title.bottom)
      // Its head and the tabs' are one line.
      expect((await edges(panel(page, side).locator('.psec > .ch').first())).bottom, what).toBe(l.bottom)
    }
    // What the tab shows starts right under the row, and fills the card.
    expect(await edges(card(page).getByRole('tabpanel')), what).toEqual({ left: l.left, top: l.bottom, right: l.right, bottom: c.bottom - 1 })
    await exact(page, mine, card(page))
    expect(await corners(frame(page, mine)), what).toEqual([0, 0, 9, 9])
    if (on.right) await exact(page, beside, panel(page, 'right'))
  }
  await check('all')
  for (const side of ['left', 'bottom', 'right', 'left', 'right', 'bottom'] as const) {
    await panelButton(page, side === 'left' ? 'Left panel' : side === 'right' ? 'Right panel' : 'Bottom panel').click()
    on[side] = !on[side]
    await check(`${side} ${on[side] ? 'on' : 'off'}`)
  }
  // A panel’s line moves, then the window: the pages go with their places.
  const splitter = page.getByRole('separator', { name: 'Resize the right panel' })
  await splitter.focus()
  await page.keyboard.press('ArrowLeft')
  await check('a wider right panel')
  await page.setViewportSize({ width: 1600, height: 700 })
  await check('a smaller window')
})

test('a page in a split has the card’s corner only where it is there', async ({ page }) => {
  await owner.call('layout.move', { project, item: { kind: 'page', page: mine }, to: { kind: 'beside', pane: first, side: 'right' } })
  await open(page, WIDE, `t/${first}`)
  await expect(frame(page, mine)).toBeVisible()
  await exact(page, mine, card(page))
  expect(await corners(frame(page, mine))).toEqual([0, 0, 9, 0])
  // One pane's header, under the tabs, is lower than they are: two levels.
  const [l, h] = [await line(page).boundingBox(), await card(page).locator('.fh').first().boundingBox()]
  expect([l!.height, h!.y, h!.height < l!.height]).toEqual([36, l!.y + l!.height, true])
})

test('twenty tabs beside open side panels: the row scrolls in the card, + and the count stay in reach, and the tab picked is in sight', async ({ page }) => {
  for (let i = 0; i < 18; i++) await shell(`more-${i}`)
  await open(page, { width: 1500, height: 800 }, `t/${first}`)
  await expect(panel(page, 'left')).toBeVisible()
  await expect(tabRow(page).getByRole('tab')).toHaveCount(21)
  const reach = async (width: number) => {
    const l = await edges(line(page))
    for (const b of [page.getByRole('button', { name: 'New tab' }), page.getByRole('button', { name: /^All \d+ tabs$/ })]) {
      const e = await edges(b)
      expect(e.left >= l.left && e.right <= l.right, `${width}`).toBe(true)
      await b.click({ trial: true })
    }
    // The page's own box and the card never scroll for a tab.
    expect(await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, document.querySelector('.centre')!.scrollLeft, document.querySelector('.centre')!.scrollTop])).toEqual([0, 0, 0])
  }
  await reach(1500)
  await topTab(page, 't1').focus()
  await page.keyboard.press('End')
  await expect(topTab(page, 'more-17')).toBeFocused()
  await expect(topTab(page, 'more-17')).toBeInViewport({ ratio: 0.99 })
  // A pinned panel in a small window leaves the centre little: still.
  await page.setViewportSize({ width: 640, height: 600 })
  await inStrip(page, 'right', 'beside.html').click()
  await page.getByRole('button', { name: 'Keep this panel beside the agent' }).click()
  await expect.poll(async () => (await card(page).boundingBox())!.width).toBeLessThan(450)
  await reach(640)
})

test('a panel over the centre lies under the tabs: they are in reach, and picking one leaves the panel', async ({ page }) => {
  await open(page, { width: 900, height: 480 }, `t/${first}`)
  await expect(page.locator('.panel')).toHaveCount(0)
  for (const [side, name] of [['left', 'west'], ['right', 'beside.html'], ['bottom', 'low']] as const) {
    await inStrip(page, side, name).click()
    const over = page.locator(`.panel.${side}.over`)
    await expect(over).toBeVisible()
    const [p, c, l] = [await edges(over), await edges(card(page)), await edges(line(page))]
    if (side === 'bottom') expect(p.top).toBeGreaterThanOrEqual(l.bottom)
    else expect(p.top).toBe(l.bottom)
    expect([p.bottom <= c.bottom, p.left >= c.left, p.right <= c.right], side).toEqual([true, true, true])
    for (const t of ['t2', 't1']) {
      await topTab(page, t).click()
      await expect(topTab(page, t)).toHaveAttribute('aria-selected', 'true')
      await expect(over).toBeVisible()
    }
    // Its line is as long as the panel.
    if (side !== 'bottom') expect((await edges(page.getByRole('separator', { name: `Resize the ${side} panel` }))).top).toBe(l.bottom)
    // A press under the tabs puts it away, as ever.
    await card(page).getByRole('tabpanel').click({ position: side === 'left' ? { x: c.right - c.left - 40, y: 30 } : { x: 40, y: 30 } })
    await expect(page.locator('.panel')).toHaveCount(0)
  }
})

test('no tab at all: the head stays with its +, and the card says what to do', async ({ page }) => {
  const other = (await owner.call('state.sync', {})).projects.find((p) => p.id !== project)!
  await page.setViewportSize(WIDE)
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${other.id}`)
  await expect(card(page).getByText('No tabs in this project')).toBeVisible()
  await expect(tabRow(page).getByRole('tab')).toHaveCount(0)
  expect(await edges(line(page))).toMatchObject({ left: (await edges(card(page))).left + 1, top: (await edges(page.locator('.titlerow'))).bottom + 1 })
  await page.getByRole('button', { name: 'New tab' }).click()
  await expect(page.getByRole('menu')).toBeVisible()
})

test('a guest’s tabs are the head of the card too', async ({ context, page }) => {
  await signIn(page, daemon)
  const guest = await joinAsGuest(context, await daemon.invite({ project, name: 'Ari' }))
  await expect(tabRow(guest).getByRole('tab').first()).toBeVisible()
  const [title, c, l] = [await edges(guest.locator('.titlerow')), await edges(card(guest)), await edges(line(guest))]
  expect([c.top, l.top, l.left, l.right]).toEqual([title.bottom, c.top + 1, c.left + 1, c.right - 1])
  await expect(guest.getByRole('button', { name: 'New tab' })).toHaveCount(0)
})

test('on a phone the tabs stay a row of the bar over the card, and go into it once the window is wide', async ({ page }) => {
  await open(page, { width: 390, height: 760 }, `t/${first}`)
  const row = page.getByRole('banner').locator('.tabline')
  await expect(row).toBeVisible()
  await expect(line(page)).toHaveCount(0)
  expect((await edges(card(page))).top).toBe((await edges(row)).bottom)
  await page.setViewportSize(WIDE)
  await expect(line(page)).toBeVisible()
  await expect(row).toHaveCount(0)
  await expect(page.locator('.panel')).toHaveCount(3)
})

test('Tab goes from the title row to the tabs, then to what they show', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'Safari’s Tab passes over buttons unless the person asks for them')
  await open(page, WIDE, `t/${first}`)
  await panelButton(page, 'Right panel').focus()
  await page.keyboard.press('Tab')
  await expect(topTab(page, 't1')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'New tab' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(card(page).getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
})

test('in the desktop app on macOS the title row alone drags the window, in full screen too', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'only the app’s own engine has app-region')
  await open(page, WIDE, `t/${first}`)
  await page.evaluate(() => (document.documentElement.dataset.titlebar = 'inset'))
  const regions = (sel: string) => page.evaluate((s) => [...new Set([...document.querySelectorAll(s)].map((e) => getComputedStyle(e).getPropertyValue('app-region') || getComputedStyle(e).getPropertyValue('-webkit-app-region')))], sel)
  for (const full of [false, true]) {
    await page.evaluate((f) => document.documentElement.toggleAttribute('data-fullscreen', f), full)
    expect(await regions('.titlerow')).toEqual(['drag'])
    expect(await regions('.tabline, .tabline *, .centre, .panel, .pstrip')).not.toContain('drag')
    const [title, c, project1] = [await edges(page.locator('.titlerow')), await edges(card(page)), await edges(page.locator('.proj'))]
    expect(c.top).toBe(title.bottom)
    expect(project1.left).toBe(full ? 14 : 78)
  }
})
