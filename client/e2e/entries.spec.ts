// New tab menu entries by their own keys, in a real window: each opens where it says, in sight, without ending what
// runs in the overlays; editing an entry never moves what already runs from it.

import { expect, test, type Page } from '@playwright/test'
import type { MenuEntry, ProjectId, Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
let project: ProjectId
test.beforeAll(async () => {
  daemon = await startDaemon()
  project = (await daemon.seed(1)).project
})
test.afterAll(() => daemon?.stop())
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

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
  return (await owner.call('state.sync', {})).layouts.find((l) => l.project === project)!.layout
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
