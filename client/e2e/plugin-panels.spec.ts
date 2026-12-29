// A plugin's panel shows up when the person switches the plugin on (ADR 0072): installed in Settings, its button is on the
// strip, marked "new", with nothing covered and nothing started; closed, it stays closed over a reload; and its page in
// Settings brings it back.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

test('the wheel over a plugin’s page scrolls Settings, and the page stays where it shows', async ({ context, page }) => {
  await page.setViewportSize({ width: 1100, height: 500 })
  await signInTrusted(context, page, daemon)
  const dir = join(daemon.home, 'plugins', 'dev.test.set')
  mkdirSync(dir, { recursive: true })
  const views = [{ id: 'set', page: 'set.html', title: 'Set', hosts: ['settings'] }]
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ api: 2, id: 'dev.test.set', name: 'Set', version: '1.0.0', sdk: '^1.0', scope: 'app', main: 'main.ts', contributes: { views } }))
  writeFileSync(join(dir, 'main.ts'), "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate() {} })\n")
  writeFileSync(join(dir, 'set.html'), '<!doctype html><title>Set</title><script type="module" src="/sdk/1/view.js"></script><details><summary>Press</summary>Pressed</details><div style="height:300px"></div>')
  const staged = await owner.call('plugin.link', { path: dir })
  await owner.call('plugin.approve', { stage: staged.stage, enableIn: project })
  await page.goto(`${daemon.url}/settings/plugin/dev.test.set`)
  const main = page.locator('main.main')
  const frame = page.locator('.sv-group .vframe')
  const place = page.locator('.sv-group .vplace').first()
  await expect(frame.locator('iframe')).toBeAttached()
  await frame.scrollIntoViewIfNeeded()
  const lies = async () => {
    const [a, b] = [await frame.boundingBox(), await place.boundingBox()]
    return [Math.round(a!.x - b!.x), Math.round(a!.y - b!.y), Math.round(a!.width - b!.width), Math.round(a!.height - b!.height)]
  }
  await expect.poll(lies).toEqual([0, 0, 0, 0])
  await main.evaluate((e) => e.scrollBy(0, -60))
  await expect.poll(lies).toEqual([0, 0, 0, 0])
  const from = await main.evaluate((e) => e.scrollTop)
  expect(from).toBeGreaterThan(0)
  const box = (await frame.boundingBox())!
  await page.mouse.move(box.x + 40, Math.max(box.y, 0) + 20)
  await page.mouse.wheel(0, -40)
  await expect.poll(() => main.evaluate((e) => e.scrollTop)).toBeLessThan(from)
  await expect.poll(lies).toEqual([0, 0, 0, 0])
  // A press reaches what is seen there.
  await frame.locator('iframe').contentFrame().getByText('Press', { exact: true }).click()
  await expect(frame.locator('iframe').contentFrame().getByText('Pressed')).toBeVisible()
})
