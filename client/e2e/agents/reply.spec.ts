// The bundled Latest reply plugin over a running agent: QA's test adapter runs the stand-in agent, whose turn ends
// with its reply in the stop hook. Once the agent has answered, the terminal's hover button opens the plugin's page,
// which draws that reply from its Markdown.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { STAND_IN, type Daemon } from '../fixture.ts'
import { expect, test } from '../goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject } from '../goals/layout-helpers.ts'
import { copyPlugin, linkAndApprove, pluginDaemon, signInTrusted, viewFrame } from '../goals/plugin-helpers.ts'

const BUNDLED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bundled')

let daemon: Daemon
let owner: Client
let project: ProjectId
let agent: TerminalId
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: [BUNDLED] })
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.agent'), [project])
  await owner.call('plugin.settings.grant', { plugin: 'test.agent', key: 'agent', value: STAND_IN })
  const staged = await owner.call('plugin.stage', { source: { kind: 'bundled', id: 'agentloft.reply' } })
  await owner.call('plugin.approve', { stage: staged.stage, enableIn: project })
  agent = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'rate limiter', cols: 100, rows: 30 })).terminal
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
})

test('after a turn, the terminal’s Latest reply button shows the agent’s reply drawn from its Markdown', async ({ page }) => {
  await page.goto(`${daemon.url}/p/${project}/t/${agent}`)
  const row = page.getByRole('tab', { name: /rate limiter/ })
  await expect(row.locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })
  // A turn typed at the agent's own prompt: the stand-in answers the text after `reply`.
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.type('reply The limiter is **fixed** in `bucket.rs`.')
  await page.keyboard.press('Enter')
  await expect(row.locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })

  await page.getByRole('tabpanel').hover()
  await page.getByRole('toolbar', { name: /Terminal actions for/ }).getByRole('button', { name: 'Latest reply' }).click()
  const box = page.locator('[data-placement]').filter({ has: page.locator('iframe[title*="Latest reply"]') }).first()
  await expect(box).toBeVisible()
  const v = viewFrame(page, Number(await box.getAttribute('data-placement')))
  const reply = v.page.getByRole('article', { name: 'The reply' })
  await expect(reply.locator('strong')).toHaveText('fixed', { timeout: 15_000 })
  await expect(reply.locator('code')).toHaveText('bucket.rs')
  await expect(v.page.getByRole('button', { name: 'Copy as Markdown' })).toBeEnabled()
})
