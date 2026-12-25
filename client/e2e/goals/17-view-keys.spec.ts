// Goal 17: keys inside a view. With the page focused, an app key still runs the app's command (Ctrl+J, the bottom
// panel, under the Ctrl scheme) and never reaches the page; a chord the view declares in its manifest
// (Ctrl+Shift+Y) reaches the page. A chord from a frame that does not have the focus is ignored, whatever the page
// sends.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject, panelButton, strip } from './layout-helpers.ts'
import { installTestPlugins, openView, pluginDaemon, shown, signInTrusted, untilReady } from './plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let t1: TerminalId
let zone: number
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  ctrlKeysEverywhere(daemon)
  const p = await freshProject(daemon, owner, 'harbor', 1)
  project = p.project
  t1 = p.tabs[0]!
  await installTestPlugins(daemon, [project])
  zone = await openView(owner, project, 'zone', 'keys')
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
})

const bottom = (page: Page) => panelButton(page, 'Bottom panel')
const flipped = (was: string | null) => (was === 'true' ? 'false' : 'true')

test('an app key inside a focused view runs the app command, not the page', async ({ page }) => {
  const v = await untilReady(page, zone)
  await v.page.getByRole('heading', { name: 'Probe panel' }).click()
  const was = await bottom(page).getAttribute('aria-pressed')
  await page.keyboard.press('Control+KeyJ')
  await expect(bottom(page)).toHaveAttribute('aria-pressed', flipped(was))
  await expect(shown(v.page, 'Key')).toHaveText('none')
})

test('a chord the view declares reaches the page', async ({ page }) => {
  const v = await untilReady(page, zone)
  await v.page.getByRole('heading', { name: 'Probe panel' }).click()
  await page.keyboard.press('Control+Shift+KeyY')
  await expect(shown(v.page, 'Key')).toHaveText(/KeyY/)
})

test('a chord from a frame without the focus is ignored', async ({ page }) => {
  const v = await untilReady(page, zone)
  // The terminal has the focus; the page tries to send the app's chord anyway.
  await page.getByRole('tabpanel').locator('.xterm').click()
  const was = await bottom(page).getAttribute('aria-pressed')
  await v.page.locator('body').evaluate(() => {
    for (const target of [document, document.body, window])
      target.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyJ', key: 'j', ctrlKey: true, bubbles: true }))
  })
  // A round trip through the backend: a forwarded chord would have landed before its answer.
  await v.page.getByRole('button', { name: 'Ping backend' }).click()
  await expect(shown(v.page, 'Pong')).toHaveText(/^pong \d+ for owner$/)
  await expect(bottom(page)).toHaveAttribute('aria-pressed', was ?? 'false')
})

test('Esc in a view of a panel over the centre puts the panel away, and the keys go back to the centre', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 720 })
  const icon = strip(page, 'right').getByRole('button').first()
  await expect(icon).toHaveAttribute('aria-pressed', 'false')
  await icon.click()
  const v = await untilReady(page, zone)
  await v.page.getByRole('heading', { name: 'Probe panel' }).click()
  await expect(page.locator('.panel.right.over')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.panel.right')).toHaveCount(0)
  await expect(page.getByRole('main').getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
})
