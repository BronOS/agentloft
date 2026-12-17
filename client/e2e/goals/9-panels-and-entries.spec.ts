// Goal 9: a New tab menu entry chooses where it opens. An entry made in Settings to open in the bottom panel opens
// there from +, once (pressing it again shows the one that runs), and a docked program that exits closes itself. After
// a daemon restart the panel's programs are back where they were: shells fresh, commands stopped with Run again, and
// the entry shows the stopped one instead of starting another.

import type { Client } from '@agentloft/sdk/client.ts'
import type { TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { expect, test } from './helpers.ts'
import {
  addEntries,
  bottomPanel,
  ctrlKeysEverywhere,
  freshProject,
  layoutOf,
  panelButton,
  tabOf,
  textOf,
  typeInto,
  untilLayout,
} from './layout-helpers.ts'

let daemon: Daemon
let owner: Client
let project: string
let t1: TerminalId
test.beforeAll(async () => {
  daemon = await startDaemon()
  owner = await daemon.owner()
  await ctrlKeysEverywhere(owner)
  const p = await freshProject(daemon, owner, 'harbor', 1)
  project = p.project
  t1 = p.tabs[0]!
  // A command entry for the bottom panel, made over the sdk; the shell entry is made in Settings by the first test.
  await addEntries(owner, {
    id: 'qa-logs',
    label: 'logs',
    launch: { kind: 'command', argv: ['sh', '-c', 'echo logs-up; exec sleep 600'] },
    scope: 'all',
    place: 'bottom',
  })
})
test.afterAll(() => daemon?.stop())

/** Picks an entry from the + menu. */
async function fromPlus(page: Page, label: string) {
  await page.getByRole('button', { name: 'New tab', exact: true }).click()
  await page
    .getByRole('menu', { name: 'New tab' })
    .getByRole('menuitem', { name: new RegExp(`^${label}`) })
    .click()
}

/** Shows the bottom panel. Open or closed is each view's own, and a new page starts with it closed. */
async function showBottom(page: Page) {
  const button = page.getByRole('button', { name: 'Bottom panel', exact: true })
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click()
  await expect(bottomPanel(page)).toBeVisible()
}

const docked = async () => (await layoutOf(owner, project)).layout.bottom

test('an entry made in Settings opens in the bottom panel, once', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/settings/new-tab`)
  await page.getByRole('button', { name: 'Add entry' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add to the New tab menu' })
  await dialog.getByRole('radio', { name: 'Shell' }).check()
  await dialog.getByLabel('Name in the menu').fill('dock shell')
  await dialog.getByRole('radio', { name: 'Bottom panel' }).check()
  await dialog.getByRole('button', { name: /^(Save|Add)$/ }).click()
  await expect(dialog).toBeHidden()
  const entry = (await owner.call('state.sync', {})).settings!.newTabMenu.find((e) => e.label === 'dock shell')!
  expect(entry.place).toBe('bottom')

  // From +, it opens in the bottom panel, not in the tab row; the panel shows it and it runs.
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
  await fromPlus(page, 'dock shell')
  const after = await untilLayout(owner, project, (l) => l.bottom.length === 1, 'one program in the bottom panel')
  const shell = after.bottom[0]!
  expect(shell.entry).toBe(entry.id)
  expect(after.main).toEqual([{ kind: 'pane', terminal: t1 }])
  const panel = bottomPanel(page)
  await expect(panel).toBeVisible()
  await expect(panel.getByRole('tab', { name: /dock shell/ })).toBeVisible()
  await typeInto(page, panel, 'echo docked-$((6*7))')
  await expect(textOf(panel)).toContainText('docked-42')
  await expect(textOf(page.getByRole('tabpanel'))).not.toContainText('docked-42')

  // Pressed again, it shows the one that runs: still one.
  await fromPlus(page, 'dock shell')
  expect((await docked()).map((d) => d.terminal)).toEqual([shell.terminal])

  // Hiding the panel ends nothing; its button says the panel holds a program.
  await panelButton(page, 'Bottom panel').click()
  await expect(panel).toBeHidden()
  expect((await tabOf(owner, shell.terminal))?.state.kind).toBe('running')
  await panelButton(page, 'Bottom panel').click()
  await expect(panel).toBeVisible()
})

test('a docked program that exits closes itself', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
  const shell = (await docked()).find((d) => d.entry !== 'qa-logs')
  expect(shell, 'the shell entry from the first test runs').toBeTruthy()
  await showBottom(page)
  const panel = bottomPanel(page)
  await typeInto(page, panel, 'exit')
  await untilLayout(
    owner,
    project,
    (l) => !l.bottom.some((d) => d.terminal === shell!.terminal),
    'the shell left the panel',
  )
  expect(await tabOf(owner, shell!.terminal)).toBeUndefined()
  await expect(panel.getByRole('tab', { name: /dock shell/ })).toHaveCount(0)
})

test('after a daemon restart the panel and its programs are back', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
  await fromPlus(page, 'dock shell')
  await fromPlus(page, 'logs')
  const before = await untilLayout(owner, project, (l) => l.bottom.length === 2, 'two programs in the bottom panel')
  const logs = before.bottom.find((d) => d.entry === 'qa-logs')!.terminal
  const shell = before.bottom.find((d) => d.entry !== 'qa-logs')!.terminal
  // A program opened into a panel becomes the tab the panel shows.
  await expect(bottomPanel(page).getByRole('tab', { name: /logs/ })).toHaveAttribute('aria-selected', 'true')
  await expect(textOf(bottomPanel(page))).toContainText('logs-up')

  await daemon.restart()
  owner = await daemon.owner()

  // The same places, the same entries; the shell fresh, the command stopped.
  const after = (await layoutOf(owner, project)).layout
  expect(after.bottom).toEqual(before.bottom)
  expect(after.main).toEqual(before.main)
  expect((await tabOf(owner, shell))?.state.kind).toBe('running')
  expect((await tabOf(owner, logs))?.state.kind).toBe('stopped')

  // The entry shows the stopped one and starts nothing.
  const again = await owner.call('terminal.openEntry', { project, entry: 'qa-logs', cols: 100, rows: 30 })
  expect(again).toEqual({ terminal: logs, existing: true })
  expect((await tabOf(owner, logs))?.state.kind).toBe('stopped')
  expect((await layoutOf(owner, project)).layout.bottom).toHaveLength(2)

  // The page draws the panel again; Run again starts the command in its place.
  await expect(page.getByText('Reconnecting to agentloft…')).toBeHidden({ timeout: 20_000 })
  const panel = bottomPanel(page)
  await expect(panel.getByRole('tab', { name: /logs/ })).toBeVisible()
  await panel.getByRole('tab', { name: /logs/ }).click()
  await panel.getByRole('button', { name: 'Run again' }).click()
  await expect(textOf(panel)).toContainText('logs-up')
  expect((await tabOf(owner, logs))?.state.kind).toBe('running')
  expect((await layoutOf(owner, project)).layout.bottom.map((d) => d.terminal)).toEqual([shell, logs])
})
