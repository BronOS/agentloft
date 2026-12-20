// The agent screens against a real daemon: a page's "Send to agent" opens core's popover beside the view without
// taking the keys, and closing it tells the page; the + menu and Settings › Agents list the daemon's agents (QA's
// test adapter, agent `qa`, "QA stand-in", mark Q); the popover and the Agents page pass the accessibility checks in
// light and in dark.

import AxeBuilder from '@axe-core/playwright'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import { cpSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from '../goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject } from '../goals/layout-helpers.ts'
import { copyPlugin, linkAndApprove, pluginDaemon, signInTrusted, viewFrame } from '../goals/plugin-helpers.ts'

const HERE = dirname(fileURLToPath(import.meta.url))

let daemon: Daemon
let owner: Client
let project: ProjectId
let t1: TerminalId
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  const p = await freshProject(daemon, owner, 'harbor', 1)
  project = p.project
  t1 = p.tabs[0]!
  const dir = join(daemon.home, 'plugins', 'send-page')
  cpSync(join(HERE, 'send-page'), dir, { recursive: true })
  await linkAndApprove(daemon, dir, [project])
  // The agents come from their adapters: QA's test adapter offers `qa`, and the New tab menu starts it.
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.agent'), [project])
  // The default menu's agent entries name agents no adapter offers here: the `qa` entry takes their place.
  const menu = (await owner.call('state.sync', {})).settings!.newTabMenu.filter((e) => e.launch.kind !== 'agent')
  await owner.call('settings.set', { key: 'newTabMenu', value: [...menu, { id: 'qa', label: 'qa', launch: { kind: 'agent', agent: 'qa' }, scope: 'all', place: 'tab' }] })
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await owner.call('settings.set', { key: 'scheme', value: 'light' })
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
  await expect(page.getByRole('banner')).toBeVisible()
})

/** Opens the fixture's page from the command palette; answers its frame once the page is up. */
async function sendPage(page: Page) {
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: 'Command' }).fill('send page')
  await palette.getByRole('option', { name: /Send page › Open the send page/ }).click()
  // The press starts the backend; its view opens as a tab of this project.
  await page.getByRole('tab', { name: /Send page/ }).click()
  const box = page.locator('[data-placement]').filter({ has: page.locator('iframe[title*="Send page"]') }).first()
  await expect(box).toBeVisible()
  const placement = Number(await box.getAttribute('data-placement'))
  const v = viewFrame(page, placement)
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  await expect(v.page.getByLabel('Result')).toHaveText('none')
  return v.page
}

async function axe(page: Page, include: string) {
  const found = await new AxeBuilder({ page }).include(include).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze()
  return found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
}

test('a page’s Send to agent opens the popover without taking the keys, and closing it tells the page', async ({ page }) => {
  const frame = await sendPage(page)
  await frame.getByRole('button', { name: 'Send to agent' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await expect(pop.getByRole('region', { name: 'The text from Send page' })).toHaveText('hello from the page')
  await expect(pop).toContainText('No agent in harbor to send it to')
  // The New tab menu's first agent entry.
  await expect(pop.getByRole('button', { name: 'Start qa' })).toBeVisible()
  // Shown without taking the focus: a key meant for the window or a terminal cannot reach Send.
  expect(await page.evaluate(() => !!document.activeElement?.closest('.sendpop'))).toBe(false)
  await pop.getByRole('button', { name: 'Cancel: send nothing' }).click()
  await expect(pop).toBeHidden()
  await expect(frame.getByLabel('Result')).toHaveText('rejected cancelled')
})

test('with no text from the page, the popover asks the daemon for its backend’s text', async ({ page }) => {
  const frame = await sendPage(page)
  await frame.getByRole('button', { name: "Send the backend's text" }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await expect(pop.getByRole('region', { name: 'The text from Send page' })).toHaveText('text from the backend')
  await pop.getByRole('button', { name: 'Cancel: send nothing' }).click()
  await expect(pop).toBeHidden()
  await expect(frame.getByLabel('Result')).toHaveText('rejected cancelled')
})

test('the + menu lists the daemon’s agents with their marks', async ({ page }) => {
  await page.getByRole('button', { name: 'New tab' }).click()
  const menu = page.getByRole('menu', { name: 'New tab' })
  const row = menu.getByRole('menuitem', { name: /^qa/ })
  await expect(row).toBeVisible()
  await expect(row.locator('.al-am')).toHaveText('Q')
  await page.keyboard.press('Escape')
})

test('Agent and model… opens the start dialog with the daemon’s agents', async ({ page }) => {
  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menu', { name: 'New tab' }).getByRole('menuitem', { name: 'Agent and model…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Start an agent' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('combobox', { name: 'Agent' }).locator('option')).toHaveText(['QA stand-in'])
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
})

test('Settings › Agents lists each agent with its plugin', async ({ page }) => {
  await page.goto(`${daemon.url}/settings/agents`)
  await expect(page.getByRole('article', { name: 'QA stand-in' })).toBeVisible()
})

for (const scheme of ['light', 'dark'] as const) {
  test(`the popover and Settings › Agents pass the accessibility checks in ${scheme}`, async ({ page }) => {
    await owner.call('settings.set', { key: 'scheme', value: scheme })
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-scheme', scheme)
    const frame = await sendPage(page)
    await frame.getByRole('button', { name: 'Send to agent' }).click()
    await expect(page.getByRole('dialog', { name: 'Send to an agent' })).toBeVisible()
    expect(await axe(page, '.sendpop')).toEqual([])
    await page.getByRole('dialog', { name: 'Send to an agent' }).getByRole('button', { name: 'Cancel: send nothing' }).click()
    await page.goto(`${daemon.url}/settings/agents`)
    await expect(page.getByRole('article', { name: 'QA stand-in' })).toBeVisible()
    expect(await axe(page, 'main')).toEqual([])
  })
}
