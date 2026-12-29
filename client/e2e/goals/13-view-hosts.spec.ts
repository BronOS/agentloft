// Goal 13: a plugin's view in every host. The test plugin's panel shows in the right zone, in a tab, in an overlay and
// in the top bar's slot; core's header names the plugin. A tab moved into a split and back keeps its page (a counter
// only the page holds survives: no reload), and "Move to…" on its menu takes it to the right panel the same way. In an
// overlay Esc goes to the page first: with the page's own dialog open Esc closes that dialog and the overlay stays;
// unhandled, Esc closes the overlay.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Locator, Page } from '@playwright/test'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { freshProject, inStrip, menu, overlay, rightPanel } from './layout-helpers.ts'
import {
  installTestPlugins,
  openView,
  pluginDaemon,
  probeOk,
  RUNTIME,
  shown,
  showProject,
  signInTrusted,
  untilReady,
  viewFrame,
  viewsOf,
  wholeLayout,
} from './plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let t1: TerminalId
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  const p = await freshProject(daemon, owner, 'harbor', 1)
  project = p.project
  t1 = p.tabs[0]!
  await installTestPlugins(daemon, [project])
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await showProject(page, daemon, project)
})
test.afterEach(async () => {
  // Each test starts with none of the plugin's views placed.
  for (const v of await viewsOf(owner)) if (v.plugin === RUNTIME) await owner.call('view.close', { project, placement: v.placement })
  await expect.poll(async () => (await viewsOf(owner)).filter((v) => v.plugin === RUNTIME).length).toBe(0)
})

/** Views are drawn in one layer above the layout, so a move never reloads them: a view is "in" a panel when its box
 * lies inside the panel's box on screen, not inside its element. */
async function inside(inner: Locator, outer: Locator) {
  await expect
    .poll(async () => {
      const [a, b] = [await inner.boundingBox(), await outer.boundingBox()]
      if (!a || !b || a.width === 0 || a.height === 0) return false
      const slack = 1
      return a.x >= b.x - slack && a.y >= b.y - slack && a.x + a.width <= b.x + b.width + slack && a.y + a.height <= b.y + b.height + slack
    }, { message: 'the view lies inside its host' })
    .toBe(true)
}

async function count(page: Page, placement: number, times: number) {
  const panel = viewFrame(page, placement).page
  for (let i = 0; i < times; i++) await panel.getByRole('button', { name: 'Count' }).click()
  await expect(shown(panel, 'Count')).toHaveText(String(times))
}

test('the right zone: the panel shows there, its header names the plugin', async ({ page }) => {
  const placement = await openView(owner, project, 'zone', 'z')
  // It came by itself, so it covers nothing until its button is pressed (ADR 0072).
  await inStrip(page, 'right', 'Probe panel, new').click()
  const right = rightPanel(page)
  await expect(right).toBeVisible()
  const v = await untilReady(page, placement)
  await inside(v.box, right)
  await expect(shown(v.page, 'Host')).toHaveText('zone')
  await expect(shown(v.page, 'Access')).toHaveText('owner')
  await expect(page.locator(`[data-plugin="${RUNTIME}"]`).first()).toBeVisible()
  // Core's chrome names the plugin on every view, and the backend's title.
  await expect(right.getByText('Test runtime').first()).toBeVisible()
  await expect(right.getByText('Probe panel').first()).toBeVisible()
})

test('a tab moved into a split and back keeps its page', async ({ page }) => {
  const placement = await openView(owner, project, 'tab', 'tab')
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: /Probe panel/ }).click()
  const v = await untilReady(page, placement)
  await expect(shown(v.page, 'Host')).toHaveText('tab')
  await count(page, placement, 3)

  // Into a split beside t1, over the wire as another window would; the page is the same page (the count stays).
  await owner.call('layout.move', {
    project,
    item: { kind: 'view', placement },
    to: { kind: 'beside', pane: t1, side: 'right' },
  })
  // The whole layout, the view leaf included: one split of t1 and the view.
  await expect
    .poll(async () => JSON.stringify((await wholeLayout(owner, project)).main), { message: 'one split' })
    .toMatch(new RegExp(`^\\[\\{"axis":"row","children":\\[\\{"kind":"pane","terminal":${t1}\\},\\{"kind":"view","placement":${placement}\\}\\]`))
  await expect(page.getByRole('group', { name: /Probe panel/ })).toBeVisible()
  await expect(shown(v.page, 'Count')).toHaveText('3')
  await expect(v.state).toHaveAttribute('data-view-state', 'ready')

  // And back to a tab of its own.
  await owner.call('layout.move', { project, item: { kind: 'view', placement }, to: { kind: 'tab' } })
  await expect
    .poll(async () => (await wholeLayout(owner, project)).main, { message: 'two tabs again' })
    .toEqual([
      { kind: 'pane', terminal: t1 },
      { kind: 'view', placement },
    ])
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: /Probe panel/ }).click()
  await expect(shown(v.page, 'Count')).toHaveText('3')
  await expect(shown(v.page, 'Host')).toHaveText('tab')
})

test('"Move to…" takes a tab view to the right panel without a reload', async ({ page }) => {
  const placement = await openView(owner, project, 'tab', 'mv')
  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: /Probe panel/ }).click()
  const v = await untilReady(page, placement)
  await count(page, placement, 2)

  await page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: /Probe panel/ }).click({ button: 'right' })
  await menu(page).getByRole('menuitem', { name: /^Move to the right panel/ }).click()

  await expect(rightPanel(page)).toBeVisible()
  await inside(v.box, rightPanel(page))
  // The page heard its new host and kept its count.
  await expect(shown(v.page, 'Host')).toHaveText('zone')
  await expect(shown(v.page, 'Count')).toHaveText('2')
})

test('an overlay: Esc goes to the page first, then closes the overlay', async ({ page }) => {
  const placement = await openView(owner, project, 'overlay', 'ov')
  const ov = overlay(page, /Probe panel/)
  await expect(ov).toBeVisible()
  const v = await untilReady(page, placement)
  await expect(shown(v.page, 'Host')).toHaveText('overlay')
  const placed = async () => (await viewsOf(owner)).find((x) => x.placement === placement)?.place ?? 'gone'

  // The page's own dialog is open: Esc is the page's, and the overlay stays.
  await v.page.getByRole('button', { name: 'Open in-page dialog' }).click()
  await expect(v.page.getByRole('dialog', { name: 'In-page dialog' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(v.page.getByRole('dialog', { name: 'In-page dialog' })).toBeHidden()
  await expect(ov).toBeVisible()
  expect(await placed()).toBe('overlay')

  // Nothing in the page uses it now: Esc closes the overlay, and the backend hears the person closed it.
  await page.keyboard.press('Escape')
  await expect(ov).toBeHidden()
  await expect.poll(placed, { message: 'the overlay is closed' }).toBe('gone')
  await expect
    .poll(async () => (await probeOk(owner, project, ['seen', 'view.closed'])).seen.map((s: { data: { key: string } }) => s.data.key))
    .toContain('ov')
})

test('the slot in the top bar', async ({ page }) => {
  const placement = await openView(owner, project, 'slot', 'slot')
  const bar = page.getByRole('banner')
  const v = await untilReady(page, placement)
  await inside(v.box, bar)
  await expect(shown(v.page, 'Host')).toHaveText('slot')
})
