// Goal 10: overlays. A stack of centred terminals over the window, like modal windows: only the top one shows. The
// overlay key (Ctrl+`) hides them all (they keep running, the bar marks them) and shows the top one again; with none
// open it opens the quick terminal. ✕ or the program's own end closes the top one and shows the next. Esc belongs to
// the program. `aloft overlay` typed in a tab pops one up without the keys, and its buttons answer the caller. After a
// daemon restart the overlays are gone and the key opens a fresh quick terminal.

import type { Client } from '@agentloft/sdk/client.ts'
import type { TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { keyLog } from '../keylog.ts'
import { BIN, expect, test } from './helpers.ts'
import {
  addEntries,
  ctrlKeysEverywhere,
  freshProject,
  layoutOf,
  mark,
  overlay,
  tabOf,
  textOf,
  untilLayout,
} from './layout-helpers.ts'

keyLog(test)

const KEY = 'Control+Backquote'

let daemon: Daemon
let owner: Client
let project: string
let t1: TerminalId
test.beforeAll(async () => {
  daemon = await startDaemon()
  owner = await daemon.owner()
  ctrlKeysEverywhere(daemon)
  const p = await freshProject(daemon, owner, 'harbor', 1)
  project = p.project
  t1 = p.tabs[0]!
  // A second overlay entry with a key of its own (Alt+Shift+L: no core key, and no ⌘ for a scheme to change).
  await addEntries(owner, {
    id: 'qa-second',
    label: 'second',
    launch: { kind: 'shell' },
    scope: 'all',
    place: 'overlay',
    shortcut: { code: 'KeyL', ctrl: false, alt: true, shift: true, meta: false },
  })
})
test.afterAll(() => daemon?.stop())
test.beforeEach(async ({ page }) => {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}/t/${t1}`)
  await page.getByRole('tabpanel').locator('.xterm').click()
})
test.afterEach(async () => {
  // Each test starts with no overlay: close what is left over the sdk.
  for (const o of (await layoutOf(owner, project)).layout.overlays)
    await owner.call('overlay.close', { terminal: o.terminal })
  await untilLayout(owner, project, (l) => l.overlays.length === 0, 'no overlay left')
})

const tabText = (page: Page) => textOf(page.getByRole('tabpanel'))
async function type(page: Page, line: string) {
  await page.keyboard.type(line)
  await page.keyboard.press('Enter')
}

test('the quick terminal: opened, hidden, marked, shown, and Ctrl+D closes it', async ({ page }) => {
  // Nothing open: the key opens the quick terminal, with the keys.
  await page.keyboard.press(KEY)
  const quick = overlay(page, 'Quick terminal')
  await expect(quick).toBeVisible()
  await type(page, 'echo quick-$((6*7))')
  await expect(textOf(quick)).toContainText('quick-42')
  const opened = await untilLayout(owner, project, (l) => l.overlays.length === 1, 'one overlay')
  const q = opened.overlays[0]!
  expect(q.entry).toBe('quick')
  await expect(tabText(page)).not.toContainText('quick-42')

  // Shown: the key hides it. It keeps running and the bar marks it.
  await page.keyboard.press(KEY)
  await expect(quick).toBeHidden()
  await expect(mark(page)).toBeVisible()
  await expect(mark(page)).toHaveAccessibleName(/^1 overlay running out of sight/)
  expect((await tabOf(owner, q.terminal))?.state.kind).toBe('running')
  expect((await layoutOf(owner, project)).layout.overlays.map((o) => o.terminal)).toEqual([q.terminal])

  // The mark shows it again, the same program, with the keys.
  await mark(page).click()
  await expect(quick).toBeVisible()
  await expect(textOf(quick)).toContainText('quick-42')
  await type(page, 'echo again-$$')
  await expect(textOf(quick)).toContainText('again-')

  // Hidden and shown by the key too.
  await page.keyboard.press(KEY)
  await expect(quick).toBeHidden()
  await page.keyboard.press(KEY)
  await expect(quick).toBeVisible()

  // Ctrl+D ends the shell: the overlay closes itself, the mark is gone, and the keys go back to the tab.
  await page.keyboard.press('Control+KeyD')
  await expect(quick).toBeHidden()
  await untilLayout(owner, project, (l) => l.overlays.length === 0, 'the quick terminal closed')
  expect(await tabOf(owner, q.terminal)).toBeUndefined()
  await expect(mark(page)).toHaveCount(0)
  await type(page, 'echo tab-$((6*7))')
  await expect(tabText(page)).toContainText('tab-42')
})

// The page's next frame is held back, as on a busy computer: what is typed in it has a terminal all the same.
test('what is typed at once after the last overlay goes reaches the tab, once and in order', async ({ page }) => {
  const frames = (held: boolean) =>
    page.evaluate((hold) => {
      const w = window as Window & { heldFrames?: { real: typeof requestAnimationFrame; waiting: FrameRequestCallback[] } }
      if (hold) {
        w.heldFrames = { real: w.requestAnimationFrame, waiting: [] }
        w.requestAnimationFrame = (f) => w.heldFrames!.waiting.push(f)
      } else {
        const { real, waiting } = w.heldFrames!
        w.requestAnimationFrame = real
        for (const f of waiting) real.call(w, f)
      }
    }, held)
  const quick = overlay(page, 'Quick terminal')
  const goes = { hidden: () => page.keyboard.press(KEY), ended: () => page.keyboard.press('Control+KeyD') }
  await page.keyboard.press(KEY)
  await expect(quick).toBeVisible()
  await type(page, 'echo up-$((6*7))')
  await expect(textOf(quick)).toContainText('up-42')
  await page.keyboard.press(KEY)
  await expect(quick).toBeHidden()
  for (const how of ['hidden', 'ended'] as const) {
    // Shown by its mark, which is gone while the overlay shows: the browser has nothing to give the focus back to.
    await mark(page).click()
    await expect(quick).toBeVisible()
    await frames(true)
    await goes[how]()
    await expect(quick).toBeHidden()
    await type(page, `echo ${how}-$((6*7))`)
    await frames(false)
    await expect(tabText(page)).toContainText(`${how}-42`)
  }

  // Closed from elsewhere, the keys are nobody's until a click: not the tab's either.
  await page.keyboard.press(KEY)
  await expect(quick).toBeVisible()
  await expect.poll(async () => (await layoutOf(owner, project)).layout.overlays.length).toBe(1)
  await frames(true)
  await owner.call('overlay.close', { terminal: (await layoutOf(owner, project)).layout.overlays[0]!.terminal })
  await expect(quick).toBeHidden()
  await type(page, 'echo nobody')
  await frames(false)
  await page.getByRole('tabpanel').locator('.xterm').click()
  await type(page, 'echo after-$((6*7))')
  await expect(tabText(page)).toContainText('after-42')
  await expect(tabText(page)).not.toContainText('nobody')
})

test('two overlays: only the top one shows, and ✕ brings back the one under it', async ({ page }) => {
  await page.keyboard.press(KEY)
  const quick = overlay(page, 'Quick terminal')
  await expect(quick).toBeVisible()
  await type(page, 'echo under-$((6*7))')
  await expect(textOf(quick)).toContainText('under-42')

  // Another overlay entry's key opens it over the quick terminal, with the keys; only it shows.
  await page.keyboard.press('Alt+Shift+KeyL')
  const second = overlay(page, 'second')
  await expect(second).toBeVisible()
  await expect(quick).toBeHidden()
  const both = await untilLayout(owner, project, (l) => l.overlays.length === 2, 'two overlays')
  expect(both.overlays.map((o) => o.entry)).toEqual(['quick', 'qa-second'])
  await type(page, 'echo over-$((6*7))')
  await expect(textOf(second)).toContainText('over-42')

  // ✕ ends the top one; the quick terminal is back, as it was, and gets the keys.
  await second.getByRole('button', { name: 'Close second (ends it)' }).click()
  await expect(second).toBeHidden()
  await expect(quick).toBeVisible()
  await expect(textOf(quick)).toContainText('under-42')
  const left = await untilLayout(owner, project, (l) => l.overlays.length === 1, 'one overlay left')
  expect(left.overlays[0]!.entry).toBe('quick')
  expect(await tabOf(owner, both.overlays[1]!.terminal)).toBeUndefined()
  await type(page, 'echo back-$((6*7))')
  await expect(textOf(quick)).toContainText('back-42')
})

test('Esc reaches the program in an overlay, and the overlay stays', async ({ page }) => {
  await page.keyboard.press(KEY)
  const quick = overlay(page, 'Quick terminal')
  await expect(quick).toBeVisible()
  // od shows each byte it reads: Esc arrives as 033. It prints a short line only at the end of its input: Ctrl+D.
  // Keys typed while the shell still reads its own line can be lost, so they wait until "ready" is printed: only the
  // running command prints that word (its typed line reads "r%sy ead").
  await type(page, "printf 'r%sy\\n' ead; od -c")
  await expect(textOf(quick)).toContainText('ready')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Control+KeyD')
  await expect(textOf(quick)).toContainText('033')
  await expect(quick).toBeVisible()
})

test('aloft overlay --wait typed in a tab pops up without the keys, and a press answers the caller', async ({
  page,
}) => {
  // No data folder given: `aloft` in a tab reaches the daemon that runs the tab, even a throwaway one.
  await type(page, `'${BIN}/aloft' overlay --title Review --wait --button done=Done -- cat`)
  const review = overlay(page, 'Review')
  await expect(review).toBeVisible()
  await expect(review).toContainText('click to type')
  const l = await untilLayout(owner, project, (x) => x.overlays.length === 1, 'the overlay is open')
  const o = l.overlays[0]!
  expect(o.opener).toEqual({ kind: 'agent', terminal: t1 })
  // One JSON line each: what it opened, then what ended the wait (spacing is JSON's own business).
  await expect(tabText(page)).toContainText(new RegExp(`\\{"terminal": ?${o.terminal}\\}`))

  // Without the keys: typing reaches neither the overlay's program nor the tab behind it.
  await page.keyboard.type('lost')
  // A click inside is a person's act: now the keys are there.
  await review.locator('.xterm').click()
  await type(page, 'kept')
  await expect(textOf(review)).toContainText('kept')
  await expect(textOf(review)).not.toContainText('lost')

  // A press is an event to the caller: `aloft` prints it and exits; the program goes on.
  await review.getByRole('button', { name: 'Done' }).click()
  await expect(tabText(page)).toContainText(/\{"button": ?"done"\}/)
  expect((await tabOf(owner, o.terminal))?.state.kind).toBe('running')
  await expect(review).toBeVisible()
  // The tab behind got none of the keys typed while the overlay had none.
  await expect(tabText(page)).not.toContainText('lost')

  // The caller closes it.
  await owner.call('overlay.close', { terminal: o.terminal })
  await expect(review).toBeHidden()
})

test('after a daemon restart the overlays are gone, and the key opens a new quick terminal', async ({ page }) => {
  await page.keyboard.press(KEY)
  await expect(overlay(page, 'Quick terminal')).toBeVisible()
  const before = (await untilLayout(owner, project, (l) => l.overlays.length === 1, 'one overlay')).overlays[0]!
    .terminal

  await daemon.restart()
  owner = await daemon.owner()

  expect((await layoutOf(owner, project)).layout.overlays).toEqual([])
  expect(await tabOf(owner, before)).toBeUndefined()
  await expect(page.getByText('Reconnecting to agentloft…')).toBeHidden({ timeout: 20_000 })
  await expect(overlay(page, 'Quick terminal')).toBeHidden()
  await expect(mark(page)).toHaveCount(0)

  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.press(KEY)
  await expect(overlay(page, 'Quick terminal')).toBeVisible()
  const fresh = (await untilLayout(owner, project, (l) => l.overlays.length === 1, 'a new one')).overlays[0]!.terminal
  expect(fresh).not.toBe(before)
  await type(page, 'echo new-$((6*7))')
  await expect(textOf(overlay(page, 'Quick terminal'))).toContainText('new-42')
})
