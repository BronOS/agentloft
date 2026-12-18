// The overlay stack in a real window: Esc stays with the program, only the top one is drawn, hiding ends nothing, an
// agent's overlay waits for a click, another window's only adds to the mark, sizes, the mark's count, and axe with an
// overlay open. Agents run a fake `claude` that comes first on the daemon's PATH, checked before any agent starts.

import AxeBuilder from '@axe-core/playwright'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { MenuEntry, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { BIN } from './goals/helpers.ts'
import { signIn } from './pages.ts'
import { terminalsOnly } from '@agentloft/sdk/layout.ts'

let daemon: Daemon
let project: ProjectId
let fake: string
const path = process.env.PATH
test.beforeAll(async () => {
  // A fake claude that opens an overlay as the agent and waits; first on the daemon's PATH, with aloft after it.
  fake = mkdtempSync(join(tmpdir(), 'al-fake-'))
  writeFileSync(join(fake, 'claude'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(fake, 'claude'), 0o755)
  process.env.PATH = `${fake}:${BIN}:${path}`
  try {
    daemon = await startDaemon()
  } finally {
    process.env.PATH = path
  }
  project = (await daemon.seed(1)).project
  // Written once the data folder is known: aloft in a tab finds this daemon's socket through it.
  writeFileSync(
    join(fake, 'claude'),
    `#!/bin/sh\necho fake-claude\nAGENTLOFT_DATA_DIR='${daemon.dataDir}' aloft overlay --title Question -- sh -c 'echo asked; read x; echo "got:$x"; exec cat'\nexec cat\n`,
  )
})
test.afterAll(async () => {
  await daemon?.stop()
  if (fake) rmSync(fake, { recursive: true, force: true })
})
test.use({ launchOptions: { args: ['--disable-webgl', '--disable-webgl2'] } })

/** Every overlay closed, and the menu back to its own entries: each test starts from an empty stack. */
test.beforeEach(async () => {
  const owner = await daemon.owner()
  const state = await owner.call('state.sync', {})
  const layout = terminalsOnly(state.layouts.find((l) => l.project === project)!.layout)
  for (const o of layout.overlays) await owner.call('overlay.close', { terminal: o.terminal })
  await owner.call('settings.set', { key: 'overlaySize', value: 90 })
})

const overlay = (page: Page) => page.locator('dialog.ovl[open]')
const mark = (page: Page) => page.getByRole('button', { name: /overlays? running out of sight/ })
const typing = (page: Page) => overlay(page).locator('textarea.xterm-helper-textarea')

async function open(page: Page) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  const screen = page.getByRole('main').locator('.xterm')
  await expect(screen).toBeVisible()
  await screen.click()
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
}

/** The quick terminal, by its key, ready for a line. */
async function quick(page: Page) {
  await page.keyboard.press('Control+Backquote')
  await expect(overlay(page)).toBeVisible()
  await expect(typing(page)).toBeFocused()
  await expect(overlay(page).locator('.xterm-rows')).toContainText(/\S/)
}

async function line(page: Page, text: string) {
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
}

async function addEntry(e: MenuEntry) {
  const owner = await daemon.owner()
  const menu = (await owner.call('state.sync', {})).settings!.newTabMenu.filter((x) => x.id !== e.id)
  await owner.call('settings.set', { key: 'newTabMenu', value: [...menu, e] })
}

test('Esc reaches the program', async ({ page }) => {
  await open(page)
  await quick(page)
  await line(page, 'stty raw -echo; b=$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " "); stty sane; echo "got:$b"')
  await page.keyboard.press('Escape')
  await expect(overlay(page).locator('.xterm-rows')).toContainText('got:1b')
  await expect(overlay(page)).toBeVisible()
  // And again: a second Esc never closes it either.
  await line(page, 'stty raw -echo; b=$(dd bs=1 count=1 2>/dev/null | od -An -tx1 | tr -d " "); stty sane; echo "again:$b"')
  await page.keyboard.press('Escape')
  await expect(overlay(page).locator('.xterm-rows')).toContainText('again:1b')
  await expect(overlay(page)).toBeVisible()
})

test('a fresh overlay has the keys at once: a space is the program’s, never a press on ✕', async ({ page }) => {
  await open(page)
  // Typed right after the key, without waiting for any focus: nothing may land on the header's buttons.
  await page.keyboard.press('Control+Backquote')
  await expect(overlay(page)).toBeVisible()
  await page.keyboard.type('echo fresh $((40+2))')
  await page.keyboard.press('Enter')
  await expect(overlay(page).locator('.xterm-rows')).toContainText('fresh 42')
  await expect(overlay(page)).toBeVisible()
  // Hidden and shown again by the key: the same, at once.
  await page.keyboard.press('Control+Backquote')
  await expect(overlay(page)).toHaveCount(0)
  await page.keyboard.press('Control+Backquote')
  await expect(overlay(page)).toBeVisible()
  await page.keyboard.type('echo back $((40+3))')
  await page.keyboard.press('Enter')
  await expect(overlay(page).locator('.xterm-rows')).toContainText('back 43')
  await expect(overlay(page)).toBeVisible()
})
test('one overlay over another', async ({ page }) => {
  await addEntry({
    id: 'second',
    label: 'Second',
    launch: { kind: 'command', argv: ['sh', '-c', 'echo second-one; exec cat'] },
    scope: 'all',
    place: 'overlay',
    shortcut: { code: 'KeyG', ctrl: true, alt: true, shift: false, meta: false },
  })
  await open(page)
  await quick(page)
  await line(page, 'echo first-one')
  await expect(overlay(page).locator('.xterm-rows')).toContainText('first-one')
  await page.keyboard.press('Control+Alt+KeyG')
  await expect(overlay(page).locator('.xterm-rows')).toContainText('second-one')
  // Only the top one is drawn: one terminal in the stack, the first one's screen not in the page.
  await expect(overlay(page).locator('.xterm')).toHaveCount(1)
  await expect(page.getByText('first-one')).toHaveCount(0)
  await expect(overlay(page).getByText('1 more under it')).toBeAttached()
  await expect(typing(page)).toBeFocused()
  // ✕ ends the top one and shows the next, which is the same program as before.
  await overlay(page).getByRole('button', { name: 'Close Second (ends it)' }).click()
  // A running command asks first, as a tab's ✕ does.
  await page.getByRole('dialog', { name: /^Close Second/ }).getByRole('button', { name: 'Close tab' }).click()
  await expect(overlay(page).locator('.xterm-rows')).toContainText('first-one')
  await expect(overlay(page).getByText('more under it')).toHaveCount(0)
  // It has the keys: the close and its question hand them back to the tab behind, and the overlay takes them.
  await line(page, 'echo after-$((40+4))')
  await expect(overlay(page).locator('.xterm-rows')).toContainText('after-44')
})

test('the overlay key hides and shows the stack', async ({ page }) => {
  await open(page)
  await quick(page)
  await line(page, 'echo one-$$')
  const rows = overlay(page).locator('.xterm-rows')
  await expect(rows).toContainText(/one-\d+/)
  const pid = /one-(\d+)/.exec((await rows.textContent()) ?? '')![1]
  await page.keyboard.press('Control+Backquote')
  await expect(overlay(page)).toHaveCount(0)
  await expect(mark(page)).toHaveAccessibleName(/^1 overlay running out of sight/)
  // The tab behind has the keys again.
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
  // The key shows the top one, with the keys, and the same shell is still there.
  await page.keyboard.press('Control+Backquote')
  await expect(typing(page)).toBeFocused()
  await line(page, 'echo two-$$')
  await expect(rows).toContainText(`two-${pid}`)
  // A click on the dim hides them all too; the mark shows them again.
  await page.mouse.click(4, 400)
  await expect(overlay(page)).toHaveCount(0)
  await mark(page).click()
  await expect(typing(page)).toBeFocused()
  await expect(mark(page)).toHaveCount(0)
})

test('an agent’s overlay waits for a click', async ({ page }) => {
  const owner = await daemon.owner()
  // The fake comes first on the daemon's PATH: checked in a shell of this daemon before any agent starts.
  const check = await owner.call('terminal.open', {
    project,
    launch: { kind: 'command', argv: ['sh', '-c', 'echo "which:$(command -v claude)"; exec cat'] },
    title: 'which',
    cols: 100,
    rows: 30,
  })
  await open(page)
  await page.goto(`${daemon.url}/p/${project}/t/${check.terminal}`)
  await expect(page.getByRole('main').locator('.xterm-rows')).toContainText(`which:${join(fake, 'claude')}`)
  await owner.call('terminal.close', { terminal: check.terminal })

  await page.goto(`${daemon.url}/p/${project}`)
  const behind = page.getByRole('main').locator('.xterm')
  await behind.click()
  await owner.call('terminal.open', { project, launch: { kind: 'agent', agent: 'claude' }, cols: 100, rows: 30 })
  await expect(overlay(page)).toBeVisible()
  await expect(overlay(page)).toContainText('from claude · click to type')
  await expect(overlay(page).locator('.xterm-rows')).toContainText('asked')
  // The dialog holds the focus: a key typed now reaches no program, and a space presses no button.
  await expect(overlay(page)).toBeFocused()
  await page.keyboard.type('a ')
  await page.keyboard.press('Enter')
  await expect(overlay(page)).toBeVisible()
  await expect(overlay(page).locator('.xterm-rows')).not.toContainText('got:')
  // A click gives it the keys.
  await overlay(page).locator('.xterm').click()
  await expect(overlay(page)).not.toContainText('click to type')
  await expect(typing(page)).toBeFocused()
  await line(page, 'b')
  await expect(overlay(page).locator('.xterm-rows')).toContainText('got:b')
})

test('a long opener title never pushes ✕ out of the header', async ({ page }) => {
  const owner = await daemon.owner()
  await page.setViewportSize({ width: 700, height: 600 })
  await open(page)
  const title = `user@host: ~/${'a-very-long-path/'.repeat(10)}`
  await owner.call('terminal.open', {
    project,
    launch: {
      kind: 'command',
      argv: ['sh', '-c', `AGENTLOFT_DATA_DIR='${daemon.dataDir}' aloft overlay --title Q -- cat; exec cat`],
    },
    title,
    cols: 100,
    rows: 30,
  })
  await expect(overlay(page)).toBeVisible()
  await expect(overlay(page)).toContainText('click to type')
  const fx = await overlay(page).locator('.fh .fx').last().boundingBox()
  const box = await overlay(page).locator('.fh').first().boundingBox()
  expect(fx!.x + fx!.width).toBeLessThanOrEqual(box!.x + box!.width)
  // Nothing in the header spills past either end of it.
  for (const part of await overlay(page).locator('.fh').first().locator('> *').all()) {
    const b = await part.boundingBox()
    if (!b) continue
    expect(b.x).toBeGreaterThanOrEqual(box!.x - 1)
    expect(b.x + b.width).toBeLessThanOrEqual(box!.x + box!.width + 1)
  }
})
test('another window’s overlay only shows in the mark', async ({ page }) => {
  await open(page)
  const owner = await daemon.owner()
  await owner.call('overlay.open', { project, launch: { kind: 'shell' }, title: 'Elsewhere', cols: 100, rows: 30 })
  await expect(mark(page)).toHaveAccessibleName(/^1 overlay running out of sight: Elsewhere/)
  await expect(overlay(page)).toHaveCount(0)
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
})

test('sizes are the opener’s or the setting’s', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 })
  await open(page)
  const owner = await daemon.owner()
  await owner.call('overlay.open', { project, launch: { kind: 'shell' }, title: 'Sixty', size: 60, cols: 100, rows: 30 })
  await mark(page).click()
  await expect(overlay(page)).toBeVisible()
  // Measured once the opening animation is over.
  await expect.poll(async () => Math.round((await overlay(page).boundingBox())!.width)).toBe(720)
  await overlay(page).getByRole('button', { name: 'Close Sixty (ends it)' }).click()
  await expect(overlay(page)).toHaveCount(0)
  await owner.call('settings.set', { key: 'overlaySize', value: 70 })
  await quick(page)
  await expect.poll(async () => Math.round((await overlay(page).boundingBox())!.width)).toBe(840)
})

test('the mark counts what is out of sight', async ({ page }) => {
  await open(page)
  const owner = await daemon.owner()
  await owner.call('overlay.open', { project, launch: { kind: 'shell' }, title: 'One', cols: 100, rows: 30 })
  await owner.call('overlay.open', { project, launch: { kind: 'shell' }, title: 'Two', cols: 100, rows: 30 })
  await expect(mark(page)).toHaveAccessibleName('2 overlays running out of sight: One, Two. Show them')
  await expect(mark(page)).toHaveText('2')
  await mark(page).click()
  await expect(overlay(page)).toHaveAccessibleName('Two')
  await expect(mark(page)).toHaveCount(0)
})

test('axe finds nothing with an overlay open', async ({ page }) => {
  await open(page)
  await quick(page)
  const found = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .exclude('.xterm-screen')
    .analyze()
  expect(found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([])
})
