// The agent screens over a running agent tab: a `claude` entry, which the test PATH runs as the stand-in agent. No
// plugin claims it here, so the daemon reports it unknown, with why: the tab shows its mark and that status, the pane
// says no plugin runs it, and the Send popover lists it but cannot send to it.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { cpSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from '../goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject } from '../goals/layout-helpers.ts'
import { linkAndApprove, pluginDaemon, signInTrusted, viewFrame } from '../goals/plugin-helpers.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

let daemon: Daemon
let owner: Client
let project: ProjectId
let agent: TerminalId
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  const dir = join(daemon.home, 'plugins', 'send-page')
  cpSync(join(HERE, 'send-page'), dir, { recursive: true })
  await linkAndApprove(daemon, dir, [project])
  agent = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'claude' }, title: 'webhooks', cols: 100, rows: 30 })).terminal
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${agent}`)
  await expect(page.getByRole('banner')).toBeVisible()
})

/** Opens the fixture's page from the command palette, as its tab; answers its frame once the page is up. */
async function sendPage(page: Page) {
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: 'Command' }).fill('send page')
  await palette.getByRole('option', { name: /Send page › Open the send page/ }).click()
  await page.getByRole('tab', { name: /Send page/ }).click()
  const box = page.locator('[data-placement]').filter({ has: page.locator('iframe[title*="Send page"]') }).first()
  await expect(box).toBeVisible()
  const v = viewFrame(page, Number(await box.getAttribute('data-placement')))
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  return v.page
}

test('an agent tab no plugin claims: its mark, the unknown status, and the pane says why', async ({ page }) => {
  const row = page.getByRole('tab', { name: /webhooks/ })
  await expect(row.locator('.al-am')).toHaveText('C')
  await expect(row.locator('.al-st[data-st="unknown"]')).toBeVisible()
  await expect(page.getByRole('tabpanel')).toContainText(/No plugin runs claude here/i)
})

test('the popover lists that agent, but it cannot be chosen: its plugin is not running', async ({ page }) => {
  const frame = await sendPage(page)
  await frame.getByRole('button', { name: 'Send to agent' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  const pick = pop.getByRole('radio', { name: /webhooks/ })
  await expect(pick).toBeDisabled()
  await expect(pop).toContainText('its plugin is not running')
  await pop.getByRole('button', { name: 'Cancel: send nothing' }).click()
  await expect(frame.getByLabel('Result')).toHaveText('rejected cancelled')
})
