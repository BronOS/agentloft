// A click for an item that is already open as an overlay, under another one: its overlay comes to the top and is shown,
// with its page and the notes as they were. By a click that one plugin hands on to another (ADR 0063), as Inbox does for
// Gmail, and by a click in the plugin's own page. A plugin that opens it by itself brings nothing up.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import type { Daemon } from './fixture.ts'
import { expect, test } from './goals/helpers.ts'
import { freshProject, mark, overlay } from './goals/layout-helpers.ts'
import { installTestPlugins, openView, pluginDaemon, probeOk, showProject, signInTrusted, untilReady, viewsOf, wholeLayout } from './goals/plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let zone: number
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  project = (await freshProject(daemon, owner, 'harbor', 1)).project
  await installTestPlugins(daemon, [project])
  zone = await openView(owner, project, 'zone', 'presses')
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
})
test.afterEach(async () => {
  for (const o of (await wholeLayout(owner, project)).overlays) if ('placement' in o) await owner.call('view.close', { project, placement: o.placement })
})

/** The titles of the project's overlays, the top one last. */
async function stack(): Promise<string[]> {
  const titles = new Map((await viewsOf(owner)).map((v) => [v.placement, v.title]))
  return (await wholeLayout(owner, project)).overlays.map((o) => ('placement' in o ? (titles.get(o.placement) ?? '?') : '?'))
}

/** A click on the dimmed window, which hides the whole stack and closes nothing. */
async function hide(page: Page) {
  await page.mouse.click(4, 4)
  await expect(page.locator('dialog.ovl')).toBeHidden()
  // A plugin's page in a process of its own gets no press before the window is drawn without the overlay: a press a few ms after it
  // closed goes nowhere.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
}

/** The overlay of that title is the one shown, with the keys. */
async function inFront(page: Page, title: string) {
  await expect(overlay(page, title)).toBeVisible()
  await expect(page.locator('dialog.ovl')).not.toHaveAttribute('data-nokeys')
}

test('a click handed on for an overlay under another one brings it up, its page as it was', async ({ page }) => {
  const v = await untilReady(page, zone)
  const order = (x: 'A' | 'B') => v.page.getByRole('button', { name: `Provider’s order ${x}` })
  const typed = page.locator('dialog.ovl .vframe:not([hidden]) iframe').contentFrame().getByLabel('Typed here')
  await order('A').click()
  await inFront(page, 'Order A')
  await typed.fill('half a thought')
  await hide(page)
  await order('B').click()
  await inFront(page, 'Order B')
  await hide(page)
  expect(await stack()).toEqual(['Order A', 'Order B'])

  await order('A').click()
  await inFront(page, 'Order A')
  await expect(typed).toHaveValue('half a thought')
  expect(await stack()).toEqual(['Order B', 'Order A'])

  // From here it is the top one like any other: hidden and shown again, clicked for again, and closed.
  await hide(page)
  await mark(page).click()
  await inFront(page, 'Order A')
  await hide(page)
  await order('A').click()
  await inFront(page, 'Order A')
  await overlay(page, 'Order A').getByRole('button', { name: 'Close Order A' }).click()
  await inFront(page, 'Order B')
  await hide(page)
  expect(await stack()).toEqual(['Order B'])
})

test('a click in the plugin’s own page does too, with the notes; without a click it stays where it is', async ({ page }) => {
  const v = await untilReady(page, zone)
  const mail = (x: 'A' | 'B') => v.page.getByRole('button', { name: `Open mail ${x}` })
  await mail('A').click()
  await inFront(page, 'Mail A')
  await page.getByRole('button', { name: 'Notes', exact: true }).click()
  const whole = page.getByRole('complementary', { name: 'Notes' }).getByRole('textbox', { name: 'On the whole mail' })
  await whole.fill('Ask when it ships.')
  await hide(page)
  await mail('B').click()
  await inFront(page, 'Mail B')
  await hide(page)

  await mail('A').click()
  await expect(overlay(page, 'Mail A')).toBeVisible()
  await expect(whole).toHaveValue('Ask when it ships.')
  await hide(page)

  // By itself, with the same words.
  expect(await stack()).toEqual(['Mail B', 'Mail A'])
  await probeOk(owner, project, ['open-view', 'overlay', 'Mail B', 'view=item', 'focus=take'])
  await expect(mark(page)).toHaveAccessibleName(/^2 overlays/)
  await expect(page.locator('dialog.ovl')).toBeHidden()
  expect(await stack()).toEqual(['Mail B', 'Mail A'])
})
