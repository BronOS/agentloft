// The tabs are the head of the centre's card (ADR 0066; docs/ux/screens/tabs-centre.html, B): the title row is across the
// window, and the centre, the side panels and their strips all start right under it. Measured, with the panels on and off,
// since pages are drawn over places that move with all of this.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { catTo, inStrip, panelButton, strip, tabRow, topTab, type Side } from './goals/layout-helpers.ts'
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
      // Its first icon, 2 px under the title row; the strip itself begins higher, for the badge over that icon's corner.
      expect((await edges(strip(page, side).locator('.psb').first())).top, what).toBe(title.bottom + 2)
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
  // The panels follow the window's new size a moment later, between two measures at times.
  await expect(() => check('a smaller window')).toPass({ timeout: 10_000 })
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

const PHONE = { width: 390, height: 760 }

test('on a phone the tabs are a row on the window’s ground over the card, and its head once the window is wide', async ({ page }) => {
  await open(page, PHONE, `w/${mine}`)
  const look = () => line(page).evaluate((e) => [getComputedStyle(e).backgroundColor, getComputedStyle(e).borderBottomWidth])
  const body = page.locator('.centre > .cbody')
  const [title, l, b] = [await edges(page.locator('.titlerow')), await edges(line(page)), await edges(body)]
  expect([l.left, l.right, l.top, l.bottom - l.top]).toEqual([0, 390, title.bottom, 36])
  // The card is under the row, 6 px from the window's sides.
  expect([b.left, b.right, b.top]).toEqual([6, 384, l.bottom])
  expect(await look()).toEqual(['rgba(0, 0, 0, 0)', '0px'])
  await exact(page, mine, card(page))
  await page.setViewportSize(WIDE)
  await expect(page.locator('.panel')).toHaveCount(3)
  expect((await edges(line(page))).left).toBe((await edges(card(page))).left + 1)
  expect((await look())[1]).toBe('1px')
  await exact(page, mine, card(page))
})

const typed = (name: string) => `${daemon.home}/${name}.keys`
const over = (page: Page) => page.locator('.panel.over')
const written = (name: string) => (existsSync(typed(name)) ? readFileSync(typed(name), 'utf8') : '')
const program = async (name: string, where?: Side) =>
  (await owner.call('terminal.open', { project, launch: catTo(typed(name)), title: name, cols: 80, rows: 24, ...(where ? { place: { kind: 'dock' as const, where } } : {}) })).terminal
const input = (where: Locator) => where.getByRole('textbox', { name: 'Terminal input' })
/** The terminal there gets the keys; types it, and waits until the program has it. */
const types = async (page: Page, where: Locator, name: string, text: string) => {
  await expect(input(where)).toBeFocused()
  const was = written(name)
  await page.keyboard.type(text)
  await expect.poll(() => written(name)).toBe(was + text)
}
/** The panel comes over the centre by its icon, with the keys. */
const cover = async (page: Page) => {
  await inStrip(page, 'left', 'side').click()
  await expect(over(page)).toBeVisible()
  await expect(input(over(page))).toBeFocused()
}

test.describe('on a phone, with a panel over all of the centre', () => {
  let one: TerminalId
  let two: TerminalId
  test.beforeEach(async () => {
    one = await program('one')
    two = await program('two')
    await program('side', 'left')
  })

  test('a tab picked is seen and has the keys: in the row, the list of all, the switcher, by Back, and a new one', async ({ page }) => {
    await open(page, PHONE, `t/${one}`)
    const picked = async (name: string) => {
      await expect(over(page), name).toHaveCount(0)
      await expect(topTab(page, name)).toHaveAttribute('aria-selected', 'true')
      await types(page, card(page), name, name)
      expect(written('side')).toBe('')
    }
    await cover(page)
    await topTab(page, 'two').click()
    await picked('two')
    // The one on show already, too.
    await cover(page)
    await topTab(page, 'two').click()
    await picked('two')

    await cover(page)
    await page.getByRole('button', { name: /^All \d+ tabs$/ }).click()
    await page.getByRole('dialog').getByRole('combobox').fill('one')
    await page.keyboard.press('Enter')
    await picked('one')

    await cover(page)
    await page.keyboard.down('Control')
    await page.keyboard.press('Tab')
    await expect(page.getByRole('dialog', { name: 'Switch tab' })).toBeVisible()
    await page.keyboard.up('Control')
    await picked('two')

    await cover(page)
    await page.goBack()
    await picked('one')

    // The arrows go along the row and keep the keys there, as ever.
    await cover(page)
    await topTab(page, 'one').focus()
    await page.keyboard.press('ArrowRight')
    await expect(over(page)).toHaveCount(0)
    await expect(topTab(page, 'two')).toBeFocused()

    // A page has the keys in its controls or in it.
    await cover(page)
    await topTab(page, 'mine').click()
    await expect(over(page)).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest<HTMLElement>('.vframe')?.dataset.page)).toBe(String(mine))

    await cover(page)
    const before = await tabRow(page).getByRole('tab').count()
    await page.getByRole('button', { name: 'New tab' }).click()
    await page.getByRole('menuitem', { name: /shell/i }).first().click()
    await expect(tabRow(page).getByRole('tab')).toHaveCount(before + 1)
    await expect(over(page)).toHaveCount(0)
    await expect(card(page).getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
  })

  test('a pane beside, by its key, is seen too', async ({ page }) => {
    await owner.call('layout.move', { project, item: { kind: 'terminal', terminal: two }, to: { kind: 'beside', pane: one, side: 'right' } })
    await open(page, PHONE, `t/${one}`)
    await inStrip(page, 'right', 'beside.html').click()
    await expect(over(page)).toBeFocused()
    await page.keyboard.press('Control+Alt+ArrowRight')
    await expect(over(page)).toHaveCount(0)
    await types(page, page.locator(`.cpane[data-terminal="${two}"]`), 'two', 'x')
  })

  test('an overlay that goes out of sight, or ends, gives the keys to what is on show: the panel’s terminal, never the one under it', async ({ page }) => {
    const stack = page.locator('dialog.ovl[open]')
    await owner.call('overlay.open', { project, launch: catTo(typed('top')), title: 'top', cols: 80, rows: 24 })
    await open(page, PHONE, `t/${one}`)
    const raise = async () => {
      await page.getByRole('button', { name: /overlays? running out of sight/ }).click()
      await expect(input(stack)).toBeFocused()
    }
    await cover(page)
    // By its key, and by a press on the dim around it.
    for (const hide of [() => page.keyboard.press('Control+Backquote'), () => page.mouse.click(3, 400)]) {
      await raise()
      await hide()
      await expect(stack).toHaveCount(0)
      await expect(over(page)).toBeVisible()
      await types(page, over(page), 'side', 'a')
    }
    // A page has no terminal's keys: nobody has them.
    await inStrip(page, 'right', 'beside.html').click()
    await expect(over(page)).toBeFocused()
    await raise()
    await page.keyboard.press('Control+Backquote')
    await expect(stack).toHaveCount(0)
    await page.keyboard.type('b')
    // It ends: the same.
    await cover(page)
    await raise()
    await stack.getByRole('button', { name: /^Close top/ }).click()
    await page.getByRole('dialog', { name: /^Close top/ }).getByRole('button', { name: 'Close tab' }).click()
    await expect(stack).toHaveCount(0)
    await expect(over(page)).toBeVisible()
    await types(page, over(page), 'side', 'c')
    expect(written('side')).toBe('aac')
    expect(written('one') + written('two')).toBe('')
  })

  test('a tab that comes in front by itself leaves the panel, with the keys', async ({ page }) => {
    const ends = await program('ends')
    // The person comes from `two`, so that is the tab a close gives way to.
    await open(page, PHONE, `t/${two}`)
    await topTab(page, 'ends').click()
    await expect(topTab(page, 'ends')).toHaveAttribute('aria-selected', 'true')
    await cover(page)
    await types(page, over(page), 'side', 'a')
    // Closed elsewhere: the one the person came from is on show now.
    await owner.call('terminal.close', { terminal: ends })
    await expect(topTab(page, 'ends')).toHaveCount(0)
    await expect(topTab(page, 'two')).toHaveAttribute('aria-selected', 'true')
    await expect(over(page)).toBeVisible()
    await types(page, over(page), 'side', 'b')
    // Closed here, the person picked none of the others: the keys do not go to one that is not seen.
    await page.getByRole('button', { name: 'Close two' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Close tab' }).click()
    await expect(topTab(page, 'two')).toHaveCount(0)
    await expect(tabRow(page).getByRole('tab', { selected: true })).toHaveCount(1)
    await expect(over(page)).toBeVisible()
    await types(page, over(page), 'side', 'c')
    expect(written('one')).toBe('')
  })
})

test('a window that becomes a phone’s and wide again keeps a rename, the focus on a tab and the row’s place', async ({ page }) => {
  for (let i = 0; i < 18; i++) await shell(`more-${i}`)
  await open(page, { width: 844, height: 700 }, `t/${first}`)
  const across = async (check: () => Promise<void>) => {
    for (const width of [390, 844]) {
      await page.setViewportSize({ width, height: 700 })
      if (width === 390) await expect(page.locator('.window[data-phone]')).toBeVisible()
      else await expect(page.locator('.window[data-phone]')).toHaveCount(0)
      await check()
    }
  }
  await topTab(page, 't1').dblclick()
  const field = tabRow(page).getByRole('textbox', { name: 'Rename t1' })
  await expect(field).toBeFocused()
  await page.keyboard.type('half')
  await across(async () => {
    await expect(field).toHaveValue(/^half/)
    await expect(field).toBeFocused()
    await page.keyboard.type('!')
  })
  await page.keyboard.press('Enter')
  await expect(topTab(page, 'half!!')).toBeVisible()

  await topTab(page, 'half!!').focus()
  await across(() => expect(topTab(page, 'half!!')).toBeFocused())

  const place = () => tabRow(page).evaluate((e) => e.scrollLeft)
  await tabRow(page).evaluate((e) => (e.scrollLeft = 300))
  await across(async () => expect(await place()).toBe(300))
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
