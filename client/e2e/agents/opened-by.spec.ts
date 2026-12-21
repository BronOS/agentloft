// An agent opens another (the bundled `agentloft.agents`, `aloft agent open`): the new tab is named by the name its
// opener gave it, and carries a small mark that says which tab it was opened from; the tab's tooltip says it in words.
// The agents are the test adapter over the stand-in, which runs `run <command>` as a tool call in its terminal.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from '../fixture.ts'
import { expect, test } from '../goals/helpers.ts'
import { ctrlKeysEverywhere, freshProject } from '../goals/layout-helpers.ts'
import { pluginDaemon, signInTrusted } from '../goals/plugin-helpers.ts'
import { BUNDLED_ROOTS, installAgentPlugins, openQa, typeLine, untilStatus } from '../goals/agent-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let lead: TerminalId
test.beforeAll(async () => {
  daemon = await pluginDaemon({ bundledRoots: BUNDLED_ROOTS })
  owner = await daemon.trusted()
  await ctrlKeysEverywhere(owner)
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  await installAgentPlugins(daemon, [project])
  const { stage } = await owner.call('plugin.stage', { source: { kind: 'bundled', id: 'agentloft.agents' } })
  await owner.call('plugin.approve', { stage, enableIn: project })
  lead = await openQa(owner, project, 'lead')
})
test.afterAll(() => daemon?.stop())

test('a tab an agent opened: its opener’s name for it, and a mark naming the tab it came from', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  const row = page.getByRole('tablist', { name: 'Tabs' })
  await expect(row.getByRole('tab', { name: /lead/ })).toBeVisible()
  await expect(row.locator('.opened')).toHaveCount(0)

  // The agent in "lead" opens another agent and names it.
  await untilStatus(owner, lead, 'waiting')
  await typeLine(owner, lead, 'run aloft agent open qa --name reviewer')
  const reviewer = row.getByRole('tab', { name: /reviewer/ })
  await expect(reviewer).toBeVisible({ timeout: 20_000 })

  // Its mark, drawn after its agent's own, names the tab it came from; the tab's tooltip says the same in words.
  const mark = reviewer.locator('.opened')
  await expect(mark).toBeVisible()
  await expect(mark).toHaveAttribute('title', 'Opened by the agent in lead')
  await expect(mark).toHaveAttribute('aria-hidden', 'true')
  await expect(reviewer).toHaveAttribute('title', /Opened by the agent in lead\./)
  // The tab the person opened has none.
  await expect(row.getByRole('tab', { name: /lead/ }).locator('.opened')).toHaveCount(0)

  // The opening tab closes: the mark stays, and says so.
  await owner.call('terminal.close', { terminal: lead })
  await expect(row.getByRole('tab', { name: /lead/ })).toHaveCount(0)
  await expect(mark).toHaveAttribute('title', 'Opened by an agent in a tab now closed')
})
