// A bundled agent before the person approves its plugin, as the approved mock-ups show it: the + menu lists it as any
// agent, its first start shows what the plugin may do and asks once, then starts it; Settings › Agents lists it as
// not approved yet, with Review and approve. The bundled adapters run over the stand-in, never the real CLIs.

import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted } from './plugin-helpers.ts'
import { BUNDLED_ROOTS, seedHome, untouched } from './agent-helpers.ts'

let daemon: Daemon
let project: ProjectId
let home: { check: () => void }
test.beforeEach(async () => {
  daemon = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  project = (await freshProject(daemon, await daemon.trusted(), 'harbor', 1)).project
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`])
})
test.afterEach(async () => {
  home.check()
  await daemon?.stop()
})

async function plusMenu(page: Page) {
  await page.goto(`${daemon.url}/p/${project}`)
  await page.getByRole('button', { name: 'New tab' }).click()
  return page.getByRole('menu', { name: 'New tab' })
}

test('the + menu lists a bundled agent not approved yet as an agent, with its own mark', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const menu = await plusMenu(page)
  const codex = menu.getByRole('menuitem', { name: /^X Codex|^Codex/ })
  await expect(codex).toBeVisible()
  await expect(codex).toHaveAccessibleName(/^(X )?Codex/)
  await expect(codex).not.toContainText('no plugin')
  await expect(codex).toContainText('X')
})

test('the first start of a bundled agent asks in place, then starts it', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const menu = await plusMenu(page)
  await menu.getByRole('menuitem', { name: /Codex/ }).click()
  const ask = page.getByRole('dialog')
  await expect(ask, 'the plugin’s plain words, in the window the person started from').toBeVisible()
  await expect(ask).toContainText(/Codex/)
  await ask.getByRole('button', { name: /Approve/ }).click()
  await expect(page.getByRole('tab', { name: /Codex$/ }).getByRole('img', { name: 'waiting', exact: true })).toBeVisible({ timeout: 20_000 })
})

test('Settings › Agents lists a bundled agent not approved yet, with Review and approve', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/settings/agents`)
  await expect(page.getByRole('main')).toContainText('Codex')
  await expect(page.getByRole('main')).toContainText(/not approved/i)
  await expect(page.getByRole('main').getByRole('button', { name: /Review and approve/ }).first()).toBeVisible()
})

test('control: once approved from Settings › Plugins, Settings › Agents lists it and the + menu starts it', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/settings/plugins`)
  await page.getByRole('button', { name: /Review and approve Codex/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: /Install and turn on|Approve/ }).click()
  await page.goto(`${daemon.url}/settings/agents`)
  await expect(page.getByRole('main')).toContainText('Codex')
  const menu = await plusMenu(page)
  await menu.getByRole('menuitem', { name: /Codex/ }).click()
  await expect(page.getByRole('tab', { name: /Codex$/ }).getByRole('img', { name: 'waiting', exact: true })).toBeVisible({ timeout: 20_000 })
})
