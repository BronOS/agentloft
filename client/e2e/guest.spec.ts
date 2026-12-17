import { expect, test } from '@playwright/test'
import { startDaemon, type Daemon, type Seeded } from './fixture.ts'
import { joinAsGuest, signIn } from './pages.ts'

let daemon: Daemon
let seeded: Seeded
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(2)
})
test.afterAll(() => daemon?.stop())

test('typing shows the read-only notice; no + menu; no other project; no settings', async ({ context }) => {
  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project }))
  const terminal = guest.getByRole('main')
  await expect(terminal.locator('.xterm')).toBeVisible()

  await terminal.click()
  await guest.keyboard.type('ls')
  await expect(guest.getByText('Read only', { exact: true })).toBeVisible()
  await expect(guest.getByText(/lets you watch, not type/)).toBeVisible()

  await expect(guest.getByRole('button', { name: 'New tab' })).toHaveCount(0)
  await expect(guest.getByRole('button', { name: /^Project:/ })).toBeDisabled()
  await expect(guest.getByText('tidepool')).toHaveCount(0)

  // Settings is the owner's: a guest who goes there finds the sign-in page, not settings.
  await guest.goto(`${daemon.url}/settings`)
  await expect(guest.getByText('Sign in to agentloft')).toBeVisible()
  await expect(guest.getByRole('heading', { name: 'Appearance' })).toHaveCount(0)
  await expect(guest.getByRole('link', { name: 'Devices and guests' })).toHaveCount(0)
})

test('an "only these tabs" guest sees just those tabs', async ({ context }) => {
  const guest = await joinAsGuest(
    context,
    await daemon.invite({ project: seeded.project, scope: 'only', tabs: [seeded.tabs[1]!] }),
  )
  await expect(guest.getByRole('main', { name: 't2' })).toBeVisible()
  await expect(guest.getByText('t1', { exact: true })).toHaveCount(0)
})

test('a Command… tab is titled with its program alone, and a guest never sees its arguments', async ({ page, context }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}`)
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menuitem', { name: 'Command…' }).click()
  const dialog = page.getByRole('dialog', { name: 'New tab: command' })
  await dialog.getByLabel('Command').fill('/bin/sleep 271828')
  await dialog.getByRole('button', { name: 'Start' }).click()
  const tabs = page.getByRole('tablist', { name: 'Tabs' })
  await expect(tabs.locator('.tab .lbl', { hasText: /^sleep$/ })).toHaveCount(1)
  await expect(page.getByRole('main', { name: 'sleep' })).toBeVisible()
  // The owner still sees the whole command, in the tab's tooltip.
  await expect(tabs.getByRole('tab', { name: 'sleep', exact: true })).toHaveAttribute('title', /^sleep · \/bin\/sleep 271828\./)

  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project }))
  await guest.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 'sleep', exact: true }).click()
  await expect(guest.getByRole('main', { name: 'sleep' })).toBeVisible()
  await expect(guest.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: 'sleep', exact: true })).toHaveAttribute('title', /^sleep · command\./)
  expect(await guest.locator('body').innerText()).not.toContain('271828')
  expect(await guest.title()).not.toContain('271828')
})


test('a guest only looks', async ({ context, page }) => {
  // The owner's row: a split of t1 and t2, and a group of t3 with t4 (two more tabs, so the row has three tabs).
  const owner = await daemon.owner()
  const open = async (title: string) =>
    (await owner.call('terminal.open', { project: seeded.project, launch: { kind: 'shell' }, title, cols: 100, rows: 30 })).terminal
  const [t3, t4] = [await open('t3'), await open('t4')]
  const [t1, t2] = seeded.tabs as [number, number]
  await owner.call('layout.move', { project: seeded.project, item: { kind: 'terminal', terminal: t2 }, to: { kind: 'beside', pane: t1, side: 'right' } })
  await owner.call('layout.move', { project: seeded.project, item: { kind: 'terminal', terminal: t4 }, to: { kind: 'into', target: { kind: 'terminal', terminal: t3 } } })
  const rev = async () => (await owner.call('state.sync', {})).layouts.find((l) => l.project === seeded.project)!.rev

  const guest = await joinAsGuest(context, await daemon.invite({ project: seeded.project, name: 'Lee' }))
  const row = guest.getByRole('tablist', { name: 'Tabs' })
  await expect(row.getByRole('tab', { name: 't1 + t2' })).toBeVisible()
  await expect(row.getByRole('tab', { name: /^t3/ })).toBeVisible()
  const before = await rev()

  // No +, no ✕, no panels.
  await expect(guest.getByRole('button', { name: 'New tab' })).toHaveCount(0)
  await expect(row.getByRole('button', { name: /^Close / })).toHaveCount(0)
  await expect(guest.getByRole('button', { name: /^Close / })).toHaveCount(0)
  await expect(guest.getByRole('button', { name: 'Bottom panel', exact: true })).toHaveCount(0)
  await expect(guest.getByRole('button', { name: 'Right panel', exact: true })).toHaveCount(0)
  // No menus: a right click on a tab or a pane's header opens none.
  await row.getByRole('tab', { name: 't1 + t2' }).click({ button: 'right' })
  await expect(guest.getByRole('menu')).toHaveCount(0)
  await guest.getByRole('group', { name: 't1', exact: true }).click({ button: 'right', position: { x: 40, y: 10 } })
  await expect(guest.getByRole('menu')).toHaveCount(0)
  // ▾ lists the members to look at, and offers nothing to do.
  await row.getByRole('button', { name: /tabs in the group/ }).click()
  await expect(guest.getByRole('menu').getByRole('menuitemradio')).toHaveCount(2)
  await expect(guest.getByRole('menu').getByRole('menuitem')).toHaveCount(0)
  await guest.keyboard.press('Escape')
  // No rename: a double click on a tab opens no field.
  await row.getByRole('tab', { name: /^t3/ }).dblclick()
  await expect(row.getByRole('textbox')).toHaveCount(0)
  // No drag: dropping a tab before another changes nothing.
  await row.getByRole('tab', { name: /^t3/ }).dragTo(row.getByRole('tab', { name: 't1 + t2' }), { targetPosition: { x: 4, y: 10 } })
  await expect(row.getByRole('tab').first()).toHaveAccessibleName('t1 + t2')
  expect(await rev()).toBe(before)

  // Positive control: the owner's row has all of it.
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${t1}`)
  const own = page.getByRole('tablist', { name: 'Tabs' })
  await expect(own.getByRole('button', { name: /^Close / }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'New tab' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Bottom panel', exact: true })).toBeVisible()
  await own.getByRole('tab', { name: 't1 + t2' }).click({ button: 'right' })
  await expect(page.getByRole('menu')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await own.getByRole('tab', { name: /^t3/ }).dragTo(own.getByRole('tab', { name: 't1 + t2' }), { targetPosition: { x: 4, y: 10 } })
  await expect(own.getByRole('tab').first()).toHaveAccessibleName(/^t3/)
  await expect(row.getByRole('tab').first()).toHaveAccessibleName(/^t3/)
  for (const t of [t3, t4]) await owner.call('terminal.close', { terminal: t })
})
