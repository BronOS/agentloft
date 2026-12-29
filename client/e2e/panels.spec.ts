import { closeIn, inStrip, menuIn, showIn, shownIn, strip, topTab } from './goals/layout-helpers.ts'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { ownSettings, signIn, watchSocket } from './pages.ts'
import { terminalsOnly } from '@agentloft/sdk/layout.ts'

// xterm draws with WebGL, which leaves no text to read: these tests turn WebGL off, so it falls back to its DOM
// renderer, and the shell's output is text in the page.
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

const shell = async (title: string) =>
  (await owner.call('terminal.open', { project, launch: { kind: 'shell' }, title, cols: 100, rows: 30 })).terminal
const dock = (terminal: TerminalId, where: 'bottom' | 'right' | 'left' = 'bottom') =>
  owner.call('layout.move', { project, item: { kind: 'terminal', terminal }, to: { kind: 'dock', where } })
const state = () => owner.call('state.sync', {})
const docked = async (where: 'bottom' | 'right' | 'left' = 'bottom') =>
  terminalsOnly((await state()).layouts.find((l) => l.project === project)!.layout)[where].map((d) => d.terminal)

/** The window on the first tab, with the bottom panel's parts. */
async function open(page: Page) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${first}`)
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  const bottom = page.getByRole('region', { name: 'Bottom panel' })
  return {
    bottom,
    button: page.getByRole('button', { name: 'Bottom panel', exact: true }),
    splitter: page.getByRole('separator', { name: 'Resize the bottom panel' }),
    keys: (where: ReturnType<Page['getByRole']>) => where.getByRole('textbox', { name: 'Terminal input' }),
  }
}

test('hiding a panel keeps its programs', async ({ page }) => {
  const logs = await shell('logs')
  await dock(logs)
  const { bottom, button } = await open(page)

  // A program in it: the panel is shown at the start.
  await expect(bottom).toBeVisible()
  await expect(shownIn(page, 'bottom')).toHaveAccessibleName('logs')
  await bottom.locator('.xterm').click()
  await page.keyboard.type('echo kept-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(bottom).toContainText('kept-42')

  // Hidden: the program runs on, and comes back as it was.
  await button.click()
  await expect(bottom).toBeHidden()
  await expect(inStrip(page, 'bottom', 'logs')).toHaveAttribute('aria-pressed', 'false')
  await expect(button).toHaveAccessibleDescription(/logs running in it/)
  expect(await docked()).toEqual([logs])
  expect((await state()).tabs.find((t) => t.terminal === logs)?.state.kind).toBe('running')
  await button.click()
  await expect(bottom).toContainText('kept-42')

  // ✕ on its strip button ends it, and with nothing left the panel and its strip are gone.
  await inStrip(page, 'bottom', 'logs').locator('.cx').click()
  await expect(bottom).toBeHidden()
  await expect(strip(page, 'bottom')).toHaveCount(0)
  await expect.poll(async () => (await state()).tabs.some((t) => t.terminal === logs)).toBe(false)
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await expect(button).not.toHaveAccessibleDescription(/running in it/)
})

test('a hidden panel comes back on what it showed, each part its size', async ({ page }) => {
  // Blank pages: a terminal would come back by having had the keys last, a page or a room has only this.
  for (let i = 0; i < 3; i++) await owner.call('browser.open', { project, address: '', place: 'panel', new: true })
  await open(page)
  const right = page.getByRole('complementary', { name: 'Right panel' })
  const buttons = strip(page, 'right').getByRole('button')
  const pressed = () => buttons.evaluateAll((els) => els.map((e) => e.getAttribute('aria-pressed') === 'true'))
  await expect.poll(pressed).toEqual([true, false, false])
  await buttons.nth(2).click()
  await expect.poll(pressed).toEqual([true, false, true])
  const line = right.getByRole('separator')
  await line.focus()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  const heights = () => right.locator('.psec').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)))
  const was = await heights()
  expect(was[1]! - was[0]!).toBeGreaterThan(40)

  const button = page.getByRole('button', { name: 'Right panel', exact: true })
  await button.click()
  await expect(right).toBeHidden()
  await expect.poll(pressed).toEqual([false, false, false])
  await button.click()
  await expect.poll(pressed).toEqual([true, false, true])
  expect(await heights()).toEqual(was)

  // The same after a reload, hidden or not.
  await button.click()
  await expect(right).toBeHidden()
  await page.reload()
  await expect.poll(pressed).toEqual([false, false, false])
  await button.click()
  await expect.poll(pressed).toEqual([true, false, true])
  await expect.poll(heights).toEqual(was)
})

test('a panel with programs is shown when the window opens, until the person hides it', async ({ page }) => {
  await dock(await shell('kept'))
  const { bottom, button } = await open(page)
  await expect(bottom).toBeVisible()
  await expect(button).toHaveAttribute('aria-pressed', 'true')

  await page.reload()
  await expect(bottom).toBeVisible()
  await button.click()
  await expect(bottom).toBeHidden()

  // Hidden stays hidden for this window across reloads; the program is still there.
  await page.reload()
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await expect(bottom).toBeHidden()
  await button.click()
  await expect(shownIn(page, 'bottom')).toHaveAccessibleName('kept')
})

test('a panel with no programs stays closed on a fresh page', async ({ page }) => {
  const { bottom, button } = await open(page)
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await expect(bottom).toBeHidden()
})

test('a misplaced terminal is told once', async ({ page }) => {
  const lost = await shell('lost')
  await signIn(page, daemon)
  // A layout the daemon cannot read: at its next start every terminal of the project has no place.
  const db = new DatabaseSync(join(daemon.dataDir, 'agentloft.db'))
  db.prepare('UPDATE layouts SET doc_json = ? WHERE project_id = ?').run('not a layout', project)
  db.close()
  await daemon.restart()
  owner = await daemon.owner()
  expect(await docked()).toEqual(expect.arrayContaining([first, lost]))

  const told = page.getByRole('status').getByText(/had no place in the layout/)
  await page.goto(`${daemon.url}/p/${project}`)
  await expect(told).toHaveCount(1)
  await expect(told).toContainText('lost')
  await expect(inStrip(page, 'bottom', 'lost')).toBeVisible()

  // Again in this browser: the same terminals are not told twice. The button shows them, so the layout is in.
  await page.reload()
  await expect(inStrip(page, 'bottom', 'lost')).toBeVisible()
  await expect(told).toHaveCount(0)
})

test("splitters are this window's own", async ({ page, context }) => {
  const socket = await watchSocket(page)
  const { button, splitter, bottom } = await open(page)
  await button.click()
  // An empty bottom panel's button starts a shell there; the other windows open on it.
  await expect(bottom.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
  const before = await splitter.getAttribute('aria-valuenow')
  const sent = () => ['layout.move', 'settings.set', 'client.appearance', 'project.update'].map((m) => socket.count(m))
  const sentBefore = sent()

  // Another window of this browser on the same project.
  const other = await context.newPage()
  await other.goto(`${daemon.url}/p/${project}/t/${first}`)
  const otherSplitter = other.getByRole('separator', { name: 'Resize the bottom panel' })
  await expect(otherSplitter).toHaveAttribute('aria-valuenow', before!)

  const box = (await splitter.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, box.y - 120, { steps: 5 })
  await page.mouse.up()
  await expect(splitter).not.toHaveAttribute('aria-valuenow', before!)
  const after = await splitter.getAttribute('aria-valuenow')

  // Nothing about the size went to the daemon.
  expect(sent()).toEqual(sentBefore)
  // A window started now reads what this browser wrote last; the one already open did not follow.
  const next = await context.newPage()
  await next.goto(`${daemon.url}/p/${project}/t/${first}`)
  await expect(next.getByRole('separator', { name: 'Resize the bottom panel' })).toHaveAttribute('aria-valuenow', after!)
  await expect(otherSplitter).toHaveAttribute('aria-valuenow', before!)
})

test('a splitter works without a mouse', async ({ page }) => {
  const { button, splitter, bottom } = await open(page)
  await button.click()
  await expect(splitter).toHaveAttribute('aria-orientation', 'horizontal')
  await expect(splitter).toHaveAttribute('aria-valuenow', '72')
  const height = async () => (await bottom.boundingBox())!.height
  const was = await height()

  await splitter.focus()
  await expect(splitter).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await expect(splitter).toHaveAttribute('aria-valuenow', '62')
  await expect.poll(height).toBeGreaterThan(was)
  await page.keyboard.press('ArrowDown')
  await expect(splitter).toHaveAttribute('aria-valuenow', '67')

  // A double click puts the panel back to its default size.
  await splitter.dblclick()
  await expect(splitter).toHaveAttribute('aria-valuenow', '72')
})

test('closing a docked program gives the keys back', async ({ page }) => {
  const mine = await shell('mine')
  const theirs = await shell('theirs')
  await dock(mine)
  await dock(theirs)
  const { bottom, keys } = await open(page)
  const centre = page.getByRole('main', { name: 't1' })
  await expect(bottom).toBeVisible()

  // Closed here while it has the keys: they go back to the tab on show, and its neighbour is shown.
  await showIn(page, 'bottom', 'theirs')
  await showIn(page, 'bottom', 'mine')
  await expect(keys(bottom)).toBeFocused()
  await closeIn(page, 'bottom', 'mine')
  await expect(inStrip(page, 'bottom', 'mine')).toHaveCount(0)
  await expect(shownIn(page, 'bottom')).toHaveAccessibleName('theirs')
  await expect(keys(centre)).toBeFocused()
  await page.keyboard.type('echo back-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(centre).toContainText('back-42')

  // Closed from elsewhere while it has the keys: they stay off until a click.
  await bottom.locator('.xterm').click()
  await owner.call('terminal.close', { terminal: theirs })
  await expect(bottom).toBeHidden()
  await expect(keys(centre)).not.toBeFocused()
})

/** A docked command that waits for one line, then exits with `code`. */
const job = async (title: string, code: number) =>
  (
    await owner.call('terminal.open', {
      project,
      launch: { kind: 'command', argv: ['sh', '-c', `read line; exit ${code}`] },
      title,
      cols: 100,
      rows: 30,
      place: { kind: 'dock', where: 'bottom' },
    })
  ).terminal

test('a failed docked program says its code', async ({ page }) => {
  const fine = await job('fine-job', 0)
  const bad = await job('bad-job', 3)
  const { bottom } = await open(page)
  await expect(bottom).toBeVisible()
  const toasts = page.getByRole('status')
  /** The person ends a job: Enter in it. */
  const end = async (title: string) => {
    await showIn(page, 'bottom', title)
    await bottom.locator('.xterm').click()
    await page.keyboard.press('Enter')
  }

  // Ended with 0: not told.
  await end('fine-job')
  await expect.poll(async () => (await state()).tabs.find((t) => t.terminal === fine)?.state.kind ?? 'gone').not.toBe('running')
  await expect(shownIn(page, 'bottom')).toHaveAccessibleName('bad-job')
  // Ended with 3: told, with its code.
  await end('bad-job')
  await expect.poll(async () => (await state()).tabs.find((t) => t.terminal === bad)?.state.kind ?? 'gone').not.toBe('running')
  await expect(toasts.getByText('bad-job failed with exit code 3.')).toBeVisible()
  await expect(toasts.getByText(/fine-job/)).toHaveCount(0)
})

const entry = (id: string, label: string) => ({
  id,
  label,
  launch: { kind: 'command' as const, argv: ['sh', '-c', `echo ${id}-up; exec sleep 600`] },
  scope: 'all' as const,
  place: 'tab' as const,
})

test('a program opened into the bottom panel is not drawn in the centre, one opened in the tab row is', async ({ page }) => {
  const menu = (await state()).settings!.newTabMenu
  await owner.call('settings.set', { key: 'newTabMenu', value: [...menu, entry('in-panel', 'inpanel'), entry('in-row', 'inrow')] })
  const { bottom, button } = await open(page)
  const centre = page.getByRole('main', { name: 't1' })
  await button.click()
  await expect(bottom).toBeVisible()

  // Opened from the panel's +: the panel shows it; the centre and the address stay on the tab before.
  await inStrip(page, 'bottom', 'New terminal here').click()
  await page.getByRole('menuitem', { name: /^inpanel/ }).click()
  await expect(shownIn(page, 'bottom')).toHaveAccessibleName('inpanel')
  await expect(centre).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/t/${first}$`))

  // Opened in the tab row from +: the address follows it.
  await page.getByRole('button', { name: 'New tab', exact: true }).click()
  await page.getByRole('menu', { name: 'New tab' }).getByRole('menuitem', { name: /^inrow/ }).click()
  const row = (await state()).tabs.find((t) => t.title === 'inrow')!.terminal
  await expect(page).toHaveURL(new RegExp(`/t/${row}$`))
})

const panelEntry = (id: string, label: string, argv: string[]) => ({ id, label, launch: { kind: 'command' as const, argv }, scope: 'all' as const, place: 'bottom' as const })

test('a program opened into the bottom panel becomes the one shown, and opens the panel', async ({ page }) => {
  const menu = (await state()).settings!.newTabMenu
  await owner.call('settings.set', { key: 'newTabMenu', value: [...menu, panelEntry('pa', 'pone', ['sleep', '600']), panelEntry('pb', 'ptwo', ['cat'])] })
  const { button } = await open(page)
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  const plus = async (label: string) => {
    await page.getByRole('button', { name: 'New tab', exact: true }).click()
    await page.getByRole('menu', { name: 'New tab' }).getByRole('menuitem', { name: new RegExp(`^${label}`) }).click()
  }

  // The panel is closed: opening one opens it, with that one shown.
  await plus('pone')
  await expect(shownIn(page, 'bottom')).toHaveAccessibleName(/pone|sleep/)
  // Another one: it is the one shown now.
  await plus('ptwo')
  await expect(shownIn(page, 'bottom')).toHaveAccessibleName(/ptwo|cat/)
  await expect(inStrip(page, 'bottom', /pone|sleep/)).toHaveAttribute('aria-pressed', 'false')
})

test('a program in a panel has a menu on its strip button: right click, Shift+F10 and the menu key', async ({ page }) => {
  const logs = await shell('logs')
  await dock(logs)
  await open(page)

  // Right click: back to the tab row, or to another panel; no move to the panel it is in.
  const menu = await menuIn(page, 'bottom', 'logs')
  await expect(menu.getByRole('menuitem')).toHaveText(['Show only this here', 'Move left on the strip', 'Move right on the strip', 'Move to the left panel', 'Move to the right panel', 'Move to a tab', 'Close'])
  await menu.getByRole('menuitem', { name: 'Move to the right panel' }).click()
  await expect.poll(() => docked('right')).toEqual([logs])
  await expect.poll(() => docked('bottom')).toEqual([])

  // The keys open it too, on the right panel's strip; Esc gives the focus back to the button.
  const button = inStrip(page, 'right', 'logs')
  for (const key of ['Shift+F10', 'ContextMenu']) {
    await button.focus()
    await page.keyboard.press(key)
    await expect(page.getByRole('menu', { name: 'logs: panel' }).getByRole('menuitem', { name: 'Show only this here' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(button).toBeFocused()
  }

  // Move to a tab: the program is a tab of the row again, and leaves the panel.
  await (await menuIn(page, 'right', 'logs')).getByRole('menuitem', { name: 'Move to a tab' }).click()
  await expect.poll(() => docked('right')).toEqual([])
  await expect(page.getByRole('tablist').getByRole('tab', { name: 'logs' })).toBeVisible()
})

test('the left panel key shows and hides it, as its button does', async ({ page }) => {
  await open(page)
  const left = page.getByRole('complementary', { name: 'Left panel' })
  const button = page.getByRole('button', { name: 'Left panel', exact: true })
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('Control+Shift+KeyB')
  await expect(button).toHaveAttribute('aria-pressed', 'true')
  await expect(left).toBeVisible()
  await page.keyboard.press('Control+Shift+KeyB')
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await expect(left).toHaveCount(0)
})

test('a left panel: its button, its splitter, its size per project', async ({ page }) => {
  const { bottom } = await open(page)
  const left = page.getByRole('complementary', { name: 'Left panel' })
  const centre = page.getByRole('main', { name: 't1' })
  const button = page.getByRole('button', { name: 'Left panel', exact: true })
  await expect(left).toHaveCount(0)
  await expect(button).toHaveAttribute('aria-pressed', 'false')

  // Shown on the left of the centre, 260 px wide beside its strip, which is 24% of this window.
  await button.click()
  await expect(left.getByText('The left panel is empty')).toBeVisible()
  await expect(bottom).toHaveCount(0)
  const l = (await left.boundingBox())!
  const c = (await centre.boundingBox())!
  expect(l.x + l.width).toBeLessThanOrEqual(c.x)
  const splitter = page.getByRole('separator', { name: 'Resize the left panel' })
  await expect(splitter).toHaveAttribute('aria-orientation', 'vertical')
  await expect(splitter).toHaveAttribute('aria-valuenow', '24')

  // The keys move it, and a double click puts it back.
  await splitter.focus()
  await page.keyboard.press('ArrowRight')
  await expect(splitter).toHaveAttribute('aria-valuenow', '29')
  await expect.poll(async () => (await left.boundingBox())!.width).toBeGreaterThan(l.width)
  await splitter.dblclick()
  await expect(splitter).toHaveAttribute('aria-valuenow', '24')
  await page.keyboard.press('ArrowRight')

  // The right and left panels at once leave the centre between them, in a window with room for all three.
  await page.setViewportSize({ width: 2000, height: 720 })
  await page.getByRole('button', { name: 'Right panel', exact: true }).click()
  const right = page.getByRole('complementary', { name: 'Right panel' })
  const r = (await right.boundingBox())!
  const c2 = (await centre.boundingBox())!
  expect(c2.x + c2.width).toBeLessThanOrEqual(r.x)
  await page.getByRole('button', { name: 'Right panel', exact: true }).click()

  // Hidden and shown again, then after a reload: the size is the one kept for this project.
  await button.click()
  await expect(left).toHaveCount(0)
  await page.reload()
  await expect(centre).toBeVisible()
  await button.click()
  await expect(splitter).toHaveAttribute('aria-valuenow', '29')
})

const leftPanel = (page: Page) => page.getByRole('complementary', { name: 'Left panel' })
const row = (page: Page) => page.getByRole('tablist', { name: 'Tabs' })

test('a tab moves to the left panel from its menu, between the panels, and back to the row', async ({ page }) => {
  const side = await shell('side')
  await open(page)
  const left = leftPanel(page)
  const right = page.getByRole('complementary', { name: 'Right panel' })
  await expect(left).toHaveCount(0)

  // From the tab row: the left panel opens and shows it; the row no longer has it.
  await row(page).getByRole('tab', { name: 'side' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to the left panel' }).click()
  await expect(left.getByRole('group', { name: 'side' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Left panel', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(row(page).getByRole('tab', { name: 'side' })).toHaveCount(0)
  await expect.poll(() => docked('left')).toEqual([side])

  // Its menu: the other panels and the row, not the left panel it is in. Its header has the same one.
  let menu = await menuIn(page, 'left', 'side')
  const items = ['Show only this here', 'Move up on the strip', 'Move down on the strip', 'Move to the bottom panel', 'Move to the right panel', 'Move to a tab', 'Close']
  await expect(menu.getByRole('menuitem')).toHaveText(items)
  await page.keyboard.press('Escape')
  await left.getByRole('button', { name: 'side: more' }).click()
  menu = page.getByRole('menu', { name: 'side: more' })
  await expect(menu.getByRole('menuitem')).toHaveText(items)
  await menu.getByRole('menuitem', { name: 'Move to the right panel' }).click()
  await expect(right.getByRole('group', { name: 'side' })).toBeVisible()
  await expect(left).toHaveCount(0)
  await expect.poll(() => docked('left')).toEqual([])
  await expect.poll(() => docked('right')).toEqual([side])

  // And back from the right to the left.
  menu = await menuIn(page, 'right', 'side')
  await menu.getByRole('menuitem', { name: 'Move to the left panel' }).click()
  await expect(left.getByRole('group', { name: 'side' })).toBeVisible()
  await expect.poll(() => docked('left')).toEqual([side])

  // Move to a tab: a tab of the row again, and gone from the panel.
  menu = await menuIn(page, 'left', 'side')
  await menu.getByRole('menuitem', { name: 'Move to a tab' }).click()
  await expect(row(page).getByRole('tab', { name: 'side' })).toBeVisible()
  await expect(left).toHaveCount(0)
  await expect.poll(() => docked('left')).toEqual([])
})

test('the left panel with a program comes back after a reload: shown, hidden as the person left it, its size', async ({ page }) => {
  await dock(await shell('kept'), 'left')
  await open(page)
  const left = leftPanel(page)
  const button = page.getByRole('button', { name: 'Left panel', exact: true })
  const splitter = page.getByRole('separator', { name: 'Resize the left panel' })
  await expect(left.getByRole('group', { name: 'kept' })).toBeVisible()
  await expect(button).toHaveAttribute('aria-pressed', 'true')

  // Dragged wider.
  await expect(splitter).toHaveAttribute('aria-valuenow', '24')
  const box = (await splitter.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 150, box.y + box.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect(splitter).not.toHaveAttribute('aria-valuenow', '24')
  const size = (await splitter.getAttribute('aria-valuenow'))!
  const width = (await left.boundingBox())!.width

  // A reload: shown again, at that size.
  await page.reload()
  await expect(left.getByRole('group', { name: 'kept' })).toBeVisible()
  await expect(splitter).toHaveAttribute('aria-valuenow', size)
  await expect.poll(async () => Math.round((await left.boundingBox())!.width)).toBe(Math.round(width))

  // Hidden, then a reload: it stays hidden, and the program is still in it.
  await button.click()
  await expect(left).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await expect(button).toHaveAccessibleDescription(/kept running in it/)
  await expect(left).toHaveCount(0)
  await button.click()
  await expect(left.getByRole('group', { name: 'kept' })).toBeVisible()
  await expect(splitter).toHaveAttribute('aria-valuenow', size)
})

test('after a daemon restart the program is still on the left and the panel shows it', async ({ page }) => {
  const kept = await shell('kept')
  const two = await shell('two')
  await dock(kept, 'left')
  await dock(two, 'left')
  await open(page)
  const left = leftPanel(page)
  await showIn(page, 'left', 'two')
  await expect(left.getByRole('group', { name: 'kept' })).toBeVisible()

  await daemon.restart()
  owner = await daemon.owner()
  expect(await docked('left')).toEqual([kept, two])

  // The open page draws it again once it is back.
  await expect(page.getByText('Reconnecting to agentloft…')).toBeHidden({ timeout: 20_000 })
  await expect(left.getByRole('group', { name: 'kept' })).toBeVisible()
  await expect(shownIn(page, 'left')).toHaveCount(2)
  const at = left.getByRole('group', { name: 'kept' })
  await at.locator('.xterm').click()
  await expect(at.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
  await page.keyboard.type('echo left-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(left).toContainText('left-42')

  // A page opened now shows it too.
  await page.goto(`${daemon.url}/p/${project}/t/${first}`)
  await expect(left.getByRole('group', { name: 'kept' })).toBeVisible()
  await expect(row(page).getByRole('tab', { name: 'kept' })).toHaveCount(0)
})

test('the left, right and bottom panels at once do not overlap each other or the centre', async ({ page }) => {
  await dock(await shell('on-left'), 'left')
  await dock(await shell('on-right'), 'right')
  await dock(await shell('below'), 'bottom')
  // None makes room for the centre: all of them are beside it, however wide.
  await ownSettings(page.context(), { panelsMakeRoom: false })
  const { bottom } = await open(page)
  const left = leftPanel(page)
  const right = page.getByRole('complementary', { name: 'Right panel' })
  const centre = page.getByRole('main', { name: 't1' })
  for (const [panel, name] of [[left, 'on-left'], [right, 'on-right'], [bottom, 'below']] as const)
    await expect(panel.getByRole('group', { name })).toBeVisible()

  const boxes = async () => {
    const [l, c, r, b] = await Promise.all([left, centre, right, bottom].map(async (x) => (await x.boundingBox())!))
    return { l: l!, c: c!, r: r!, b: b! }
  }
  const check = async () => {
    const { l, c, r, b } = await boxes()
    for (const x of [l, c, r, b]) expect(x.width * x.height).toBeGreaterThan(0)
    // Left, centre and right side by side, in that order.
    expect(l.x + l.width).toBeLessThanOrEqual(c.x)
    expect(c.x + c.width).toBeLessThanOrEqual(r.x)
    // The left panel runs full height; the bottom panel starts at its right edge, below the centre and the right panel.
    for (const x of [c, r]) expect(x.y + x.height).toBeLessThanOrEqual(b.y)
    expect(b.x).toBeGreaterThanOrEqual(l.x + l.width)
    expect(l.y + l.height).toBeGreaterThanOrEqual(b.y + b.height - 1)
    expect(b.x + b.width).toBeGreaterThanOrEqual(r.x + r.width)
    // Each strip lies along its panel's outer edge, over nothing.
    const [ls, rs, bs] = await Promise.all((['left', 'right', 'bottom'] as const).map(async (x) => (await strip(page, x).boundingBox())!))
    expect(ls!.x + ls!.width).toBeLessThanOrEqual(l.x)
    expect(rs!.x).toBeGreaterThanOrEqual(r.x + r.width)
    expect(rs!.y + rs!.height).toBeLessThanOrEqual(b.y)
    expect(bs!.y).toBeGreaterThanOrEqual(b.y + b.height)
    expect(bs!.x).toBeGreaterThanOrEqual(l.x + l.width)
    // Everything inside the window.
    const vp = page.viewportSize()!
    expect(bs!.y + bs!.height).toBeLessThanOrEqual(vp.height)
    expect(rs!.x + rs!.width).toBeLessThanOrEqual(vp.width)
  }
  await check()

  // Wider panels on both sides still leave the centre between them.
  const leftSplitter = page.getByRole('separator', { name: 'Resize the left panel' })
  await leftSplitter.focus()
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight')
  await expect(leftSplitter).toHaveAttribute('aria-valuenow', '44')
  const rightSplitter = page.getByRole('separator', { name: 'Resize the right panel' })
  await rightSplitter.focus()
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft')
  await expect(rightSplitter).toHaveAttribute('aria-valuenow', '52')
  await check()
})

/** The answer to a close waits until it is let go (`answer`, once it `came`). What the daemon tells of the close does not;
 * `all`: nothing the daemon says comes before that answer. */
async function lateCloses(page: Page, all = false) {
  const behind: (string | Buffer)[] = []
  let closing: number | undefined
  let answer: (() => void) | undefined
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      if (typeof m === 'string') {
        const msg = JSON.parse(m) as { id?: number; method?: string }
        if (msg.method === 'terminal.close') closing = msg.id
      }
      server.send(m)
    })
    server.onMessage((m) => {
      const msg = typeof m === 'string' ? (JSON.parse(m) as { id?: number; type?: string }) : {}
      if (msg.type === 'response' && closing !== undefined && msg.id === closing) {
        closing = undefined
        answer = () => {
          ws.send(m)
          for (const b of behind.splice(0)) ws.send(b)
        }
      } else if (all && (closing !== undefined || answer)) behind.push(m)
      else ws.send(m)
    })
  })
  return {
    came: () => expect.poll(() => answer !== undefined).toBe(true),
    answer: () => {
      const go = answer!
      answer = undefined
      go()
    },
  }
}

test('a close answered late leaves the keys where the person has gone meanwhile', async ({ page }) => {
  const late = await lateCloses(page)
  await dock(await shell('one'), 'right')
  await dock(await shell('two'), 'right')
  await open(page)
  const keys = page.getByRole('main').getByRole('textbox', { name: 'Terminal input' })
  await page.getByRole('main').locator('.xterm').click()
  await expect(keys).toBeFocused()
  // A click's keys are given once more a frame later; focus set before that would be taken back.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  const splitter = page.getByRole('separator', { name: 'Resize the right panel' })
  for (const goesOn of [true, false]) {
    const buttons = strip(page, 'right').getByRole('button')
    const left = (await buttons.count()) - 1
    await buttons.last().focus()
    await page.keyboard.press('Delete')
    await expect(buttons).toHaveCount(left)
    await late.came()
    if (goesOn) await splitter.focus()
    late.answer()
    if (!goesOn) {
      await expect(keys).toBeFocused()
      break
    }
    // Past the frame the terminal would take them in.
    await page.waitForTimeout(200)
    await expect(splitter).toBeFocused()
    await page.keyboard.press('ArrowRight')
    await expect(splitter).toHaveAttribute('aria-valuenow', '77')
  }
})

test('the shown tab closed, its answer late: the keys stay where the person has gone, else go to the next tab', async ({ page }) => {
  // A slow connection: the tab is still the shown one when the answer comes.
  const late = await lateCloses(page, true)
  await dock(await shell('side'), 'right')
  await shell('next')
  await shell('last')
  await open(page)
  const splitter = page.getByRole('separator', { name: 'Resize the right panel' })
  for (const [shown, next, goesOn] of [['t1', 'next', true], ['next', 'last', false]] as const) {
    const centre = page.getByRole('main', { name: shown })
    await centre.locator('.xterm').click()
    await expect(centre.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
    await topTab(page, shown).hover()
    await page.getByRole('button', { name: `Close ${shown}` }).click()
    await late.came()
    if (goesOn) await splitter.focus()
    late.answer()
    await expect(page.getByRole('main', { name: next })).toBeVisible()
    if (goesOn) {
      // Past the frame the terminal would take them in.
      await page.waitForTimeout(200)
      await expect(splitter).toBeFocused()
      await page.keyboard.press('ArrowRight')
      await expect(splitter).toHaveAttribute('aria-valuenow', '77')
    } else await expect(page.getByRole('main', { name: next }).getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
  }
})

test('a strip with many things: one stop for Tab, the arrows along it, and nothing leaves the window', async ({ page }) => {
  const ids: number[] = []
  for (let i = 1; i <= 9; i++) {
    ids.push(await shell(`a rather long name ${i}`))
    await dock(ids.at(-1)!, 'right')
  }
  await open(page)
  const right = page.getByRole('complementary', { name: 'Right panel' })
  const buttons = strip(page, 'right').getByRole('button')
  await expect(buttons).toHaveCount(9)
  await expect(shownIn(page, 'right')).toHaveAccessibleName('a rather long name 1')

  // The arrows go along the strip and round its end; Tab leaves it, and comes back to the same button.
  await buttons.first().focus()
  await page.keyboard.press('ArrowDown')
  await expect(buttons.nth(1)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await expect(buttons.last()).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(strip(page, 'right').locator(':focus')).toHaveCount(0)
  await page.keyboard.press('Shift+Tab')
  await expect(buttons.last()).toBeFocused()

  // Enter shows one beside what is there, and its terminal gets the keys.
  await buttons.nth(6).focus()
  await page.keyboard.press('Enter')
  const seven = right.getByRole('group', { name: 'a rather long name 7' })
  await expect(seven.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
  await page.keyboard.type('echo seven-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(seven).toContainText('seven-42')

  // Delete closes the one it is pressed on alone; what is on show stays.
  await buttons.nth(1).focus()
  await page.keyboard.press('Delete')
  await expect.poll(() => docked('right')).toEqual(ids.filter((_, i) => i !== 1))
  await expect(shownIn(page, 'right')).toHaveCount(2)
  await expect(seven).toBeVisible()
  // The keys go back to the terminal that had them.
  await expect(seven.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()

  // At the panel's narrowest a name gives way to its menu, and nothing leaves the panel.
  const splitter = page.getByRole('separator', { name: 'Resize the right panel' })
  await splitter.focus()
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowRight')
  await expect.poll(async () => Number(await splitter.getAttribute('aria-valuenow'))).toBeGreaterThan(80)
  const box = (await right.boundingBox())!
  const more = (await right.getByRole('button', { name: 'a rather long name 7: more' }).boundingBox())!
  const title = (await seven.getByRole('heading').boundingBox())!
  expect(title.x).toBeGreaterThanOrEqual(box.x)
  expect(title.x + title.width).toBeLessThanOrEqual(more.x)
  expect(more.x + more.width).toBeLessThanOrEqual(box.x + box.width)

  // In a low window the strip scrolls, and the arrows bring the last one into view.
  await page.setViewportSize({ width: 1280, height: 320 })
  await buttons.first().focus()
  await page.keyboard.press('End')
  await expect(buttons.last()).toBeFocused()
  await expect(buttons.last()).toBeInViewport({ ratio: 1 })
})
