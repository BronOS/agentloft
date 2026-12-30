// Goal 7: splits and groups. A tab holds splits, made from its right-click menu or by key; a group is one top tab that
// shows one member at a time, with a ▾ list of its members; Ungroup takes one out, Ungroup all takes all out, and
// Close all closes every member after one question. The daemon owns all of it: after a restart the same layout is back.

import type { Client } from '@agentloft/sdk/client.ts'
import type { TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { TerminalLayout as Layout } from '@agentloft/sdk/layout.ts'
import { startDaemon, type Daemon } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { expect, test } from './helpers.ts'
import {
  caret,
  ctrlKeysEverywhere,
  freshProject,
  layoutOf,
  menu,
  pane,
  panes,
  placed,
  submenu,
  tabMenu,
  tabRow,
  terminalsOf,
  textOf,
  topOf,
  topTab,
  typeInto,
  untilLayout,
} from './layout-helpers.ts'

let daemon: Daemon
let owner: Client
test.beforeAll(async () => {
  daemon = await startDaemon()
  owner = await daemon.owner()
  ctrlKeysEverywhere(daemon)
})
test.afterAll(() => daemon?.stop())

const project = (name: string, n: number) => freshProject(daemon, owner, name, n)

const splitOf = (l: Layout, t: TerminalId) => {
  const top = topOf(l, t)
  return top?.kind === 'split' ? top : null
}
const groupOf = (l: Layout, t: TerminalId) => {
  const top = topOf(l, t)
  return top?.kind === 'group' ? top : null
}

test('a split from the tab menu, then another by key', async ({ page }) => {
  const p = await project('split-menu', 2)
  const [t1, t2] = p.tabs as [TerminalId, TerminalId]
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.project}/t/${t1}`)

  // Right-click t1 › Split › New shell to the right.
  await tabMenu(page, 't1')
  const split = await submenu(page, /^Split$/)
  await split.getByRole('menuitem', { name: /New shell to the right/ }).click()

  const one = await untilLayout(owner, p.project, (l) => splitOf(l, t1) !== null, 't1 is in a split')
  const s = splitOf(one, t1)!
  expect(s.axis).toBe('row')
  expect(terminalsOf(s)).toHaveLength(2)
  expect(terminalsOf(s)[0]).toBe(t1)
  // One top tab for the split, t2 still a tab of its own; the split draws both panes, side by side, with a splitter.
  await expect(tabRow(page).getByRole('tab')).toHaveCount(2)
  await expect(caret(page, 'split')).toHaveAccessibleName(/2 panes in the split/)
  await expect(panes(page)).toHaveCount(2)
  await expect(page.getByRole('separator', { name: /^Resize/ })).toHaveCount(1)
  const [a, b] = [await panes(page).nth(0).boundingBox(), await panes(page).nth(1).boundingBox()]
  expect(a!.x + a!.width).toBeLessThanOrEqual(b!.x + 1)

  // Split down by key, from the t1 pane: a column inside the row, three panes.
  await pane(page, 't1').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyD')
  const two = await untilLayout(owner, p.project, (l) => terminalsOf(topOf(l, t1)!).length === 3, 'a third pane')
  const row = splitOf(two, t1)!
  expect(row.children.some((c) => c.kind === 'split' && c.axis === 'column' && terminalsOf(c).includes(t1))).toBe(true)
  await expect(panes(page)).toHaveCount(3)

  // Split right by key works the same way: a fourth pane. Nothing touched t2.
  await page.keyboard.press('Control+Shift+KeyD')
  await untilLayout(owner, p.project, (l) => terminalsOf(topOf(l, t1)!).length === 4, 'a fourth pane')
  expect(topOf((await layoutOf(owner, p.project)).layout, t2)).toEqual({ kind: 'pane', terminal: t2 })

  // The new panes run shells (new shells may share a default title, so a pane is taken by its place: the panes are
  // drawn in the layout's order). One answers in its own pane, not in t1's.
  const order = terminalsOf(topOf((await layoutOf(owner, p.project)).layout, t1)!)
  const fresh = order.findIndex((t) => t !== t1)
  await typeInto(page, panes(page).nth(fresh), 'echo pane-$((6*7))')
  await expect(textOf(panes(page).nth(fresh))).toContainText('pane-42')
  await expect(textOf(pane(page, 't1'))).not.toContainText('pane-42')
})

test('a pane moves along its split, from its menu and by key, and keeps the keys', async ({ page }) => {
  const p = await project('move-along', 3)
  const [t1, t2, t3] = p.tabs as [TerminalId, TerminalId, TerminalId]
  await owner.call('layout.move', { project: p.project, item: { kind: 'terminal', terminal: t2 }, to: { kind: 'beside', pane: t1, side: 'right' } })
  const made = splitOf((await layoutOf(owner, p.project)).layout, t1)!
  await owner.call('layout.rename', { project: p.project, node: made.id, name: 'pair' })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.project}/t/${t1}`)
  await expect(panes(page)).toHaveCount(2)
  const order = (want: TerminalId[]) => untilLayout(owner, p.project, (l) => String(terminalsOf(topOf(l, t1)!)) === String(want), `the order ${want}`)
  const leftOf = async (a: string, b: string) => {
    const [x, y] = [await pane(page, a).boundingBox(), await pane(page, b).boundingBox()]
    return x!.x < y!.x
  }

  // The left pane can only go right. The split keeps its id and name.
  await pane(page, 't1').locator('.fh').click({ button: 'right' })
  const split = await submenu(page, /^Split$/)
  await expect(split.getByRole('menuitem', { name: /^New shell to the right/ })).toBeVisible()
  await expect(split.getByRole('menuitem', { name: /^Move left/ })).toHaveCount(0)
  await split.getByRole('menuitem', { name: /^Move right/ }).click()
  const swapped = splitOf(await order([t2, t1]), t1)!
  expect([swapped.id, swapped.name]).toEqual([made.id, 'pair'])
  await expect.poll(() => leftOf('t2', 't1')).toBe(true)

  // Back by key, and what is typed next still goes to the pane that moved.
  await pane(page, 't1').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+ArrowLeft')
  await order([t1, t2])
  await expect.poll(() => leftOf('t1', 't2')).toBe(true)
  await page.keyboard.type('echo moved-$((6*7))')
  await page.keyboard.press('Enter')
  await expect(textOf(pane(page, 't1'))).toContainText('moved-42')

  // Past a split: t1 | (t2 over t3) becomes (t2 over t3) | t1.
  await owner.call('layout.move', { project: p.project, item: { kind: 'terminal', terminal: t3 }, to: { kind: 'beside', pane: t2, side: 'down' } })
  await expect(panes(page)).toHaveCount(3)
  await page.keyboard.press('Control+Alt+Shift+ArrowRight')
  const past = splitOf(await order([t2, t3, t1]), t1)!
  expect(past.id).toBe(made.id)
  expect(past.children.map((c) => c.kind)).toEqual(['split', 'pane'])

  // A pane that is no terminal has them under Split too, in the menu of its line in ▾.
  const { page: web } = await owner.call('browser.open', { project: p.project, address: '', new: true, place: 'tab' })
  await owner.call('layout.move', { project: p.project, item: { kind: 'page', page: web.id }, to: { kind: 'beside', pane: t1, side: 'right' } })
  await expect.poll(async () => (await page.locator('[data-page-host]').boundingBox())!.x > (await pane(page, 't1').boundingBox())!.x).toBe(true)
  await caret(page, 'split').click()
  await menu(page).getByRole('menuitemradio', { name: /^(?!t\d)/ }).click({ button: 'right' })
  await (await submenu(page, /^Split$/)).getByRole('menuitem', { name: /^Move left/ }).click()
  await expect.poll(async () => (await page.locator('[data-page-host]').boundingBox())!.x < (await pane(page, 't1').boundingBox())!.x).toBe(true)
})

test('a group from the tab menu, and ▾ lists its members and picks the one shown', async ({ page }) => {
  const p = await project('group-menu', 3)
  const [t1, t2, t3] = p.tabs as [TerminalId, TerminalId, TerminalId]
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.project}/t/${t2}`)
  await typeInto(page, page.getByRole('tabpanel'), 'echo in-t2')

  // Right-click t2 › Group › New group with › t3.
  await tabMenu(page, 't2')
  const group = await submenu(page, /^Group$/)
  await group.getByRole('menuitem', { name: 't3' }).click()
  const l = await untilLayout(owner, p.project, (x) => groupOf(x, t2) !== null, 't2 and t3 are a group')
  expect(terminalsOf(groupOf(l, t2)!)).toEqual([t2, t3])
  expect(topOf(l, t1)).toEqual({ kind: 'pane', terminal: t1 })
  await expect(tabRow(page).getByRole('tab')).toHaveCount(2)

  // ▾ lists both, t2 shown; a group draws its shown member alone.
  await caret(page, 'group').click()
  const rows = menu(page).getByRole('menuitemradio')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toHaveAccessibleName(/t2/)
  await expect(rows.nth(0)).toHaveAttribute('aria-checked', 'true')
  await expect(rows.nth(1)).toHaveAccessibleName(/t3/)
  await expect(page.getByRole('tabpanel')).toContainText('in-t2')

  // Picking t3 shows it in t2's place. Which member is shown is this window's own: the daemon's layout is untouched.
  const rev = (await layoutOf(owner, p.project)).rev
  await rows.nth(1).click()
  await typeInto(page, page.getByRole('tabpanel'), 'echo in-t3')
  await expect(page.getByRole('tabpanel')).toContainText('in-t3')
  await expect(page.getByRole('tabpanel')).not.toContainText('in-t2')
  await caret(page, 'group').click()
  await expect(menu(page).getByRole('menuitemradio', { name: /t3/ })).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Escape')
  expect((await layoutOf(owner, p.project)).rev).toBe(rev)
})

test('Ungroup takes one member out; Ungroup all takes every one out', async ({ page }) => {
  const p = await project('ungroup', 4)
  const [t1, t2, t3, t4] = p.tabs as [TerminalId, TerminalId, TerminalId, TerminalId]
  // A group of three, made over the sdk: t1 with t2, then t3 joins.
  await owner.call('layout.move', {
    project: p.project,
    item: { kind: 'terminal', terminal: t2 },
    to: { kind: 'into', target: { kind: 'terminal', terminal: t1 } },
  })
  const g = groupOf((await layoutOf(owner, p.project)).layout, t1)!
  await owner.call('layout.move', {
    project: p.project,
    item: { kind: 'terminal', terminal: t3 },
    to: { kind: 'into', target: { kind: 'node', node: g.id } },
  })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.project}/t/${t1}`)
  await expect(caret(page, 'group')).toHaveAccessibleName(/3 tabs in the group/)

  // ▾ › pick t3 › Ungroup t3: t3 is a plain tab right after the group, which keeps t1 and t2.
  await caret(page, 'group').click()
  await menu(page).getByRole('menuitemradio', { name: /t3/ }).click()
  await caret(page, 'group').click()
  await menu(page).getByRole('menuitem', { name: 'Ungroup t3' }).click()
  const after = await untilLayout(owner, p.project, (l) => topOf(l, t3)?.kind === 'pane', 't3 is a tab again')
  expect(after.main.map((t) => terminalsOf(t))).toEqual([[t1, t2], [t3], [t4]])
  expect(groupOf(after, t1)!.id).toBe(g.id)
  await expect(tabRow(page).getByRole('tab')).toHaveCount(3)

  // A member's own menu has Ungroup instead of Group ›.
  await tabMenu(page, 't1')
  await expect(menu(page).getByRole('menuitem', { name: /^Ungroup$/ })).toBeVisible()
  await expect(menu(page).getByRole('menuitem', { name: /^Group$/ })).toHaveCount(0)
  await page.keyboard.press('Escape')

  // ▾ › Ungroup all: both members become tabs where the group was, in its order.
  await caret(page, 'group').click()
  await menu(page).getByRole('menuitem', { name: 'Ungroup all' }).click()
  const flat = await untilLayout(owner, p.project, (l) => l.main.every((t) => t.kind === 'pane'), 'no group left')
  expect(flat.main.map((t) => terminalsOf(t))).toEqual([[t1], [t2], [t3], [t4]])
  await expect(tabRow(page).getByRole('tab')).toHaveCount(4)
  await expect(caret(page, 'group')).toHaveCount(0)
  // Ungrouping ends nothing.
  for (const t of p.tabs) expect(placed(flat)).toContain(t)
})

test('Close all asks once, lists every member, and closes all of them or none', async ({ page }) => {
  const p = await project('close-all', 4)
  const [t1, t2, t3, t4] = p.tabs as [TerminalId, TerminalId, TerminalId, TerminalId]
  await owner.call('layout.move', {
    project: p.project,
    item: { kind: 'terminal', terminal: t2 },
    to: { kind: 'beside', pane: t1, side: 'right' },
  })
  await owner.call('layout.move', {
    project: p.project,
    item: { kind: 'terminal', terminal: t3 },
    to: { kind: 'beside', pane: t2, side: 'right' },
  })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.project}/t/${t1}`)
  await expect(caret(page, 'split')).toHaveAccessibleName(/3 panes in the split/)

  // Cancel closes nothing.
  await caret(page, 'split').click()
  await menu(page)
    .getByRole('menuitem', { name: /^Close all \(3 tabs\)/ })
    .click()
  let ask = page.getByRole('dialog', { name: /Close the split/ })
  await expect(ask).toBeVisible()
  for (const name of ['t1', 't2', 't3'])
    await expect(ask.getByRole('listitem').filter({ hasText: name })).toHaveCount(1)
  await expect(ask.getByRole('listitem')).toHaveCount(3)
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(ask).toBeHidden()
  let tabs = (await owner.call('state.sync', {})).tabs.map((t) => t.terminal)
  for (const t of [t1, t2, t3]) expect(tabs).toContain(t)

  // ✕ on the split's tab asks the same one question; Close ends all three, and t4 is left.
  await tabRow(page)
    .getByRole('button', { name: /^Close / })
    .first()
    .click()
  ask = page.getByRole('dialog', { name: /Close the split/ })
  await ask.getByRole('button', { name: /^Close 3 tabs/ }).click()
  await expect(ask).toBeHidden()
  await untilLayout(owner, p.project, (l) => l.main.length === 1, 'only t4 is left')
  tabs = (await owner.call('state.sync', {})).tabs.filter((t) => t.project === p.project).map((t) => t.terminal)
  expect(tabs).toEqual([t4])
  await expect(tabRow(page).getByRole('tab')).toHaveCount(1)
  await expect(topTab(page, 't4')).toBeVisible()
})

test('the layout comes back after a daemon restart', async ({ page }) => {
  const p = await project('restart', 5)
  const [t1, t2, t3, t4, t5] = p.tabs as [TerminalId, TerminalId, TerminalId, TerminalId, TerminalId]
  // A split t1 | t2 (named), a group of t3 with t4, t5 alone.
  await owner.call('layout.move', {
    project: p.project,
    item: { kind: 'terminal', terminal: t2 },
    to: { kind: 'beside', pane: t1, side: 'right' },
  })
  const split = splitOf((await layoutOf(owner, p.project)).layout, t1)!
  await owner.call('layout.rename', { project: p.project, node: split.id, name: 'editor + shell' })
  await owner.call('layout.move', {
    project: p.project,
    item: { kind: 'terminal', terminal: t4 },
    to: { kind: 'into', target: { kind: 'terminal', terminal: t3 } },
  })
  const before = (await layoutOf(owner, p.project)).layout
  expect(before.main.map(terminalsOf)).toEqual([[t1, t2], [t3, t4], [t5]])

  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.project}/t/${t1}`)
  await expect(panes(page)).toHaveCount(2)

  await daemon.restart()
  owner = await daemon.owner()

  // The same document: tree, order, names and node ids.
  const after = (await layoutOf(owner, p.project)).layout
  expect(after).toEqual(before)
  // Shells come back fresh, in their places.
  const tabs = (await owner.call('state.sync', {})).tabs
  for (const t of p.tabs) expect(tabs.find((x) => x.terminal === t)?.state.kind).toBe('running')

  // The open page carries on and draws it again: the split's two panes, the group as one tab.
  await expect(page.getByText('Reconnecting to agentloft…')).toBeHidden({ timeout: 20_000 })
  await expect(tabRow(page).getByRole('tab')).toHaveCount(3)
  await expect(topTab(page, 'editor + shell')).toBeVisible()
  await expect(panes(page)).toHaveCount(2)
  await expect(caret(page, 'group')).toHaveAccessibleName(/2 tabs in the group/)
  await typeInto(page, pane(page, 't2'), 'echo back-$((6*7))')
  await expect(textOf(pane(page, 't2'))).toContainText('back-42')
})
