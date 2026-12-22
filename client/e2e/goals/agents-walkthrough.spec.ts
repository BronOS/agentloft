// Step 3.4's "Done looks like", walked through once as a person does it, with the bundled Claude Code and Codex
// adapters over the stand-in (never the real CLIs). One serial walk through the window, each step with a control that
// shows the check can fail, and a screenshot under ACCEPTANCE_SHOTS (when set) of what the person sees.

import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { joinAsGuest } from '../pages.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted, viewFrame } from './plugin-helpers.ts'
import {
  BUNDLED_ROOTS,
  approveBundled,
  installAgentPlugins,
  qaSend,
  seedHome,
  standInFile,
  standInLog,
  standInSessions,
  turn,
  typeLine,
  untilStatus,
  untouched,
} from './agent-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let shell: TerminalId
let home: { check: () => void }
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  await owner.call('settings.set', { key: 'closeOnExit', value: 'never' })
  const fresh = await freshProject(daemon, owner, 'harbor', 1)
  project = fresh.project
  shell = fresh.tabs[0]!
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`])
  await installAgentPlugins(daemon, [project])
  await approveBundled(daemon, [project])
})
test.afterAll(() => daemon?.stop())
test.afterEach(() => home.check())
test.describe.configure({ mode: 'serial' })

async function shot(page: Page, name: string) {
  const dir = process.env.ACCEPTANCE_SHOTS
  if (!dir) return
  // Past the menus' and dialogs' fade-in.
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(dir, `done-${name}.png`) })
}

/** The newest agent tab running `agent`, once there is one. */
async function newestTab(agent: string): Promise<TerminalId> {
  let found: TerminalId | undefined
  await expect
    .poll(async () => {
      found = (await owner.call('state.sync', {})).tabs.filter((t) => t.project === project && t.agent?.agent === agent).at(-1)?.terminal
      return found !== undefined
    })
    .toBe(true)
  return found!
}

const tabNamed = (page: Page, title: string) => page.getByRole('tab', { name: new RegExp(`${title}$`) }).last()
const statusOf = (page: Page, title: string, words: string | RegExp) =>
  tabNamed(page, title).getByRole('img', typeof words === 'string' ? { name: words, exact: true } : { name: words })
const rows = (page: Page) => page.getByRole('main').locator('.xterm-rows')

async function say(page: Page, line: string) {
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.type(line)
  await page.keyboard.press('Enter')
}

let claude: TerminalId
let claudeSession: string

test('1. from the + menu, Claude Code starts; Agent and model… starts Codex with a model and effort', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  await page.getByRole('button', { name: 'New tab' }).click()
  const menu = page.getByRole('menu', { name: 'New tab' })
  await expect(menu.getByRole('menuitem', { name: /^Claude Code/ })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /^Codex/ })).toBeVisible()
  await shot(page, '1-plus-menu')
  const before = standInSessions(daemon).length
  await menu.getByRole('menuitem', { name: /^Claude Code/ }).click()
  await expect(statusOf(page, 'Claude Code', 'waiting')).toBeVisible({ timeout: 20_000 })
  claude = await newestTab('claude')
  await expect.poll(() => standInSessions(daemon).length).toBe(before + 1)
  claudeSession = standInSessions(daemon).at(-1)!
  await expect(rows(page)).toContainText(`stand-in claude session ${claudeSession}`)

  await page.getByRole('button', { name: 'New tab' }).click()
  await page.getByRole('menu', { name: 'New tab' }).getByRole('menuitem', { name: 'Agent and model…' }).click()
  const dialog = page.getByRole('dialog', { name: 'Start an agent' })
  await dialog.getByRole('combobox', { name: 'Agent' }).selectOption('codex')
  await dialog.getByRole('combobox', { name: 'Model' }).selectOption({ label: 'QA model B' })
  await dialog.getByRole('combobox', { name: 'Effort' }).selectOption({ label: 'High' })
  await shot(page, '1-agent-and-model')
  await dialog.getByRole('button', { name: 'Start' }).click()
  await expect.poll(() => standInSessions(daemon).length).toBe(before + 2)
  const codexArgv = standInFile(daemon, standInSessions(daemon).at(-1)!, 'argv.json') as string[]
  // Control: the menu's own entry passed no model; this start passed the chosen one.
  expect(standInFile(daemon, claudeSession, 'argv.json')).not.toContain('--model')
  expect(codexArgv).toEqual(expect.arrayContaining(['--model', 'qa-model-b', '--config', 'model_reasoning_effort=high']))
  await expect(rows(page)).toContainText('model qa-model-b effort high')
  await shot(page, '1-codex-started')
  // Codex makes its session with the first prompt, not at launch: a first turn gives it one to resume after a restart.
  await expect(statusOf(page, 'Codex', 'waiting')).toBeVisible({ timeout: 20_000 })
  const codexSession = standInSessions(daemon).at(-1)!
  await say(page, 'hello')
  await expect.poll(() => standInLog(daemon, codexSession, 'hooks.log').some((e) => e.event === 'SessionStart')).toBe(true)
  await expect(statusOf(page, 'Codex', 'waiting')).toBeVisible({ timeout: 10_000 })
})

test('2. the tab shows the agent’s status from its own hooks: working, needs you, waiting again', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${claude}`)
  await expect(statusOf(page, 'Claude Code', 'waiting')).toBeVisible()
  await say(page, 'sleep 2500')
  await expect(statusOf(page, 'Claude Code', 'working')).toBeVisible()
  await shot(page, '2-working')
  await expect(statusOf(page, 'Claude Code', 'waiting')).toBeVisible({ timeout: 10_000 })
  await say(page, 'ask')
  await expect(statusOf(page, 'Claude Code', 'needs you')).toBeVisible()
  await shot(page, '2-needs-you')
  await page.keyboard.press('y')
  await expect(statusOf(page, 'Claude Code', 'waiting')).toBeVisible()
  // Control: every status came from Claude's own hook events, through aloft hook, each answered 0.
  const events = standInLog(daemon, claudeSession, 'hooks.log')
  expect(events.map((e) => e.event)).toEqual(expect.arrayContaining(['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop']))
  expect(events.every((e) => e.code === 0)).toBe(true)
})

test('3. after the daemon restarts, the Claude tab picks up its session', async ({ context, page }) => {
  await daemon.restart()
  owner = await daemon.trusted()
  await untilStatus(owner, claude, 'waiting', 30_000)
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${claude}`)
  await expect(rows(page)).toContainText(new RegExp(`resumed ${claudeSession} after \\d+ turns`))
  await shot(page, '3-resumed')
  const argv = standInFile(daemon, claudeSession, 'argv.json') as string[]
  // Control: the run after the restart resumed this session; it did not start a new one.
  expect(argv.slice(argv.indexOf('--resume'), argv.indexOf('--resume') + 2)).toEqual(['--resume', claudeSession])
})

test('4. Send to agent: delivered while it waits, queued while it works, refused with a command sign', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const pastes = () =>
    standInLog(daemon, claudeSession, 'paste.log')
      .filter((l) => 'paste' in l)
      .map((l) => l.paste)
  const before = pastes().length
  // The sender's panel (a plugin page) asks; core's popover shows the text and the agents.
  await page.goto(`${daemon.url}/p/${project}/t/${shell}`)
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: 'Command' }).fill('sender panel')
  await palette.getByRole('option', { name: /Test sender › Open the sender panel/ }).click()
  const box = page.locator('[data-placement]').filter({ has: page.locator('iframe[title*="Sender panel"]') }).first()
  await expect(box).toBeVisible()
  const panel = viewFrame(page, Number(await box.getAttribute('data-placement'))).page
  const sendVia = async (text: string) => {
    // A person clicks the field first: a page field focused with no click is the page taking the keys.
    await panel.getByRole('textbox', { name: 'Text' }).click()
    await panel.getByRole('textbox', { name: 'Text' }).fill(text)
    await panel.getByRole('button', { name: 'Send to agent' }).click()
    const pop = page.getByRole('dialog', { name: 'Send to an agent' })
    await expect(pop).toBeVisible()
    // The open tab, not the picker's New Claude Code tab row.
    await pop.getByRole('radio', { name: /^(?!New ).*Claude Code/ }).check()
    return pop
  }

  let pop = await sendVia('a text while it waits')
  await shot(page, '4-popover')
  await pop.getByRole('button', { name: /^Send to Claude Code/ }).click({ timeout: 5_000 })
  await expect(pop).toContainText(/Delivered to Claude Code/)
  await expect.poll(pastes).toHaveLength(before + 1)
  await pop.getByRole('button', { name: 'Close' }).click()
  await expect(pop).toBeHidden()

  // Busy: the text waits, the tab says so, and it goes in when Claude waits again.
  await typeLine(owner, claude, 'sleep 4000')
  await untilStatus(owner, claude, 'busy')
  pop = await sendVia('a text while it works')
  await pop.getByRole('button', { name: /^Send to Claude Code/ }).click({ timeout: 5_000 })
  await expect(pop).toContainText(/[Ww]ait/)
  await shot(page, '4-waiting')
  await expect.poll(pastes, { timeout: 15_000 }).toContain('a text while it works')
  await expect(pop).toContainText(/Delivered to Claude Code/)
  await pop.getByRole('button', { name: 'Close' }).click()
  await expect(pop).toBeHidden()

  // Control: a text with a command sign never reaches it.
  pop = await sendVia('/compact')
  await pop.getByRole('button', { name: /^Send to Claude Code/ }).click({ timeout: 5_000 })
  await expect(pop).toContainText('Refused: the text starts with “/”')
  await shot(page, '4-refused')
  expect(pastes()).not.toContain('/compact')
  const heard = ((await qaSend(owner, project, ['outcomes'])).outcomes as { via: string; outcome: { outcome: string } }[])
    .filter((o) => o.via === 'views.onSendOutcome')
    .map((o) => o.outcome.outcome)
  expect(heard.slice(-3)).toEqual(['delivered', 'delivered', 'refused'])
})

test('5. a plugin’s skill is in the Claude and Codex sessions, and nothing is written to ~/.claude or ~/.codex', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  for (const agent of ['claude', 'codex']) {
    const t = await newestTab(agent)
    await page.goto(`${daemon.url}/p/${project}/t/${t}`)
    await expect(rows(page)).toContainText('skill test.sender.qa-probe')
    await shot(page, `5-skill-${agent}`)
  }
  // Control: afterEach compares the person's dot folders with what they were before any agent ran.
})

test('6. a button on the agent’s terminal shows its latest reply', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/settings/plugins`)
  await page.getByRole('button', { name: 'Review and approve Latest reply…' }).click()
  const approve = page.getByRole('dialog', { name: 'Install Latest reply?' })
  await approve.getByRole('button', { name: 'Install and turn on' }).click()
  await expect(approve).toBeHidden()
  await turn(owner, daemon, claude, claudeSession, 'reply the newest answer, with **bold** words')
  await page.goto(`${daemon.url}/p/${project}/t/${claude}`)
  await page.getByRole('main').locator('.xterm').hover()
  await page.getByRole('main').getByRole('button', { name: 'Latest reply' }).click()
  const overlay = page.getByRole('dialog').filter({ has: page.locator('iframe[title*="Latest reply"]') })
  const frame = overlay.locator('iframe').first().contentFrame()
  await expect(frame.locator('body')).toContainText('the newest answer, with bold words')
  await shot(page, '6-latest-reply')
  // Control: a shell is no agent, so it has no such button.
  await page.goto(`${daemon.url}/p/${project}/t/${shell}`)
  await page.getByRole('main').locator('.xterm').hover()
  await expect(page.getByRole('main').getByRole('button', { name: 'Latest reply' })).toHaveCount(0)
})

test('7. a guest sees the agents work, and has no way to start one', async ({ browser }) => {
  const guest = await browser.newContext()
  const page = await joinAsGuest(guest, await daemon.invite({ project, name: 'Dana' }))
  await expect(statusOf(page, 'Claude Code', 'waiting')).toBeVisible()
  await expect(page.getByRole('button', { name: 'New tab' })).toHaveCount(0)
  await shot(page, '7-guest')
  await guest.close()
  // Control: the owner's window has the New tab menu the guest's lacks.
  const own = await browser.newContext()
  const ownerPage = await own.newPage()
  await signInTrusted(own, ownerPage, daemon)
  await ownerPage.goto(`${daemon.url}/p/${project}`)
  await expect(ownerPage.getByRole('button', { name: 'New tab' })).toBeVisible()
  await own.close()
})
