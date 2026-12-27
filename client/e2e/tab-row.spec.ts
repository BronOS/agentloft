// The tab row: dragging reorders whole tabs and does nothing else, closing a group asks once, a tab's menu follows
// what the tab is, and two windows share the layout but not what each shows. A person's view only: roles and names.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Locator, Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { expect, test } from './goals/helpers.ts'
import { keyLog, watchKeys } from './keylog.ts'
import { caret, freshProject, layoutOf, menu, pane, panes, tabRow, terminalsOf, topTab } from './goals/layout-helpers.ts'
import { signIn } from './pages.ts'

keyLog(test)

let daemon: Daemon
let owner: Client
test.beforeAll(async () => {
  daemon = await startDaemon()
  owner = await daemon.owner()
})
test.afterAll(() => daemon?.stop())

/** A row of three tabs: a split of t1 and t2, t3 alone, and a group of t4 with t5. */
async function row(name: string) {
  const p = await freshProject(daemon, owner, name, 5)
  const [t1, t2, t3, t4, t5] = p.tabs as [TerminalId, TerminalId, TerminalId, TerminalId, TerminalId]
  await owner.call('layout.move', { project: p.project, item: { kind: 'terminal', terminal: t2 }, to: { kind: 'beside', pane: t1, side: 'right' } })
  await owner.call('layout.move', { project: p.project, item: { kind: 'terminal', terminal: t5 }, to: { kind: 'into', target: { kind: 'terminal', terminal: t4 } } })
  return { project: p.project, t1, t2, t3, t4, t5 }
}

/** The layout's tab row as names: each tab's terminals, and its kind. */
async function shape(project: ProjectId): Promise<{ rev: number; row: string[] }> {
  const { rev, layout } = await layoutOf(owner, project)
  return { rev, row: layout.main.map((t) => `${t.kind}:${terminalsOf(t).join(',')}`) }
}

const tabs = (page: Page) => tabRow(page).getByRole('tab')

async function expectNames(page: Page, names: (string | RegExp)[]) {
  await expect(tabs(page)).toHaveCount(names.length)
  for (const [i, n] of names.entries()) await expect(tabs(page).nth(i)).toHaveAccessibleName(n)
}

/** Presses on `from`, moves in steps to the point (x, y), and leaves the button down. */
async function lift(page: Page, from: Locator, x: number, y: number) {
  const b = (await from.boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, y, { steps: 8 })
}

test('dragging reorders and nothing else', async ({ page }) => {
  const s = await row('drag')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t3}`)
  await expectNames(page, ['t1 + t2', 't3', 't4'])
  const before = await shape(s.project)

  // Dropped on the left half of the split's tab: t3 goes first; the split and the group stay as they were.
  const split = (await topTab(page, 't1').boundingBox())!
  await lift(page, topTab(page, 't3'), split.x + 6, split.y + split.height / 2)
  await page.mouse.up()
  await expectNames(page, ['t3', 't1 + t2', 't4'])
  await expect.poll(async () => (await shape(s.project)).row).toEqual([before.row[1], before.row[0], before.row[2]])
  const moved = await shape(s.project)

  // Dropped on a terminal, out of the row: nothing changes.
  const centre = (await page.getByRole('main').boundingBox())!
  await lift(page, topTab(page, 't4'), centre.x + centre.width / 2, centre.y + centre.height / 2)
  await page.mouse.up()
  // Dropped over another tab's middle: still only a reorder, never a group or a split.
  const t3 = (await topTab(page, 't3').boundingBox())!
  await lift(page, topTab(page, 't4'), t3.x + t3.width / 2 + 2, t3.y + t3.height / 2)
  // Esc cancels: the release after it does nothing.
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expectNames(page, ['t3', 't1 + t2', 't4'])
  await expect(topTab(page, 't3')).toHaveAttribute('aria-selected', 'true')
  // Positive control: the same drag without Esc does reorder (so the two above were refused, not slow).
  await lift(page, topTab(page, 't4'), t3.x + 4, t3.y + t3.height / 2)
  await page.mouse.up()
  await expectNames(page, ['t4', 't3', 't1 + t2'])
  const after = await shape(s.project)
  expect(after.rev).toBe(moved.rev + 1)
  expect(after.row.toSorted()).toEqual(before.row.toSorted())
})

test('closing a group asks once', async ({ page }) => {
  const s = await row('close-group')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t4}`)
  const close = tabRow(page).getByRole('button', { name: 'Close t4' })
  const ask = page.getByRole('dialog', { name: /Close the group/ })

  // Cancel: nothing closes.
  await close.click()
  await expect(ask).toBeVisible()
  await expect(ask.getByRole('listitem')).toHaveCount(2)
  await expect(ask.getByRole('listitem').filter({ hasText: 't4' })).toHaveCount(1)
  await expect(ask.getByRole('listitem').filter({ hasText: 't5' })).toHaveCount(1)
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(ask).toBeHidden()
  await expectNames(page, ['t1 + t2', 't3', 't4'])

  // Close 2 tabs: both go, with no second question.
  await close.click()
  await ask.getByRole('button', { name: 'Close 2 tabs' }).click()
  await expect(ask).toBeHidden()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expectNames(page, ['t1 + t2', 't3'])
  await expect
    .poll(async () => (await owner.call('state.sync', {})).tabs.filter((t) => t.terminal === s.t4 || t.terminal === s.t5).length)
    .toBe(0)
})

test('the menus follow the tab', async ({ page }) => {
  const s = await row('menus')
  // A full group: t4's group gets 16 members.
  for (let i = 6; i <= 20; i++) {
    const t = (await owner.call('terminal.open', { project: s.project, launch: { kind: 'shell' }, title: `m${i}`, cols: 80, rows: 24 })).terminal
    if (i <= 19) await owner.call('layout.move', { project: s.project, item: { kind: 'terminal', terminal: t }, to: { kind: 'into', target: { kind: 'terminal', terminal: s.t4 } } })
  }
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t3}`)

  // A plain tab: Split › and Group ›, no Ungroup.
  await topTab(page, 't3').click({ button: 'right' })
  const own = menu(page)
  await expect(own.getByRole('menuitem', { name: 'Split' })).toBeVisible()
  await expect(own.getByRole('menuitem', { name: 'Group' })).toBeVisible()
  await expect(own.getByRole('menuitem', { name: /^Ungroup/ })).toHaveCount(0)
  await page.keyboard.press('Escape')

  // A group's member: Ungroup instead of Group ›, then the group's own items.
  await topTab(page, 't4').click({ button: 'right' })
  const member = menu(page)
  await expect(member.getByRole('menuitem', { name: 'Ungroup', exact: true })).toBeVisible()
  await expect(member.getByRole('menuitem', { name: 'Group', exact: true })).toHaveCount(0)
  await expect(member.getByRole('menuitem', { name: 'Ungroup all' })).toBeVisible()
  await expect(member.getByRole('menuitem', { name: 'Close all (16 tabs)…' })).toBeVisible()
  await page.keyboard.press('Escape')

  // The full group refuses a 17th tab, and says why, with its number.
  const last = `m20`
  await topTab(page, last).click({ button: 'right' })
  await menu(page).getByRole('menuitem', { name: 'Group' }).click()
  await menu(page).getByRole('menuitem', { name: /^t4/ }).click()
  await expect(page.getByText(/A group holds 16 tabs at most/)).toBeVisible()
  await expectNames(page, ['t1 + t2', 't3', /^t4/, last])
  await expect(caret(page, 'group')).toHaveAccessibleName('16 tabs in the group: list them')
})

test('the keys open a tab’s menu: Shift+F10 and the menu key', async ({ page }) => {
  const s = await row('menu-keys')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t3}`)
  const t3 = topTab(page, 't3')
  for (const key of ['Shift+F10', 'ContextMenu']) {
    await t3.focus()
    await page.keyboard.press(key)
    const m = menu(page)
    await expect(m.getByRole('menuitem', { name: 'Split' })).toBeVisible()
    // The focus goes into it, on its first item; Esc closes it and gives the focus back to the tab.
    await expect(m.getByRole('menuitem', { name: 'Rename…' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(t3).toBeFocused()
  }
})

test('two windows share the layout, not the view', async ({ browser }) => {
  const s = await row('two-windows')
  const [ca, cb] = [await browser.newContext(), await browser.newContext()]
  await watchKeys(ca)
  await watchKeys(cb)
  const [a, b] = [await ca.newPage(), await cb.newPage()]
  for (const p of [a, b]) {
    await signIn(p, daemon)
    await p.goto(`${daemon.url}/p/${s.project}/t/${s.t1}`)
    await expect(panes(p)).toHaveCount(2)
  }

  // A: shows t5 in the group, widens t1's pane; B: selects t3.
  await caret(a, 'group').click()
  await menu(a).getByRole('menuitemradio', { name: /t5/ }).click()
  await expect(topTab(a, 't5')).toHaveAttribute('aria-selected', 'true')
  await topTab(a, 't1').click()
  const even = (await pane(a, 't1').boundingBox())!.width
  await a.getByRole('separator', { name: /^Resize/ }).focus()
  for (let i = 0; i < 5; i++) await a.keyboard.press('ArrowRight')
  await expect.poll(async () => (await pane(a, 't1').boundingBox())!.width).toBeGreaterThan(even + 20)
  await topTab(b, 't3').click()

  // A change of the shared layout (B reorders by keys) reaches A; each keeps its selection, shown member and sizes.
  await expect(b.getByRole('main', { name: 't3' }).getByRole('textbox')).toBeFocused()
  await topTab(b, 't3').focus()
  await expect(topTab(b, 't3')).toBeFocused()
  await b.keyboard.press('Alt+Shift+ArrowLeft')
  await expectNames(a, ['t3', 't1 + t2', 't4 · t5'])
  await expectNames(b, ['t3', 't1 + t2', 't4'])
  await expect(topTab(a, 't1')).toHaveAttribute('aria-selected', 'true')
  await expect(topTab(b, 't3')).toHaveAttribute('aria-selected', 'true')
  expect((await pane(a, 't1').boundingBox())!.width).toBeGreaterThan(even + 20)
  await topTab(b, 't1').click()
  const bt1 = (await pane(b, 't1').boundingBox())!.width
  const bt2 = (await pane(b, 't2').boundingBox())!.width
  expect(Math.abs(bt1 - bt2)).toBeLessThan(4)
  await ca.close()
  await cb.close()
})

test('the keys stay on a splitter the person goes to before the terminal has taken them', async ({ page }) => {
  const s = await row('splitter')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t2}`)
  await pane(page, 't2').locator('.xterm').click()
  await expect(pane(page, 't2').getByRole('textbox')).toBeFocused()
  // A tab, then the splitter, with no frame drawn between the two, as on a busy machine.
  const splitter = page.getByRole('separator', { name: /^Resize/ })
  const [tab, sep] = [await topTab(page, 't1').elementHandle(), await splitter.elementHandle()]
  await page.evaluate(
    ([t, sp]) => {
      ;(t as HTMLElement).click()
      ;(sp as HTMLElement).focus()
      return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
    },
    [tab, sep] as const,
  )
  await expect(splitter).toBeFocused()
  // With no such move the split's terminal has them.
  await topTab(page, 't1').click()
  await expect(pane(page, 't2').getByRole('textbox')).toBeFocused()
})

test('a pane or member chosen in the row becomes the address, and the address wins on a reload', async ({ page }) => {
  const s = await row('address')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t1}`)
  await expect(panes(page)).toHaveCount(2)

  // A click on the split's other pane names it in the address.
  await pane(page, 't2').click()
  await expect(page).toHaveURL(new RegExp(`/t/${s.t2}$`))

  // A group's member picked from ▾ names it in the address.
  await caret(page, 'group').click()
  await menu(page).getByRole('menuitemradio', { name: /t5/ }).click()
  await expect(page).toHaveURL(new RegExp(`/t/${s.t5}$`))

  // The address wins on a reload: the keys and the shown pane are the one it names.
  await page.reload()
  await expect(page).toHaveURL(new RegExp(`/t/${s.t5}$`))
  await caret(page, 'group').click()
  await expect(menu(page).getByRole('menuitemradio', { name: /t5/ })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t1}`)
  await expect(panes(page)).toHaveCount(2)
  await expect(pane(page, 't1')).toBeVisible()
})

test('a member in a ▾ list has the tab menu: right click, Shift+F10 and the menu key', async ({ page }) => {
  const s = await row('member-menu')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t3}`)

  // Right click on t5, a member of the group: its own menu, with Ungroup, acting on t5.
  await caret(page, 'group').click()
  const members = menu(page)
  await members.getByRole('menuitemradio', { name: /^t5/ }).click({ button: 'right' })
  const own = page.getByRole('menu', { name: 't5 in t4' })
  await expect(own.getByRole('menuitem', { name: 'Rename…' })).toBeVisible()
  await expect(own.getByRole('menuitem', { name: 'Move to the bottom panel' })).toBeVisible()
  await own.getByRole('menuitem', { name: 'Ungroup', exact: true }).click()
  await expect.poll(async () => (await shape(s.project)).row).toContain(`pane:${s.t5}`)

  // The keys open it too, on a split's member.
  await caret(page, 'split').click()
  for (const key of ['Shift+F10', 'ContextMenu']) {
    const item = menu(page).getByRole('menuitemradio', { name: /^t2/ })
    await item.focus()
    await page.keyboard.press(key)
    await expect(page.getByRole('menu', { name: /^t2 in / }).getByRole('menuitem', { name: 'Rename…' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(item).toBeFocused()
  }
})

test("an opener's long buttons never push a pane's close button out of sight", async ({ page }) => {
  const s = await row('long-buttons')
  // As many buttons as a frame may have, each with as long a label as it may have.
  const buttons = [1, 2, 3, 4].map((n) => ({ id: `b${n}`, label: `${n}${'W'.repeat(39)}` }))
  await owner.call('frame.set', { terminal: s.t1, buttons })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t1}`)
  const frame = page.getByRole('group', { name: 't1' })
  await expect(frame.getByRole('button', { name: /^1W/ })).toBeVisible()
  const close = frame.getByRole('button', { name: 'Close t1 (ends it)' })
  const f = (await frame.boundingBox())!
  const x = (await close.boundingBox())!
  expect(x.x + x.width).toBeLessThanOrEqual(f.x + f.width)
})

test("a title's stack of combining marks never draws outside its pane's header", async ({ page }) => {
  const s = await row('marks-title')
  await owner.call('frame.set', { terminal: s.t1, title: `a${'́'.repeat(200)}` })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${s.project}/t/${s.t1}`)
  const header = page.locator('.frame .fh').first()
  await expect(header.locator('.t')).toBeVisible()
  const h = (await header.boundingBox())!
  const t = (await header.locator('.t').boundingBox())!
  expect(t.y).toBeGreaterThanOrEqual(h.y)
  expect(t.y + t.height).toBeLessThanOrEqual(h.y + h.height)
  expect(await header.evaluate((el) => getComputedStyle(el).overflow)).toBe('hidden')
})
