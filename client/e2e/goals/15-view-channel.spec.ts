// Goal 15: the channel between a page and its backend. Two windows get two instances, each with its own `from.client`
// (a connection, not a device). A 5 MiB blob from the backend arrives whole while a terminal in the same window keeps
// echoing, and a page's own 2 MiB blob reaches the backend. When the backend crashes the page stays: the frame says it
// is restarting, the page reconnects with the same instance and no reload (a count only the page holds survives).

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from '../fixture.ts'
import { expect, screen, test, typeLine } from './helpers.ts'
import { freshProject } from './layout-helpers.ts'
import {
  installTestPlugins,
  openView,
  pluginDaemon,
  probeOk,
  RUNTIME,
  shown,
  showProject,
  signInTrusted,
  untilHosts,
  untilReady,
} from './plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let t1: TerminalId
let placement: number
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  const p = await freshProject(daemon, owner, 'harbor', 1)
  project = p.project
  t1 = p.tabs[0]!
  await installTestPlugins(daemon, [project])
  placement = await openView(owner, project, 'zone', 'channel')
})
test.afterAll(() => daemon?.stop())

test('two windows, two instances, each with its own client', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
  const second = await context.newPage()
  await showProject(second, daemon, project)
  const a = await untilReady(page, placement)
  const b = await untilReady(second, placement)
  const clientA = await shown(a.page, 'Client').textContent()
  const clientB = await shown(b.page, 'Client').textContent()
  expect(clientA).not.toBe('none')
  expect(clientB).not.toBe('none')
  expect(clientA).not.toBe(clientB)

  // The backend saw both, from the daemon's own word.
  await expect
    .poll(async () => {
      const seen = (await probeOk(owner, project, ['seen', 'views.watch'])).seen
      const last = seen.at(-1)?.data as { from: { client?: string } }[] | undefined
      return new Set((last ?? []).map((i) => i.from.client)).size
    })
    .toBe(2)
  await second.close()
})

test('a 5 MiB blob arrives whole while the terminal keeps echoing', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
  const v = await untilReady(page, placement)
  await v.page.getByRole('button', { name: 'Load a 5 MiB blob' }).click()
  // While the blob loads, every line typed comes back.
  for (let i = 1; i <= 5; i++) await typeLine(page, `echo echo-${i}-$((${i}*7))`)
  for (let i = 1; i <= 5; i++) await expect(screen(page)).toContainText(`echo-${i}-${i * 7}`)
  await expect(shown(v.page, 'Blob')).toHaveText(`${5 * 1024 * 1024} bytes whole`, { timeout: 30_000 })

  // And the other way: a blob the page put reaches the backend whole.
  await v.page.getByRole('button', { name: 'Upload a blob' }).click()
  await expect(shown(v.page, 'Upload')).toHaveText(new RegExp(`^${2 * 1024 * 1024} bytes [0-9a-f]{64}$`))
})

test('a crash: the page stays, says so, and reconnects without a reload', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
  const v = await untilReady(page, placement)
  for (let i = 0; i < 2; i++) await v.page.getByRole('button', { name: 'Count' }).click()
  await expect(shown(v.page, 'Count')).toHaveText('2')
  const [before] = await untilHosts(owner, RUNTIME, (h) => h.some((x) => x.state === 'ready'), 'the host is up')

  await probeOk(owner, project, ['crash'])
  // The frame says the backend is restarting (or already back), and the page is never reloaded.
  await expect(v.state).toHaveAttribute('data-view-state', /restarting|ready/)
  await untilHosts(owner, RUNTIME, (h) => h.some((x) => x.state === 'ready' && x.pid !== before!.pid), 'a new host')
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  await expect(shown(v.page, 'Reconnects')).toHaveText('1')
  await expect(shown(v.page, 'Backend')).toHaveText('up')
  await expect(shown(v.page, 'Count')).toHaveText('2')
  // The new backend answers the same page.
  await v.page.getByRole('button', { name: 'Ping backend' }).click()
  await expect(shown(v.page, 'Pong')).toHaveText(/^pong 1 for owner$/)
})
