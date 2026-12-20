// Goal 23: after the daemon restarts, an agent tab picks up its session.
//
// A graceful stop ends the agent with its terminal; a crash leaves it running (here it ignores the hang-up), and the
// daemon ends it before it resumes the session, so two runs never write one session. The stand-in keeps its session
// under its state folder and prints `resumed <id> after N turns` when started with `--resume`. Through the bundled
// adapters it runs as `claude` (`--resume <id>`) and as `codex` (`codex resume <id>`, read from the session file in the
// private home agentloft gives it).

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted } from './plugin-helpers.ts'
import {
  BUNDLED,
  BUNDLED_ROOTS,
  agentOf,
  alive,
  approveBundled,
  installAgentPlugins,
  openAgent,
  seedHome,
  setAdapter,
  standInFile,
  standInPids,
  standInSessions,
  turn,
  typeLine,
  untilStatus,
  untouched,
} from './agent-helpers.ts'

let daemon: Daemon
let project: ProjectId
let home: { check: () => void }
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  const owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  await owner.call('settings.set', { key: 'closeOnExit', value: 'never' })
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`])
  await installAgentPlugins(daemon, [project])
  await approveBundled(daemon, [project])
})
test.afterAll(() => daemon?.stop())
test.afterEach(() => home.check())

const owner = (): Promise<Client> => daemon.trusted()

/** Starts the test agent (or `agent`) and has it answer two turns; answers its terminal and session. */
async function twoTurns(title: string, agent = 'qa'): Promise<{ t: TerminalId; session: string }> {
  const client = await owner()
  const before = standInSessions(daemon).length
  const t = await openAgent(client, project, agent, title)
  await untilStatus(client, t, 'waiting')
  await expect.poll(() => standInSessions(daemon).length).toBe(before + 1)
  const session = standInSessions(daemon).at(-1)!
  for (const words of ['reply first answer', 'reply second answer']) await turn(client, daemon, t, session, words)
  return { t, session }
}

async function screenOf(page: Page, t: TerminalId) {
  await page.goto(`${daemon.url}/p/${project}/t/${t}`)
  return page.getByRole('main').locator('.xterm-rows')
}

test('after a restart the tab comes back resuming and the agent picks up its session', async ({ context, page }) => {
  const { t, session } = await twoTurns('first')
  const [old] = standInPids(daemon, session)
  await daemon.restart()
  // A graceful stop ended the agent with its terminal.
  expect(alive(old!)).toBe(false)

  const client = await owner()
  const agent = await untilStatus(client, t, 'waiting', 30_000)
  expect(agent.why ?? null).toBeNull()
  const pids = standInPids(daemon, session)
  expect(pids).toHaveLength(2)
  const argv = standInFile(daemon, session, 'argv.json') as string[]
  expect(argv.slice(argv.indexOf('--resume'), argv.indexOf('--resume') + 2)).toEqual(['--resume', session])

  await signInTrusted(context, page, daemon)
  const screen = await screenOf(page, t)
  await expect(screen).toContainText(`resumed ${session} after 2 turns`)
  await expect(screen).toContainText('last reply second answer')
  await expect(page.getByRole('tab', { name: /first$/ }).getByRole('img', { name: 'waiting', exact: true })).toBeVisible()
})

test('after a crash the agent left running is ended before its session resumes', async () => {
  // The agent outlives the daemon: it ignores the hang-up its terminal's end sends.
  await setAdapter(await owner(), project, 'standIn', { state: daemon.standInState, flags: ['--ignore-hup'] })
  const { t, session } = await twoTurns('second')
  await setAdapter(await owner(), project, 'standIn', { state: daemon.standInState, flags: [] })
  const [old] = standInPids(daemon, session)

  // Watch, while the daemon dies and comes back, when the old run ends and when the resumed one starts.
  let oldGone: number | undefined
  let newUp: number | undefined
  const watching = { on: true }
  const watch = (async () => {
    while (watching.on && (oldGone === undefined || newUp === undefined)) {
      const now = performance.now()
      if (oldGone === undefined && !alive(old!)) oldGone = now
      if (newUp === undefined && standInPids(daemon, session).length > 1) newUp = now
      await new Promise((r) => setTimeout(r, 5))
    }
  })()
  await daemon.crash()
  // Killed by the daemon, not by the crash: still there just after it.
  const client = await owner()
  await untilStatus(client, t, 'waiting', 30_000)
  watching.on = false
  await watch
  // It lived on after its terminal went with the daemon, so the daemon, not the crash, ended it.
  expect(readFileSync(join(daemon.standInState, session, 'events.log'), 'utf8')).toContain('terminal closed; living on')
  expect(oldGone, 'the old run ended').toBeDefined()
  expect(newUp, 'the session resumed').toBeDefined()
  expect(oldGone!).toBeLessThanOrEqual(newUp!)
  const argv = standInFile(daemon, session, 'argv.json') as string[]
  expect(argv).toEqual(expect.arrayContaining(['--resume', session]))
})

test('Run again on an exited agent resumes its session; a failed resume offers a new session', async ({ context, page }) => {
  const { t, session } = await twoTurns('third')
  const client = await owner()
  await typeLine(client, t, 'exit 4')
  await untilStatus(client, t, 'exited')

  await signInTrusted(context, page, daemon)
  await screenOf(page, t)
  await page.getByRole('main').getByRole('button', { name: 'Run again' }).click()
  await untilStatus(client, t, 'waiting')
  await expect(page.getByRole('main').locator('.xterm-rows')).toContainText(`resumed ${session} after 2 turns`)

  // The adapter cannot resume it now: the tab says so, and a new session starts fresh.
  await typeLine(client, t, 'exit 5')
  await untilStatus(client, t, 'exited')
  await setAdapter(client, project, 'resume', 'fail')
  try {
    const sessions = standInSessions(daemon).length
    await page.getByRole('main').getByRole('button', { name: 'Run again' }).click()
    await expect(page.getByRole('main')).toContainText(/did not (start|resume)/)
    await page.getByRole('main').getByRole('button', { name: 'Start a new session' }).click()
    await untilStatus(client, t, 'waiting')
    await expect.poll(() => standInSessions(daemon).length).toBe(sessions + 1)
    const fresh = standInSessions(daemon).at(-1)!
    expect(fresh).not.toBe(session)
    expect(standInFile(daemon, fresh, 'argv.json')).toEqual(expect.arrayContaining(['--session-id', fresh]))
    expect((await agentOf(client, t))?.why ?? null).toBeNull()
  } finally {
    await setAdapter(client, project, 'resume')
  }
})

for (const { agent, label } of BUNDLED) {
  test(`${label}, through its bundled adapter, resumes its own session after a restart`, async ({ context, page }) => {
    const { t, session } = await twoTurns(`${agent} resumes`, agent)
    await daemon.restart()
    const agentNow = await untilStatus(await owner(), t, 'waiting', 30_000)
    expect(agentNow.why ?? null).toBeNull()
    expect(standInPids(daemon, session)).toHaveLength(2)
    const argv = standInFile(daemon, session, 'argv.json') as string[]
    if (agent === 'claude') expect(argv.slice(argv.indexOf('--resume'), argv.indexOf('--resume') + 2)).toEqual(['--resume', session])
    else expect(argv.slice(argv.indexOf('resume'))).toEqual(['resume', '--no-daemon', session])

    await signInTrusted(context, page, daemon)
    const screen = await screenOf(page, t)
    await expect(screen).toContainText(`resumed ${session} after 2 turns`)
    await expect(screen).toContainText('last reply second answer')
  })
}
