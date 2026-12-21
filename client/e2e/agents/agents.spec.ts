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
  // A long folder name with no hyphen in it: a path the browser cannot break anywhere but at its end.
  const dir = join(daemon.home, 'plugins', 'aplaceforpluginswhosenameisfarlongerthanitsrow', 'sendpage')
  cpSync(join(HERE, 'send-page'), dir, { recursive: true })
  await linkAndApprove(daemon, dir, [project])
  // The agents come from their adapters: QA's test adapter offers `qa`. The New tab menu stays the default one, with
  // no entry for it.
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.agent'), [project])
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
  const box = page.locator('.vframe[data-placement]').filter({ has: page.locator('iframe[title*="Send page"]') }).first()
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
  // No agent tab here: it offers a new tab of each agent an adapter offers here, QA's, and no Claude Code with no plugin.
  await expect(pop).toContainText('No agent tab is open in harbor: start one with a new tab.')
  await expect(pop.getByRole('radio', { name: /New QA stand-in tab/ })).toBeVisible()
  await expect(pop.getByRole('radio', { name: /New Claude Code tab/ })).toHaveCount(0)
  // Shown without taking the focus: a key meant for the window or a terminal cannot reach Send.
  expect(await page.evaluate(() => !!document.activeElement?.closest('.sendpop'))).toBe(false)
  await pop.getByRole('button', { name: 'Cancel: send nothing' }).click()
  await expect(pop).toBeHidden()
  await expect(frame.getByLabel('Result')).toHaveText('rejected cancelled')
})

test('the popover stays with the page that asked: hidden while another tab is shown, back with its tab', async ({ page }) => {
  const frame = await sendPage(page)
  await frame.getByRole('button', { name: 'Send to agent' }).click()
  const pop = page.getByRole('dialog', { name: 'Send to an agent' })
  await expect(pop).toBeVisible()
  await page.getByRole('tab').filter({ hasNotText: 'Send page' }).first().click()
  await expect(pop).toBeHidden()
  await page.getByRole('tab', { name: /Send page/ }).click()
  await expect(pop).toBeVisible()
  await pop.getByRole('button', { name: 'Cancel: send nothing' }).click()
  await expect(frame.getByLabel('Result')).toHaveText('rejected cancelled')
})

test('a text past what the daemon takes in one send is refused at once: limited, and no popover', async ({ page }) => {
  const frame = await sendPage(page)
  await frame.getByRole('button', { name: 'Send 100 KiB' }).click()
  await expect(frame.getByLabel('Result')).toHaveText('rejected limited', { timeout: 3_000 })
  await expect(page.getByRole('dialog', { name: 'Send to an agent' })).toHaveCount(0)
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

test('the + menu offers an installed adapter’s agent with no entry yet: its mark and a New chip', async ({ page }) => {
  await page.getByRole('button', { name: 'New tab' }).click()
  const menu = page.getByRole('menu', { name: 'New tab' })
  const row = menu.getByRole('menuitem', { name: /QA stand-in/ })
  await expect(row).toBeVisible()
  await expect(row.locator('.al-am')).toHaveText('Q')
  await expect(row.locator('.ag-new')).toHaveText('New')
  // Its hint would only repeat its name: none.
  await expect(row.locator('.al-hint')).toHaveCount(0)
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

test('an agent whose entry the person removes in Settings › New tab menu stays out of the + menu', async ({ page }) => {
  const menu = (await owner.call('state.sync', {})).settings!.newTabMenu
  await owner.call('settings.set', { key: 'newTabMenu', value: [...menu, { id: 'qa', label: 'QA', launch: { kind: 'agent', agent: 'qa' }, scope: 'all', place: 'tab' }] })
  await page.goto(`${daemon.url}/settings/new-tab`)
  const row = page.getByRole('list', { name: 'Entries' }).getByRole('listitem').filter({ hasText: 'QA stand-in' })
  await row.getByRole('button', { name: 'Edit' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click()
  await expect(row).toHaveCount(0)
  await page.goto(`${daemon.url}/p/${project}`)
  await page.getByRole('button', { name: 'New tab' }).click()
  const plus = page.getByRole('menu', { name: 'New tab' })
  await expect(plus.getByRole('menuitem', { name: 'Agent and model…' })).toBeVisible()
  await expect(plus.getByRole('menuitem', { name: /QA stand-in/ })).toHaveCount(0)
})

test('Settings’ Back row fits its sidebar: a long project name ends in an ellipsis, and Esc stays inside', async ({ page }) => {
  const long = await freshProject(daemon, owner, 'agent-term-test-1', 1)
  await page.goto(`${daemon.url}/p/${long.project}`)
  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  const nav = page.getByRole('complementary', { name: 'Settings' })
  const back = nav.getByRole('button', { name: /Back to agent-term-test-1/ })
  await expect(back).toBeVisible()
  const side = (await nav.boundingBox())!
  const chip = (await back.locator('kbd').boundingBox())!
  const row = (await back.boundingBox())!
  expect(chip.x + chip.width).toBeLessThanOrEqual(row.x + row.width)
  expect(row.x + row.width).toBeLessThanOrEqual(side.x + side.width)
  // The name is cut by the ellipsis, not lost: the whole of it is the button's name and its tooltip.
  const label = back.locator('.bk')
  expect(await label.evaluate((e) => getComputedStyle(e).textOverflow)).toBe('ellipsis')
  await expect(back).toHaveAttribute('title', 'Back to agent-term-test-1')
})

test('an adapter plugin is drawn with its agent’s mark in the Plugins list and Plugin settings; another keeps its icon', async ({ page }) => {
  await page.goto(`${daemon.url}/settings/plugins`)
  const row = (name: string) => page.locator('.pl-row').filter({ hasText: name })
  // The first list of agents waits for the adapters to answer once.
  await expect(row('Test agent').locator('.pl-am')).toHaveText('Q', { timeout: 15_000 })
  await expect(row('Send page').locator('.pl-am')).toHaveCount(0)
  await expect(row('Send page').locator('.picon svg')).toBeVisible()
  const nav = page.getByRole('complementary', { name: 'Settings' })
  await expect(nav.getByRole('link', { name: /Test agent/ }).locator('.pl-am')).toHaveText('Q')
  await expect(nav.getByRole('link', { name: /Send page/ }).locator('.pl-am')).toHaveCount(0)
})

test('on the Plugins list, a long linked folder wraps in its row and never runs under the switch', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 700 })
  await page.goto(`${daemon.url}/settings/plugins`)
  const row = page.locator('.pl-row').filter({ hasText: 'Send page' })
  const path = row.locator('.src code')
  await expect(path).toContainText('sendpage')
  const p = (await path.boundingBox())!
  const sw = (await row.locator('.here').boundingBox())!
  expect(p.x + p.width).toBeLessThanOrEqual(sw.x)
})
