// An agent tab as a person uses it, with the bundled Claude Code and Codex adapters over the stand-in:
// - which keys hold a sent text as a draft (printable text and a paste do; Enter and Ctrl-C clear it; Esc, arrows,
//   function keys and Ctrl-U leave it), and that keys answering a permission ask never make one;
// - every terminal finds agentloft's own `aloft` first on its PATH, and only `aloft`;
// - an exited agent run that had a session offers Run again (resumes) and Start a new session (fresh), after a clean
//   exit too; a shell offers only Run again;
// - a copied Codex config keeps the person's own hook trust: a table key under their `~/.codex/` is re-rooted to the
//   agent's own home, and nothing else changes.
// Each test leaves a screenshot under ACCEPTANCE_SHOTS (when set) of what the person sees.

import { readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { BIN, expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted } from './plugin-helpers.ts'
import {
  BUNDLED_ROOTS,
  agentOf,
  approveBundled,
  installAgentPlugins,
  openAgent,
  qaAgent,
  seedHome,
  standInFile,
  standInLog,
  standInSessions,
  turn,
  untilStatus,
  untouched,
} from './agent-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let shell: TerminalId
let home: { check: () => void }
let personCodex: string
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  await owner.call('settings.set', { key: 'closeOnExit', value: 'never' })
  const fresh = await freshProject(daemon, owner, 'harbor', 1)
  project = fresh.project
  shell = fresh.tabs[0]!
  seedHome(daemon.home, `${daemon.home}/harbor`)
  personCodex = join(daemon.home, '.codex')
  // Hook trust as Codex keeps it: keyed by the path of the config.toml the hook sits in, here the person's own; one
  // key by the folder's real path; and two keys that only look alike, which stay as they are.
  const trust = [
    `[hooks.state."${personCodex}/config.toml:stop:0"]`,
    'trusted_hash = "sha256:qa-given"',
    '',
    `[hooks.state."${realpathSync(personCodex)}/config.toml:stop:1"]`,
    'trusted_hash = "sha256:qa-real"',
    '',
    `[hooks.state."${personCodex}-old/config.toml:stop:0"]`,
    'trusted_hash = "sha256:qa-lookalike"',
    '',
    `[projects."${daemon.home}/elsewhere"]`,
    'trust_level = "trusted"',
    '',
  ].join('\n')
  const config = join(personCodex, 'config.toml')
  writeFileSync(config, `${readFileSync(config, 'utf8')}\n${trust}`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`])
  await installAgentPlugins(daemon, [project])
  await approveBundled(daemon, [project])
})
test.afterAll(() => daemon?.stop())
test.afterEach(() => home.check())

/** Saves what the person sees, when ACCEPTANCE_SHOTS names a folder. */
async function shot(page: Page, name: string) {
  const dir = process.env.ACCEPTANCE_SHOTS
  if (!dir) return
  // Past the menus' and dialogs' fade-in.
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(dir, `${name}.png`) })
}

/** Starts `agent`, opens its tab in the window and focuses its terminal; answers the terminal and its session. */
async function opened(page: Page, agent: 'claude' | 'codex', title: string) {
  const before = standInSessions(daemon).length
  const t = await openAgent(owner, project, agent, title)
  await untilStatus(owner, t, 'waiting', 20_000)
  await expect.poll(() => standInSessions(daemon).length).toBe(before + 1)
  await page.goto(`${daemon.url}/p/${project}/t/${t}`)
  await page.getByRole('main').locator('.xterm').click()
  return { t, session: standInSessions(daemon).at(-1)! }
}

const pastes = (session: string) =>
  standInLog(daemon, session, 'paste.log')
    .filter((l) => 'paste' in l)
    .map((l) => l.paste)

/** A plugin's send to `t`; answers its id. */
const send = async (t: TerminalId, text: string) => (await qaAgent(owner, project, ['send', String(t), text])).id as string

/** What the sending plugin heard of `id`, or undefined while it heard nothing. */
async function outcomeOf(id: string): Promise<string | undefined> {
  const all = ((await qaAgent(owner, project, ['outcomes'])).outcomes ?? []) as { via: string; outcome: { id: string; outcome: string } }[]
  return all.find((o) => o.via === 'handle' && o.outcome.id === id)?.outcome.outcome
}

/** Holds for `ms`: the send is still waiting for the person's draft. */
async function stillHeld(t: TerminalId, id: string, session: string, text: string, ms = 1_500) {
  await expect.poll(async () => (await agentOf(owner, t))?.why, { timeout: 5_000 }).toBe('waitingForDraft')
  await new Promise((r) => setTimeout(r, ms))
  expect(await outcomeOf(id)).toBeUndefined()
  expect(pastes(session)).not.toContain(text)
}

async function delivered(id: string, session: string, text: string) {
  await expect.poll(() => outcomeOf(id), { message: `"${text}" is delivered`, timeout: 10_000 }).toBe('delivered')
  await expect.poll(() => pastes(session), { message: `"${text}" reached the agent as a paste` }).toContain(text)
}

/** Pastes `text` into the focused terminal, as the system's paste does. */
async function paste(page: Page, text: string) {
  await page.getByRole('main').locator('.xterm-helper-textarea').evaluate((el, t) => {
    const data = new DataTransfer()
    data.setData('text/plain', t)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

/** The `aloft` agentloft keeps for its terminals: `<data>/bin/aloft`, by the path given or its real one. */
const ownAloft = () => [join(daemon.dataDir, 'bin', 'aloft'), join(realpathSync(daemon.dataDir), 'bin', 'aloft')]

/** The exited tab's notice buttons, by name. */
async function noticeButtons(page: Page) {
  const notice = page.getByRole('main')
  await expect(notice.getByRole('button', { name: 'Run again' })).toBeVisible()
  return notice.getByRole('button').allInnerTexts()
}

// First, in a daemon where no send has gone in yet: there the answer's key held the text as a draft (after another
// tab's delivered send, it did not).
for (const agent of ['claude', 'codex'] as const) {
  test(`${agent}: keys that answer a permission ask make no draft: a text sent meanwhile goes in once the agent waits`, async ({ context, page }) => {
    await signInTrusted(context, page, daemon)
    const { t, session } = await opened(page, agent, `${agent} answers`)
    await page.keyboard.type('ask')
    await page.keyboard.press('Enter')
    await untilStatus(owner, t, 'needsYou')
    const id = await send(t, 'after the answer')
    await shot(page, `${agent}-needs-you-with-a-queued-text`)
    expect(await outcomeOf(id)).toBeUndefined()
    // The person answers with one key, as Claude asks; the turn ends and the agent waits with an empty prompt line.
    await page.keyboard.press('y')
    await untilStatus(owner, t, 'waiting')
    // The text goes in, and is never held for a draft the answer did not make.
    const settled = async () => ({ outcome: await outcomeOf(id), why: (await agentOf(owner, t))?.why ?? null })
    await expect.poll(settled, { message: 'the text sent while the agent needed the person is delivered', timeout: 10_000 }).toEqual({ outcome: 'delivered', why: null })
    await expect.poll(() => pastes(session)).toContain('after the answer')
  })
}

test.describe('which keys make a draft', () => {
  test('keys that insert nothing never make a draft: a send goes in at once', async ({ context, page }) => {
    await signInTrusted(context, page, daemon)
    const { t, session } = await opened(page, 'claude', 'no draft')
    for (const key of ['Escape', 'ArrowUp', 'ArrowLeft', 'F2']) await page.keyboard.press(key)
    const id = await send(t, 'after keys that insert nothing')
    await delivered(id, session, 'after keys that insert nothing')
  })

  test('typed text holds a send; Esc, arrows and Ctrl-U keep it held; Ctrl-C lets it go', async ({ context, page }) => {
    await signInTrusted(context, page, daemon)
    const { t, session } = await opened(page, 'claude', 'typed draft')
    await page.keyboard.type('half a thought')
    const id = await send(t, 'after a typed draft')
    await stillHeld(t, id, session, 'after a typed draft')
    await expect(page.getByRole('main')).toContainText(/waiting for your draft/)
    await shot(page, 'draft-held')
    for (const key of ['Escape', 'ArrowLeft', 'F2']) await page.keyboard.press(key)
    await stillHeld(t, id, session, 'after a typed draft', 500)
    // Ctrl-U clears only to the line's start in a CLI, so the draft may remain: it holds the text too.
    await page.keyboard.press('Control+u')
    await stillHeld(t, id, session, 'after a typed draft', 500)
    await page.keyboard.press('Control+c')
    await delivered(id, session, 'after a typed draft')
  })

  test('a paste holds a send; Enter lets it go once the turn ends', async ({ context, page }) => {
    await signInTrusted(context, page, daemon)
    const { t, session } = await opened(page, 'codex', 'pasted draft')
    await paste(page, 'reply pasted words')
    const id = await send(t, 'after a pasted draft')
    await stillHeld(t, id, session, 'after a pasted draft')
    await page.keyboard.press('Enter')
    await delivered(id, session, 'after a pasted draft')
  })
})

test.describe('aloft in every terminal', () => {
  test('a shell finds agentloft’s own aloft first, and only aloft is shadowed', async ({ context, page }) => {
    await signInTrusted(context, page, daemon)
    await page.goto(`${daemon.url}/p/${project}/t/${shell}`)
    await page.getByRole('main').locator('.xterm').click()
    // The daemon's own PATH has an `aloft` of its own (the test's shims); the terminal's must come first.
    await page.keyboard.type('clear; echo "aloft=$(command -v aloft)"; echo "claude=$(command -v claude)"; aloft qa-agent outcomes >/dev/null && echo aloft-ran')
    await page.keyboard.press('Enter')
    const rows = page.getByRole('main').locator('.xterm-rows')
    // The output, not the typed line, which holds the same words with `$(` after `aloft=`.
    await expect(rows).toContainText(/aloft=\/.*claude=\/.*aloft-ran/s, { timeout: 10_000 })
    await shot(page, 'shell-aloft-on-path')
    const text = (await rows.innerText()).replace(/\s+/g, ' ')
    const found = /aloft=(\/\S+)/.exec(text)?.[1]
    expect(ownAloft()).toContain(found)
    expect(realpathSync(found!)).toBe(realpathSync(join(BIN, 'aloft')))
    // Only aloft: the folder holds nothing else, and claude is still the PATH's own.
    expect(readdirSync(join(daemon.dataDir, 'bin'))).toEqual(['aloft'])
    expect(/claude=(\S+)/.exec(text)?.[1]).toBe(join(daemon.path.split(':')[0]!, 'claude'))
  })

  test('an agent finds the same aloft', async () => {
    const before = standInSessions(daemon).length
    const t = await openAgent(owner, project, 'claude', 'which aloft')
    await untilStatus(owner, t, 'waiting', 20_000)
    await expect.poll(() => standInSessions(daemon).length).toBe(before + 1)
    const session = standInSessions(daemon).at(-1)!
    await turn(owner, daemon, t, session, 'run command -v aloft')
    const tools = JSON.stringify(standInLog(daemon, session, 'tools.log'))
    expect(ownAloft().some((p) => tools.includes(p))).toBe(true)
  })
})

test.describe('after an agent exits', () => {
  for (const agent of ['claude', 'codex'] as const) {
    test(`${agent}: a clean exit offers Run again and Start a new session; each does what it says`, async ({ context, page }) => {
      await signInTrusted(context, page, daemon)
      const { t, session } = await opened(page, agent, `${agent} exits`)
      await turn(owner, daemon, t, session, 'reply first answer')
      await page.getByRole('main').locator('.xterm').click()
      await page.keyboard.type('exit')
      await page.keyboard.press('Enter')
      await untilStatus(owner, t, 'exited')
      expect(await noticeButtons(page)).toEqual(expect.arrayContaining(['Run again', 'Start a new session']))
      await shot(page, `${agent}-clean-exit`)

      // Run again resumes the same session.
      await page.getByRole('main').getByRole('button', { name: 'Run again' }).click()
      await untilStatus(owner, t, 'waiting', 20_000)
      await expect(page.getByRole('main').locator('.xterm-rows')).toContainText(`resumed ${session} after 1 turns`)

      // Start a new session starts a fresh one: no resume in its argv.
      await page.getByRole('main').locator('.xterm').click()
      await page.keyboard.type('exit')
      await page.keyboard.press('Enter')
      await untilStatus(owner, t, 'exited')
      const sessions = standInSessions(daemon).length
      await page.getByRole('main').getByRole('button', { name: 'Start a new session' }).click()
      await untilStatus(owner, t, 'waiting', 20_000)
      await expect.poll(() => standInSessions(daemon).length).toBe(sessions + 1)
      const fresh = standInSessions(daemon).at(-1)!
      expect(fresh).not.toBe(session)
      const argv = standInFile(daemon, fresh, 'argv.json') as string[]
      expect(argv).not.toContain('--resume')
      expect(argv).not.toContain('resume')
    })
  }

  test('a shell that exits offers only Run again', async ({ context, page }) => {
    await signInTrusted(context, page, daemon)
    const t = (await owner.call('terminal.open', { project, launch: { kind: 'shell' }, title: 'plain shell', cols: 100, rows: 30 })).terminal
    await page.goto(`${daemon.url}/p/${project}/t/${t}`)
    await page.getByRole('main').locator('.xterm').click()
    await page.keyboard.type('exit')
    await page.keyboard.press('Enter')
    const buttons = await noticeButtons(page)
    expect(buttons).not.toContain('Start a new session')
  })
})

test('a copied Codex config keeps the person’s hook trust, re-rooted to the agent’s own home, and nothing else', async () => {
  const t = await openAgent(owner, project, 'codex', 'codex trust')
  await untilStatus(owner, t, 'waiting', 20_000)
  const own = join(daemon.dataDir, 'agents', 'agentloft.codex', 'homes', String(t))
  const canonical = realpathSync(own)
  const copy = readFileSync(join(own, 'config.toml'), 'utf8')
  const headers = copy.split('\n').filter((l) => l.startsWith('['))
  // Both keys under the person's folder now name the home's config.toml, by its canonical path; their trust is kept.
  expect(headers).toContain(`[hooks.state."${canonical}/config.toml:stop:0"]`)
  expect(headers).toContain(`[hooks.state."${canonical}/config.toml:stop:1"]`)
  expect(copy).toContain('trusted_hash = "sha256:qa-given"')
  expect(copy).toContain('trusted_hash = "sha256:qa-real"')
  // A key that only shares the folder's name as a prefix, and the person's projects, are as they were.
  expect(headers).toContain(`[hooks.state."${personCodex}-old/config.toml:stop:0"]`)
  expect(headers).toContain(`[projects."${daemon.home}/elsewhere"]`)
  expect(headers.filter((h) => h.includes(`${personCodex}/`) || h.includes(`${realpathSync(personCodex)}/`))).toEqual([])
  // The person's own file is untouched (afterEach checks the whole folder too).
  expect(readFileSync(join(personCodex, 'config.toml'), 'utf8')).toContain(`[hooks.state."${personCodex}/config.toml:stop:0"]`)
})

// Last: a restart resumes every agent above.
test('agentloft’s own aloft, gone, is made again when the daemon starts', async () => {
  rmSync(ownAloft()[0]!)
  await daemon.restart()
  owner = await daemon.trusted()
  expect(realpathSync(ownAloft()[0]!)).toBe(realpathSync(join(BIN, 'aloft')))
})
