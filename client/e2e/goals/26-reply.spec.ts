// Goal 26: a button on an agent's terminal shows its latest reply (the overlay of the UX mock-ups).
//
// The button is the bundled Latest reply plugin's (`bundled/agentloft.reply`), approved from Settings › Plugins as a
// person does the first time. The reply is the stand-in's: each turn's answer goes with its stop hook, which the test
// adapter keeps as the agent's latest reply.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted } from './plugin-helpers.ts'
import { installAgentPlugins, openQa, seedHome, standInSessions, turn, untilStatus, untouched } from './agent-helpers.ts'

const BUNDLED = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bundled')

let daemon: Daemon
let owner: Client
let project: ProjectId
let shell: TerminalId
let home: { check: () => void }
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: [BUNDLED] })
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  const fresh = await freshProject(daemon, owner, 'harbor', 1)
  project = fresh.project
  shell = fresh.tabs[0]!
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`])
  await installAgentPlugins(daemon, [project])
})
test.afterAll(() => daemon?.stop())
test.afterEach(() => home.check())

/** The agent's tab, its terminal hovered, as the person points at it. */
async function hoverTerminal(page: Page, t: TerminalId) {
  await page.goto(`${daemon.url}/p/${project}/t/${t}`)
  await page.getByRole('main').locator('.xterm').hover()
}

test.describe.configure({ mode: 'serial' })

test('approved once from Settings › Plugins, Latest reply puts its button on agent tabs only', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/settings/plugins`)
  await page.getByRole('button', { name: 'Review and approve Latest reply…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Install Latest reply?' })
  await expect(dialog.getByRole('listitem')).toHaveText([
    'See your agents, what they are doing and their latest replies',
    /Type instructions into your agents/,
  ])
  await dialog.getByRole('button', { name: 'Install and turn on' }).click()
  await expect(dialog).toBeHidden()

  const t = await openQa(owner, project, 'replier')
  await untilStatus(owner, t, 'waiting')
  await hoverTerminal(page, t)
  await expect(page.getByRole('main').getByRole('button', { name: 'Latest reply' })).toBeVisible()
  // A shell is no agent: no button there.
  await hoverTerminal(page, shell)
  await expect(page.getByRole('main').getByRole('button', { name: 'Latest reply' })).toHaveCount(0)
})

test('the button shows the agent’s latest reply in an overlay, to read and copy', async ({ context, page, browserName }) => {
  // WebKit knows no 'clipboard-write'.
  await context.grantPermissions(browserName === 'chromium' ? ['clipboard-read', 'clipboard-write'] : ['clipboard-read'])
  const before = standInSessions(daemon).length
  const t = await openQa(owner, project, 'answers')
  await untilStatus(owner, t, 'waiting')
  await expect.poll(() => standInSessions(daemon).length).toBe(before + 1)
  const session = standInSessions(daemon).at(-1)!
  await turn(owner, daemon, t, session, 'reply an older answer')
  await turn(owner, daemon, t, session, 'reply the newest answer, with **some** markdown')

  await signInTrusted(context, page, daemon)
  await hoverTerminal(page, t)
  await page.getByRole('main').getByRole('button', { name: 'Latest reply' }).click()
  const overlay = page.getByRole('dialog').filter({ has: page.locator('iframe[title*="Latest reply"]') })
  await expect(overlay).toBeVisible()
  const frame = overlay.locator('iframe').first().contentFrame()
  await expect(frame.locator('body')).toContainText('the newest answer, with some markdown')
  await expect(frame.locator('body')).not.toContainText('an older answer')
  await frame.getByRole('button', { name: /Copy/ }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('the newest answer, with **some** markdown')
})
