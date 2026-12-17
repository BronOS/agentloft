// Goal 8: two windows on one project share the layout and nothing else. The tree, its order and names are the daemon's;
// which tab is selected, which member a group shows, which pane has the focus and how big each pane is belong to each
// window. Keys move only by a person's act in that window: whatever another window or client does, a key typed here
// lands in the terminal it was typed into, or nowhere.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Page } from '@playwright/test'
import { startDaemon, type Daemon } from '../fixture.ts'
import { signIn } from '../pages.ts'
import { expect, test, textTerminals } from './helpers.ts'
import {
  caret,
  catTo,
  ctrlKeysEverywhere,
  fileEndingWith,
  freshProject,
  layoutOf,
  menu,
  open,
  pane,
  panes,
  tabRow,
  textOf,
  topOf,
  typeInto,
  untilLayout,
} from './layout-helpers.ts'

let daemon: Daemon
let owner: Client
test.beforeAll(async () => {
  daemon = await startDaemon()
  owner = await daemon.owner()
  await ctrlKeysEverywhere(owner)
})
test.afterAll(() => daemon?.stop())

/** A split t1 | t2 and a group of t3 with t4, made over the sdk. */
async function splitAndGroup(name: string) {
  const p = await freshProject(daemon, owner, name, 4)
  const [t1, t2, t3, t4] = p.tabs as [TerminalId, TerminalId, TerminalId, TerminalId]
  await owner.call('layout.move', {
    project: p.project,
    item: { kind: 'terminal', terminal: t2 },
    to: { kind: 'beside', pane: t1, side: 'right' },
  })
  await owner.call('layout.move', {
    project: p.project,
    item: { kind: 'terminal', terminal: t4 },
    to: { kind: 'into', target: { kind: 'terminal', terminal: t3 } },
  })
  return { project: p.project, t1, t2, t3, t4 }
}

const width = async (page: Page, title: string) => (await pane(page, title).boundingBox())!.width

test('two windows on one layout, each with its own focus, shown member and sizes', async ({ browser }) => {
  const s = await splitAndGroup('two-devices')
  // Two browsers: two devices, so nothing in one's storage reaches the other.
  const [ca, cb] = [await browser.newContext(), await browser.newContext()]
  await textTerminals(ca)
  await textTerminals(cb)
  const [a, b] = [await ca.newPage(), await cb.newPage()]
  for (const page of [a, b]) {
    await signIn(page, daemon)
    await page.goto(`${daemon.url}/p/${s.project}/t/${s.t1}`)
    await expect(panes(page)).toHaveCount(2)
  }

  // A: focus t2's pane, make t1's pane wider with the splitter's keys, show t4 in the group.
  await typeInto(a, pane(a, 't2'), 'echo a-was-here')
  const evenA = await width(a, 't1')
  await a.getByRole('separator', { name: /^Resize/ }).focus()
  for (let i = 0; i < 6; i++) await a.keyboard.press('ArrowRight')
  await expect.poll(() => width(a, 't1')).toBeGreaterThan(evenA + 20)
  const wideA = await width(a, 't1')
  await caret(a, 'group').click()
  await menu(a).getByRole('menuitemradio', { name: /t4/ }).click()
  // Back to the split by its address: a terminal named there wins, so t2 keeps the focus.
  await a.goto(`${daemon.url}/p/${s.project}/t/${s.t2}`)

  // B still has even panes and its own focus; its group still shows t3.
  expect(Math.abs((await width(b, 't1')) - (await width(b, 't2')))).toBeLessThan(4)
  await typeInto(b, pane(b, 't1'), 'echo b-was-here')
  await expect(textOf(pane(b, 't1'))).toContainText('b-was-here')
  await expect(textOf(pane(b, 't2'))).toContainText('a-was-here')
  await caret(b, 'group').click()
  await expect(menu(b).getByRole('menuitemradio', { name: /t3/ })).toHaveAttribute('aria-checked', 'true')
  await b.keyboard.press('Escape')

  // A change to the shared layout from B (a rename) reaches A, and leaves A's view as it was.
  const split = topOf((await layoutOf(owner, s.project)).layout, s.t1)!
  if (split.kind !== 'split') throw new Error('t1 is not in a split')
  await owner.call('layout.rename', { project: s.project, node: split.id, name: 'pair' })
  await expect(tabRow(a).getByRole('tab', { name: /pair/ })).toBeVisible()
  await expect(tabRow(b).getByRole('tab', { name: /pair/ })).toBeVisible()
  expect(await width(a, 't1')).toBeCloseTo(wideA, -1)
  expect(Math.abs((await width(b, 't1')) - (await width(b, 't2')))).toBeLessThan(4)
  await caret(a, 'group').click()
  await expect(menu(a).getByRole('menuitemradio', { name: /t4/ })).toHaveAttribute('aria-checked', 'true')
  await a.keyboard.press('Escape')

  // Each window keeps its own focused pane: the split's list marks t2 in A and t1 in B.
  await caret(a, 'split').click()
  await expect(menu(a).getByRole('menuitemradio', { name: /t2/ })).toContainText(/focused/)
  await expect(menu(a).getByRole('menuitemradio', { name: /t1/ })).not.toContainText(/focused/)
  await a.keyboard.press('Escape')
  await caret(b, 'split').click()
  await expect(menu(b).getByRole('menuitemradio', { name: /t1/ })).toContainText(/focused/)
  await expect(menu(b).getByRole('menuitemradio', { name: /t2/ })).not.toContainText(/focused/)
  await b.keyboard.press('Escape')
  await ca.close()
  await cb.close()
})

test('two pages of one browser keep their own focus and selection', async ({ context }) => {
  const s = await splitAndGroup('one-device')
  const [a, b] = [await context.newPage(), await context.newPage()]
  await signIn(a, daemon)
  await a.goto(`${daemon.url}/p/${s.project}/t/${s.t1}`)
  await b.goto(`${daemon.url}/p/${s.project}/t/${s.t3}`)
  await expect(panes(a)).toHaveCount(2)

  // A on the split's t2 pane, B on the group: a key typed in either lands in that page's own terminal.
  await typeInto(a, pane(a, 't2'), 'echo from-a')
  await typeInto(b, b.getByRole('tabpanel'), 'echo from-b')
  await expect(textOf(pane(a, 't2'))).toContainText('from-a')
  await expect(b.getByRole('tabpanel')).toContainText('from-b')
  await expect(textOf(pane(a, 't2'))).not.toContainText('from-b')
  await expect(textOf(pane(a, 't1'))).not.toContainText('from-')

  // A selects another tab: B's selection stays where it was.
  await tabRow(a).getByRole('tab', { name: /t3/ }).click()
  await expect(b).toHaveURL(new RegExp(`/t/${s.t3}$`))
  await expect(b.getByRole('tabpanel')).toContainText('from-b')
  await b.keyboard.type('echo b-still')
  await b.keyboard.press('Enter')
  await expect(b.getByRole('tabpanel')).toContainText('b-still')
})

test('typing survives what another window does: every byte lands in its terminal or nowhere', async ({ page }) => {
  const p = await freshProject(daemon, owner, 'typing', 0)
  const file = (name: string) => join(daemon.home, `${name}.out`)
  const read = (name: string) => {
    try {
      return readFileSync(file(name), 'utf8')
    } catch {
      return null
    }
  }
  // Every terminal writes what it gets to a file of its own, so where a key landed is plain to see.
  const t1 = await open(owner, p.project, 'T1', { launch: catTo(file('t1')) })
  const t2 = await open(owner, p.project, 'T2', { launch: catTo(file('t2')) })
  const t3 = await open(owner, p.project, 'T3', { launch: catTo(file('t3')) })

  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.project}/t/${t1}`)
  await page.getByRole('tabpanel').locator('.xterm').click()
  const first = 'abcde'
  await page.keyboard.type(first)
  await fileEndingWith(() => read('t1'), first, 'the first keys reach T1')

  // The other client acts between keys: splits T2 beside T1, moves T1 out to the end, closes T3, opens an overlay.
  const acts: Array<() => Promise<unknown>> = [
    () =>
      owner.call('layout.move', {
        project: p.project,
        item: { kind: 'terminal', terminal: t2 },
        to: { kind: 'beside', pane: t1, side: 'right' },
      }),
    () =>
      owner.call('layout.move', { project: p.project, item: { kind: 'terminal', terminal: t1 }, to: { kind: 'tab' } }),
    () => owner.call('terminal.close', { terminal: t3 }),
    () =>
      owner.call('overlay.open', {
        project: p.project,
        launch: catTo(file('ov')),
        title: 'from elsewhere',
        cols: 80,
        rows: 24,
      }),
  ]
  const stream = 'fghijklmnopqrstuvwxyz0123456789'
  for (const [i, c] of [...stream].entries()) {
    await page.keyboard.type(c)
    if (i % 7 === 3) await acts.shift()?.()
  }
  expect(acts).toHaveLength(0)
  await untilLayout(owner, p.project, (l) => l.overlays.length === 1, 'the overlay is open')

  // The overlay came from another connection: it only adds to this window's mark and has not taken the keys. A click on
  // T1 is a person's act: the keys are there again, and a last key closes the stream.
  await tabRow(page).getByRole('tab', { name: /T1/ }).click()
  await page.getByRole('tabpanel').locator('.xterm').click()
  await page.keyboard.type('Z')
  const got = await fileEndingWith(() => read('t1'), 'Z', 'the last key reaches T1')

  // What T1 got is the typed stream in order, perhaps with keys left out, and nothing else.
  const typed = first + stream + 'Z'
  let at = 0
  for (const c of got) {
    at = typed.indexOf(c, at)
    expect(at, `"${got}" is a subsequence of "${typed}"`).toBeGreaterThanOrEqual(0)
    at++
  }
  // No other terminal got a byte.
  for (const other of ['t2', 't3', 'ov']) expect(read(other) ?? '', other).toBe('')
})
