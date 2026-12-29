// The panels make room for the agent (ADR 0054): one with no room beside the centre is away but for its strip, comes over the
// centre when the person asks for it, and stays beside it when pinned. The centre's terminal keeps its size meanwhile,
// and a phone's window has the strips in one row. Which panel goes at which size is room.test.ts.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { Launch, ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { catTo, inStrip, panelButton, shownIn, strip, type Side } from './goals/layout-helpers.ts'
import { ctrlKeysEverywhere, ownSettings, signIn } from './pages.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
/** The centre's tab: it writes what is typed to `centre.keys`. */
let agent: TerminalId
test.beforeEach(async () => {
  daemon = await startDaemon()
  ctrlKeysEverywhere(daemon)
  owner = await daemon.owner()
  project = (await daemon.seed(1)).project
  agent = await start('agent', catTo(file('centre.keys')))
})
test.afterEach(() => daemon?.stop())

const file = (name: string) => `${daemon.home}/${name}`
const written = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '')
const start = async (title: string, launch: Launch, where?: Side) =>
  (await owner.call('terminal.open', { project, launch, title, cols: 100, rows: 30, ...(where ? { place: { kind: 'dock' as const, where } } : {}) })).terminal
/** A program that says its terminal's size each time that changes. */
const sizes = (name: string): Launch => ({ kind: 'command', argv: ['sh', '-c', `while :; do now=$(stty size); [ "$now" = "$was" ] || echo "$now" >> ${file(name)}; was=$now; sleep 0.05; done`] })
/** A file of the project's folder that counts clicks: a page loaded again would start from 0. */
const webPage = async (name: string, place: 'panel' | 'tab') => {
  writeFileSync(file(`harbor/${name}.html`), '<!doctype html><body><button onclick="n.textContent=+n.textContent+1">Count</button><output id=n>0</output></body>')
  return (await owner.call('browser.open', { project, address: file(`harbor/${name}.html`), place, new: true })).page.id
}

/** No room for both sides, and for the left one only: the right one goes first. */
const SMALL = { width: 1100, height: 720 }
const PHONE = { width: 390, height: 760 }

async function open(page: Page, size = SMALL, at = `t/${agent}`) {
  await page.setViewportSize(size)
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/${at}`)
  await expect(page.getByRole('main')).toBeVisible()
}
const panel = (page: Page, side: Side): Locator => page.locator(`.panel.${side}`)
const over = (page: Page, side: Side): Locator => page.locator(`.panel.${side}.over`)
const pin = (page: Page, side: Side): Locator => panel(page, side).getByRole('button', { name: 'Keep this panel beside the agent' })
const centre = (page: Page): Locator => page.getByRole('main')
const input = (where: Locator): Locator => where.getByRole('textbox', { name: 'Terminal input' })
const box = async (l: Locator) => (await l.boundingBox())!
const names = (l: Locator) => l.evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')))
/** Types it, and waits until the program has it. */
const typed = async (page: Page, name: string, text: string) => {
  const was = written(name)
  await page.keyboard.type(text)
  await expect.poll(() => written(name)).toBe(was + text)
}

test('the right panel makes room first, then the left; the strips stay, and each is back once there is room', async ({ page }) => {
  await start('west', catTo(file('west')), 'left')
  await start('east', catTo(file('east')), 'right')
  await start('low', catTo(file('low')), 'bottom')
  await open(page, { width: 1700, height: 720 })
  const beside = async () => (await names(page.locator('.panel'))).join()
  await expect.poll(beside).toBe('Left panel,Bottom panel,Right panel')
  for (const [width, height, want] of [
    [1400, 720, 'Left panel,Bottom panel'],
    [1090, 720, 'Left panel,Bottom panel'],
    [1050, 720, 'Bottom panel'],
    [1050, 500, ''],
    [1050, 560, 'Bottom panel'],
    [1700, 720, 'Left panel,Bottom panel,Right panel'],
  ] as const) {
    await page.setViewportSize({ width, height })
    await expect.poll(beside, `${width} by ${height}`).toBe(want)
    for (const side of ['left', 'right', 'bottom'] as const) {
      await expect(strip(page, side)).toBeVisible()
      await expect(shownIn(page, side)).toHaveCount(want.toLowerCase().includes(side) ? 1 : 0)
    }
    const c = await box(centre(page))
    expect(c.width, `${width}`).toBeGreaterThanOrEqual(719)
    // 300 for the agent, and its tabs over it, which are none of that.
    expect(c.height, `${height}`).toBeGreaterThanOrEqual(335)
  }
  await expect(panelButton(page, 'Right panel')).toHaveAttribute('aria-pressed', 'true')
  // Away is not hidden: the next start in a wide window shows it.
  await page.setViewportSize(SMALL)
  await expect.poll(beside).toBe('Left panel,Bottom panel')
  await page.reload()
  await expect.poll(beside).toBe('Left panel,Bottom panel')
  await page.setViewportSize({ width: 1700, height: 720 })
  await expect.poll(beside).toBe('Left panel,Bottom panel,Right panel')
})

test('no frame of a window being resized shows the centre with less than it keeps', async ({ page }) => {
  await start('east', catTo(file('east')), 'right')
  await open(page, { width: 1200, height: 720 })
  await expect(panel(page, 'right')).toBeVisible()
  // The window's own box, frame by frame: what a drag of the window's edge does.
  const seen = await page.evaluate(async () => {
    const [win, main] = [document.querySelector<HTMLElement>('.window')!, document.querySelector<HTMLElement>('.centre')!]
    const out: { least: number; places: string[] } = { least: 1e9, places: [] }
    for (let w = 1200; w >= 900; w -= 5) {
      win.style.width = `${w}px`
      await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))
      const place = document.querySelector('.panel.right') ? 'beside' : 'away'
      if (out.places.at(-1) !== place) out.places.push(place)
      out.least = Math.min(out.least, main.getBoundingClientRect().width)
    }
    return out
  })
  expect(seen.places).toEqual(['beside', 'away'])
  // A panel's part is of the page's width, which stays here: the centre is a little less than its share.
  expect(seen.least).toBeGreaterThan(640)
})

test('with no room, the icon, the button and the key open a panel over the centre, whose terminal keeps its size', async ({ page }) => {
  const sized = await start('sized', sizes('sizes'))
  await start('west', catTo(file('west')), 'left')
  await start('east', catTo(file('east')), 'right')
  await open(page, SMALL, `t/${sized}`)
  await expect(panel(page, 'left')).toBeVisible()
  await expect(panel(page, 'right')).toHaveCount(0)
  await centre(page).locator('.xterm').click()
  // Typing in it here gives it the size it has here; nothing changes that after.
  await page.keyboard.type('x')
  await expect.poll(() => written('sizes').trim().split('\n').length).toBeGreaterThan(1)
  await page.waitForTimeout(500)
  const before = { sizes: written('sizes'), box: await box(centre(page)) }

  const icon = inStrip(page, 'right', 'east')
  for (const [open1, close] of [
    [() => icon.click(), () => icon.click()],
    [() => panelButton(page, 'Right panel').click(), () => panelButton(page, 'Right panel').click()],
    [() => page.keyboard.press('Control+Alt+KeyB'), () => page.keyboard.press('Control+Alt+KeyB')],
    [() => icon.click(), () => centre(page).locator('.xterm').click({ position: { x: 60, y: 200 } })],
  ] as const) {
    await open1()
    await expect(over(page, 'right')).toBeVisible()
    await expect(icon).toHaveAttribute('aria-pressed', 'true')
    await expect(panelButton(page, 'Right panel')).toHaveAttribute('aria-pressed', 'true')
    // Beside its strip, over the centre and only a part of it, with the keys; the left one stays.
    const [p, s, c] = [await box(over(page, 'right')), await box(strip(page, 'right')), await box(centre(page))]
    expect(Math.abs(p.x + p.width - s.x)).toBeLessThanOrEqual(1)
    // Under the centre's tabs: their row and the card's edge.
    expect([p.y, c.x + 40 <= p.x]).toEqual([c.y + 37, true])
    await expect(panel(page, 'left')).toBeVisible()
    await expect(input(over(page, 'right'))).toBeFocused()
    await typed(page, 'east', 'e')
    expect(c).toEqual(before.box)
    await close()
    await expect(panel(page, 'right')).toHaveCount(0)
    await expect(icon).toHaveAttribute('aria-pressed', 'false')
    await expect(input(centre(page))).toBeFocused()
  }
  // Longer than a size takes to reach the program.
  await page.waitForTimeout(500)
  expect(written('sizes')).toBe(before.sizes)
})

test('a panel that makes room while it has the keys gives them to the centre', async ({ page }) => {
  await start('east', catTo(file('east')), 'right')
  await open(page, { width: 1300, height: 720 })
  await panel(page, 'right').locator('.xterm').click()
  await typed(page, 'east', 'there')
  await page.setViewportSize({ width: 1000, height: 720 })
  await expect(panel(page, 'right')).toHaveCount(0)
  await expect(input(centre(page))).toBeFocused()
  await typed(page, 'centre.keys', 'here')
})

test('one panel at a time is over the centre', async ({ page }) => {
  await start('west', catTo(file('west')), 'left')
  await start('east', catTo(file('east')), 'right')
  await start('low', catTo(file('low')), 'bottom')
  await open(page, { width: 900, height: 480 })
  await expect(page.locator('.panel')).toHaveCount(0)
  for (const [side, name] of [['left', 'west'], ['bottom', 'low'], ['right', 'east']] as const) {
    await inStrip(page, side, name).click()
    await expect(over(page, side)).toBeVisible()
    await expect(page.locator('.panel')).toHaveCount(1)
    await expect(input(over(page, side))).toBeFocused()
    await typed(page, name, name)
    const [p, c] = [await box(over(page, side)), await box(centre(page))]
    expect(p.x).toBeGreaterThanOrEqual(c.x - 1)
    expect(p.y).toBeGreaterThanOrEqual(c.y + 37)
    expect(p.x + p.width).toBeLessThanOrEqual(c.x + c.width + 1)
    expect(p.y + p.height).toBeLessThanOrEqual(c.y + c.height + 1)
    expect(p.width * p.height).toBeLessThan(c.width * c.height * 0.9)
  }
})

test('Esc puts a panel away while the focus is in it; a terminal in it keeps its Esc', async ({ page }) => {
  await start('east', catTo(file('east')), 'right')
  await open(page, { width: 1000, height: 720 })
  await inStrip(page, 'right', 'east').click()
  await expect(input(over(page, 'right'))).toBeFocused()
  await page.keyboard.press('Escape')
  await expect.poll(() => written('east')).toBe('\x1b')
  await expect(over(page, 'right')).toBeVisible()
  // Out of the terminal, in the panel's header: the open menu first, then the panel; the keys go back to the centre.
  await over(page, 'right').getByRole('button', { name: 'east: more' }).click()
  await expect(page.getByRole('menu', { name: 'east: more' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(over(page, 'right')).toBeVisible()
  await over(page, 'right').getByRole('button', { name: 'east: more' }).focus()
  await page.keyboard.press('Escape')
  await expect(panel(page, 'right')).toHaveCount(0)
  await expect(input(centre(page))).toBeFocused()
  await typed(page, 'centre.keys', 'back')

  // Opened from the keyboard, the focus goes back to the icon. With it outside the panel, Esc is not the panel's.
  await start('other', catTo(file('other')), 'right')
  await inStrip(page, 'right', 'other').focus()
  await page.keyboard.press('ArrowUp')
  await expect(inStrip(page, 'right', 'east')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(input(over(page, 'right'))).toBeFocused()
  await inStrip(page, 'right', 'east').focus()
  await page.keyboard.press('Escape')
  await expect(over(page, 'right')).toBeVisible()
  await over(page, 'right').getByRole('button', { name: 'east: more' }).focus()
  await page.keyboard.press('Escape')
  await expect(panel(page, 'right')).toHaveCount(0)
  await expect(inStrip(page, 'right', 'east')).toBeFocused()
})

test('the pin keeps a panel beside the centre, here and after a reload, until it is unpinned', async ({ page }) => {
  await start('low', catTo(file('low')), 'bottom')
  await open(page, { width: 1000, height: 480 })
  await expect(panel(page, 'bottom')).toHaveCount(0)
  await inStrip(page, 'bottom', 'low').click()
  // Alone at the bottom it has no header beside the centre; over it, it has one, with the pin.
  await expect(over(page, 'bottom').getByRole('heading', { name: 'low' })).toBeVisible()
  const whole = (await box(centre(page))).height
  await expect(input(over(page, 'bottom'))).toBeFocused()
  await pin(page, 'bottom').press('Enter')
  await expect(over(page, 'bottom')).toHaveCount(0)
  await expect(pin(page, 'bottom')).toHaveAttribute('aria-pressed', 'true')
  await expect(pin(page, 'bottom')).toBeFocused()
  const [c, p] = [await box(centre(page)), await box(panel(page, 'bottom'))]
  expect(c.height).toBeLessThan(whole - 60)
  expect(p.y).toBeGreaterThanOrEqual(c.y + c.height)
  // A click on the centre leaves it.
  await centre(page).locator('.xterm').click()
  await expect(panel(page, 'bottom')).toBeVisible()
  await page.reload()
  await expect(pin(page, 'bottom')).toHaveAttribute('aria-pressed', 'true')
  await pin(page, 'bottom').click()
  await expect(over(page, 'bottom')).toBeVisible()
  await centre(page).click({ position: { x: 100, y: 60 } })
  await expect(panel(page, 'bottom')).toHaveCount(0)
  await page.reload()
  await expect(inStrip(page, 'bottom', 'low')).toHaveAttribute('aria-pressed', 'false')
  await expect(panel(page, 'bottom')).toHaveCount(0)
})

test('a panel’s line stops where the centre is at its minimum, unless the panel is pinned or over it', async ({ page }) => {
  await start('east', catTo(file('east')), 'right')
  await open(page, { width: 1300, height: 720 })
  const line = page.getByRole('separator', { name: 'Resize the right panel' })
  const drag = async (to: number) => {
    const b = await box(line)
    await page.mouse.move(b.x + b.width / 2, 300)
    await page.mouse.down()
    await page.mouse.move(to, 300, { steps: 12 })
    await page.mouse.up()
  }
  await drag(500)
  await expect.poll(async () => Math.round((await box(centre(page))).width)).toBe(720)
  await expect(panel(page, 'right')).toBeVisible()
  await expect(over(page, 'right')).toHaveCount(0)
  // A pixel less, and it is away. Over the centre it goes on, and stays as wide as the person made it.
  await page.setViewportSize({ width: 1290, height: 720 })
  await expect(panel(page, 'right')).toHaveCount(0)
  await inStrip(page, 'right', 'east').click()
  await expect(over(page, 'right')).toBeVisible()
  await drag(620)
  await expect.poll(async () => Math.abs((await box(over(page, 'right'))).x - 620)).toBeLessThan(6)
  await pin(page, 'right').click()
  await drag(700)
  await expect.poll(async () => Math.abs((await box(panel(page, 'right'))).x - 700)).toBeLessThan(6)
  expect((await box(centre(page))).width).toBeLessThan(720)
})

test('pages go with their panel over the centre and back, without loading again, over the centre’s own page', async ({ page }) => {
  const mine = await webPage('mine', 'tab')
  const side = await webPage('side', 'panel')
  await open(page, { width: 1300, height: 720 }, `w/${mine}`)
  const frame = (id: number) => page.locator(`.vframe[data-page="${id}"]`)
  const inside = (id: number) => frame(id).locator('iframe').contentFrame().locator('iframe').contentFrame()
  const count = (id: number) => inside(id).getByRole('button', { name: 'Count' })
  const counted = (id: number) => inside(id).locator('output')
  await count(side).click()
  await count(mine).click()
  await expect(counted(side)).toHaveText('1')

  await page.setViewportSize({ width: 1000, height: 720 })
  await expect(frame(side)).toBeHidden()
  await inStrip(page, 'right', 'side.html').click()
  await expect(over(page, 'right')).toBeVisible()
  // Its page is the one on top there, and follows the panel's line.
  const onTop = async () => {
    const b = await box(over(page, 'right').locator('.vplace'))
    return page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest<HTMLElement>('.vframe')?.dataset.page, [b.x + b.width / 2, b.y + b.height / 2])
  }
  await expect.poll(onTop).toBe(String(side))
  await count(side).click()
  await expect(counted(side)).toHaveText('2')
  const line = page.getByRole('separator', { name: 'Resize the right panel' })
  await line.focus()
  await page.keyboard.press('ArrowLeft')
  await expect.poll(async () => (await box(frame(side))).x - (await box(over(page, 'right').locator('.vplace'))).x).toBe(0)

  // A dialog is over both, and neither page is in reach.
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect.poll(onTop).toBeUndefined()
  await expect(page.locator('.window > .frame-layer').last()).toHaveAttribute('inert', '')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  // A press in the centre's own page puts the panel away, and is that page's too.
  await expect(over(page, 'right')).toBeVisible()
  // Straight from one page to the other: this window gets no event of that.
  await count(side).click()
  await expect(counted(side)).toHaveText('3')
  await count(mine).click()
  await expect(panel(page, 'right')).toHaveCount(0)
  await expect(counted(mine)).toHaveText('2')
  await page.setViewportSize({ width: 1300, height: 720 })
  await expect(panel(page, 'right')).toBeVisible()
  await expect(counted(side)).toHaveText('3')
})

test('a page that comes by itself marks its icon and never opens over the agent', async ({ page }) => {
  await start('east', catTo(file('east')), 'right')
  await open(page, { width: 1000, height: 720 })
  await expect(inStrip(page, 'right', 'east')).toHaveAttribute('aria-pressed', 'false')
  await centre(page).locator('.xterm').click()
  await webPage('report', 'panel')
  await expect(inStrip(page, 'right', 'report.html, new')).toBeVisible()
  await expect(panel(page, 'right')).toHaveCount(0)
  // Its badge is filled with the accent's colour, and no edge of the strip cuts it.
  const badge = strip(page, 'right').locator('.al-badge')
  expect(await badge.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe(await badge.evaluate((e) => {
    const accent = e.appendChild(document.createElement('i'))
    accent.style.background = 'var(--al-accent)'
    const colour = getComputedStyle(accent).backgroundColor
    accent.remove()
    return colour
  }))
  expect(await badge.evaluate((e) => {
    const [b, s] = [e, e.closest('.pstrip')!].map((x) => x.getBoundingClientRect())
    return b!.top >= s!.top && b!.right <= s!.right
  })).toBe(true)
  await typed(page, 'centre.keys', 'on')
  await inStrip(page, 'right', 'report.html').click()
  await expect(over(page, 'right')).toBeVisible()
  await expect(strip(page, 'right').locator('.al-badge')).toHaveCount(0)
})

test('a phone has the strips in one row under the centre and one thing over it, and a wide window keeps what it shows', async ({ page }) => {
  await start('west', catTo(file('west')), 'left')
  for (const t of ['one', 'two']) await start(t, catTo(file(t)), 'right')
  await start('low', catTo(file('low')), 'bottom')
  await open(page, { width: 1700, height: 720 })
  await inStrip(page, 'right', 'two').click()
  await inStrip(page, 'left', 'west').click()
  const wide = async () => [await names(shownIn(page, 'left')), await names(shownIn(page, 'bottom')), await names(shownIn(page, 'right'))]
  await expect.poll(wide).toEqual([[], ['low'], ['one', 'two']])

  await page.setViewportSize(PHONE)
  await expect(page.locator('.panel')).toHaveCount(0)
  // The card, under the row of tabs.
  const c = await box(page.locator('.cbody'))
  expect([c.x, c.width]).toEqual([6, 378])
  // One row of icons, all at the same height, under the centre; the page itself does not scroll.
  const icons = page.locator('.strips .psb')
  await expect(icons).toHaveCount(5)
  const boxes = await icons.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON() as DOMRect))
  expect(new Set(boxes.map((b) => b.y)).size).toBe(1)
  for (const b of boxes) expect([b.width, b.height, b.y > c.y + c.height, b.x >= 0 && b.right <= 390]).toEqual([40, 40, true, true])
  expect(await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight])).toEqual([390, 760])

  for (const [side, name] of [['left', 'west'], ['right', 'one'], ['bottom', 'low'], ['right', 'two']] as const) {
    await inStrip(page, side, name).click()
    await expect(over(page, side).getByRole('heading', { name })).toBeVisible()
    await expect(page.locator('.psec')).toHaveCount(1)
    await expect(shownIn(page, side)).toHaveCount(1)
    expect(await box(over(page, side))).toEqual(c)
    await expect(input(over(page, side))).toBeFocused()
    await typed(page, name, name)
  }
  await expect(page.getByRole('button', { name: 'Keep this panel beside the agent' })).toHaveCount(0)
  await expect(page.getByRole('separator')).toHaveCount(0)
  // The arrows go along the row.
  await inStrip(page, 'right', 'one').focus()
  await page.keyboard.press('ArrowRight')
  await expect(inStrip(page, 'right', 'two')).toBeFocused()
  await inStrip(page, 'right', 'two').click()
  await expect(page.locator('.panel')).toHaveCount(0)
  await expect(input(centre(page))).toBeFocused()

  await page.setViewportSize({ width: 1700, height: 720 })
  await expect.poll(wide).toEqual([[], ['low'], ['one', 'two']])
})

test('on a phone an icon is dragged along the row to another panel’s, and what it shows goes with it', async ({ page }) => {
  await start('one', catTo(file('one')), 'right')
  await start('low', catTo(file('low')), 'bottom')
  await open(page, PHONE)
  await inStrip(page, 'right', 'one').click()
  await expect(over(page, 'right')).toBeVisible()
  const [from, to] = [await box(inStrip(page, 'right', 'one')), await box(inStrip(page, 'bottom', 'low'))]
  await page.mouse.move(from.x + 20, from.y + 20)
  await page.mouse.down()
  await page.mouse.move(to.x + 4, to.y + 20, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => names(strip(page, 'bottom').locator('[data-key]'))).toEqual(['one', 'low'])
  await expect(over(page, 'bottom').getByRole('heading', { name: 'one' })).toBeVisible()
  await expect(page.locator('.panel')).toHaveCount(1)
})

test('Settings › Appearance has the switch and the agent’s least size, and a window open meanwhile follows', async ({ page, context }) => {
  await start('east', catTo(file('east')), 'right')
  await open(page, { width: 1000, height: 720 })
  await expect(panel(page, 'right')).toHaveCount(0)
  const settings = await context.newPage()
  await settings.goto(`${daemon.url}/settings/appearance`)
  const width = settings.getByRole('spinbutton', { name: 'The agent’s least width' })
  await expect(width).toHaveValue('720')
  await width.fill('500')
  await width.press('Tab')
  await expect(panel(page, 'right')).toBeVisible()
  await width.fill('9000')
  await width.press('Tab')
  await expect(width).toHaveValue('2000')
  await expect(panel(page, 'right')).toHaveCount(0)
  await settings.getByRole('switch', { name: 'Panels make room for the agent' }).click()
  await expect(panel(page, 'right')).toBeVisible()
  await expect(over(page, 'right')).toHaveCount(0)
  await settings.reload()
  await expect(settings.getByRole('switch', { name: 'Panels make room for the agent' })).not.toBeChecked()
  await expect(width).toBeDisabled()
})

test('a window that kept its settings before this loads them, and its panels make room', async ({ page }) => {
  await start('east', catTo(file('east')), 'right')
  await ownSettings(page.context(), { termSize: 15, overlaySize: 70 })
  await open(page, { width: 1000, height: 720 })
  await expect(panel(page, 'right')).toHaveCount(0)
  await expect(strip(page, 'right')).toBeVisible()
  await page.goto(`${daemon.url}/settings/appearance`)
  await expect(page.getByRole('spinbutton', { name: 'Size' })).toHaveValue('15')
})
