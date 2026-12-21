// The agent screens over running agents: QA's test adapter (`test.agent`, agent `qa`, mark Q) runs the stand-in agent,
// which reports its status through the hook. In harbor the adapter is on: the tab shows the agent's mark and status,
// and a page's text sent through core's popover comes back Delivered. In dock it is turned off after the agent started:
// the status is unknown, the pane says the plugin is off, and the popover lists the agent but cannot choose it (these
// two run in order).

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { cpSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { STAND_IN, type Daemon } from '../fixture.ts'
import { expect, test } from '../goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject } from '../goals/layout-helpers.ts'
import { copyPlugin, linkAndApprove, pluginDaemon, probeOk, signInTrusted, viewFrame } from '../goals/plugin-helpers.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

let daemon: Daemon
let owner: Client
let harbor: ProjectId
let dock: ProjectId
let live: TerminalId
let off: TerminalId
/** Each project's shell tab: the palette is opened from there, so no key or click goes to an agent's terminal. */
let harborShell: TerminalId
let dockShell: TerminalId
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  const h = await freshProject(daemon, owner, 'harbor', 1)
  const d = await freshProject(daemon, owner, 'dock', 1)
  ;[harbor, harborShell, dock, dockShell] = [h.project, h.tabs[0]!, d.project, d.tabs[0]!]
  const dir = join(daemon.home, 'plugins', 'send-page')
  cpSync(join(HERE, 'send-page'), dir, { recursive: true })
  await linkAndApprove(daemon, dir, [harbor, dock])
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.agent'), [harbor, dock])
  // The adapter runs the program its `agent` setting names: saving a program is a grant.
  await owner.call('plugin.settings.grant', { plugin: 'test.agent', key: 'agent', value: STAND_IN })
  const open = (project: ProjectId, title: string) => owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title, cols: 100, rows: 30 })
  live = (await open(harbor, 'rate limiter')).terminal
  off = (await open(dock, 'webhooks')).terminal
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
})

async function at(page: Page, project: ProjectId, tab: TerminalId) {
  await page.goto(`${daemon.url}/p/${project}/t/${tab}`)
  await expect(page.getByRole('banner')).toBeVisible()
}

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

test('an adapter’s agent: its mark and the status its hook reports, not unknown', async ({ page }) => {
  await at(page, harbor, live)
  const row = page.getByRole('tab', { name: /rate limiter/ })
  await expect(row.locator('.al-am')).toHaveText('Q')
  await expect(row.locator('.al-st[data-st]:not([data-st="unknown"])')).toBeVisible({ timeout: 15_000 })
})

test('a page’s text sent through the popover reaches the agent: Delivered', async ({ page }) => {
  await at(page, harbor, harborShell)
  const frame = await sendPage(page)
  await frame.getByRole('button', { name: 'Send to agent' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await pop.getByRole('radio', { name: /rate limiter/ }).check()
  // Send arms a second after the text shows.
  await pop.getByRole('button', { name: 'Send to rate limiter' }).click()
  await expect(pop.getByRole('status')).toContainText('Delivered to rate limiter', { timeout: 15_000 })
  await expect(frame.getByLabel('Result')).toHaveText('sent')
})

test('a page in an overlay: its popover can be used over the modal overlay, and Send reaches the agent', async ({ page }) => {
  await at(page, harbor, harborShell)
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: 'Command' }).fill('send page over')
  await palette.getByRole('option', { name: /Send page › Show the send page over the window/ }).click()
  const box = page.locator('dialog.ovl [data-placement]').filter({ has: page.locator('iframe[title*="Send page"]') }).first()
  await expect(box).toBeVisible()
  const v = viewFrame(page, Number(await box.getAttribute('data-placement')))
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  await v.page.getByRole('button', { name: 'Send to agent' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  // The overlay is modal: what is outside it is inert, so a popover drawn there could not be clicked or focused.
  expect(await page.evaluate(() => !!document.querySelector('dialog.sendpop')?.closest('dialog.ovl'))).toBe(true)
  await pop.getByRole('radio', { name: /rate limiter/ }).check()
  await pop.getByRole('button', { name: 'Send to rate limiter' }).click({ timeout: 5_000 })
  // Delivered: the overlay closes and the agent's tab is shown, the outcome told in a toast.
  await expect(page.getByText('Delivered to rate limiter')).toBeVisible({ timeout: 15_000 })
  await expect(v.page.getByLabel('Result')).toHaveText('sent')
  await expect(page.locator('dialog.ovl')).toBeHidden()
  await expect(pop).toBeHidden()
  await expect(page.getByRole('tab', { name: /rate limiter/ })).toHaveAttribute('aria-selected', 'true')
})

test('its plugin off here: the unknown status, and the pane says the plugin is off', async ({ page }) => {
  await at(page, dock, off)
  const row = page.getByRole('tab', { name: /webhooks/ })
  // Turned off once the agent is up and has said it waits.
  await expect(row.locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })
  await owner.call('plugin.enable', { plugin: 'test.agent', project: dock, on: false })
  await expect(row.locator('.al-st[data-st="unknown"]')).toBeVisible()
  await expect(page.getByRole('tabpanel')).toContainText('plugin is off in dock')
})

test('the popover lists an agent whose plugin is off, but it cannot be chosen', async ({ page }) => {
  await at(page, dock, dockShell)
  const frame = await sendPage(page)
  await frame.getByRole('button', { name: 'Send to agent' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await expect(pop.getByRole('radio', { name: /webhooks/ })).toBeDisabled()
  await expect(pop).toContainText('its plugin is not running')
  await pop.getByRole('button', { name: 'Cancel: send nothing' }).click()
  await expect(frame.getByLabel('Result')).toHaveText('rejected cancelled')
})

test('a refused Run again is the tab’s notice, not the pane’s; an ended session offers one new session, which clears it all', async ({ page }) => {
  // An agent that ends cleanly keeps its tab, to be run again.
  await owner.call('settings.set', { key: 'closeOnExit', value: 'never' })
  const flaky = (await owner.call('terminal.open', { project: harbor, launch: { kind: 'agent', agent: 'qa' }, title: 'flaky', cols: 100, rows: 30 })).terminal
  await at(page, harbor, flaky)
  const row = page.getByRole('tab', { name: /flaky/ })
  const pane = page.getByRole('tabpanel')
  const fresh = pane.getByRole('button', { name: 'Start a new session' })
  await expect(row.locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })
  // The agent ends its session (Ctrl-D at an empty prompt): a clean exit, not a failed resume, offers a new session
  // beside Run again.
  await pane.locator('.xterm').click()
  await page.keyboard.press('Control+D')
  await expect(pane.getByText('flaky exited (code 0)')).toBeVisible({ timeout: 15_000 })
  await expect(fresh).toHaveCount(1)
  await expect(pane.getByText('The session did not resume')).toHaveCount(0)
  // Its adapter's resume is set to fail.
  await probeOk(owner, harbor, ['set', 'resume', '"fail"'], { name: 'qa-agent' })
  await pane.getByRole('button', { name: 'Run again' }).click()
  await expect(pane.getByText('flaky did not run again')).toBeVisible()
  await expect(pane).toContainText('resume was told to fail')
  await expect(pane.getByText('This terminal cannot be shown right now')).toHaveCount(0)

  await expect(fresh).toHaveCount(1)
  // Resumed for real, the agent finds no session and exits at once: its exit offers a new session, once.
  await probeOk(owner, harbor, ['set', 'resume', 'null'], { name: 'qa-agent' })
  await pane.getByRole('button', { name: 'Run again' }).click()
  await expect(pane.getByText('flaky did not run again')).toHaveCount(0, { timeout: 15_000 })
  await expect(pane.getByText(/flaky exited/)).toBeVisible({ timeout: 15_000 })
  await expect(fresh).toHaveCount(1)
  // Refused once more on top of that, the new session is still offered once.
  await probeOk(owner, harbor, ['set', 'resume', '"fail"'], { name: 'qa-agent' })
  await pane.getByRole('button', { name: 'Run again' }).click()
  await expect(pane.getByText('flaky did not run again')).toBeVisible()
  await expect(fresh).toHaveCount(1)

  await fresh.click()
  await expect(row.locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })
  await expect(pane.getByText('The session did not resume')).toHaveCount(0)
  await expect(pane.getByText('flaky did not run again')).toHaveCount(0)
})
