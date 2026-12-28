// New tab menu entries by their own keys, in a real window: each opens where it says, in sight, without ending what
// runs in the overlays; editing an entry never moves what already runs from it.

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { MenuEntry, ProjectId, Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { inStrip } from './goals/layout-helpers.ts'
import { BUNDLED_ROOTS, approveBundled } from './goals/agent-helpers.ts'
import { keyLog } from './keylog.ts'
import { ownSettings, signIn } from './pages.ts'
import { terminalsOnly } from '@agentloft/sdk/layout.ts'

keyLog(test)

let daemon: Daemon
let project: ProjectId
test.beforeAll(async () => {
  // The bundled adapters over the stand-in, as `claude` and `codex` on the test PATH: an agent entry names its agent.
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  project = (await daemon.seed(1)).project
  await approveBundled(daemon, [project])
})
test.afterAll(() => daemon?.stop())
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

/** The middle of a box, top to bottom. */
const mid = (b: { y: number; height: number } | null) => (b ? b.y + b.height / 2 : NaN)
const ctrlAlt = (code: string): Shortcut => ({ code, ctrl: true, alt: true, shift: false, meta: false })
const entry = (id: string, place: MenuEntry['place'], code: string, text: string): MenuEntry => ({
  id,
  label: id,
  launch: { kind: 'command', argv: ['sh', '-c', `echo ${text}; exec cat`] },
  scope: 'all',
  place,
  shortcut: ctrlAlt(code),
})

async function menu(...extra: MenuEntry[]) {
  const owner = await daemon.owner()
  const now = (await owner.call('state.sync', {})).settings!.newTabMenu.filter((e) => !extra.some((x) => x.id === e.id))
  await owner.call('settings.set', { key: 'newTabMenu', value: [...now, ...extra] })
}

async function layout() {
  const owner = await daemon.owner()
  return terminalsOnly((await owner.call('state.sync', {})).layouts.find((l) => l.project === project)!.layout)
}

async function open(page: Page) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  const screen = page.getByRole('main').locator('.xterm')
  await expect(screen).toBeVisible()
  await screen.click()
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
}

test('an entry opens in sight', async ({ page }) => {
  await menu(entry('tabby', 'tab', 'KeyY', 'tab-here'))
  await open(page)
  await page.keyboard.press('Control+Backquote')
  const overlay = page.locator('dialog.ovl[open]')
  await expect(overlay).toBeVisible()
  // The tab entry's key over the overlays: they hide (ending nothing), and the tab opens with the keys.
  await page.keyboard.press('Control+Alt+KeyY')
  await expect(overlay).toHaveCount(0)
  await expect(page.getByRole('main')).toContainText('tab-here')
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
  await expect(page.getByRole('button', { name: /^1 overlay running out of sight/ })).toBeVisible()
  expect((await layout()).overlays).toHaveLength(1)
})

test('an entry opens where it says', async ({ page }) => {
  await menu(entry('below', 'bottom', 'KeyU', 'below-here'), entry('aside', 'right', 'KeyI', 'aside-here'))
  await open(page)
  await page.keyboard.press('Control+Alt+KeyU')
  const bottom = page.getByRole('region', { name: 'Bottom panel' })
  await expect(bottom).toContainText('below-here')
  // In its panel only: the centre keeps the tab it showed.
  await expect(page.getByRole('main')).not.toContainText('below-here')
  await page.keyboard.press('Control+Alt+KeyI')
  const right = page.getByRole('complementary', { name: 'Right panel' })
  await expect(right).toContainText('aside-here')
  const before = await layout()
  const below = before.bottom.find((d) => d.entry === 'below')!.terminal
  expect(before.right.some((d) => d.entry === 'aside')).toBe(true)
  // Edited to open on the right, it moves nothing that runs: the next one opens there.
  await menu(entry('below', 'right', 'KeyU', 'below-here'))
  const after = await layout()
  expect(after.bottom.map((d) => d.terminal)).toContain(below)
  expect(after.right.map((d) => d.terminal)).not.toContain(below)
})

test('a left panel entry’s key shows its program there, with the keys', async ({ page }) => {
  await menu(entry('west', 'left', 'KeyP', 'west-here'), entry('west2', 'left', 'KeyH', 'west2-here'))
  await open(page)
  const left = page.getByRole('complementary', { name: 'Left panel' })
  await page.keyboard.press('Control+Alt+KeyP')
  await expect(left).toContainText('west-here')
  await page.keyboard.press('Control+Alt+KeyH')
  await expect(left).toContainText('west2-here')
  // Pressed again while only the other one is on show there: its own is shown again, and what is typed at once reaches it,
  // every key (the other one's view has the focus until this one's is drawn).
  const west = left.getByRole('group', { name: 'west', exact: true })
  await inStrip(page, 'left', /^west$/).click()
  await expect(west).toHaveCount(0)
  await left.locator('.xterm').click()
  await page.keyboard.press('Control+Alt+KeyP')
  await expect(west).toBeVisible()
  await page.keyboard.type('typed-west')
  await page.keyboard.press('Enter')
  await expect(west.locator('.xterm-rows')).toContainText('typed-west')
  await expect(west.locator('textarea.xterm-helper-textarea')).toBeFocused()
  await expect(left.getByRole('group', { name: 'west2' })).not.toContainText('typed-west')
  await expect(page.getByRole('main')).not.toContainText('typed-west')
})

test('the + menu names an agent entry’s agent and model, and says where each entry opens and its key', async ({ page }) => {
  await menu(
    { id: 'cc', label: 'Reviewer', launch: { kind: 'agent', agent: 'claude' }, scope: 'all', place: 'tab' },
    entry('docked', 'bottom', 'KeyO', 'docked-here'),
  )
  await open(page)
  await page.getByRole('button', { name: 'New tab' }).click()
  const plus = page.getByRole('menu', { name: 'New tab' })
  // Asked once connected: the window may draw the settings it knew before the connection is up.
  const agent = plus.getByRole('menuitem', { name: /^Reviewer/ })
  // Its agent, by the label its adapter gives it.
  const { agents } = await (await daemon.owner()).call('agents.list', {})
  await expect(agent.locator('.al-hint')).toHaveText(agents.find((a) => a.id === 'claude')!.label)
  await expect(agent.locator('.al-am')).toHaveText('C')
  const docked = plus.getByRole('menuitem', { name: /^docked/ })
  await expect(docked.locator('.al-hint')).toHaveText('bottom panel')
  await expect(docked.locator('.al-key')).toHaveText(/Alt\+O$/)
  await page.keyboard.press('Escape')
})

test('Settings rows line up: the New tab menu’s columns, the project colours, the key warnings', async ({ page }) => {
  // The quick terminal's Ctrl+` takes a program's key under the Ctrl scheme, wherever this runs.
  await ownSettings(page.context(), { preset: 'ctrl' })
  await page.setViewportSize({ width: 1200, height: 900 })
  await signIn(page, daemon)

  await page.goto(`${daemon.url}/settings/new-tab`)
  const places = page.getByRole('list', { name: 'Entries' }).locator('.nt-row > .pl')
  await expect(places.first()).toBeVisible()
  const xs = await places.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)))
  expect(xs.length).toBeGreaterThan(1)
  expect(new Set(xs).size).toBe(1)

  await page.goto(`${daemon.url}/settings/projects`)
  const name = page.getByRole('textbox', { name: 'Name' }).first()
  await expect(name).toBeVisible()
  const field = mid(await name.boundingBox())
  const colours = mid(await page.locator('.swatches').first().boundingBox())
  const remove = mid(await page.getByRole('button', { name: 'Remove' }).first().boundingBox())
  expect(Math.abs(colours - field)).toBeLessThanOrEqual(1)
  expect(Math.abs(remove - field)).toBeLessThanOrEqual(1)

  await page.goto(`${daemon.url}/settings/keyboard`)
  const chip = page.locator('[data-entry="quick"] .al-chip')
  await expect(chip).toHaveText('Programs lose it')
  // One line, inside its outline.
  expect(await chip.evaluate((e) => e.scrollWidth <= e.clientWidth && e.getClientRects().length === 1)).toBe(true)
  await expect(page.locator('[data-entry="quick"] small.why')).toHaveText(/^Programs in the terminal no longer get Ctrl\+` \(in a shell it /)
  await expect(page.getByText('agentloft never uses a held Space, so dictation in Claude Code keeps working.')).toBeVisible()
})

test('an entry kept as words by an earlier version knows the person’s aliases, from every + menu', async ({ page }) => {
  // The daemon's shell is /bin/sh: a login one reads this.
  writeFileSync(join(daemon.home, '.profile'), `alias mine='echo by-alias; exec cat'\n`)
  await menu({ id: 'mine', label: 'mine', launch: { kind: 'command', argv: ['mine'] }, scope: 'all', place: 'tab' })
  await open(page)
  await page.getByRole('button', { name: 'New tab', exact: true }).click()
  await page.getByRole('menuitem', { name: /^mine/ }).click()
  await expect(page.getByRole('main', { name: 'mine' })).toContainText('by-alias')
  await page.getByRole('button', { name: 'Bottom panel', exact: true }).click()
  // An empty panel offers the entries itself, one with something in it by its +.
  const plus = page.getByRole('button', { name: 'New terminal here' })
  const offered = page.getByRole('region', { name: 'Bottom panel' }).getByRole('button', { name: /^mine/ })
  await expect(plus.or(offered).first()).toBeVisible()
  if (await offered.isVisible()) await offered.click()
  else {
    await plus.click()
    await page.getByRole('menuitem', { name: /^mine/ }).click()
  }
  await expect.poll(async () => (await (await daemon.owner()).call('state.sync', {})).tabs.filter((t) => t.title === 'mine').map((t) => t.argv?.at(-1))).toEqual(['mine', 'mine'])
})
