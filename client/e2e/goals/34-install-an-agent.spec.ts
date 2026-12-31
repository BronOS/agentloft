// Goal 34: on a computer with no coding agent, a person installs one from the app and signs in to it.
//
// The makers' installers are played by testkit/stand-in-installer, the agents by the stand-in agent behind a sign-in screen
// that shows SECRET-LINK. What only the daemon can show is in daemon/tests/agents_install.rs: the commands' fixed text, every
// reason of a failure, who may ask, a restart in the middle, and a sign-in that reaches the person's own folder.

import { rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon } from '../fixture.ts'
import { joinAsGuest, signIn } from '../pages.ts'
import { BUNDLED_ROOTS } from './agent-helpers.ts'
import { expect, screen, test } from './helpers.ts'
import { freshProject, menu, tabRow } from './layout-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
const mode = (m: string) => writeFileSync(join(daemon.home, '.installer-mode'), m)
const go = () => writeFileSync(join(daemon.home, '.installer-go'), '')
const site = () => join(dirname(daemon.dataDir), 'there')

test.beforeEach(async () => {
  daemon = await startDaemon({ noAgents: true, keepStderr: true, plugins: { bundledRoots: BUNDLED_ROOTS } })
  owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 0)).project
})
test.afterEach(() => daemon?.stop())

const question = (page: Page) => page.getByRole('form', { name: /^Which agents do you want on / })
const strip = (page: Page, title: string | RegExp) => page.getByRole('main').locator('.ai-strip').filter({ has: page.locator('b', { hasText: title }) })
const tab = (page: Page, name: string) => tabRow(page).getByRole('tab', { name: new RegExp(`${name}$`) })
/** The agents' plugins that are approved, and where they are on. */
const approved = async () =>
  (await owner.call('plugin.list', {})).plugins.filter((p) => /claude|codex/.test(p.id)).map((p) => [p.id, p.source.kind, p.on]).toSorted()
async function pick(page: Page, ...labels: string[]) {
  for (const l of labels) await question(page).getByRole('checkbox', { name: l }).check()
}
const plus = async (page: Page) => {
  await page.getByRole('button', { name: 'New tab', exact: true }).click()
  return menu(page)
}

test('both are installed, one after the other, and each opens where its installer ran', async ({ page }) => {
  mode('wait')
  await signIn(page, daemon)
  await expect(question(page)).toBeVisible()
  await expect(question(page).getByRole('button', { name: 'Install', exact: true })).toBeDisabled()
  await pick(page, 'Claude Code', 'Codex')
  // The command stands there before anything runs, as the daemon has it.
  for (const a of (await owner.call('agents.list', {})).agents) await expect(question(page).getByText(a.installer!.command, { exact: true })).toBeVisible()
  // So does what Install approves: the daemon's own words for agentloft's plugin of each.
  await question(page).getByText('Install also approves agentloft’s plugin for Claude Code and Codex').click()
  await expect(question(page).locator('.perms li[data-tone="run"]').filter({ hasText: 'claude' }).first()).toBeVisible()
  await expect(question(page).locator('.perms li[data-tone="run"]').filter({ hasText: 'codex' }).first()).toBeVisible()
  expect(await approved(), 'nothing is approved before the press').toEqual([])
  await question(page).getByRole('button', { name: 'Install both' }).click()

  await expect(strip(page, /^Installing Claude Code on /)).toContainText('Codex is next, in a tab of its own.')
  await expect(tab(page, 'Install Claude Code').getByRole('img', { name: 'installing' })).toBeVisible()
  await expect(screen(page)).toContainText('stand-in installer: claude')
  // Its ✕ asks before it stops an install.
  await page.getByRole('button', { name: 'Close Install Claude Code' }).click()
  const stop = page.getByRole('dialog', { name: 'Stop installing Claude Code?' })
  await expect(stop).toContainText('Closing this tab stops the installer. You can install it again at any time.')
  await stop.getByRole('button', { name: 'Keep it open' }).click()
  go()

  expect(await approved()).toEqual([
    ['agentloft.claude', 'bundled', [project]],
    ['agentloft.codex', 'bundled', [project]],
  ])

  // Claude Code takes the tab, and asks for a sign-in on its own screen; Codex's tab opens behind it.
  await expect(tab(page, 'Claude Code')).toHaveAttribute('aria-selected', 'true')
  await expect(strip(page, 'Sign in to Claude Code, on its own screen below')).toBeVisible()
  await expect(screen(page)).toContainText('SECRET-LINK')
  await expect(tab(page, 'Codex')).toHaveCount(1)
  await expect(tab(page, 'Codex')).toHaveAttribute('aria-selected', 'false')

  // The keys are in the terminal already. Signed in: the steps go, and the one line for a shell of one's own stays.
  await page.keyboard.press('Enter')
  await expect(strip(page, /^Sign in to/)).toHaveCount(0, { timeout: 20_000 })
  await expect(strip(page, 'To use claude outside agentloft too')).toContainText('.local/bin')
  await page.getByRole('button', { name: /^Hide: To use claude/ }).click()
  await expect(page.locator('.ai-strip:visible')).toHaveCount(0)

  await tab(page, 'Codex').click()
  await expect(strip(page, 'Sign in to Codex, on its own screen below')).toBeVisible()
  expect(daemon.stderr()).not.toContain('SECRET-LINK')
})

test('a failed install says why and is tried again in its own tab', async ({ page }) => {
  mode('silent')
  rmSync(site())
  await signIn(page, daemon)
  await pick(page, 'Codex')
  await question(page).getByRole('button', { name: 'Install Codex' }).click()
  await expect(strip(page, 'Codex was not installed')).toContainText('could not reach chatgpt.com')
  // One notice, not the ended program's as well.
  await expect(page.getByRole('main').locator('.al-notice')).toHaveCount(1)

  writeFileSync(site(), '')
  mode('lost')
  await strip(page, 'Codex was not installed').getByRole('button', { name: 'Try again' }).click()
  await expect(strip(page, 'The installer ended, but Codex was not found')).toBeVisible()
  mode('ok')
  await page.getByRole('button', { name: 'Install again' }).click()
  await expect(tab(page, 'Codex')).toBeVisible()
  await expect(tabRow(page).getByRole('tab')).toHaveCount(1)
  await expect(strip(page, 'Sign in to Codex, on its own screen below')).toBeVisible()
})

test('Not now is kept, and Install stays in the + menu, the start dialog and Settings', async ({ page, context }) => {
  mode('wait')
  await signIn(page, daemon)
  await question(page).getByRole('button', { name: 'Not now' }).click()
  await expect(page.getByText('No tabs in this project')).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Install an agent…' })).toBeVisible()
  await expect(question(page)).toHaveCount(0)

  await (await plus(page)).getByRole('menuitem', { name: 'Agent and model…' }).click()
  const start = page.getByRole('dialog', { name: 'Start an agent' })
  await expect(start.getByRole('button', { name: 'Install Claude Code' })).toBeEnabled()
  await start.getByRole('button', { name: 'Cancel' }).click()

  await (await plus(page)).getByRole('menuitem', { name: 'Codex, not installed. Install…' }).click()
  await page.getByRole('dialog', { name: /^Install Codex on / }).getByRole('button', { name: 'Install Codex' }).click()
  await expect(strip(page, /^Installing Codex on /)).toBeVisible()

  // A second window sees the one that runs, and starts no other.
  const second = await context.newPage()
  await second.goto(`${daemon.url}/settings/agents`)
  const row = second.getByRole('article', { name: 'Codex' })
  await expect(row).toContainText('Installing…')
  await second.getByRole('article', { name: 'Claude Code' }).getByRole('button', { name: 'Install…' }).click()
  await second.getByRole('dialog').getByRole('button', { name: 'Install Claude Code' }).click()
  await expect(second.getByText('Claude Code is next, after Codex')).toBeVisible()
  await expect(second.getByRole('article', { name: 'Claude Code' })).toContainText('Installs next')
  await row.getByRole('button', { name: 'Show the tab' }).click()
  await expect(strip(second, /^Installing Codex on /)).toContainText('Claude Code is next')
  await expect(tabRow(second).getByRole('tab')).toHaveCount(1)

  // Closing the tab stops it, and gives up the one that waited.
  await second.getByRole('button', { name: 'Close Install Codex' }).click()
  await second.getByRole('button', { name: 'Close and stop' }).click()
  await expect(question(page)).toBeVisible()
})

test('a guest is told of none of it', async ({ page, context }) => {
  mode('wait')
  const link = await daemon.invite({ project, name: 'Dana' })
  await signIn(page, daemon)
  const frames: string[] = []
  context.on('page', (p) => p.on('websocket', (ws) => ws.on('framereceived', (f) => void frames.push(String(f.payload)))))
  const guest = await joinAsGuest(context, link)
  await expect(guest.getByText('The host has not shared a tab yet.')).toBeVisible()
  await pick(page, 'Claude Code')
  await question(page).getByRole('button', { name: 'Install Claude Code' }).click()
  await expect(strip(page, /^Installing Claude Code on /)).toBeVisible()
  go()
  await expect(screen(page)).toContainText('SECRET-LINK')
  await expect(guest.getByText('The host has not shared a tab yet.')).toBeVisible()
  expect(frames.length).toBeGreaterThan(0)
  for (const word of ['SECRET-LINK', 'nstall', 'laude']) expect(frames.filter((f) => f.includes(word)), `no frame holds ${word}`).toEqual([])
})

test('on a phone it fits, and installs there too', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await signIn(page, daemon)
  await pick(page, 'Claude Code', 'Codex')
  const wide = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
  expect(await wide()).toBeLessThanOrEqual(0)
  const inside = await question(page).evaluate((f) => [...f.querySelectorAll('*')].every((e) => e.getBoundingClientRect().right <= innerWidth + 0.5))
  expect(inside, 'nothing of it is cut off').toBe(true)
  await question(page).getByRole('button', { name: 'Install both' }).click()
  await expect(strip(page, 'Sign in to Claude Code, on its own screen below')).toBeVisible()
  expect(await wide()).toBeLessThanOrEqual(0)
})
