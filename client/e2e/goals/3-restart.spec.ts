// Goal 3: a browser closing changes nothing (the shell keeps running, same screen); a daemon restart brings back
// projects, tabs (same order and ids) and settings, with shells fresh and commands stopped with "Run again" (D-4).
// The browser stays signed in (the port is fixed), and 127.0.0.1 sends it to localhost, signed in.

import type { Client } from '@agentloft/sdk/client.ts'
import type { TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon, type Seeded } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { expect, screen, sync, test, textTerminals, typeLine } from './helpers.ts'

let daemon: Daemon
let seeded: Seeded
let sleeper: TerminalId
test.beforeAll(async () => {
  daemon = await startDaemon()
  seeded = await daemon.seed(2)
  const client = await daemon.owner()
  sleeper = (
    await client.call('terminal.open', {
      project: seeded.project,
      launch: { kind: 'command', argv: ['sh', '-c', 'echo sleeper-up; sleep 600'] },
      title: 'sleeper',
      cols: 100,
      rows: 30,
    })
  ).terminal
  await client.call('terminal.open', { project: seeded.other, launch: { kind: 'shell' }, title: 'o1', cols: 100, rows: 30 })
  await client.call('settings.set', { key: 'termSize', value: 15 })
  await client.call('settings.set', { key: 'scheme', value: 'light' })
  await client.call('settings.set', { key: 'closeOnExit', value: 'never' })
  const menu = (await sync(client)).settings!.newTabMenu
  await client.call('settings.set', {
    key: 'newTabMenu',
    value: [...menu, { id: 'qa-hi', label: 'hi', launch: { kind: 'command', argv: ['sh', '-c', 'echo hi; sleep 600'] }, scope: 'all', place: 'tab' }],
  })
})
test.afterAll(() => daemon?.stop())

const tabOf = async (client: Client, terminal: TerminalId) => (await sync(client)).tabs.find((t) => t.terminal === terminal)!

test('closing the browser changes nothing: reopened, the shell is the same process with the same screen', async ({ browser, context, page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${seeded.tabs[0]}`)
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  await typeLine(page, 'echo before-$((6*7)); echo pid-$$')
  await expect(screen(page)).toContainText('before-42')
  const pid = /pid-(\d+)/.exec((await screen(page).textContent()) ?? '')![1]
  const client = await daemon.owner()
  const run = (await tabOf(client, seeded.tabs[0]!)).run

  // The whole browser goes away; only what it stored (its localStorage) comes back, as when Chrome is reopened.
  const stored = await context.storageState()
  await context.close()
  const reopened = await browser.newContext({ storageState: stored })
  await textTerminals(reopened)
  const again = await reopened.newPage()
  await again.goto(`${daemon.url}/p/${seeded.project}/t/${seeded.tabs[0]}`)
  await expect(again.getByRole('main', { name: 't1' })).toBeVisible()
  await expect(screen(again)).toContainText('before-42')
  await typeLine(again, 'echo still-$$')
  await expect(screen(again)).toContainText(`still-${pid}`)
  expect((await tabOf(client, seeded.tabs[0]!)).run).toBe(run)
  expect((await tabOf(client, sleeper)).state.kind).toBe('running')
  await reopened.close()
})

test('a daemon restart: same projects, tabs, ids, order and settings; shells fresh, commands stopped with Run again', async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${seeded.project}/t/${seeded.tabs[0]}`)
  await typeLine(page, 'echo before-restart-$((6*7))')
  await expect(screen(page)).toContainText('before-restart-42')
  const before = await sync(await daemon.owner())

  await daemon.restart()

  const after = await sync(await daemon.owner())
  expect(after.projects.map((p) => [p.id, p.name, p.folder, p.color])).toEqual(
    before.projects.map((p) => [p.id, p.name, p.folder, p.color]),
  )
  expect(after.tabs.map((t) => [t.terminal, t.project, t.title, t.kind, t.argv])).toEqual(
    before.tabs.map((t) => [t.terminal, t.project, t.title, t.kind, t.argv]),
  )
  const { termSize, scheme, closeOnExit, newTabMenu } = after.settings!
  expect({ termSize, scheme, closeOnExit, newTabMenu }).toEqual({
    termSize: before.settings!.termSize,
    scheme: before.settings!.scheme,
    closeOnExit: before.settings!.closeOnExit,
    newTabMenu: before.settings!.newTabMenu,
  })
  for (const t of after.tabs) expect(t.state.kind, t.title).toBe(t.kind === 'shell' ? 'running' : 'stopped')

  // The open page carries on, still signed in: the same tab, a fresh shell (the old screen is gone).
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('Sign in to agentloft')).toHaveCount(0)
  // Keys typed while the page is still reconnecting are dropped (R1): type once it is back.
  await expect(page.getByText('Reconnecting to agentloft…')).toBeHidden({ timeout: 20_000 })
  await typeLine(page, 'echo after-restart-$((6*7))')
  await expect(screen(page)).toContainText('after-restart-42')
  await expect(screen(page)).not.toContainText('before-restart-42')

  // The command is stopped, says why, and runs again on request, in the same tab.
  await page.getByRole('list', { name: 'Tabs' }).getByRole('button', { name: 'stopped sleeper', exact: true }).click()
  const main = page.getByRole('main', { name: 'sleeper' })
  await expect(main.getByText('sleeper stopped when agentloft restarted')).toBeVisible()
  const stoppedRun = after.tabs.find((t) => t.terminal === sleeper)!.run
  await main.getByRole('button', { name: 'Run again' }).click()
  await expect(screen(page)).toContainText('sleeper-up')
  const client = await daemon.owner()
  const rerun = await tabOf(client, sleeper)
  expect(rerun.state.kind).toBe('running')
  expect(rerun.run).toBeGreaterThan(stoppedRun)
  expect(rerun.terminal).toBe(sleeper)

  // Settings came back in the page too.
  await page.goto(`${daemon.url}/settings/appearance`)
  await expect(page.getByRole('spinbutton', { name: /Size/ }).or(page.getByLabel('Size'))).toHaveValue('15')
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'light')
})

test('after a restart the browser is still signed in, and 127.0.0.1 sends it to localhost, signed in', async ({ page }) => {
  await signIn(page, daemon)
  await daemon.restart()
  await page.reload()
  await expect(page.getByRole('navigation', { name: 'Open projects' })).toBeVisible({ timeout: 20_000 })

  const port = new URL(daemon.url).port
  await page.goto(`http://127.0.0.1:${port}/`)
  await expect(page).toHaveURL(`${daemon.url}/`)
  await expect(page.getByRole('navigation', { name: 'Open projects' })).toBeVisible()
  await expect(page.getByText('Sign in to agentloft')).toHaveCount(0)
})
