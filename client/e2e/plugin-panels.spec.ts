// A plugin's panel shows up when the person switches the plugin on (ADR 0072): installed in Settings, its button is on the
// strip, marked "new", with nothing covered and nothing started; closed, it stays closed over a reload; and its page in
// Settings brings it back.

import { expect, test, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from './fixture.ts'
import { closeIn, inStrip, strip } from './goals/layout-helpers.ts'
import { copyPlugin, hosts, pluginDaemon, RUNTIME, signInTrusted, untilReady, viewsOf } from './goals/plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let first: TerminalId
test.beforeEach(async () => {
  daemon = await pluginDaemon()
  const seeded = await daemon.seed(1)
  owner = await daemon.trusted()
  project = seeded.project
  first = seeded.tabs[0]!
})
test.afterEach(() => daemon?.stop())

/** Its panel's placement; the same view is its settings page too, which is another. */
const panel = async () => (await viewsOf(owner)).find((v) => v.plugin === RUNTIME && v.view === 'panel' && v.place === 'zone')?.placement
const back = (page: Page) => page.getByRole('button', { name: /^Back to/ }).click()

test('installed in Settings, a plugin’s panel is on the strip, marked new; closed, its page brings it back', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${first}`)
  const terminal = page.getByRole('main', { name: 't1' })
  await expect(terminal).toBeVisible()
  const wide = (await terminal.boundingBox())!.width

  const dir = copyPlugin(daemon, 'test.runtime')
  await page.goto(`${daemon.url}/settings/plugins`)
  await page.getByRole('button', { name: /^Add/ }).click()
  await page.getByRole('menuitem', { name: /From a folder/ }).click()
  await page.getByLabel('Folder on this computer').fill(dir)
  await page.getByRole('button', { name: 'Read the folder' }).click()
  const add = page.getByRole('button', { name: 'Add and turn on' })
  await expect(add).toBeEnabled()
  await add.click()
  const panels = page.getByRole('region', { name: 'Panels' })
  await expect(panels).toContainText('Its button is on the right of')

  // Back in the window: its button alone, the terminal beside it as before but for the strip, and no backend.
  await page.goto(`${daemon.url}/p/${project}/t/${first}`)
  const button = inStrip(page, 'right', 'Probe panel, new')
  await expect(button).toBeVisible()
  await expect(button).toHaveText('new')
  await expect(button).toHaveAttribute('aria-pressed', 'false')
  await expect(page.locator('.panel.right')).toBeHidden()
  expect(wide - (await terminal.boundingBox())!.width).toBeLessThan(60)
  expect((await hosts(owner, RUNTIME)).filter((h) => h.state !== 'absent')).toEqual([])

  // Still new after another look at the window, until it is shown.
  await page.reload()
  await button.click()
  await untilReady(page, (await panel())!)
  await expect(inStrip(page, 'right', 'Probe panel')).toHaveAttribute('aria-pressed', 'true')
  await expect(button).toHaveCount(0)

  await closeIn(page, 'right', 'Probe panel')
  await expect(strip(page, 'right')).toHaveCount(0)
  await page.reload()
  await expect(terminal).toBeVisible()
  await expect(strip(page, 'right')).toHaveCount(0)
  expect(await panel()).toBeUndefined()

  await page.goto(`${daemon.url}/settings/plugin/${RUNTIME}`)
  await expect(panels).toContainText('Show brings it back.')
  await panels.getByRole('button', { name: 'Show Probe panel' }).click()
  await expect(inStrip(page, 'right', 'Probe panel')).toHaveAttribute('aria-pressed', 'true')
  await untilReady(page, (await panel())!)

  // Hidden, not closed: the same button finds it.
  await inStrip(page, 'right', 'Probe panel').click()
  await expect(page.locator('.panel.right')).toBeHidden()
  await page.goto(`${daemon.url}/settings/plugin/${RUNTIME}`)
  await panels.getByRole('button', { name: 'Show Probe panel' }).click()
  await expect(page.locator('.panel.right')).toBeVisible()
  expect((await viewsOf(owner)).filter((v) => v.plugin === RUNTIME && v.place === 'zone')).toHaveLength(1)
})

test('switched on while Settings is open, it comes back quiet to the same window', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${first}`)
  await expect(page.getByRole('main', { name: 't1' })).toBeVisible()
  const staged = await owner.call('plugin.link', { path: copyPlugin(daemon, 'test.runtime') })
  await owner.call('plugin.approve', { stage: staged.stage })
  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  await page.getByRole('link', { name: /Test runtime/ }).click()
  await page.getByRole('switch', { name: /^On in/ }).click()
  await expect(page.getByRole('region', { name: 'Panels' })).toBeVisible()
  await back(page)
  await expect(inStrip(page, 'right', 'Probe panel, new')).toBeVisible()
  await expect(page.locator('.panel.right')).toBeHidden()
  // With the window open it is no different.
  await owner.call('plugin.enable', { plugin: RUNTIME, project, on: false })
  await expect(strip(page, 'right')).toHaveCount(0)
  await owner.call('plugin.enable', { plugin: RUNTIME, project, on: true })
  await expect(inStrip(page, 'right', 'Probe panel, new')).toBeVisible()
  await expect(page.locator('.panel.right')).toBeHidden()
})
