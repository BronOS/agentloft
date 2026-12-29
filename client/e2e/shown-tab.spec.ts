// A plugin's page hears which tab its own window shows (`view.onShownTab`, ADR 0073), and only a page that may: its plugin was
// granted `terminals.read`, the tab is of its own project, and the window is the person's.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from './fixture.ts'
import { expect, test } from './goals/helpers.ts'
import { freshProject, tabRow } from './goals/layout-helpers.ts'
import { copyPlugin, installTestPlugins, linkAndApprove, openView, pluginDaemon, PROVIDER, RUNTIME, showProject, shown, signInTrusted, untilReady } from './goals/plugin-helpers.ts'
import { joinAsGuest } from './pages.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let tabs: TerminalId[]
test.afterEach(() => daemon?.stop())

async function start() {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  ;({ project, tabs } = await freshProject(daemon, owner, 'harbor', 3))
}

test('it hears the tab on show as it opens and on every switch, in a split, and each window its own', async ({ context, page }) => {
  await start()
  await installTestPlugins(daemon, [project])
  const zone = await openView(owner, project, 'zone', 'panel')
  const [one, two, three] = tabs as [TerminalId, TerminalId, TerminalId]
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${one}`)
  const told = shown((await untilReady(page, zone)).page, 'Shown tab')
  await expect(told).toHaveText(`${one}`)
  await tabRow(page).getByRole('tab').nth(1).click()
  await expect(told).toHaveText(`${one} ${two}`)
  const other = await context.newPage()
  await other.goto(`${daemon.url}/p/${project}/t/${three}`)
  await expect(shown((await untilReady(other, zone)).page, 'Shown tab')).toHaveText(`${three}`)
  await expect(told).toHaveText(`${one} ${two}`)
  // A click in the page itself takes the keys there, and changes nothing.
  await owner.call('layout.move', { project, item: { kind: 'terminal', terminal: three }, to: { kind: 'beside', pane: two, side: 'right' } })
  await page.getByRole('main').locator(`[data-terminal="${three}"] .xterm`).click()
  await expect(told).toHaveText(`${one} ${two} ${three}`)
  await (await untilReady(page, zone)).page.getByRole('button', { name: 'Count' }).click()
  await owner.call('terminal.close', { terminal: three })
  await expect(told).toHaveText(`${one} ${two} ${three} ${two}`)
  // Its own page as the tab: no terminal is on show.
  const tab = await openView(owner, project, 'tab', 'tab')
  await page.goto(`${daemon.url}/p/${project}/v/${tab}`)
  await expect(shown((await untilReady(page, tab)).page, 'Shown tab')).toHaveText('null')
})

test('without the right it hears nothing', async ({ context, page }) => {
  await start()
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.provider'), [project])
  const dir = copyPlugin(daemon, 'test.runtime')
  const file = join(dir, 'plugin.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as { capabilities: { protocol: string[] } }
  manifest.capabilities.protocol = manifest.capabilities.protocol.filter((r) => r !== 'terminals.read')
  writeFileSync(file, JSON.stringify(manifest))
  await linkAndApprove(daemon, dir, [project])
  const zone = await openView(owner, project, 'zone', 'panel')
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
  const v = await untilReady(page, zone)
  await tabRow(page).getByRole('tab').nth(1).click()
  await expect(tabRow(page).getByRole('tab').nth(1)).toHaveAttribute('aria-selected', 'true')
  // The page answers, so a word of the tab would have come before.
  await v.page.getByRole('button', { name: 'Ping backend' }).click()
  await expect(shown(v.page, 'Pong')).toHaveText(/^pong 1/)
  await expect(shown(v.page, 'Shown tab')).toHaveText('not told')
})

test('a guest’s page hears nothing, though the plugin has the right', async ({ context, page }) => {
  await start()
  await installTestPlugins(daemon, [project])
  const tab = await openView(owner, project, 'tab', 'tab')
  for (const plugin of [PROVIDER, RUNTIME]) await owner.call('plugin.visibility', { plugin, project, guests: true })
  await signInTrusted(context, page, daemon)
  const guest = await joinAsGuest(context, await daemon.invite({ project, name: 'Dana', scope: 'all', tabs: [] }))
  await tabRow(guest).getByRole('tab').first().click()
  await tabRow(guest).getByRole('tab', { name: /Probe panel/ }).click()
  const v = await untilReady(guest, tab)
  await v.page.getByRole('button', { name: 'Ping backend' }).click()
  await expect(shown(v.page, 'Pong')).toHaveText(/^pong 1/)
  await expect(shown(v.page, 'Shown tab')).toHaveText('not told')
})
