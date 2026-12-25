// Goal 12: a guest looks at one project's layout and changes nothing. It sees the splits and groups of its scope (a
// group it sees one member of is just that tab), picks a member from ▾, and gets no +, no menus, no rename, no ✕, no
// panels, no overlays and no drag. Over the wire it gets one project, `rev` 0 and nothing docked; a layout call is
// refused. Moving a tab it watches into a panel ends its view, and the owner's window says so.

import type { Client } from '@agentloft/sdk/client.ts'
import type { MoveTo, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from '../fixture.ts'
import { joinAsGuest, signIn } from '../pages.ts'
import { expect, test } from './helpers.ts'
import {
  caret,
  freshProject,
  guestClient,
  layoutOf,
  mark,
  menu,
  panelButton,
  bottomPanel,
  rightPanel,
  tabMenu,
  tabRow,
  terminalsOf,
  topTab,
  untilLayout,
} from './layout-helpers.ts'
import { terminalsOnly } from '@agentloft/sdk/layout.ts'

let daemon: Daemon
let owner: Client
let project: string
let other: string
let t: TerminalId[]
test.beforeAll(async () => {
  daemon = await startDaemon()
  owner = await daemon.owner()
  const p = await freshProject(daemon, owner, 'harbor', 5)
  project = p.project
  t = p.tabs
  other = (await freshProject(daemon, owner, 'tidepool', 1)).project
  const [t1, t2, t3, t4, t5] = t as [TerminalId, TerminalId, TerminalId, TerminalId, TerminalId]
  // A split t1 | t2, a group of t3 with t4, t5 in the bottom panel, and the quick terminal open over the window.
  const move = (terminal: TerminalId, to: MoveTo) =>
    owner.call('layout.move', { project, item: { kind: 'terminal', terminal }, to })
  await move(t2, { kind: 'beside', pane: t1, side: 'right' })
  await move(t4, { kind: 'into', target: { kind: 'terminal', terminal: t3 } })
  await move(t5, { kind: 'dock', where: 'bottom' })
  await owner.call('terminal.openEntry', { project, entry: 'quick', cols: 80, rows: 24 })
  const l = await untilLayout(owner, project, (x) => x.overlays.length === 1 && x.bottom.length === 1, 'all in place')
  expect(l.main.map(terminalsOf)).toEqual([
    [t1, t2],
    [t3, t4],
  ])
})
test.afterAll(() => daemon?.stop())

test('a guest sees the shared layout and only looks', async ({ context, page }) => {
  await signIn(page, daemon)
  const guest = await joinAsGuest(context, await daemon.invite({ project, name: 'Dana' }))

  // The split and the group, as on the owner's page; nothing docked, no overlay.
  await expect(tabRow(guest).getByRole('tab')).toHaveCount(2)
  await expect(caret(guest, 'split')).toHaveAccessibleName(/2 panes in the split/)
  await expect(caret(guest, 'group')).toHaveAccessibleName(/2 tabs in the group/)
  await expect(guest.getByRole('dialog')).toHaveCount(0)
  await expect(mark(guest)).toHaveCount(0)
  await expect(bottomPanel(guest)).toHaveCount(0)
  await expect(rightPanel(guest)).toHaveCount(0)
  await expect(panelButton(guest, 'Bottom panel')).toHaveCount(0)
  await expect(panelButton(guest, 'Right panel')).toHaveCount(0)
  await expect(guest.getByRole('toolbar', { name: /^In the / })).toHaveCount(0)
  // Positive control: the owner's page has what the guest's lacks.
  await page.goto(`${daemon.url}/p/${project}/t/${t[0]}`)
  await expect(panelButton(page, 'Bottom panel')).toBeVisible()
  await expect(page.getByRole('button', { name: 'New tab', exact: true })).toBeVisible()

  // No +, no ✕, no menu on a right-click.
  await expect(guest.getByRole('button', { name: 'New tab', exact: true })).toHaveCount(0)
  await expect(guest.getByRole('button', { name: /^Close / })).toHaveCount(0)
  await topTab(guest, 't3').click({ button: 'right' })
  await expect(guest.getByRole('menu')).toHaveCount(0)

  // ▾ lists the members and picks one; nothing else is in it.
  await caret(guest, 'group').click()
  await expect(menu(guest).getByRole('menuitemradio')).toHaveCount(2)
  await expect(menu(guest).getByRole('menuitem')).toHaveCount(0)
  await menu(guest).getByRole('menuitemradio', { name: /t4/ }).click()
  await caret(guest, 'group').click()
  await expect(menu(guest).getByRole('menuitemradio', { name: /t4/ })).toHaveAttribute('aria-checked', 'true')
  await guest.keyboard.press('Escape')

  // A drag changes nothing.
  const rev = (await layoutOf(owner, project)).rev
  await tabRow(guest).getByRole('tab').nth(1).dragTo(tabRow(guest).getByRole('tab').nth(0))
  expect((await layoutOf(owner, project)).rev).toBe(rev)
})

test('over the wire a guest gets one project, rev 0, nothing docked, and no layout call', async () => {
  const guest = await guestClient(daemon, await daemon.invite({ project, name: 'Wire' }))
  const seen = await guest.call('state.sync', {})
  expect(seen.layouts.map((l) => l.project)).toEqual([project])
  const mine = seen.layouts[0]!
  expect(mine.rev).toBe(0)
  expect(mine.repaired).toEqual([])
  expect(mine.layout.bottom).toEqual([])
  expect(mine.layout.right).toEqual([])
  expect(mine.layout.left).toEqual([])
  expect(mine.layout.overlays).toEqual([])
  expect(terminalsOnly(mine.layout).main.map(terminalsOf)).toEqual([
    [t[0], t[1]],
    [t[2], t[3]],
  ])
  // Tabs: the four in main, not the docked one or the quick terminal; nothing of the other project.
  expect(seen.tabs.map((x) => x.terminal).toSorted()).toEqual([t[0], t[1], t[2], t[3]].toSorted())
  expect(seen.tabs.every((x) => x.project === project)).toBe(true)
  expect(seen.layouts.some((l) => l.project === other)).toBe(false)

  // An owner's change reaches the guest with rev 0; the guest's own change is refused.
  const changed = new Promise<{ rev: number }>((resolve) => guest.on('layout.changed', (e) => resolve(e)))
  const group = (await layoutOf(owner, project)).layout.main[1]!
  await owner.call('layout.rename', { project, node: (group as { id: string }).id, name: 'pair' })
  expect((await changed).rev).toBe(0)
  await expect(
    guest.call('layout.move', { project, item: { kind: 'terminal', terminal: t[1]! }, to: { kind: 'tab' } }),
  ).rejects.toMatchObject({ code: 'refused' })
  await expect(
    guest.call('layout.rename', { project, node: (group as { id: string }).id, name: 'x' }),
  ).rejects.toMatchObject({ code: 'refused' })
  guest.close()
})

test('a guest that sees one member of a group gets it as a plain tab', async ({ context }) => {
  const link = await daemon.invite({ project, name: 'Sam', scope: 'only', tabs: [t[2]!] })
  const guest = await joinAsGuest(context, link)
  await expect(tabRow(guest).getByRole('tab')).toHaveCount(1)
  await expect(topTab(guest, 't3')).toBeVisible()
  await expect(caret(guest, 'group')).toHaveCount(0)
  // Nothing about the hidden member: its name, the group's count or name.
  await expect(tabRow(guest)).not.toContainText('t4')
  await expect(tabRow(guest)).not.toContainText('pair')
})

test('moving a tab a guest watches into a panel ends its view, and the owner is told', async ({ context, page }) => {
  // A tab of its own for this, at the end of the row.
  const watched = (
    await owner.call('terminal.open', { project, launch: { kind: 'shell' }, title: 'watched', cols: 100, rows: 30 })
  ).terminal
  await signIn(page, daemon)
  const guest = await joinAsGuest(context, await daemon.invite({ project, name: 'Kim' }))
  await guest.goto(`${daemon.url}/guest/t/${watched}`)
  await expect(topTab(guest, 'watched')).toHaveAttribute('aria-selected', 'true')

  await page.goto(`${daemon.url}/p/${project}/t/${watched}`)
  const m = await tabMenu(page, 'watched')
  await m.getByRole('menuitem', { name: 'Move to the bottom panel' }).click()
  await untilLayout(owner, project, (l) => l.bottom.some((d) => d.terminal === watched), 'docked')
  await expect(page.getByText(/Kim no longer sees it/)).toBeVisible()
  await expect(topTab(guest, 'watched')).toHaveCount(0)
})
