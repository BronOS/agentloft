// The panels' icon strips (ADR 0053): several things at once in a panel, the bottom's tabs and its +, and an icon dragged
// along its strip, to another panel and into an empty one. What a panel keeps when hidden is panels.spec.ts.
import { writeFileSync } from 'node:fs'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { inStrip, menuIn, shownIn, strip, type Side } from './goals/layout-helpers.ts'
import { signIn } from './pages.ts'

// xterm's DOM renderer, so what a terminal shows is text in the page, a row an element.
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

let daemon: Daemon
let owner: Client
let project: ProjectId
let first: TerminalId
test.beforeEach(async () => {
  daemon = await startDaemon()
  const seeded = await daemon.seed(1)
  owner = await daemon.owner()
  project = seeded.project
  first = seeded.tabs[0]!
})
test.afterEach(() => daemon?.stop())

const shell = async (title: string, where: Side) =>
  (await owner.call('terminal.open', { project, launch: { kind: 'shell' }, title, cols: 100, rows: 30, place: { kind: 'dock', where } })).terminal
/** A file of the project's folder that counts clicks: a page loaded again would start from 0. */
const webPage = async (name: string) => {
  const file = `${daemon.home}/harbor/${name}.html`
  writeFileSync(file, '<!doctype html><body><button onclick="n.textContent=+n.textContent+1">Count</button><output id=n>0</output></body>')
  return (await owner.call('browser.open', { project, address: file, place: 'panel', new: true })).page
}
/** What the daemon holds in a panel, in order. */
const held = async (side: Side) => (await owner.call('state.sync', {})).layouts.find((l) => l.project === project)!.layout[side]

async function open(page: Page) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${first}`)
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
}
const panel = (page: Page, side: Side): Locator => page.locator(`.panel.${side}`)
const part = (page: Page, name: string): Locator => page.locator('.psec').and(page.getByRole('group', { name, exact: true }))
const names = (l: Locator) => l.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))
const onShow = (page: Page, side: Side) => expect.poll(() => names(shownIn(page, side)))
const order = (page: Page, side: Side) => expect.poll(() => names(strip(page, side).locator('[data-key]')))
const input = (where: Locator) => where.getByRole('textbox', { name: 'Terminal input' })

/** The pointer on the middle of `l`, or `dx`, `dy` from it. */
async function over(page: Page, l: Locator, dx = 0, dy = 0) {
  const b = (await l.boundingBox())!
  await page.mouse.move(b.x + b.width / 2 + dx, b.y + b.height / 2 + dy, { steps: 6 })
}

/** Every terminal on show has the size its own part has room for, in the page and in its program. */
async function sized(page: Page, name: string) {
  const at = part(page, name)
  await at.locator('.xterm').click()
  const rows = at.locator('.xterm-rows > div')
  // Asked again while the size is still on its way to the program.
  await expect(async () => {
    await page.keyboard.type('clear; stty size')
    await page.keyboard.press('Enter')
    await expect(at.locator('.xterm-rows')).toContainText(new RegExp(`(^|\\D)${await rows.count()} \\d+`), { timeout: 700 })
    const [box, last] = [(await at.boundingBox())!, (await rows.last().boundingBox())!]
    const room = box.y + box.height - last.y - last.height
    expect(room, `${name}: its last row is inside its part`).toBeGreaterThanOrEqual(0)
    expect(room, `${name}: it fills its part`).toBeLessThan(40)
  }).toPass({ timeout: 10_000 })
}

test('a side panel shows up to three at once; a fourth takes the place of the one shown longest', async ({ page }) => {
  for (const t of ['one', 'two', 'three', 'four']) await shell(t, 'right')
  await open(page)
  await onShow(page, 'right').toEqual(['one'])
  // Shown in another order than the strip's: drawn in the strip's.
  await inStrip(page, 'right', 'three').click()
  await inStrip(page, 'right', 'two').click()
  await onShow(page, 'right').toEqual(['one', 'two', 'three'])
  const tops = await Promise.all(['one', 'two', 'three'].map(async (n) => (await part(page, n).boundingBox())!))
  for (const i of [0, 1]) expect(tops[i]!.y + tops[i]!.height).toBeLessThanOrEqual(tops[i + 1]!.y)
  for (const n of ['one', 'two', 'three']) await sized(page, n)

  // The keys are one terminal's: what is typed reaches it alone.
  await part(page, 'two').locator('.xterm').click()
  await page.keyboard.type('echo only-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(part(page, 'two')).toContainText('only-42')
  await expect(part(page, 'one')).not.toContainText('only')
  await expect(part(page, 'three')).not.toContainText('only')

  await inStrip(page, 'right', 'four').click()
  await onShow(page, 'right').toEqual(['two', 'three', 'four'])
  await expect(page.getByRole('status').getByText('“one” made room. Its icon is still on the strip.')).toBeVisible()

  // A click on one that is shown hides it alone; the last one hidden hides the panel, and a click shows just that one.
  await inStrip(page, 'right', 'three').click()
  await onShow(page, 'right').toEqual(['two', 'four'])
  for (const n of ['two', 'four']) await sized(page, n)
  await inStrip(page, 'right', 'two').click()
  await inStrip(page, 'right', 'four').click()
  await expect(panel(page, 'right')).toBeHidden()
  await inStrip(page, 'right', 'one').click()
  await onShow(page, 'right').toEqual(['one'])
  await expect(input(part(page, 'one'))).toBeFocused()
})

test('the bottom switches with a click, adds with Shift, and + opens one more there with the keys', async ({ page }) => {
  await open(page)
  // An empty bottom panel's button starts a shell at once; alone, it has no header.
  await page.getByRole('button', { name: 'Bottom panel', exact: true }).click()
  const bottom = panel(page, 'bottom')
  await expect(input(bottom)).toBeFocused()
  await expect.poll(async () => (await held('bottom')).length).toBe(1)
  await expect(bottom.getByRole('heading')).toHaveCount(0)
  await page.keyboard.type('echo a-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(bottom).toContainText('a-42')

  // +: what the tab row's + offers. Its hint never lies over its menu.
  const plus = inStrip(page, 'bottom', 'New terminal here')
  await plus.hover()
  await plus.click()
  const menu = page.getByRole('menu', { name: 'New terminal here' })
  await expect(menu.getByRole('menuitem', { name: /^Shell/ })).toBeVisible()
  await expect(page.locator('.ptip:visible')).toHaveCount(0)
  await menu.getByRole('menuitem', { name: /^Shell/ }).click()
  const tabs = strip(page, 'bottom').locator('[data-key]')
  await expect(tabs).toHaveCount(2)
  await expect(tabs.nth(1)).toHaveAttribute('aria-pressed', 'true')
  await expect(tabs.nth(0)).toHaveAttribute('aria-pressed', 'false')
  await expect(input(bottom)).toBeFocused()
  await page.keyboard.type('echo b-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(bottom).toContainText('b-42')
  await expect(bottom).not.toContainText('a-42')

  // A click switches, and gives that one the keys.
  await tabs.nth(0).click()
  await expect(input(bottom)).toBeFocused()
  await page.keyboard.type('echo c-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(bottom).toContainText('a-42')
  await expect(bottom).toContainText('c-42')
  await expect(bottom).not.toContainText('b-42')

  // Shift and a click: side by side, each with its name.
  await tabs.nth(1).click({ modifiers: ['Shift'] })
  await expect(bottom.locator('.psec')).toHaveCount(2)
  await expect(bottom.getByRole('heading')).toHaveCount(2)
  const [a, b] = await Promise.all([0, 1].map(async (i) => (await bottom.locator('.psec').nth(i).boundingBox())!))
  expect(a!.x + a!.width).toBeLessThanOrEqual(b!.x)
  expect(Math.abs(a!.y - b!.y)).toBeLessThanOrEqual(1)

  // A click on one of them hides it; on the only one, the panel, and the keys are the tab's again.
  await tabs.nth(0).click()
  await expect(bottom.locator('.psec')).toHaveCount(1)
  await expect(bottom).toContainText('b-42')
  await tabs.nth(1).click()
  await expect(bottom).toBeHidden()
  await expect(input(page.getByRole('main', { name: 't1' }))).toBeFocused()
  expect(await held('bottom')).toHaveLength(2)
})

test('the menu shows a thing beside the others, or alone', async ({ page }) => {
  for (const t of ['one', 'two', 'three']) await shell(t, 'bottom')
  await open(page)
  await (await menuIn(page, 'bottom', 'two')).getByRole('menuitem', { name: 'Show beside the others' }).click()
  await onShow(page, 'bottom').toEqual(['one', 'two'])
  await (await menuIn(page, 'bottom', 'three')).getByRole('menuitem', { name: 'Show beside the others' }).click()
  await onShow(page, 'bottom').toEqual(['one', 'two', 'three'])
  for (const n of ['one', 'two', 'three']) await sized(page, n)
  await (await menuIn(page, 'bottom', 'two')).getByRole('menuitem', { name: 'Show only this here' }).click()
  await onShow(page, 'bottom').toEqual(['two'])
  await expect(input(panel(page, 'bottom'))).toBeFocused()
})

test('an icon dragged along its strip moves there, and stays after a reload; the pages on show do not load again', async ({ page }) => {
  for (const n of ['a', 'b', 'c']) await webPage(n)
  await open(page)
  await order(page, 'right').toEqual(['a.html', 'b.html', 'c.html'])
  await inStrip(page, 'right', 'b.html').click()
  const frames = page.locator('.vframe:not([hidden])[data-page]')
  await expect(frames).toHaveCount(2)
  const web = (i: number) => frames.nth(i).locator('iframe').contentFrame().locator('iframe').contentFrame()
  for (const i of [0, 1]) for (let n = 0; n <= i; n++) await web(i).getByRole('button', { name: 'Count' }).click()
  for (const i of [0, 1]) await expect(web(i).locator('#n')).toHaveText(String(i + 1))

  // Up to the top, over the page beside it: the frames take no pointer meanwhile.
  await over(page, inStrip(page, 'right', 'c.html'))
  await page.mouse.down()
  await over(page, panel(page, 'right'))
  await expect(page.locator('.pghost')).toBeVisible()
  await over(page, inStrip(page, 'right', 'a.html'), 0, -14)
  await expect(page.locator('.pmark')).toBeVisible()
  await page.mouse.up()
  await order(page, 'right').toEqual(['c.html', 'a.html', 'b.html'])
  // The click that ends a drag shows nothing.
  await onShow(page, 'right').toEqual(['a.html', 'b.html'])

  // One on show, below the other: they change places, each page over its own part, as it was.
  await over(page, inStrip(page, 'right', 'a.html'))
  await page.mouse.down()
  await over(page, inStrip(page, 'right', 'b.html'), 0, 14)
  await page.mouse.up()
  await order(page, 'right').toEqual(['c.html', 'b.html', 'a.html'])
  await expect.poll(async () => (await part(page, 'b.html').boundingBox())!.y < (await part(page, 'a.html').boundingBox())!.y).toBe(true)
  for (const [i, name] of (['a.html', 'b.html'] as const).entries()) {
    await expect(web(i).locator('#n')).toHaveText(String(i + 1))
    await expect
      .poll(async () => {
        const [f, p] = [(await frames.nth(i).boundingBox())!, (await part(page, name).boundingBox())!]
        return f.y >= p.y && f.y + f.height <= p.y + p.height + 1
      })
      .toBe(true)
  }
  await page.reload()
  await order(page, 'right').toEqual(['c.html', 'b.html', 'a.html'])
  await onShow(page, 'right').toEqual(['b.html', 'a.html'])
})

test('an icon dragged to another panel goes to that place there, over plugin and web pages; one into an empty panel opens it', async ({ page }) => {
  await webPage('site')
  await shell('dev', 'right')
  for (const t of ['x', 'y']) await shell(t, 'bottom')
  await open(page)
  await inStrip(page, 'right', 'dev').click()
  await onShow(page, 'right').toEqual(['site.html', 'dev'])
  await expect(page.locator('.pzone')).toHaveCount(0)

  // Right to the bottom, between its two.
  await over(page, inStrip(page, 'right', 'dev'))
  await page.mouse.down()
  await over(page, part(page, 'site.html'))
  await expect(page.locator('.pzone')).toHaveText(['Left panel'])
  await over(page, inStrip(page, 'bottom', /^y$/), -30)
  await page.mouse.up()
  await expect(page.locator('.pzone')).toHaveCount(0)
  await order(page, 'bottom').toEqual(['x', 'dev', 'y'])
  await order(page, 'right').toEqual(['site.html'])
  await onShow(page, 'bottom').toEqual(['dev'])
  await onShow(page, 'right').toEqual(['site.html'])
  // It had the keys, and has them there.
  await expect(input(panel(page, 'bottom'))).toBeFocused()

  // Into the left panel, which has no strip until something is in it.
  await expect(strip(page, 'left')).toHaveCount(0)
  await over(page, inStrip(page, 'bottom', 'dev'))
  await page.mouse.down()
  await page.mouse.move(200, 400, { steps: 4 })
  await page.mouse.move(30, 300, { steps: 4 })
  await expect(page.locator('.pzone.over')).toHaveText('Left panel')
  await page.mouse.up()
  await order(page, 'left').toEqual(['dev'])
  await expect(part(page, 'dev')).toBeVisible()
  await expect.poll(async () => (await held('left')).length).toBe(1)
  // At the bottom its neighbour is shown.
  await onShow(page, 'bottom').toEqual(['y'])

  // The page too, away from its own panel: that one is gone with its last thing.
  await over(page, inStrip(page, 'right', 'site.html'))
  await page.mouse.down()
  await over(page, inStrip(page, 'left', 'dev'), 0, 14)
  await page.mouse.up()
  await order(page, 'left').toEqual(['dev', 'site.html'])
  await onShow(page, 'left').toEqual(['dev', 'site.html'])
  await expect(panel(page, 'right')).toBeHidden()
  await page.reload()
  await order(page, 'left').toEqual(['dev', 'site.html'])
  await order(page, 'bottom').toEqual(['x', 'y'])
})

test('Esc ends a drag with nothing moved, and a press without one is a click', async ({ page }) => {
  for (const t of ['one', 'two']) await shell(t, 'right')
  await open(page)
  await over(page, inStrip(page, 'right', 'one'))
  await page.mouse.down()
  await page.mouse.move(30, 300, { steps: 6 })
  await expect(page.locator('.pzone.over')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page.locator('.pghost, .pzone')).toHaveCount(0)
  await page.mouse.up()
  await order(page, 'right').toEqual(['one', 'two'])
  await onShow(page, 'right').toEqual(['one'])
  // Dropped where it was: nothing moves, and it is not hidden by the click either.
  await over(page, inStrip(page, 'right', 'one'))
  await page.mouse.down()
  await page.mouse.move(600, 300, { steps: 6 })
  await over(page, inStrip(page, 'right', 'one'))
  await page.mouse.up()
  await order(page, 'right').toEqual(['one', 'two'])
  await onShow(page, 'right').toEqual(['one'])
  // A hand that shakes a little still clicks.
  await over(page, inStrip(page, 'right', 'two'))
  await page.mouse.down()
  await over(page, inStrip(page, 'right', 'two'), 2, 2)
  await page.mouse.up()
  await onShow(page, 'right').toEqual(['one', 'two'])
})

test('without a mouse: ⌥⇧ and an arrow move an icon, which keeps the focus and is said', async ({ page }) => {
  for (const t of ['one', 'two', 'three']) await shell(t, 'right')
  await shell('below', 'bottom')
  await open(page)
  await inStrip(page, 'right', 'one').focus()
  await page.keyboard.press('Alt+Shift+ArrowDown')
  await order(page, 'right').toEqual(['two', 'one', 'three'])
  await expect(inStrip(page, 'right', 'one')).toBeFocused()
  await expect(page.getByText('one: 2 of 3 in the right panel')).toBeAttached()
  await page.keyboard.press('Alt+Shift+ArrowDown')
  await order(page, 'right').toEqual(['two', 'three', 'one'])
  await expect(inStrip(page, 'right', 'one')).toBeFocused()

  // The menu takes it to another panel, and the focus with it.
  await page.keyboard.press('Shift+F10')
  await page.getByRole('menu', { name: 'one: panel' }).getByRole('menuitem', { name: 'Move to the bottom panel' }).press('Enter')
  await order(page, 'bottom').toEqual(['below', 'one'])
  await expect(inStrip(page, 'bottom', 'one')).toBeFocused()
  await expect.poll(async () => (await held('bottom')).length).toBe(2)
})
