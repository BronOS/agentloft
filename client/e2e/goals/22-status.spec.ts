// Goal 22: the tab shows the agent's status (starting, working, waiting, needs you, exited), which the agent reports
// through `aloft hook`.
//
// The agent is the test adapter over the stand-in agent, which sends one hook per step of a turn: a line typed into
// its tab is a turn (`sleep <ms>` keeps it working, `ask` asks a permission, `exit` ends it).

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './layout-helpers.ts'
import { pluginDaemon, signInTrusted } from './plugin-helpers.ts'
import { installAgentPlugins, openQa, seedHome, setAdapter, standInLog, standInSessions, untilStatus, untouched } from './agent-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let home: { check: () => void }
test.beforeAll(async () => {
  // A run that never reports is told apart from one still starting after this long.
  daemon = await pluginDaemon({ noStatusMs: 2_000 })
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`])
  await installAgentPlugins(daemon, [project])
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
})
test.afterEach(() => home.check())

/** The tab of `title`, and the status it shows, in the mock-up's words. */
function statusOf(page: Page, title: string, words: string | RegExp) {
  return page.getByRole('tab', { name: new RegExp(`${title}$`) }).getByRole('img', typeof words === 'string' ? { name: words, exact: true } : { name: words })
}

/** Types a line into the selected tab's terminal, as the person does. */
async function say(page: Page, line: string) {
  await page.getByRole('main').locator('.xterm').click()
  await page.keyboard.type(line)
  await page.keyboard.press('Enter')
}

test('the tab shows starting, then waiting, working, needs you, waiting again and exited', async ({ page }) => {
  // The adapter answers each hook late (within the daemon's wait), so the run is still starting when the window first
  // shows it.
  await setAdapter(owner, project, 'hookMs', 1_200)
  let t: TerminalId
  try {
    t = await openQa(owner, project, 'scout')
    await page.goto(`${daemon.url}/p/${project}/t/${t}`)
    await expect(statusOf(page, 'scout', 'starting')).toBeVisible()
    await expect(statusOf(page, 'scout', 'waiting')).toBeVisible({ timeout: 15_000 })
  } finally {
    await setAdapter(owner, project, 'hookMs')
  }

  await say(page, 'sleep 3000')
  await expect(statusOf(page, 'scout', 'working')).toBeVisible()
  await expect(statusOf(page, 'scout', 'waiting')).toBeVisible({ timeout: 10_000 })

  // A permission ask: needs you, said once in the window's polite region; the answer lets it work on.
  await say(page, 'ask')
  await expect(statusOf(page, 'scout', 'needs you')).toBeVisible()
  await expect(page.locator('[aria-live="polite"]').filter({ hasText: /scout/ })).toContainText(/needs you/)
  await page.keyboard.press('y')
  await expect(statusOf(page, 'scout', 'waiting')).toBeVisible()

  // Esc interrupts a long turn: waiting again, without waiting it out.
  await say(page, 'sleep 60000')
  await expect(statusOf(page, 'scout', 'working')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(statusOf(page, 'scout', 'waiting')).toBeVisible()

  // An exit with a failure keeps the tab (a clean exit closes it), showing exited.
  await say(page, 'exit 3')
  await expect(statusOf(page, 'scout', /^exited with code 3$/)).toBeVisible()
  expect((await untilStatus(owner, t, 'exited')).status).toBe('exited')

  // Every status came from the agent's own hooks, in order.
  const session = standInSessions(daemon).at(-1)!
  const events = standInLog(daemon, session, 'hooks.log').map((l) => [l.event, l.code])
  expect(events).toEqual(
    [
      'waiting', // its start
      'busy', 'waiting', // sleep 3000
      'busy', 'busy', 'needsYou', 'busy', 'waiting', // ask, then y
      'busy', 'waiting', // sleep 60000, then Esc (its interrupt hook)
      'end',
    ].map((e) => [e, 0]),
  )
})

test('an agent that never reports a status says so, and keeps running', async ({ page }) => {
  await setAdapter(owner, project, 'standIn', { state: daemon.standInState, flags: ['--never-hooks'] })
  try {
    const t = await openQa(owner, project, 'quiet')
    await page.goto(`${daemon.url}/p/${project}/t/${t}`)
    await expect(page.getByRole('main')).toContainText('No status from QA stand-in yet')
    await expect(page.getByRole('main').getByRole('button', { name: 'Check QA stand-in’s setup' })).toBeVisible()
    // Its terminal still runs: a line typed is answered.
    await say(page, 'hello')
    await expect(page.getByRole('main').locator('.xterm-rows')).toContainText('echo: hello')
    const session = standInSessions(daemon).at(-1)!
    expect(standInLog(daemon, session, 'hooks.log')).toEqual([])
  } finally {
    await setAdapter(owner, project, 'standIn', { state: daemon.standInState, flags: [] })
  }
})
