// Goal 16: a plugin's buttons in their places, drawn by core. A button on the view's frame, one in a terminal's hover
// corner, one on a typed overlay's toolbar (the core type `file`), a row in the command palette and an item in a tab's
// menu each reach the backend with the right target and the daemon's `From`; the frame button's count comes back. The
// backend can disable and hide a button. A page that posts a fake press to its parent changes nothing.

import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Daemon } from '../fixture.ts'
import { expect, test } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject, menu, overlay, topTab } from './layout-helpers.ts'
import {
  actionButton,
  installTestPlugins,
  openView,
  pluginDaemon,
  probeOk,
  RUNTIME,
  shown,
  signInTrusted,
  untilReady,
  viewsOf,
} from './plugin-helpers.ts'

let daemon: Daemon
let owner: Client
let project: ProjectId
let t1: TerminalId
let zone: number
test.beforeAll(async () => {
  daemon = await pluginDaemon()
  owner = await daemon.trusted()
  ctrlKeysEverywhere(daemon)
  const p = await freshProject(daemon, owner, 'harbor', 1)
  project = p.project
  t1 = p.tabs[0]!
  await installTestPlugins(daemon, [project])
  zone = await openView(owner, project, 'zone', 'actions')
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ context, page }) => {
  await signInTrusted(context, page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
  await untilReady(page, zone)
})

type Seen = { kind: string; from: { principal: { kind: string }; client?: string } | null; data: unknown }
async function presses(id: string): Promise<Seen[]> {
  return (await probeOk(owner, project, ['seen', `action:${id}`])).seen as Seen[]
}
async function pressedOnce(id: string): Promise<Seen> {
  await expect.poll(async () => (await presses(id)).length, { message: `${id} reached the backend` }).toBe(1)
  const [s] = await presses(id)
  expect(s!.from?.principal.kind).toBe('owner')
  expect(s!.from?.client).toBeTruthy()
  return s!
}

test('a frame button: the press reaches the backend with its view, and its state comes back', async ({ page }) => {
  const button = actionButton(page, RUNTIME, 'ping')
  await expect(button).toBeVisible()
  await expect(button).toHaveAttribute('title', /Test runtime/)
  await button.click()
  const s = await pressedOnce('ping')
  expect(s.data).toEqual({ view: zone })
  // The backend relabels it and tells the page; neither came from the page itself.
  await expect(button).toHaveAccessibleName(/Ping \(1\)/)
  await expect(shown((await untilReady(page, zone)).page, 'Pressed')).toHaveText('ping 1')
})

test('disabled and hidden, as the backend says', async ({ page }) => {
  const button = actionButton(page, RUNTIME, 'ping')
  await probeOk(owner, project, ['action', 'ping', JSON.stringify({ disabled: true })])
  await expect(button).toBeDisabled()
  await probeOk(owner, project, ['action', 'ping', JSON.stringify({ disabled: false, hidden: true })])
  await expect(button).toBeHidden()
  await probeOk(owner, project, ['action', 'ping', JSON.stringify({ hidden: false })])
  await expect(button).toBeEnabled()
})

test("a terminal's hover corner", async ({ page }) => {
  const term = page.getByRole('tabpanel').locator('.xterm')
  await term.hover()
  const button = actionButton(page.getByRole('tabpanel'), RUNTIME, 'hover')
  await expect(button).toBeVisible()
  // The top-right corner, away from an agent's prompt at the bottom.
  const [at, pane] = [(await button.boundingBox())!, (await page.getByRole('tabpanel').boundingBox())!]
  expect(at.y - pane.y).toBeLessThan(24)
  expect(pane.x + pane.width - at.x - at.width).toBeLessThan(48)
  await button.click()
  expect((await pressedOnce('hover')).data).toEqual({ terminal: t1 })
})

test("a tab's menu says which plugin added the item", async ({ page }) => {
  await topTab(page, 't1').click({ button: 'right' })
  const m = menu(page)
  await expect(m.getByText('From Test runtime')).toBeVisible()
  await m.getByRole('menuitem', { name: 'Probe this tab' }).click()
  expect((await pressedOnce('tab-menu')).data).toEqual({ terminal: t1 })
})

test('the command palette lists the plugin row and runs it', async ({ page }) => {
  await page.getByRole('tabpanel').locator('.xterm').click()
  // In a browser the palette is Ctrl+Alt+Shift+P: the browser keeps Ctrl+Shift+P for a private window.
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  await expect(palette).toBeVisible()
  await palette.getByRole('combobox', { name: 'Command' }).fill('probe panel')
  await palette.getByRole('option', { name: /Test runtime › Open the probe panel/ }).click()
  await pressedOnce('open-panel')
  // The backend answered the press by opening its panel over the window.
  await expect(overlay(page, /Probe panel/)).toBeVisible()
  // A view overlay is one of the daemon's views, not one of the layout's program overlays.
  await expect
    .poll(async () => (await viewsOf(owner)).filter((v) => v.plugin === RUNTIME && v.place === 'overlay').length, { message: 'the overlay is open' })
    .toBe(1)
  for (const v of await viewsOf(owner)) if (v.plugin === RUNTIME && v.placement !== zone) await owner.call('view.close', { project, placement: v.placement })
})

test('the selected command of a plugin takes its row, with "Add a key" beside it', async ({ page }, info) => {
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.press('Control+Alt+Shift+KeyP')
  const palette = page.getByRole('dialog', { name: 'Command palette' })
  const field = palette.getByRole('combobox', { name: 'Command' })
  const list = palette.getByRole('listbox')
  // By widths: a click by role passes on a sliver too.
  const whole = async (name: string) => {
    const option = palette.getByRole('option', { selected: true })
    await expect(option).toHaveCount(1)
    const row = option.locator('xpath=..')
    const add = row.getByRole('button', { name: /^Add a key/ })
    await expect(add).toBeVisible()
    const [o, a, r] = [(await option.boundingBox())!, (await add.boundingBox())!, (await row.boundingBox())!]
    expect(o.width, name).toBeGreaterThan(r.width * 0.7)
    expect(a.x, name).toBeGreaterThanOrEqual(o.x + o.width)
    expect(a.x + a.width, name).toBeLessThanOrEqual(r.x + r.width + 0.5)
    expect(a.height, name).toBeLessThanOrEqual(r.height)
    expect(await list.evaluate((l) => l.scrollWidth - l.clientWidth), name).toBe(0)
    await info.attach(name, { body: await palette.screenshot(), contentType: 'image/png' })
  }
  await field.fill('probe panel')
  await expect(palette.getByRole('option')).toHaveCount(1)
  await whole('the only result')

  // Among others: it is the last of them, and nothing moves as it is selected.
  await field.fill('open')
  const all = palette.getByRole('option')
  const mine = palette.getByRole('option', { name: /Test runtime › Open the probe panel/ })
  await expect(mine).toHaveAttribute('aria-selected', 'false')
  const [count, still] = [await all.count(), await mine.boundingBox()]
  for (let i = 1; i < count; i++) await page.keyboard.press('ArrowDown')
  await expect(mine).toHaveAttribute('aria-selected', 'true')
  await whole('by the arrow key')
  expect((await mine.boundingBox())!.y).toBe(still!.y)
  await all.first().hover()
  await expect(mine).toHaveAttribute('aria-selected', 'false')
  await mine.hover()
  await expect(mine).toHaveAttribute('aria-selected', 'true')
  await whole('by the mouse')
  expect((await mine.boundingBox())!.y).toBe(still!.y)
  await page.keyboard.press('Escape')
})

test("a typed overlay's toolbar carries the plugin's button for that type", async ({ page }) => {
  const file = JSON.stringify({ type: 'file', data: { path: 'README.md' } })
  // The runtime's `file` view shows the core type `file`.
  const placement = await openView(owner, project, 'overlay', 'file', ['view="file"', `overlay=${file}`])
  const ov = overlay(page, /Probe panel|README/)
  await expect(ov).toBeVisible()
  // In the overlay's header, beside its title (the mock-up groups a plugin's buttons there, no toolbar role).
  const button = actionButton(ov, RUNTIME, 'file-tool')
  await expect(button).toBeVisible()
  await button.click()
  const s = await pressedOnce('file-tool')
  expect(s.data).toMatchObject({ overlay: { type: 'file', data: { path: 'README.md' } } })
  await owner.call('view.close', { project, placement })
})

test('a page that posts a fake press to its parent presses nothing', async ({ page }) => {
  const v = await untilReady(page, zone)
  const before = (await probeOk(owner, project, ['presses'])).presses
  await v.page.locator('body').evaluate(() => {
    for (const m of [
      { type: 'action.press', action: 'ping' },
      { t: 'press', action: 'ping' },
      { t: 'act', act: { kind: 'press', action: 'ping' } },
      { method: 'action.press', params: { plugin: 'test.runtime', action: 'ping' } },
    ])
      parent.postMessage(m, '*')
  })
  // A round trip through the backend after the fakes: anything they caused would be there by now.
  await v.page.getByRole('button', { name: 'Ping backend' }).click()
  await expect(shown(v.page, 'Pong')).toHaveText(/^pong \d+ for owner$/)
  expect((await probeOk(owner, project, ['presses'])).presses).toEqual(before)
})

