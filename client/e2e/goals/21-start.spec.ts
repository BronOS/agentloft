// Goal 21: from the + menu, start an agent in a project, choosing a model and an effort.
//
// The agent is the test adapter (`plugins/test.agent`) over the stand-in agent: it lists two models and three efforts,
// and the stand-in prints the model and effort it was started with, and keeps its argv.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted } from './plugin-helpers.ts'
import { AGENT, installAgentPlugins, qaAgent, seedHome, standInFile, standInSessions, untilStatus, untouched } from './agent-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let other: ProjectId
let home: { check: () => void }
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  // A second project where the test agent's plugin is not on.
  other = (await freshProject(daemon, owner, 'quay', 1)).project
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`, `${daemon.home}/quay`])
  await installAgentPlugins(daemon, [project])
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
})
test.afterEach(() => home.check())

async function newTabMenu(page: Page) {
  await page.getByRole('button', { name: 'New tab' }).click()
  const menu = page.getByRole('menu', { name: 'New tab' })
  await expect(menu.getByRole('menuitem', { name: 'Agent and model…' })).toBeVisible()
  return menu
}

async function startDialog(page: Page) {
  await (await newTabMenu(page)).getByRole('menuitem', { name: 'Agent and model…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Start an agent' })
  await expect(dialog).toBeVisible()
  return dialog
}

/** The session the stand-in started last, once there are `n`. */
async function nthSession(n: number): Promise<string> {
  await expect.poll(() => standInSessions(daemon).length, { message: `the stand-in started ${n} sessions` }).toBe(n)
  return standInSessions(daemon)[n - 1]!
}

/** The terminal the selected tab runs, as the daemon knows it. */
async function selectedAgentTab(title: string) {
  let found: TerminalId | undefined
  await expect
    .poll(async () => {
      const tabs = (await owner.call('state.sync', {})).tabs.filter((t) => t.project === project && t.agent?.agent === 'qa')
      found = tabs.at(-1)?.terminal
      return tabs.length
    }, { message: `a tab runs ${title}` })
    .toBeGreaterThan(0)
  return found!
}

test('the + menu lists the agent with its mark, and picking it starts it with its own defaults', async ({ page }) => {
  // Known to fail on this build; remove this line once it passes.
  test.fail(true, "the + menu does not list an installed adapter's agent yet")
  await page.goto(`${daemon.url}/p/${project}`)
  const before = standInSessions(daemon).length
  const menu = await newTabMenu(page)
  const row = menu.getByRole('menuitem', { name: /QA stand-in/ })
  await expect(row).toBeVisible()
  await expect(row).toContainText('Q')
  await row.click()

  const tab = page.getByRole('tab', { name: /QA stand-in/ }).last()
  await expect(tab).toBeVisible()
  await expect(tab.getByRole('img', { name: 'waiting' })).toBeVisible()
  const session = await nthSession(before + 1)
  // No model and no effort chosen: the stand-in was given neither.
  const argv = standInFile(daemon, session, 'argv.json') as string[]
  expect(argv).not.toContain('--model')
  expect(argv).not.toContain('--effort')
  await expect(page.getByRole('main').locator('.xterm-rows')).toContainText(`session ${session} model - effort -`)
})

test('Agent and model… starts the agent with the model and effort chosen, and can add it to the menu', async ({ page }) => {
  // Known to fail on this build; remove this line once it passes.
  test.fail(true, "the tab's model is the model's id, not its label")
  await page.goto(`${daemon.url}/p/${project}`)
  const before = standInSessions(daemon).length
  const dialog = await startDialog(page)
  await expect(dialog.getByRole('combobox', { name: 'Agent' })).toHaveValue('qa')
  await dialog.getByRole('combobox', { name: 'Model' }).selectOption({ label: 'QA model B' })
  await dialog.getByRole('combobox', { name: 'Effort' }).selectOption({ label: 'High' })
  await dialog.getByRole('checkbox', { name: 'Also add it to the New tab menu' }).check()
  await dialog.getByRole('button', { name: 'Start' }).click()
  await expect(dialog).toBeHidden()

  const session = await nthSession(before + 1)
  const argv = standInFile(daemon, session, 'argv.json') as string[]
  expect(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 2)).toEqual(['--model', 'qa-model-b'])
  expect(argv.slice(argv.indexOf('--effort'), argv.indexOf('--effort') + 2)).toEqual(['--effort', 'high'])
  await expect(page.getByRole('main').locator('.xterm-rows')).toContainText(`session ${session} model qa-model-b effort high`)
  const terminal = await selectedAgentTab('QA stand-in')
  const agent = await untilStatus(owner, terminal, 'waiting')

  // The menu now has the choice as an entry; it starts the same agent, model and effort again.
  const menu = await newTabMenu(page)
  const entry = menu.getByRole('menuitem', { name: /QA stand-in/ }).filter({ hasText: /QA model B/ })
  await expect(entry).toHaveCount(1)
  await entry.click()
  const again = await nthSession(before + 2)
  const argv2 = standInFile(daemon, again, 'argv.json') as string[]
  expect(argv2).toEqual(expect.arrayContaining(['--model', 'qa-model-b', '--effort', 'high']))

  // The tab knows what it runs: the model as the adapter labels it, the effort, and the adapter.
  expect({ model: agent.model, effort: agent.effort, adapter: agent.adapter, isolated: agent.isolated }).toEqual({
    model: 'QA model B',
    effort: 'high',
    adapter: AGENT,
    isolated: false,
  })
})

test('an agent whose program is missing cannot be started, and the dialog says so', async ({ page }) => {
  await qaAgent(owner, project, ['set', 'detect', JSON.stringify({ installed: false, models: [], efforts: [] })])
  await owner.call('agents.check', { agent: 'qa' })
  try {
    await page.goto(`${daemon.url}/p/${project}`)
    const dialog = await startDialog(page)
    await expect(dialog.getByText('QA stand-in is not installed on this computer')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Start' })).toBeDisabled()
    await dialog.getByRole('button', { name: 'Cancel' }).click()
  } finally {
    await qaAgent(owner, project, ['set', 'detect'])
    await owner.call('agents.check', { agent: 'qa' })
  }
})

test('in a project where its plugin is off, the dialog says so and offers to turn it on', async ({ page }) => {
  await page.goto(`${daemon.url}/p/${other}`)
  const dialog = await startDialog(page)
  await dialog.getByRole('combobox', { name: 'Agent' }).selectOption('qa')
  await expect(dialog.getByText('The QA stand-in plugin is off in quay')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Start' })).toBeDisabled()
  await dialog.getByRole('button', { name: 'Turn QA stand-in on here' }).click()
  await expect(dialog.getByText('The QA stand-in plugin is off in quay')).toBeHidden()
  await dialog.getByRole('button', { name: 'Start' }).click()
  await expect(page.getByRole('tab', { name: /QA stand-in/ }).getByRole('img', { name: 'waiting' })).toBeVisible()
})
