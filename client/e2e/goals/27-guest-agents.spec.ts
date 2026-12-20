// Goal 27: work a guest started can start an agent only in isolated mode.
//
// Guests are read only today, so no guest's work starts anything end to end: this spec shows what a guest can reach
// (an agent tab's status, nothing more) and that every way to start or steer an agent is refused to it. The isolated
// path itself is proven by the daemon's unit tests:
//   - a_guest_origin_never_launders_into_owner (agents/start_tests.rs): work started by a guest's agent, or by a plugin
//     acting for it, keeps the guest's origin and is isolated; a guest's own act starts nothing.
//   - guest_open_untrusted_refused, trusted_timeout_is_untrusted, no_isolated_mode_refused: such work starts nothing
//     in a folder the agent does not trust, or with an adapter that has no isolated mode.
//   - isolated_home_has_no_copies (agents/home_tests.rs), isolated_gets_no_skills (agents/skills_tests.rs): an
//     isolated agent gets none of the person's files and no plugin skills.
//   - a_plugin_open_is_refused_for_a_guest_s_act_and_elsewhere (handlers/plugin/host_agents_tests.rs),
//     a_guest_started_agent_s_command_carries_the_guest and a_revoked_guest_s_agent_is_refused
//     (handlers/plugin/commands_tests.rs), an_isolated_agent_opens_no_overlay (access/tests.rs).
//   - no_session_is_stopped_and_a_guest_started_tab_waits (agents/start_tests.rs): it never resumes on its own.
//   - a_guest_sees_only_the_agent_s_public_fields (access/tests.rs): the projection the frames below are checked against.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from '../fixture.ts'
import { joinAsGuest } from '../pages.ts'
import { expect, test } from './helpers.ts'
import { freshProject, guestClient } from './layout-helpers.ts'
import { pluginDaemon } from './plugin-helpers.ts'
import { installAgentPlugins, openQa, seedHome, standInSessions, turn, untilStatus, untouched } from './agent-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let agentTab: TerminalId
let session: string
let home: { check: () => void }
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  seedHome(daemon.home, `${daemon.home}/harbor`)
  home = untouched(daemon.home, [`${daemon.home}/harbor`])
  await installAgentPlugins(daemon, [project])
  agentTab = await openQa(owner, project, 'watched', { model: 'qa-model-b', effort: 'high' })
  await untilStatus(owner, agentTab, 'waiting')
  await expect.poll(() => standInSessions(daemon).length).toBe(1)
  session = standInSessions(daemon)[0]!
  await turn(owner, daemon, agentTab, session, 'reply a private answer for the owner')
})
test.afterAll(() => daemon?.stop())
test.afterEach(() => home.check())

/** A fresh invite to the project, all tabs (each link is redeemed once). */
const invite = (name: string) => daemon.invite({ project, name })

/** What a guest must never get, in any frame: the session, the reply, the adapter, the effort, the folder. */
const secrets = () => [session, 'a private answer for the owner', 'test.agent', '"high"', daemon.home]

test('a guest sees the agent’s tab and status, and has no way to start an agent', async ({ context }) => {
  const frames: string[] = []
  context.on('page', (p) => p.on('websocket', (ws) => ws.on('framereceived', (f) => void frames.push(String(f.payload)))))
  const page = await joinAsGuest(context, await invite('Dana'))
  const tab = page.getByRole('tab', { name: /watched$/ })
  await expect(tab.getByRole('img', { name: 'waiting', exact: true })).toBeVisible()
  // No New tab menu, so no agent to start from it.
  await expect(page.getByRole('button', { name: 'New tab' })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: /Agent and model/ })).toHaveCount(0)

  // The agent works and waits again while the guest watches: the guest sees the status, never its words.
  await turn(owner, daemon, agentTab, session, 'reply a private answer for the owner, again')
  await expect(tab.getByRole('img', { name: 'waiting', exact: true })).toBeVisible()
  expect(frames.length).toBeGreaterThan(0)
  for (const s of secrets()) expect(frames.filter((f) => f.includes(s)), `no frame holds ${s}`).toEqual([])
})

test('a guest’s connection gets only the agent’s public fields', async () => {
  const guest = await guestClient(daemon, await invite('Sam'))
  try {
    const tab = (await guest.call('state.sync', {})).tabs.find((t) => t.terminal === agentTab)
    expect(tab?.agent).toEqual({
      agent: 'qa',
      label: 'QA stand-in',
      mark: 'Q',
      model: expect.any(String),
      status: 'waiting',
      isolated: false,
      queued: 0,
      freshOffer: false,
    })
    // What the owner sees there that a guest does not.
    const mine = (await owner.call('state.sync', {})).tabs.find((t) => t.terminal === agentTab)
    expect(mine?.agent).toMatchObject({ adapter: 'test.agent', effort: 'high' })
  } finally {
    guest.close()
  }
})

/** How a call ended: `answered`, or its error's code. */
const refusals = (call: Promise<unknown>): Promise<string> =>
  call.then(
    () => 'answered',
    (e: { code?: string }) => e.code ?? String(e),
  )

test('a guest is refused every way to start or steer an agent', async () => {
  const guest = await guestClient(daemon, await invite('Lee'))
  try {
    const tried = {
      open: await refusals(
        guest.call('terminal.open', { project, launch: { kind: 'agent', agent: 'qa' }, title: 'mine', cols: 80, rows: 24 }),
      ),
      send: await refusals(guest.call('agents.send', { terminal: agentTab, text: 'from a guest' })),
      clear: await refusals(guest.call('agents.clear', { terminal: agentTab })),
      queue: await refusals(guest.call('agents.queue', { terminal: agentTab })),
      check: await refusals(guest.call('agents.check', {})),
      list: await refusals(guest.call('agents.list', {})),
      command: await refusals(
        guest.call('command.run', { run: 1, name: 'qa-agent', argv: ['open'], cwd: '/', project }),
      ),
    }
    expect(tried).toEqual({
      open: 'refused',
      send: 'refused',
      clear: 'refused',
      queue: 'refused',
      check: 'refused',
      list: 'refused',
      command: 'refused',
    })
  } finally {
    guest.close()
  }
  // Nothing reached the agent, and no agent was started.
  expect(standInSessions(daemon)).toEqual([session])
  expect((await owner.call('state.sync', {})).tabs.filter((t) => t.agent).map((t) => t.terminal)).toEqual([agentTab])
})
