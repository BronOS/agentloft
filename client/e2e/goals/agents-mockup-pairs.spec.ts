// Screenshot pairs for a by-eye check of Step 3.4's screens: each approved mock-up in docs/ux/ next to the built screen
// in the same state, at one viewport (1280×720), the bundled adapters over the stand-in. Runs only when MOCKUP_PAIRS
// names a folder: `<name>-mock.png` and `<name>-built.png`, and `-crop` ones of the component compared when it can be
// found in both. It asserts nothing about looks; a state it cannot set up fails.

import { readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Client } from '@agentloft/sdk/client.ts'
import type { PluginId, ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Locator, Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted, viewFrame } from './plugin-helpers.ts'
import {
  BUNDLED_ROOTS,
  approveBundled,
  installAgentPlugins,
  openAgent,
  openQa,
  qaAgent,
  qaSend,
  seedHome,
  selectText,
  setAdapter,
  standInSessions,
  turn,
  typeLine,
  untilStatus,
} from './agent-helpers.ts'

const OUT = process.env.MOCKUP_PAIRS
const UX = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'ux', 'screens')
test.skip(!OUT, 'MOCKUP_PAIRS names no folder')
test.describe.configure({ mode: 'serial' })
test.use({ viewport: { width: 1280, height: 720 } })

let d: Daemon
let owner: Client
let project: ProjectId
let quay: ProjectId
let shell: TerminalId
const tabs: Record<string, TerminalId> = {}
test.beforeAll(async () => {
  if (!OUT) return
  d = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS, noStatusMs: 2_000 })
  owner = await d.trusted()
  await ctrlKeysEverywhere(owner)
  await owner.call('settings.set', { key: 'closeOnExit', value: 'never' })
  const fresh = await freshProject(d, owner, 'harbor-api', 1)
  project = fresh.project
  shell = fresh.tabs[0]!
  quay = (await freshProject(d, owner, 'quay', 1)).project
  seedHome(d.home, `${d.home}/harbor-api`)
  await installAgentPlugins(d, [project, quay])
  await approveBundled(d, [project, quay])
  for (const [title, agent, model] of [
    ['webhook retries', 'claude', undefined],
    ['rate limiter', 'codex', 'qa-model-b'],
    ['scratch', 'claude', undefined],
  ] as const) {
    tabs[title] = await openAgent(owner, project, agent, title, model ? { model } : {})
    await untilStatus(owner, tabs[title]!, 'waiting', 20_000)
  }
})
test.afterAll(() => d?.stop())

// ── Pairs ──

async function settle(page: Page) {
  await page.waitForTimeout(600)
}

/** The mock-up at `url` (under docs/ux/screens), and its `crop` when found. */
async function mock(page: Page, name: string, url: string, crop?: (p: Page) => Locator) {
  await page.goto(`file://${join(UX, url.split('#')[0]!)}${url.includes('#') ? `#${url.split('#')[1]}` : ''}`)
  await settle(page)
  await page.screenshot({ path: join(OUT!, `${name}-mock.png`) })
  if (crop) await cropOf(page, crop, `${name}-mock-crop.png`)
}

async function built(page: Page, name: string, crop?: (p: Page) => Locator) {
  await settle(page)
  await page.screenshot({ path: join(OUT!, `${name}-built.png`) })
  if (crop) await cropOf(page, crop, `${name}-built-crop.png`)
}

async function cropOf(page: Page, crop: (p: Page) => Locator, file: string) {
  const l = crop(page)
  if ((await l.count()) > 0 && (await l.first().isVisible())) await l.first().screenshot({ path: join(OUT!, file) })
}

const dialog = (name: string | RegExp) => (p: Page) => p.getByRole('dialog', { name })
const plusMenu = (p: Page) => p.getByRole('menu', { name: 'New tab' })
// A view's overlay with core's send button: the mock-up's and the built one alike.
const replyOverlay = (p: Page) => p.getByRole('dialog').filter({ has: p.getByRole('button', { name: 'Choose where to send' }) })

async function openPlus(page: Page) {
  await page.goto(`${d.url}/p/${project}`)
  await page.getByRole('button', { name: 'New tab' }).click()
  await expect(plusMenu(page).getByRole('menuitem', { name: 'Agent and model…' })).toBeVisible()
}

async function tabOf(page: Page, title: string) {
  await page.goto(`${d.url}/p/${project}/t/${tabs[title]}`)
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()
}

/** Opens test.sender's panel in `where`; answers its page. */
async function senderPanel(page: Page, where: ProjectId, shellTab: TerminalId) {
  await page.goto(`${d.url}/p/${where}/t/${shellTab}`)
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await palette.getByRole('combobox', { name: 'Command' }).fill('sender panel')
  await palette.getByRole('option', { name: /Test sender › Open the sender panel/ }).click()
  const box = page.locator('[data-placement]').filter({ has: page.locator('iframe[title*="Sender panel"]') }).first()
  await expect(box).toBeVisible()
  return viewFrame(page, Number(await box.getAttribute('data-placement'))).page
}

/** The person's Codex sign-in answered as signed out, and Claude gone from the PATH; answers the undo. */
function codexSignedOutClaudeMissing(): () => void {
  const shims = d.path.split(':')[0]!
  const claude = join(shims, 'claude')
  const codex = join(shims, 'codex')
  const [claudeText, codexText] = [readFileSync(claude, 'utf8'), readFileSync(codex, 'utf8')]
  // The system folders after the shims hold no claude: removing the shim leaves none at all.
  for (const dir of d.path.split(':').slice(1)) expect(existsSync(join(dir, 'claude')), `${dir} has no claude`).toBe(false)
  rmSync(claude)
  const lines = codexText.split('\n')
  const exec = lines.findIndex((l) => l.startsWith('exec '))
  lines.splice(exec, 0, 'if [ "$1 $2" = "login status" ]; then echo "Not logged in"; exit 1; fi')
  writeFileSync(codex, lines.join('\n'))
  return () => {
    writeFileSync(claude, claudeText, { mode: 0o755 })
    writeFileSync(codex, codexText)
  }
}

async function checkAgain() {
  await owner.call('agents.check', {})
  await new Promise((r) => setTimeout(r, 1_500))
}

test('the + menu’s agents, a third agent, and Agent and model…', async ({ context, page }) => {
  await signInTrusted(context, page, d)
  await mock(page, 'plus-agents', 'main.html?open=plus&a34=1', plusMenu)
  await openPlus(page)
  await built(page, 'plus-agents', plusMenu)
  await mock(page, 'plus-third-agent', 'main.html?open=plus&kite=new', plusMenu)
  await openPlus(page)
  await built(page, 'plus-third-agent', plusMenu)

  await mock(page, 'start-dialog', 'main.html?open=start&kite=new', dialog(/Start an agent/))
  await openPlus(page)
  await plusMenu(page).getByRole('menuitem', { name: 'Agent and model…' }).click()
  await expect(page.getByRole('dialog', { name: 'Start an agent' })).toBeVisible()
  await built(page, 'start-dialog', dialog('Start an agent'))
})

test('not installed, not signed in, and off here, in the + menu and Settings › Agents', async ({ context, page }) => {
  await signInTrusted(context, page, d)
  const undo = codexSignedOutClaudeMissing()
  try {
    await checkAgain()
    await mock(page, 'plus-missing-signin', 'main.html?open=plus&claude=missing&codex=signin', plusMenu)
    await openPlus(page)
    await built(page, 'plus-missing-signin', plusMenu)
    await mock(page, 'settings-agents-states', 'settings.html?claude=missing&codex=signin&kite=new#agents/claude')
    await page.goto(`${d.url}/settings/agents`)
    await built(page, 'settings-agents-states')
    await mock(page, 'entry-dialog-missing', 'settings.html?open=agent&agent=codex&codex=missing#newtab', dialog(/agent|entry/i))
    await page.goto(`${d.url}/settings/new-tab`)
    await page.getByRole('main').getByRole('button', { name: /Edit/ }).nth(1).click()
    await built(page, 'entry-dialog-missing', (pg) => pg.getByRole('dialog'))
  } finally {
    undo()
    await checkAgain()
  }

  await owner.call('plugin.enable', { plugin: 'agentloft.codex' as PluginId, project, on: false })
  try {
    await mock(page, 'plus-off', 'main.html?open=plus&codex=off', plusMenu)
    await openPlus(page)
    await built(page, 'plus-off', plusMenu)
    await mock(page, 'note-off', 'main.html?note=off')
    await tabOf(page, 'rate limiter')
    await built(page, 'note-off')
    await mock(page, 'settings-agents-off', 'settings.html?codex=off#agents/codex')
    await page.goto(`${d.url}/settings/agents`)
    await built(page, 'settings-agents-off')
  } finally {
    await owner.call('plugin.enable', { plugin: 'agentloft.codex' as PluginId, project, on: true })
  }
})

test('Settings › Agents all ready, and the New tab menu page', async ({ context, page }) => {
  await signInTrusted(context, page, d)
  await mock(page, 'settings-agents-ready', 'settings.html?a34=1#agents')
  await page.goto(`${d.url}/settings/agents`)
  await built(page, 'settings-agents-ready')
  await mock(page, 'entry-dialog', 'settings.html?open=agent#newtab', dialog(/agent|entry/i))
  await mock(page, 'entry-dialog-third', 'settings.html?open=agent&agent=kite&kite=new#newtab', dialog(/agent|entry/i))
  await page.goto(`${d.url}/settings/new-tab`)
  await built(page, 'settings-newtab-page')
  // The Claude Code entry's dialog, then the same dialog with the third agent picked.
  await page.getByRole('main').getByRole('button', { name: /Edit/ }).nth(1).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await built(page, 'entry-dialog', (pg) => pg.getByRole('dialog'))
  await page.getByRole('dialog').getByRole('combobox', { name: 'Agent' }).selectOption({ label: 'QA stand-in' })
  await built(page, 'entry-dialog-third', (pg) => pg.getByRole('dialog'))
  await page.keyboard.press('Escape')

  // Turning Codex off here while its agent runs in this project.
  await mock(page, 'agent-off-dialog', 'settings.html?open=agentoff&agent=codex#agents', (pg) => pg.getByRole('dialog'))
  await page.goto(`${d.url}/p/${project}`)
  await page.goto(`${d.url}/settings/agents`)
  await page.getByRole('main').getByRole('switch').nth(1).or(page.getByRole('main').getByRole('checkbox').nth(1)).first().click()
  await built(page, 'agent-off-dialog', (pg) => pg.getByRole('dialog'))
  if (await page.getByRole('dialog').isVisible()) await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
})

test('the Send to agent popover: pick, waits, delivered, dropped, refused, no agent', async ({ context, page }) => {
  await signInTrusted(context, page, d)
  const pop = dialog('Send to an agent')
  let panel = await senderPanel(page, project, shell)
  const ask = async (text: string, to: string) => {
    await panel.getByRole('textbox', { name: 'Text' }).fill(text)
    await panel.getByRole('button', { name: 'Send to agent' }).click()
    await expect(pop(page)).toBeVisible()
    await pop(page).getByRole('radio', { name: new RegExp(to) }).check()
  }
  await typeLine(owner, tabs['webhook retries']!, 'sleep 60000')
  await untilStatus(owner, tabs['webhook retries']!, 'busy')

  await ask('Deploy window moved to Thursday', 'webhook retries')
  await mock(page, 'send-pick', 'main.html?send=pick', pop)
  panel = await senderPanel(page, project, shell)
  await ask('Deploy window moved to Thursday', 'webhook retries')
  await built(page, 'send-pick', pop)

  await pop(page).getByRole('button', { name: /^Send to webhook retries/ }).click({ timeout: 5_000 })
  await expect(pop(page)).toContainText(/[Ww]ait/)
  await built(page, 'send-wait', pop)
  await pop(page).getByRole('button', { name: /Don.t send/ }).click()
  await expect(pop(page)).toContainText(/[Dd]ropped|[Nn]ot sent/)
  await built(page, 'send-dropped', pop)
  await mock(page, 'send-wait', 'main.html?send=wait', pop)
  await mock(page, 'send-dropped', 'main.html?send=dropped', pop)

  panel = await senderPanel(page, project, shell)
  await ask('Deploy window moved to Thursday', 'rate limiter')
  await pop(page).getByRole('button', { name: /^Send to rate limiter/ }).click({ timeout: 5_000 })
  await expect(pop(page)).toContainText(/Delivered/)
  await built(page, 'send-delivered', pop)
  await mock(page, 'send-delivered', 'main.html?send=delivered', pop)

  panel = await senderPanel(page, project, shell)
  await ask('/compact', 'rate limiter')
  await pop(page).getByRole('button', { name: /^Send to rate limiter/ }).click({ timeout: 5_000 })
  await expect(pop(page)).toContainText(/Refused/)
  await built(page, 'send-refused', pop)
  await mock(page, 'send-refused', 'main.html?send=refused', pop)

  const quayShell = (await owner.call('state.sync', {})).tabs.find((t) => t.project === quay)!.terminal
  panel = await senderPanel(page, quay, quayShell)
  await panel.getByRole('button', { name: 'Send to agent' }).click()
  await expect(pop(page)).toBeVisible()
  await built(page, 'send-none', pop)
  await mock(page, 'send-none', 'main.html?send=none', pop)
  await owner.call('terminal.input', { terminal: tabs['webhook retries']!, data: '\x1b' })
  await untilStatus(owner, tabs['webhook retries']!, 'waiting')
})

test('tab notices: queued, plugin stopped, no status yet, resuming, did not resume', async ({ browser, context, page }) => {
  await signInTrusted(context, page, d)
  // Queued: two texts wait for a working agent.
  await typeLine(owner, tabs['webhook retries']!, 'sleep 60000')
  await untilStatus(owner, tabs['webhook retries']!, 'busy')
  for (const text of ['Deploy window moved to Thursday', 'Please rebase on main']) await qaAgent(owner, project, ['send', String(tabs['webhook retries']), text])
  await mock(page, 'note-queued', 'main.html?note=queued')
  await tabOf(page, 'webhook retries')
  await expect(page.getByRole('main')).toContainText(/2 texts wait/)
  await built(page, 'note-queued')
  await owner.call('terminal.input', { terminal: tabs['webhook retries']!, data: '\x1b' })

  // No status yet: an agent that never reports.
  await setAdapter(owner, project, 'standIn', { state: d.standInState, flags: ['--never-hooks'] })
  try {
    tabs['silent'] = await openAgent(owner, project, 'qa', 'silent')
    await new Promise((r) => setTimeout(r, 3_000))
    await mock(page, 'note-nostatus', 'main.html?note=nostatus')
    await tabOf(page, 'silent')
    await built(page, 'note-nostatus')
  } finally {
    await setAdapter(owner, project, 'standIn', { state: d.standInState, flags: [] })
  }

  // Plugin stopped: the Codex adapter's backend killed.
  // The supervisor restarts a crashed backend; past a few crashes in a while it leaves it stopped.
  const pids = async () =>
    (((await owner.call('plugin.status', { plugin: 'agentloft.codex' as PluginId })) as { hosts?: { pid?: number }[] }).hosts ?? [])
      .map((h) => h.pid)
      .filter((pid): pid is number => !!pid)
  for (let crash = 0; crash < 6; crash++) {
    const now = await pids()
    if (now.length === 0) break
    for (const pid of now) process.kill(pid, 'SIGKILL')
    await expect
      .poll(async () => {
        const after = await pids()
        return after.length === 0 || after.some((pid) => !now.includes(pid))
      }, { timeout: 15_000 })
      .toBe(true)
    await new Promise((r) => setTimeout(r, 1_500))
  }
  await mock(page, 'note-unknown', 'main.html?note=unknown')
  await tabOf(page, 'rate limiter')
  await expect(page.getByRole('main')).toContainText(/stopped|unknown/i, { timeout: 15_000 })
  await built(page, 'note-unknown')

  // Did not resume: the test adapter cannot resume, after an exit.
  const t = await openAgent(owner, project, 'qa', 'resumer')
  await untilStatus(owner, t, 'waiting')
  await typeLine(owner, t, 'exit 4')
  await untilStatus(owner, t, 'exited')
  await setAdapter(owner, project, 'resume', 'fail')
  try {
    await page.goto(`${d.url}/p/${project}/t/${t}`)
    await page.getByRole('main').getByRole('button', { name: 'Run again' }).click()
    await expect(page.getByRole('main')).toContainText(/did not (start|resume)/)
    await mock(page, 'note-resumefail', 'main.html?note=resumefail')
    await page.goto(`${d.url}/p/${project}/t/${t}`)
    await built(page, 'note-resumefail')
  } finally {
    await setAdapter(owner, project, 'resume')
  }

  // Resuming: right after a restart.
  await mock(page, 'note-resuming', 'main.html?note=resuming')
  await page.goto(`${d.url}/p/${project}/t/${tabs['scratch']}`)
  await d.restart()
  owner = await d.trusted()
  // The daemon wrote a fresh local token at its start: a new window signs in with it.
  const after = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const fresh = await after.newPage()
  await signInTrusted(after, fresh, d)
  await fresh.goto(`${d.url}/p/${project}/t/${tabs['scratch']}`)
  await fresh.screenshot({ path: join(OUT!, 'note-resuming-built.png') })
  await after.close()
})

test('the latest reply, and a newer one waiting', async ({ context, page }) => {
  await signInTrusted(context, page, d)
  await page.goto(`${d.url}/settings/plugins`)
  await page.getByRole('button', { name: 'Review and approve Latest reply…' }).click()
  await page.getByRole('dialog', { name: 'Install Latest reply?' }).getByRole('button', { name: 'Install and turn on' }).click()
  const t = tabs['webhook retries']!
  await untilStatus(owner, t, 'waiting', 30_000)
  await typeLine(owner, t, 'reply Retries now back off with jitter, capped at 5; then the delivery is **dead**.')
  await untilStatus(owner, t, 'waiting')
  await page.goto(`${d.url}/p/${project}/t/${t}`)
  await page.getByRole('main').locator('.xterm').hover()
  await page.getByRole('main').getByRole('button', { name: 'Latest reply' }).click()
  const overlay = dialog(/Latest reply/)
  await expect(overlay(page)).toBeVisible()
  await built(page, 'reply', overlay)
  await mock(page, 'reply', 'main.html?open=reply', overlay)
  // The overlay is the project's: it is still open after the mock-up's page.
  await page.goto(`${d.url}/p/${project}/t/${t}`)
  await settle(page)
  if (!(await overlay(page).isVisible())) {
    await page.getByRole('main').locator('.xterm').hover()
    await page.getByRole('main').getByRole('button', { name: 'Latest reply' }).click()
  }
  await expect(overlay(page)).toBeVisible()
  await typeLine(owner, t, 'reply A newer answer.')
  await untilStatus(owner, t, 'waiting')
  await built(page, 'reply-newer', overlay)
  await mock(page, 'reply-newer', 'main.html?open=reply&newer=1', overlay)
})

test('a bundled agent before its first start: the + menu, the approval, Settings › Agents', async ({ context, page }) => {
  const fresh = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  try {
    const o = await fresh.trusted()
    const p = (await freshProject(fresh, o, 'harbor-api', 1)).project
    await signInTrusted(context, page, fresh)
    await page.goto(`${fresh.url}/p/${p}`)
    await page.getByRole('button', { name: 'New tab' }).click()
    await built(page, 'plus-not-approved', plusMenu)
    await mock(page, 'plus-not-approved', 'main.html?open=plus&codex=approve', plusMenu)
    await mock(page, 'approve-first-start', 'main.html?open=approve&codex=approve', (pg) => pg.getByRole('dialog'))
    // What the person gets from the Codex row before its first approval, whatever it is.
    await page.goto(`${fresh.url}/p/${p}`)
    await page.getByRole('button', { name: 'New tab' }).click()
    await plusMenu(page).getByRole('menuitem', { name: /^Codex/ }).click()
    await built(page, 'approve-first-start', (pg) => pg.getByRole('dialog'))
    await page.goto(`${fresh.url}/settings/agents`)
    await built(page, 'settings-agents-not-approved')
    await mock(page, 'settings-agents-not-approved', 'settings.html?codex=approve#agents/codex')
  } finally {
    await fresh.stop()
  }
})

// Annotate (`annotate.html`): the reply with two notes, the selection menu, the note box, the drawer, the picker, the
// sent state; and a plugin's own default (the made-up mail), with its default tab gone. The stand-in's reply carries the
// mock-up's passages, so the same two notes go on it.
test('Annotate and Send to: the reply with notes, the menu, the note box, the drawer, the picker, sent, a mail', async ({ context, page }) => {
  const fresh = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  try {
    const o = await fresh.trusted()
    await ctrlKeysEverywhere(o)
    const made = await freshProject(fresh, o, 'harbor-api', 1)
    const p = made.project
    await installAgentPlugins(fresh, [p])
    await approveBundled(fresh, [p])
    const script = join(fresh.home, 'qa-script.json')
    writeFileSync(
      script,
      JSON.stringify({
        turns: [
          {
            reply: [
              'I reworked the retry path for outgoing webhooks. Summary of what changed:',
              '## Retries',
              'A failed delivery is retried with exponential backoff from 2 s up to 10 minutes, with full jitter so a burst of failures does not retry in lockstep. A 4xx other than 408 and 429 is not retried.',
              '## Dead letters',
              'After 8 attempts the job moves to `webhook_dead_letters`. The dead-letter table keeps failed jobs for 7 days, then a nightly sweep deletes them.',
              '```\nretry_delay(attempt) = min(2s * 2^attempt, 10m) * random(0, 1)\n```',
              '## Tests',
              'I added tests for the backoff cap and the 4xx rule. All 214 tests pass. I did not touch the delivery worker’s concurrency.',
            ].join('\n\n'),
          },
        ],
      }),
    )
    await setAdapter(o, p, 'standIn', { state: fresh.standInState, flags: ['--script', script] })
    const { stage } = await o.call('plugin.stage', { source: { kind: 'bundled', id: 'agentloft.reply' as PluginId } })
    await o.call('plugin.approve', { stage, enableIn: p })
    const reviewTab = await openQa(o, p, 'review')
    await untilStatus(o, reviewTab, 'waiting')
    const before = standInSessions(fresh)
    const t = await openQa(o, p, 'webhooks')
    await untilStatus(o, t, 'waiting')
    await turn(o, fresh, t, standInSessions(fresh).find((s) => !before.includes(s))!, 'rework the retries')
    await signInTrusted(context, page, fresh)

    const frameWith = async () => {
      await expect.poll(() => page.frames().some((f) => f.url().includes('agentloft.reply'))).toBe(true)
      return page.frames().find((f) => f.url().includes('agentloft.reply'))!
    }
    const mockFrame = () => page.mainFrame()
    const noteOn = async (frame: import('@playwright/test').Frame, quote: string, text: string) => {
      await selectText(page, frame, quote)
      await frame.getByRole('group', { name: 'Selected passage' }).getByRole('button', { name: 'Note', exact: true }).click()
      await frame.getByRole('textbox', { name: 'Your note' }).fill(text)
      await frame.getByRole('textbox', { name: 'Your note' }).press('Enter')
    }
    const openIt = async () => {
      await page.goto(`${fresh.url}/p/${p}/t/${t}`)
      await page.getByRole('main').locator('.xterm').hover()
      await page.getByRole('main').getByRole('button', { name: 'Latest reply' }).click()
      return frameWith()
    }

    // The reply with the mock-up's two notes.
    let frame = await openIt()
    await noteOn(frame, 'exponential backoff from 2 s up to 10 minutes', 'Cap it at 5 minutes: ops asked for that.')
    await noteOn(frame, 'The dead-letter table keeps failed jobs for 7 days', 'Is that enough over a long weekend? Make it 14.')
    await built(page, 'annotate-reply', replyOverlay)
    await mock(page, 'annotate-reply', 'annotate.html', replyOverlay)

    // The selection menu, then the note box.
    await mock(page, 'annotate-selmenu', 'annotate.html')
    await selectText(page, mockFrame(), 'not retry in lockstep')
    await settle(page)
    await page.screenshot({ path: join(OUT!, 'annotate-selmenu-mock.png') })
    await page.getByRole('button', { name: 'Note', exact: true }).click()
    await settle(page)
    await page.screenshot({ path: join(OUT!, 'annotate-notebox-mock.png') })
    frame = await openIt()
    await selectText(page, frame, 'not retry in lockstep')
    await built(page, 'annotate-selmenu')
    await frame.getByRole('group', { name: 'Selected passage' }).getByRole('button', { name: 'Note', exact: true }).click()
    await built(page, 'annotate-notebox')
    await page.keyboard.press('Escape')

    // The drawer.
    await frame.getByRole('banner').getByRole('button', { name: /^Notes/ }).click()
    await built(page, 'annotate-drawer', replyOverlay)
    await mock(page, 'annotate-drawer', 'annotate.html?drawer=1', replyOverlay)

    // The picker.
    frame = await openIt()
    await replyOverlay(page).getByRole('button', { name: 'Choose where to send' }).click()
    await built(page, 'annotate-pick', dialog('Send to an agent'))
    await page.getByRole('dialog', { name: 'Send to an agent' }).getByRole('button', { name: 'Cancel', exact: true }).click()
    await mock(page, 'annotate-pick', 'annotate.html?pick=1', dialog('Send to an agent'))

    // Sent to the same tab.
    frame = await openIt()
    await replyOverlay(page).getByRole('button', { name: 'Send to webhooks' }).click()
    await page.waitForTimeout(1_500)
    await built(page, 'annotate-sent')
    await mock(page, 'annotate-sent', 'annotate.html')
    await page.getByRole('button', { name: 'Send to webhooks' }).click()
    await settle(page)
    await page.screenshot({ path: join(OUT!, 'annotate-sent-mock.png') })

    // A plugin's own default: the made-up mail, sending to a new tab; then its default tab gone.
    const openMail = async () => {
      await page.goto(`${fresh.url}/p/${p}/t/${reviewTab}`)
      const left = replyOverlay(page)
      await page.waitForTimeout(800)
      while ((await left.count()) > 0) {
        await left.first().getByRole('button', { name: /^Close/ }).click()
        await page.waitForTimeout(300)
      }
      await page.getByRole('main').locator('.xterm').click()
      await page.keyboard.press('Control+Alt+Shift+KeyP')
      const palette = page.getByRole('dialog', { name: 'Command palette' })
      await palette.getByRole('combobox', { name: 'Command' }).fill('made-up mail')
      await palette.getByRole('option', { name: /Test sender › Open a made-up mail/ }).click()
      await expect(page.getByRole('dialog', { name: /Deploy window/ })).toBeVisible()
    }
    await openMail()
    await built(page, 'annotate-mail', replyOverlay)
    await mock(page, 'annotate-mail', 'annotate.html?sc=mail', replyOverlay)
    await openMail()
    await replyOverlay(page).getByRole('button', { name: 'Choose where to send' }).click()
    await built(page, 'annotate-mailpick', dialog('Send to an agent'))
    await mock(page, 'annotate-mailpick', 'annotate.html?sc=mail&pick=1', dialog('Send to an agent'))
    const temp = await openQa(o, p, 'temporary')
    await untilStatus(o, temp, 'waiting')
    await openMail()
    await qaSend(o, p, ['sendto', JSON.stringify({ terminal: temp })])
    await o.call('terminal.close', { terminal: temp })
    await expect(replyOverlay(page).getByRole('button', { name: 'Send to…' })).toBeVisible()
    await built(page, 'annotate-gone', replyOverlay)
    await mock(page, 'annotate-gone', 'annotate.html?gone=1', replyOverlay)
  } finally {
    await fresh.stop()
  }
})
