// A view's "Send to" split button in core's header: the main part sends the backend's text to the view's default
// (an agent tab, or a new tab), the ▾ opens core's picker; Annotate's own end to end is in reply.spec.ts.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { cpSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { STAND_IN, type Daemon } from '../fixture.ts'
import { expect, test } from '../goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject } from '../goals/layout-helpers.ts'
import { copyPlugin, linkAndApprove, pluginDaemon, signInTrusted } from '../goals/plugin-helpers.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

let daemon: Daemon
let owner: Client
let project: ProjectId
let shell: TerminalId
let agent: TerminalId
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  const f = await freshProject(daemon, owner, 'harbor', 1)
  project = f.project
  shell = f.tabs[0]!
  const dir = join(daemon.home, 'plugins', 'send-page')
  cpSync(join(HERE, 'send-page'), dir, { recursive: true })
  await linkAndApprove(daemon, dir, [project])
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.agent'), [project])
  await owner.call('plugin.settings.grant', { plugin: 'test.agent', key: 'agent', value: STAND_IN })
  agent = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'rate limiter', cols: 100, rows: 30 })).terminal
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
})

/** Runs a palette action of the send page from the shell tab; answers the overlay it opens. */
async function run(page: Page, label: RegExp, search: string, waits = /rate limiter/) {
  await page.goto(`${daemon.url}/p/${project}/t/${shell}`)
  await expect(page.getByRole('banner')).toBeVisible()
  await expect(page.getByRole('tab', { name: waits }).locator('.al-st[data-st="waiting"]')).toBeVisible({ timeout: 15_000 })
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: 'Command' }).fill(search)
  await palette.getByRole('option', { name: label }).click()
  const ovl = page.locator('dialog.ovl')
  await expect(ovl).toBeVisible()
  return ovl
}

test('a tab default: the header says Send to that tab, and pressing it delivers the backend’s text', async ({ page }) => {
  const ovl = await run(page, /Send page › Show the page for the agent's tab/, 'for the agent')
  await ovl.getByRole('button', { name: 'Send to rate limiter' }).click()
  await expect(page.getByText('Delivered to rate limiter')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('tab', { name: /rate limiter/ })).toBeVisible()
})

test('the ▾ opens the picker with the default tab checked and its chip; Cancel closes it', async ({ page }) => {
  const ovl = await run(page, /Send page › Show the page for the agent's tab/, 'for the agent')
  await ovl.getByRole('button', { name: 'Choose where to send' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await expect(pop.getByRole('radio', { name: /rate limiter/ })).toBeChecked()
  await expect(pop.getByText('this view’s tab')).toBeVisible()
  await pop.getByRole('button', { name: 'Cancel: send nothing' }).click()
  await expect(pop).toBeHidden()
})

test('a new-tab default: pressing it opens a new QA tab, queued then delivered', async ({ page }) => {
  const ovl = await run(page, /Send page › Show a mail over the window/, 'mail')
  const tabs = page.getByRole('tab')
  const before = await tabs.count()
  await ovl.getByRole('button', { name: 'Send to a new QA stand-in tab' }).click()
  await expect(tabs).toHaveCount(before + 1, { timeout: 15_000 })
  await expect(page.getByText(/Queued for /)).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText(/Delivered to /)).toBeVisible({ timeout: 15_000 })
})

test('a default tab that is closed: the main part reads Send to… and opens the picker with nothing checked', async ({ page }) => {
  const gone = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'doomed', cols: 100, rows: 30 })).terminal
  // The page follows the first running qa agent: close the others' precedence by closing 'rate limiter' last.
  await owner.call('terminal.close', { terminal: agent })
  try {
    const ovl = await run(page, /Send page › Show the page for the agent's tab/, 'for the agent', /doomed/)
    await owner.call('terminal.close', { terminal: gone })
    await ovl.getByRole('button', { name: 'Send to…' }).click()
    const pop = page.getByRole('dialog', { name: 'Send to an agent' })
    await expect(pop).toBeVisible()
    await expect(pop.getByRole('radio', { checked: true })).toHaveCount(0)
  } finally {
    agent = (await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'rate limiter', cols: 100, rows: 30 })).terminal
  }
})
