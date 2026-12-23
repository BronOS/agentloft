import { closeIn, panelList, showIn, shownIn } from './goals/layout-helpers.ts'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn, watchSocket } from './pages.ts'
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
  const { bottom, button, keys } = await open(page)

  // A program in it: the panel is shown at the start.
  await expect(bottom).toBeVisible()
  await expect(shownIn(bottom)).toContainText('logs')
  await showIn(bottom, 'logs')
  await expect(keys(bottom)).toBeFocused()
  await page.keyboard.type('echo kept-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(bottom).toContainText('kept-42')

  // Hidden: the program runs on, and comes back as it was.
  await bottom.getByRole('button', { name: 'Hide the bottom panel' }).click()
  await expect(bottom).toBeHidden()
  await expect(button).toHaveAccessibleDescription(/logs running in it/)
  expect(await docked()).toEqual([logs])
  expect((await state()).tabs.find((t) => t.terminal === logs)?.state.kind).toBe('running')
  await button.click()
  await expect(bottom).toContainText('kept-42')

  // ✕ on its tab ends it, and the panel says what can go there.
  await closeIn(bottom, 'logs')
  await expect(bottom.getByText('The bottom panel is empty')).toBeVisible()
  await expect(bottom.getByRole('button', { name: 'Open here…' })).toBeVisible()
  await expect.poll(async () => (await state()).tabs.some((t) => t.terminal === logs)).toBe(false)
  await bottom.getByRole('button', { name: 'Hide the bottom panel' }).click()
  await expect(button).not.toHaveAccessibleDescription(/running in it/)
})

test('a panel with programs is shown when the window opens, until the person hides it', async ({ page }) => {
  await dock(await shell('kept'))
  const { bottom, button } = await open(page)
  await expect(bottom).toBeVisible()
  await expect(button).toHaveAttribute('aria-pressed', 'true')

  await page.reload()
  await expect(bottom).toBeVisible()
  await bottom.getByRole('button', { name: 'Hide the bottom panel' }).click()
  await expect(bottom).toBeHidden()

  // Hidden stays hidden for this window across reloads; the program is still there.
  await page.reload()
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await expect(bottom).toBeHidden()
  await button.click()
  await expect(shownIn(bottom)).toContainText('kept')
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
  await expect((await panelList(page.getByRole('region', { name: 'Bottom panel' }))).getByRole('menuitemradio', { name: /lost/ })).toBeVisible()

  // Again in this browser: the same terminals are not told twice. The button shows them, so the layout is in.
  await page.reload()
  await expect((await panelList(page.getByRole('region', { name: 'Bottom panel' }))).getByRole('menuitemradio', { name: /lost/ })).toBeVisible()
  await expect(told).toHaveCount(0)
})

test("splitters are this window's own", async ({ page, context }) => {
  const socket = await watchSocket(page)
  const { button, splitter, bottom } = await open(page)
  await button.click()
  await expect(bottom).toBeVisible()
  const before = await splitter.getAttribute('aria-valuenow')
  const sent = () => ['layout.move', 'settings.set', 'client.appearance', 'project.update'].map((m) => socket.count(m))
  const sentBefore = sent()

  // Another window of this browser on the same project.
  const other = await context.newPage()
  await other.goto(`${daemon.url}/p/${project}/t/${first}`)
  await other.getByRole('button', { name: 'Bottom panel', exact: true }).click()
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
  await next.getByRole('button', { name: 'Bottom panel', exact: true }).click()
  await expect(next.getByRole('separator', { name: 'Resize the bottom panel' })).toHaveAttribute('aria-valuenow', after!)
  await expect(otherSplitter).toHaveAttribute('aria-valuenow', before!)
})

test('a splitter works without a mouse', async ({ page }) => {
  const { button, splitter, bottom } = await open(page)
  await button.click()
  await expect(splitter).toHaveAttribute('aria-orientation', 'horizontal')
  await expect(splitter).toHaveAttribute('aria-valuenow', '75')
  const height = async () => (await bottom.boundingBox())!.height
  const was = await height()

  await splitter.focus()
  await expect(splitter).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('ArrowUp')
  await expect(splitter).toHaveAttribute('aria-valuenow', '65')
  await expect.poll(height).toBeGreaterThan(was)
  await page.keyboard.press('ArrowDown')
  await expect(splitter).toHaveAttribute('aria-valuenow', '70')

  // A double click puts the panel back to its default size.
  await splitter.dblclick()
  await expect(splitter).toHaveAttribute('aria-valuenow', '75')
})

test('closing a docked program gives the keys back', async ({ page }) => {
  const mine = await shell('mine')
  const theirs = await shell('theirs')
  await dock(mine)
  await dock(theirs)
  const { bottom, keys } = await open(page)
  const centre = page.getByRole('main', { name: 't1' })
  await expect(bottom).toBeVisible()

  // Closed here while it has the keys: they go back to the tab on show.
  await showIn(bottom, 'mine')
  await expect(keys(bottom)).toBeFocused()
  await closeIn(bottom, 'mine')
  await expect(shownIn(bottom).filter({ hasText: 'mine' })).toHaveCount(0)
  await expect(keys(centre)).toBeFocused()
  await page.keyboard.type('echo back-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(centre).toContainText('back-42')

  // Closed from elsewhere while it has the keys: they stay off until a click.
  await showIn(bottom, 'theirs')
  await expect(keys(bottom)).toBeFocused()
  await owner.call('terminal.close', { terminal: theirs })
  await expect(bottom.getByText('The bottom panel is empty')).toBeVisible()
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
  const { bottom, keys } = await open(page)
  await expect(bottom).toBeVisible()
  const toasts = page.getByRole('status')
  /** The person ends a job: Enter in it. */
  const end = async (title: string) => {
    await showIn(bottom, title)
    await expect(keys(bottom)).toBeFocused()
    await page.keyboard.press('Enter')
  }

  // Ended with 0: not told.
  await end('fine-job')
  await expect.poll(async () => (await state()).tabs.find((t) => t.terminal === fine)?.state.kind ?? 'gone').not.toBe('running')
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

  // Opened from the panel's Open here: the panel shows it; the centre and the address stay on the tab before.
  await bottom.getByRole('button', { name: 'Open here…' }).click()
  await page.getByRole('menuitem', { name: /^inpanel/ }).click()
  await expect(shownIn(bottom)).toContainText('inpanel')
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
  const { bottom, button } = await open(page)
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  const plus = async (label: string) => {
    await page.getByRole('button', { name: 'New tab', exact: true }).click()
    await page.getByRole('menu', { name: 'New tab' }).getByRole('menuitem', { name: new RegExp(`^${label}`) }).click()
  }

  // The panel is closed: opening one opens it, with that one shown.
  await plus('pone')
  await expect(shownIn(bottom)).toContainText(/pone|sleep/)
  // Another one: it is the one shown now.
  await plus('ptwo')
  await expect(shownIn(bottom)).toContainText(/ptwo|cat/)
  await expect((await panelList(bottom)).getByRole('menuitemradio', { name: /pone|sleep/ })).toHaveAttribute('aria-checked', 'false')
})

test('a program in a panel has a menu on its tab: right click, Shift+F10 and the menu key', async ({ page }) => {
  const logs = await shell('logs')
  await dock(logs)
  const { bottom } = await open(page)
  const tab = shownIn(bottom).filter({ hasText: 'logs' })

  // Right click: back to the tab row, or to another panel; no move to the panel it is in.
  await tab.click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'logs: panel tab' })
  await expect(menu.getByRole('menuitem')).toHaveText(['Move to tabs', 'Move to the right panel', 'Move to the left panel', 'Close'])
  await menu.getByRole('menuitem', { name: 'Move to the right panel' }).click()
  await expect.poll(() => docked('right')).toEqual([logs])
  await expect.poll(() => docked('bottom')).toEqual([])

  // The keys open it too, on the right panel's tab; Esc gives the focus back to the tab.
  const right = page.getByRole('complementary', { name: 'Right panel' })
  for (const key of ['Shift+F10', 'ContextMenu']) {
    await shownIn(right).filter({ hasText: 'logs' }).focus()
    await page.keyboard.press(key)
    await expect(page.getByRole('menu', { name: 'logs: panel tab' }).getByRole('menuitem', { name: 'Move to tabs' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(shownIn(right).filter({ hasText: 'logs' })).toBeFocused()
  }

  // Move to tabs: the program is a tab of the row again, and leaves the panel.
  await shownIn(right).filter({ hasText: 'logs' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to tabs' }).click()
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

  // Shown on the left of the centre, with its splitter at 25% of the window.
  await button.click()
  await expect(left.getByText('The left panel is empty')).toBeVisible()
  await expect(bottom).toHaveCount(0)
  const l = (await left.boundingBox())!
  const c = (await centre.boundingBox())!
  expect(l.x + l.width).toBeLessThanOrEqual(c.x)
  const splitter = page.getByRole('separator', { name: 'Resize the left panel' })
  await expect(splitter).toHaveAttribute('aria-orientation', 'vertical')
  await expect(splitter).toHaveAttribute('aria-valuenow', '25')

  // The keys move it, and a double click puts it back at 25%.
  await splitter.focus()
  await page.keyboard.press('ArrowRight')
  await expect(splitter).toHaveAttribute('aria-valuenow', '30')
  await expect.poll(async () => (await left.boundingBox())!.width).toBeGreaterThan(l.width)
  await splitter.dblclick()
  await expect(splitter).toHaveAttribute('aria-valuenow', '25')
  await page.keyboard.press('ArrowRight')

  // The right and left panels at once leave the centre between them.
  await page.getByRole('button', { name: 'Right panel', exact: true }).click()
  const right = page.getByRole('complementary', { name: 'Right panel' })
  const r = (await right.boundingBox())!
  const c2 = (await centre.boundingBox())!
  expect(c2.x + c2.width).toBeLessThanOrEqual(r.x)
  await page.getByRole('button', { name: 'Right panel', exact: true }).click()

  // Hidden and shown again, then after a reload: the size is the one kept for this project.
  await left.getByRole('button', { name: 'Hide the left panel' }).click()
  await expect(left).toHaveCount(0)
  await page.reload()
  await expect(centre).toBeVisible()
  await button.click()
  await expect(splitter).toHaveAttribute('aria-valuenow', '30')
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
  await expect(shownIn(left)).toContainText('side')
  await expect(page.getByRole('button', { name: 'Left panel', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(row(page).getByRole('tab', { name: 'side' })).toHaveCount(0)
  await expect.poll(() => docked('left')).toEqual([side])

  // Its panel tab's menu: the other panels and the row, not the left panel it is in.
  const menuOf = async (where: typeof left) => {
    await shownIn(where).filter({ hasText: 'side' }).click({ button: 'right' })
    return page.getByRole('menu', { name: 'side: panel tab' })
  }
  let menu = await menuOf(left)
  await expect(menu.getByRole('menuitem')).toHaveText(['Move to tabs', 'Move to the bottom panel', 'Move to the right panel', 'Close'])
  await menu.getByRole('menuitem', { name: 'Move to the right panel' }).click()
  await expect(shownIn(right)).toContainText('side')
  await expect(left.getByText('The left panel is empty')).toBeVisible()
  await expect.poll(() => docked('left')).toEqual([])
  await expect.poll(() => docked('right')).toEqual([side])

  // And back from the right to the left.
  menu = await menuOf(right)
  await menu.getByRole('menuitem', { name: 'Move to the left panel' }).click()
  await expect(shownIn(left)).toContainText('side')
  await expect.poll(() => docked('left')).toEqual([side])

  // Move to tabs: a tab of the row again, and gone from the panel.
  menu = await menuOf(left)
  await menu.getByRole('menuitem', { name: 'Move to tabs' }).click()
  await expect(row(page).getByRole('tab', { name: 'side' })).toBeVisible()
  await expect(left.getByText('The left panel is empty')).toBeVisible()
  await expect.poll(() => docked('left')).toEqual([])
})

test('the left panel with a program comes back after a reload: shown, hidden as the person left it, its size', async ({ page }) => {
  await dock(await shell('kept'), 'left')
  await open(page)
  const left = leftPanel(page)
  const button = page.getByRole('button', { name: 'Left panel', exact: true })
  const splitter = page.getByRole('separator', { name: 'Resize the left panel' })
  await expect(shownIn(left)).toContainText('kept')
  await expect(button).toHaveAttribute('aria-pressed', 'true')

  // Dragged wider.
  await expect(splitter).toHaveAttribute('aria-valuenow', '25')
  const box = (await splitter.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 150, box.y + box.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect(splitter).not.toHaveAttribute('aria-valuenow', '25')
  const size = (await splitter.getAttribute('aria-valuenow'))!
  const width = (await left.boundingBox())!.width

  // A reload: shown again, at that size.
  await page.reload()
  await expect(shownIn(left)).toContainText('kept')
  await expect(splitter).toHaveAttribute('aria-valuenow', size)
  await expect.poll(async () => Math.round((await left.boundingBox())!.width)).toBe(Math.round(width))

  // Hidden, then a reload: it stays hidden, and the program is still in it.
  await left.getByRole('button', { name: 'Hide the left panel' }).click()
  await expect(left).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await expect(button).toHaveAccessibleDescription(/kept running in it/)
  await expect(left).toHaveCount(0)
  await button.click()
  await expect(shownIn(left)).toContainText('kept')
  await expect(splitter).toHaveAttribute('aria-valuenow', size)
})

test('after a daemon restart the program is still on the left and the panel shows it', async ({ page }) => {
  const kept = await shell('kept')
  await dock(kept, 'left')
  await open(page)
  const left = leftPanel(page)
  await expect(shownIn(left)).toContainText('kept')

  await daemon.restart()
  owner = await daemon.owner()
  expect(await docked('left')).toEqual([kept])

  // The open page draws it again once it is back.
  await expect(page.getByText('Reconnecting to agentloft…')).toBeHidden({ timeout: 20_000 })
  await expect(shownIn(left)).toContainText('kept')
  await showIn(left, 'kept')
  await expect(left.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
  await page.keyboard.type('echo left-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(left).toContainText('left-42')

  // A page opened now shows it too.
  await page.goto(`${daemon.url}/p/${project}/t/${first}`)
  await expect(shownIn(left)).toContainText('kept')
  await expect(row(page).getByRole('tab', { name: 'kept' })).toHaveCount(0)
})

test('the left, right and bottom panels at once do not overlap each other or the centre', async ({ page }) => {
  await dock(await shell('on-left'), 'left')
  await dock(await shell('on-right'), 'right')
  await dock(await shell('below'), 'bottom')
  const { bottom } = await open(page)
  const left = leftPanel(page)
  const right = page.getByRole('complementary', { name: 'Right panel' })
  const centre = page.getByRole('main', { name: 't1' })
  for (const [panel, name] of [[left, 'on-left'], [right, 'on-right'], [bottom, 'below']] as const)
    await expect(shownIn(panel)).toContainText(name)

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
    // Everything inside the window.
    const vp = page.viewportSize()!
    expect(b.y + b.height).toBeLessThanOrEqual(vp.height)
    expect(r.x + r.width).toBeLessThanOrEqual(vp.width)
  }
  await check()

  // Wider panels on both sides still leave the centre between them.
  const leftSplitter = page.getByRole('separator', { name: 'Resize the left panel' })
  await leftSplitter.focus()
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight')
  await expect(leftSplitter).toHaveAttribute('aria-valuenow', '45')
  const rightSplitter = page.getByRole('separator', { name: 'Resize the right panel' })
  await rightSplitter.focus()
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft')
  await expect(rightSplitter).toHaveAttribute('aria-valuenow', '55')
  await check()
})

test('a panel names one thing and lists all of it, however many and however narrow', async ({ page }) => {
  const ids: number[] = []
  for (let i = 1; i <= 9; i++) {
    ids.push(await shell(`a rather long name ${i}`))
    await dock(ids.at(-1)!, 'right')
  }
  await open(page)
  const right = page.getByRole('complementary', { name: 'Right panel' })
  const name = shownIn(right)
  await expect(name).toContainText('1 of 9')
  await expect(right.getByRole('tab')).toHaveCount(0)

  // The keys: Enter opens it on the first row, Esc gives the focus back; a pick shows it and it gets the keys.
  await name.focus()
  await page.keyboard.press('Enter')
  await expect(right.getByRole('menuitemradio').first()).toBeFocused()
  await expect(right.getByRole('menuitemradio')).toHaveCount(9)
  const shots = process.env.ROOM_SHOTS
  await expect(right.locator('.rx').last()).toHaveCSS('opacity', '1')
  if (shots) await page.waitForTimeout(300)
  if (shots) await page.screenshot({ path: `${shots}/list.png` })
  await page.keyboard.press('Escape')
  await expect(name).toBeFocused()
  await expect(right.getByRole('menuitemradio')).toHaveCount(0)
  await showIn(right, /name 7/)
  await expect(name).toContainText('7 of 9')
  await expect(right.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
  await page.keyboard.type('echo seven-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(right).toContainText('seven-42')

  // A row's ✕ closes that one alone, and the one on show stays.
  await closeIn(right, 'a rather long name 2')
  await expect.poll(() => docked('right')).toEqual(ids.filter((_, i) => i !== 1))
  await expect(name).toContainText('name 7')
  await expect(name).toContainText('6 of 8')
  await expect(right.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()

  // At its narrowest the name gives way, and nothing leaves the panel.
  const splitter = page.getByRole('separator', { name: 'Resize the right panel' })
  await splitter.focus()
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowRight')
  await expect(splitter).toHaveAttribute('aria-valuenow', '90')
  const box = (await right.boundingBox())!
  const hide = right.getByRole('button', { name: 'Hide the right panel' })
  const arrow = (await name.locator('svg').last().boundingBox())!
  expect(arrow.x + arrow.width).toBeLessThanOrEqual((await hide.boundingBox())!.x)
  for (const b of [name, hide]) {
    const at = (await b.boundingBox())!
    expect(at.x).toBeGreaterThanOrEqual(box.x)
    expect(at.x + at.width).toBeLessThanOrEqual(box.x + box.width)
  }
  if (shots) await page.screenshot({ path: `${shots}/narrow.png` })
})
