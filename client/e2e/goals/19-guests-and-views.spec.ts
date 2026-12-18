// Goal 19: a guest sees only what is allowed (ADR 0015, ADR 0031). A guest-aware plugin stays hidden in a project until
// the owner marks it visible there; the static closure hides `test.runtime` while `test.provider`, the service it uses,
// is not visible too. Once both are marked, a guest invited to all tabs sees the runtime's tab view (a read-only page,
// never its `params`), and nothing else: no zone, slot or overlay view, no action, nothing of `test.hidden` (which is
// not guest-aware and cannot be marked), not even in a count. A guest invited to some tabs sees no plugin view. When
// the closure shrinks, the guest's view ends.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { PluginId, ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { joinAsGuest } from '../pages.ts'
import { expect, test } from './helpers.ts'
import { freshProject, guestClient, tabRow } from './layout-helpers.ts'
import {
  copyPlugin,
  HIDDEN,
  installTestPlugins,
  linkAndApprove,
  openView,
  pluginDaemon,
  probe,
  probeOk,
  PROVIDER,
  RUNTIME,
  shown,
  signInTrusted,
  viewFrame,
} from './plugin-helpers.ts'

test.describe.configure({ mode: 'serial' })

let daemon: Daemon
let owner: Client
let project: ProjectId
let t1: TerminalId
let tab: number
let hiddenTab: number
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  const p = await freshProject(daemon, owner, 'harbor', 1)
  project = p.project
  t1 = p.tabs[0]!
  await installTestPlugins(daemon, [project])
  await linkAndApprove(daemon, copyPlugin(daemon, 'test.hidden'), [project])
  // The runtime's panel in every host, one with params only the owner may see; the hidden plugin's in a tab.
  tab = await openView(owner, project, 'tab', 'guest-tab', ['params={"secret":"owner-only-params"}'])
  await openView(owner, project, 'zone', 'guest-zone')
  await openView(owner, project, 'slot', 'guest-slot')
  await openView(owner, project, 'overlay', 'guest-overlay')
  const before = new Set((await owner.call('state.sync', {})).views?.map((v) => v.placement))
  await probeOk(owner, project, ['open-view', 'tab', 'hidden-tab'], { name: 'probe-hidden' })
  await expect
    .poll(async () => (await owner.call('state.sync', {})).views?.find((v) => v.plugin === HIDDEN && !before.has(v.placement)))
    .toBeTruthy()
  hiddenTab = (await owner.call('state.sync', {})).views!.find((v) => v.plugin === HIDDEN)!.placement
})
test.afterAll(() => daemon?.stop())

const visible = (plugin: PluginId, guests: boolean) => owner.call('plugin.visibility', { plugin, project, guests })

/** Everything a guest's snapshot says about plugins, as text: nothing of the hidden plugin or the params may be in it. */
async function guestSees(guest: Client) {
  const snap = await guest.call('state.sync', {})
  return { snap, text: JSON.stringify(snap) }
}

async function guestPage(context: Parameters<typeof joinAsGuest>[0], scope: 'all' | 'only' = 'all'): Promise<Page> {
  return joinAsGuest(context, await daemon.invite({ project, name: 'Dana', scope, tabs: scope === 'only' ? [t1] : [] }))
}

test('unmarked, a guest sees no plugin at all', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const guest = await guestPage(context)
  await expect(tabRow(guest).getByRole('tab')).toHaveCount(1)
  await expect(guest.locator('[data-plugin]')).toHaveCount(0)
  const { snap, text } = await guestSees(await guestClient(daemon, await daemon.invite({ project, name: 'Wire' })))
  expect(snap.views ?? []).toEqual([])
  expect(text).not.toContain(RUNTIME)
  expect(text).not.toContain(HIDDEN)
})

test('the runtime marked but not its provider: still hidden (the closure)', async ({ context, page }) => {
  await visible(RUNTIME, true)
  await signInTrusted(context, page, daemon)
  const guest = await guestPage(context)
  await expect(tabRow(guest).getByRole('tab')).toHaveCount(1)
  await expect(guest.locator('[data-plugin]')).toHaveCount(0)
  const { snap } = await guestSees(await guestClient(daemon, await daemon.invite({ project, name: 'Wire' })))
  expect(snap.views ?? []).toEqual([])
})

test('both marked: the tab view only, read-only, without params', async ({ context, page }) => {
  await visible(PROVIDER, true)
  await signInTrusted(context, page, daemon)
  const guest = await guestPage(context)
  await expect(tabRow(guest).getByRole('tab')).toHaveCount(2)
  await tabRow(guest).getByRole('tab', { name: /Probe panel/ }).click()
  const v = viewFrame(guest, tab)
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  await expect(shown(v.page, 'Access')).toHaveText('read')
  await expect(shown(v.page, 'Params')).toHaveText('none')
  // Only that one frame, and no plugin button anywhere.
  await expect(guest.locator('[data-plugin]')).toHaveCount(1)
  await expect(guest.locator('[data-action]')).toHaveCount(0)
  await expect(guest.getByRole('dialog')).toHaveCount(0)

  // Over the wire: one view, the tab; no params, no actions, nothing of the hidden plugin, not even its id.
  const { snap, text } = await guestSees(await guestClient(daemon, await daemon.invite({ project, name: 'Wire' })))
  expect(snap.views!.map((x) => x.placement)).toEqual([tab])
  expect(text).not.toContain('owner-only-params')
  expect(text).not.toContain(HIDDEN)
  expect(text).not.toContain('Hidden panel')
  expect(snap.actions ?? []).toEqual([])
  expect(snap.plugins ?? []).toEqual([])
  // The hidden plugin's placement is not in it either.
  expect(snap.views!.some((x) => x.placement === hiddenTab)).toBe(false)

  // The backend heard a guest connect, from the daemon's word.
  await expect
    .poll(async () => {
      const seen = (await probeOk(owner, project, ['seen', 'views.watch'])).seen
      const last = (seen.at(-1)?.data ?? []) as { from: { principal: { kind: string; access?: string } } }[]
      return last.some((i) => i.from.principal.kind === 'guest' && i.from.principal.access === 'read')
    })
    .toBe(true)
})

test('a guest posting in a page changes nothing it may not', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const guest = await guestPage(context)
  await tabRow(guest).getByRole('tab', { name: /Probe panel/ }).click()
  const v = viewFrame(guest, tab)
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')
  const before = (await probeOk(owner, project, ['seen', 'view.message'])).seen.length
  await v.page.getByRole('button', { name: 'Ping backend' }).click()
  await expect(shown(v.page, 'Pong')).toHaveText(/^pong 1 for guest$/)
  expect((await probeOk(owner, project, ['seen', 'view.message'])).seen.length).toBeGreaterThan(before)
  // No effect reaches a guest: the link button does nothing it can see open.
  // A person clicks the field first: a page field focused with no click is the page taking the keys.
  await v.page.getByLabel('Link').click()
  await v.page.getByLabel('Link').fill('http://127.0.0.1:9/never')
  await v.page.getByRole('button', { name: 'Open link' }).click()
  await expect(shown(v.page, 'Effect')).toHaveText(/^refused/)
})

test('test.hidden cannot be made visible', async () => {
  await expect(visible(HIDDEN, true)).rejects.toMatchObject({ code: expect.stringMatching(/refused|badParams/) })
})

test('a guest invited to some tabs sees no plugin view', async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const guest = await guestPage(context, 'only')
  await expect(tabRow(guest).getByRole('tab')).toHaveCount(1)
  await expect(guest.locator('[data-plugin]')).toHaveCount(0)
})

test('a plugin hidden from guests that uses the same provider hides the whole group', async () => {
  // Every plugin on in the project that is linked to the provider, either way, counts: a guest-hidden one that uses
  // test-echo too could reach the runtime's page through it, so the runtime is hidden while it is on.
  await visible(RUNTIME, true)
  await visible(PROVIDER, true)
  const dir = copyPlugin(daemon, 'test.hidden', 'test.sharer')
  const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'))
  manifest.id = 'test.sharer'
  manifest.name = 'Test sharer'
  manifest.contributes.commands = [{ name: 'probe-sharer', summary: 'Ask the sharing test plugin', usage: 'probe-sharer <verb>' }]
  manifest.contributes.services = { uses: { 'test-echo': '^1.0' } }
  writeFileSync(join(dir, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const wire = await guestClient(daemon, await daemon.invite({ project, name: 'Wire' }))
  const views = async () => ((await wire.call('state.sync', {})).views ?? []).map((x) => x.placement)
  await expect.poll(views, { message: 'both marked, the tab is seen' }).toEqual([tab])

  await linkAndApprove(daemon, dir, [project])
  await expect.poll(views, { message: 'the group is hidden while the sharer is on' }).toEqual([])

  // Off in the project, it no longer counts: the runtime's tab is back.
  await owner.call('plugin.enable', { plugin: 'test.sharer' as PluginId, project, on: false })
  await expect.poll(views, { message: 'the tab is back once the sharer is off' }).toEqual([tab])
})

test("a shrink of the closure ends the guest's view", async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  const guest = await guestPage(context)
  await tabRow(guest).getByRole('tab', { name: /Probe panel/ }).click()
  await expect(viewFrame(guest, tab).state).toHaveAttribute('data-view-state', 'ready')
  await visible(PROVIDER, false)
  await expect(guest.locator('[data-plugin]')).toHaveCount(0)
  await expect(tabRow(guest).getByRole('tab')).toHaveCount(1)
  // The owner still has it.
  expect((await owner.call('state.sync', {})).views!.some((x) => x.placement === tab)).toBe(true)
  // And a guest's command run is never a way in: a guest has no command.run.
  const wire = await guestClient(daemon, await daemon.invite({ project, name: 'Wire' }))
  await expect(probe(wire, project, ['who'])).rejects.toMatchObject({ code: 'refused' })
})
