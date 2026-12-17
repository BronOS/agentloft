// Many terminals on one page: the test page (e2e/harness/) draws one project's layout with the client's real
// TerminalView, focus and ClientView, served by a debug daemon with `--client-dir`, so nothing of it ships. At first:
// eight panes in the selected tab, two in the right panel, one overlay, and the rest as tabs that are not shown.
//
// Another window is a second owner connection over the sdk: it opens, closes and types into terminals for real. Its
// splits, moves and overlays reach the page as the layout it would be sent, played by the page (`harness.remote`):
// the daemon does not move panes or open overlays yet.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { buildPage } from './harness/build.ts'
import { startDaemon, type HarnessDaemon } from './harness/daemon.ts'

test.use({ viewport: { width: 1600, height: 1000 } })

let out: string
let daemon: HarnessDaemon
/** Another window. */
let other: Client
let projects = 0

test.beforeAll(async () => {
  test.setTimeout(180_000)
  out = mkdtempSync(join(tmpdir(), 'al-harness-'))
  buildPage(out)
  daemon = await startDaemon(out)
  other = await daemon.owner()
})

test.afterAll(async () => {
  await daemon?.stop()
  if (out) rmSync(out, { recursive: true, force: true })
})

/** A new project with `n` shells, opened by the other window, in order. */
async function seed(n: number): Promise<{ project: ProjectId; ts: number[] }> {
  const folder = join(dirname(daemon.folder), `p${++projects}`)
  mkdirSync(folder, { recursive: true })
  const project = (await other.call('project.add', { folder })).id
  const ts: number[] = []
  for (let i = 0; i < n; i++) ts.push(await open(project))
  return { project, ts }
}

const open = async (project: ProjectId) =>
  (await other.call('terminal.open', { project, launch: { kind: 'shell' }, cols: 120, rows: 40 })).terminal

const attached = new Set<number>()
/** The other window types `data` into `terminal` (input needs an attachment first). */
async function say(terminal: number, data: string) {
  if (!attached.has(terminal)) {
    await other.call('terminal.attach', { terminal, cols: 120, rows: 40 })
    attached.add(terminal)
  }
  await other.call('terminal.input', { terminal, data })
}

type Sent = { method: string; params: { terminal?: number; data?: string } }

/** What the page sends the daemon, from its first frame: watched before the page loads. */
function wire(page: Page) {
  const sent: Sent[] = []
  page.on('websocket', (ws) => {
    ws.on('framesent', (f) => {
      if (typeof f.payload !== 'string') return
      const m = JSON.parse(f.payload) as { type?: string } & Sent
      if (m.type === 'request') sent.push({ method: m.method, params: m.params ?? {} })
    })
  })
  const of = (method: string, terminal: number) => sent.filter((s) => s.method === method && s.params.terminal === terminal)
  return {
    count: (method: string, terminal: number) => of(method, terminal).length,
    /** Everything the page typed into `terminal`, in order. */
    input: (terminal: number) =>
      of('terminal.input', terminal)
        .map((s) => s.params.data ?? '')
        .join(''),
  }
}

/** Opens the test page on `project` and waits until every terminal on screen shows its shell. */
async function show(page: Page, project: ProjectId) {
  await page.goto(await daemon.link({ project }))
  await page.waitForFunction(() => window.harness?.ready() || window.harness?.error)
  expect(await page.evaluate(() => window.harness.error)).toBeNull()
}

const text = (page: Page, t: number) => page.evaluate((id) => window.harness.text(id) ?? '', t)
const pane = (page: Page, t: number) => page.locator(`.pane[data-terminal="${t}"]`)
/** The browser's focus is in `t`'s terminal. */
const typingIn = (page: Page, t: number) =>
  page.evaluate((id) => !!document.activeElement?.closest(`.pane[data-terminal="${id}"]`), t)

/** `a` is `b` with some characters left out: every byte of `a` was typed, in this order. */
function within(a: string, b: string): boolean {
  let j = 0
  for (const ch of a) {
    j = b.indexOf(ch, j)
    if (j < 0) return false
    j++
  }
  return true
}

/** A line of `t`'s own: the shell works out the number, so the line differs from the command typed. */
const mark = (t: number) => `mark-${t}-42`
const echo = (t: number) => say(t, `echo mark-${t}-$((6*7))\n`)
/** The lines of `s` the counting loop printed. */
const rows = (s: string) => s.split('\n').filter((l) => /^row-\d+$/.test(l))
/** Bracketed paste's markers, which a shell that asks for them gets around a paste. */
const BRACKETS = new RegExp(String.raw`\x1b\[20[01]~`, 'g')

test('typing survives what another window does', async ({ page }) => {
  const w = wire(page)
  const { project, ts } = await seed(13)
  const [t1, t2, t11, t12] = [ts[0]!, ts[1]!, ts[10]!, ts[11]!]
  await show(page, project)
  // The person works in the grid: the overlay goes to a tab first.
  await page.evaluate((id) => window.harness.remote.tab(id), t11)
  await pane(page, t1).click()
  await expect.poll(() => typingIn(page, t1)).toBe(true)
  expect(await page.evaluate(() => window.harness.focus())).toBe(t1)

  let typed = ''
  const type = async (s: string) => {
    typed += s
    await page.keyboard.type(s)
  }
  const keys = () => page.evaluate(() => window.harness.focus())

  // Each change starts while the person types, and the person goes on typing after it.
  const close = other.call('terminal.close', { terminal: t2 })
  await type('aaaaaaaaaaaa')
  await close
  await expect.poll(() => page.evaluate((id) => window.harness.onScreen().includes(id), t2)).toBe(false)
  expect(await keys()).toBe(t1)
  await type('bbbbbbbbbbbb')

  // A split: a terminal from the tab row opens beside T1, so T1's pane is drawn anew.
  const split = page.evaluate(([t, a]) => window.harness.remote.beside(t!, a!, 'down'), [t12, t1])
  await type('cccccccccccc')
  await split
  await expect.poll(() => typingIn(page, t1)).toBe(true)
  expect(await keys()).toBe(t1)
  await type('dddddddddddd')

  // T1 itself moves to the right panel.
  const move = page.evaluate((id) => window.harness.remote.dock(id, 'right'), t1)
  await type('eeeeeeeeeeee')
  await move
  await expect.poll(() => page.evaluate((id) => !!document.querySelector(`.right .pane[data-terminal="${id}"]`), t1)).toBe(true)
  await expect.poll(() => typingIn(page, t1)).toBe(true)
  expect(await keys()).toBe(t1)
  await type('ffffffffffff')

  // An overlay from the other window: it takes the screen, never the keys.
  const opened = open(project)
  await type('gggggggggggg')
  const t14 = await opened
  await page.evaluate(([t, c]) => window.harness.remote.overlay(t!, { kind: 'client', connection: c! }), [t14, other.connection])
  await expect(page.locator('dialog.overlay[open]')).toBeVisible()
  await type('hhhhhhhhhhhh')
  expect(await keys()).toBe(t1)
  const gone = other.call('terminal.close', { terminal: t14 })
  await type('iiiiiiiiiiii')
  await gone
  await expect(page.locator('dialog.overlay[open]')).toHaveCount(0)
  await type('jjjjjjjjjjjj')

  // Nothing another window did moved the keys: only the person's one click did.
  expect(await page.evaluate(() => window.harness.focusLog())).toEqual([t1])

  // A person's click, then a last key: once it is in, everything typed before it has been sent.
  await pane(page, t1).click()
  await expect.poll(() => typingIn(page, t1)).toBe(true)
  await type('Z')
  await expect.poll(() => w.input(t1).endsWith('Z')).toBe(true)

  const got = w.input(t1)
  expect(within(got, typed), `T1 got only what was typed, in order: ${got}`).toBe(true)
  // The keys typed after each change that kept T1 on screen reached it.
  for (const run of ['bbbbbbbbbbbb', 'dddddddddddd', 'ffffffffffff']) expect(got).toContain(run)
  for (const t of [...ts, t14].filter((u) => u !== t1)) expect(w.input(t), `t${t} got no keys`).toBe('')
})

test('eleven terminals all draw', async ({ page }) => {
  const warnings: string[] = []
  page.on('console', (m) => {
    if (/too many active webgl contexts/i.test(m.text())) warnings.push(m.text())
  })
  const { project, ts } = await seed(13)
  await show(page, project)
  const shown = await page.evaluate(() => window.harness.onScreen())
  expect(shown).toHaveLength(11)
  for (const t of shown) expect(await page.evaluate((id) => window.harness.renderer(id), t), `t${t} draws with WebGL`).toBe('webgl')

  await Promise.all(ts.map(echo))
  for (const t of shown) await expect.poll(() => text(page, t)).toContain(mark(t))
  for (const t of shown) {
    const own = await text(page, t)
    for (const u of ts.filter((x) => x !== t)) expect(own).not.toContain(mark(u))
  }

  // Four more on screen: fifteen panes, never more than twelve contexts; the rest draw with the DOM renderer.
  const more = [ts[11]!, ts[12]!, await open(project), await open(project)]
  await Promise.all(more.slice(2).map(echo))
  for (const t of more) await page.evaluate((id) => window.harness.remote.dock(id, 'bottom'), t)
  await expect.poll(() => page.evaluate(() => window.harness.onScreen().length)).toBe(15)
  const all = [...shown, ...more]
  for (const t of all) await expect.poll(() => text(page, t)).toContain(mark(t))
  const renderers = await page.evaluate((ids) => ids.map((id) => window.harness.renderer(id)), all)
  const state = async () => JSON.stringify({ renderers, gl: await page.evaluate(() => window.harness.gl()), warnings })
  expect(renderers.filter((r) => r === 'webgl'), await state()).toHaveLength(12)
  for (const [i, t] of all.entries())
    if (renderers[i] === 'dom') expect(await page.evaluate((id) => window.harness.domText(id), t)).toContain(mark(t))
  const gl = await page.evaluate(() => window.harness.gl())
  expect(gl.live).toBeLessThanOrEqual(12)
  expect(gl.peak).toBeLessThanOrEqual(12)

  // A context the browser takes back: that terminal draws the same text with the DOM renderer.
  const lost = all[renderers.indexOf('webgl')]!
  expect(await page.evaluate((id) => window.harness.loseContext(id), lost)).toBe(true)
  await expect.poll(() => page.evaluate((id) => window.harness.renderer(id), lost), { timeout: 15_000 }).toBe('dom')
  await expect.poll(() => page.evaluate((id) => window.harness.domText(id), lost)).toContain(mark(lost))
  expect((await page.evaluate(() => window.harness.gl())).peak).toBeLessThanOrEqual(12)
  expect(warnings).toEqual([])
})

test('a moved terminal keeps its screen', async ({ page }) => {
  const { project, ts } = await seed(13)
  await show(page, project)
  const t = ts[4]!
  // Output that keeps coming while the terminal moves; the program paces it, not the test.
  await say(t, 'i=0; while [ $i -lt 20 ]; do i=$((i+1)); echo row-$i; sleep 0.1; done; echo done-$((40+2))\n')
  await expect.poll(async () => rows(await text(page, t)).length).toBeGreaterThanOrEqual(3)

  // From the grid to the right panel, then to the overlay: each is a new pane, drawn from a snapshot.
  await page.evaluate((id) => window.harness.remote.dock(id, 'right'), t)
  await expect.poll(() => page.evaluate((id) => !!document.querySelector(`.right .pane[data-terminal="${id}"] .xterm`), t)).toBe(true)
  await expect.poll(async () => rows(await text(page, t)).length).toBeGreaterThanOrEqual(10)
  await page.evaluate(([id, c]) => window.harness.remote.overlay(id!, { kind: 'client', connection: c! }), [t, other.connection])
  await expect.poll(() => page.evaluate((id) => !!document.querySelector(`dialog.overlay .pane[data-terminal="${id}"] .xterm`), t)).toBe(true)
  await expect.poll(() => text(page, t)).toContain('done-42')

  const want = Array.from({ length: 20 }, (_, i) => `row-${i + 1}`)
  expect(rows(await text(page, t)), 'every line once, in order').toEqual(want)
  expect(await page.evaluate((id) => window.harness.views(id), t)).toBe(1)
  expect(await page.evaluate(() => window.harness.moved())).toEqual([t, t])
})

test('only what is seen is attached', async ({ page }) => {
  const w = wire(page)
  const { project, ts } = await seed(13)
  await show(page, project)
  const shown = await page.evaluate(() => window.harness.onScreen())
  const hidden = ts.filter((t) => !shown.includes(t))
  expect(shown).toHaveLength(11)
  expect(hidden).toHaveLength(2)
  for (const t of shown) expect(w.count('terminal.attach', t), `t${t} on screen`).toBe(1)
  for (const t of hidden) expect([w.count('terminal.attach', t), w.count('terminal.detach', t)], `t${t} hidden`).toEqual([0, 0])

  // A person picks a hidden tab: it is attached, the eight it hides are let go, and none is attached again.
  const [pick, still] = hidden as [number, number]
  const grid = ts.slice(0, 8)
  await page.evaluate((id) => window.harness.show(id), pick)
  await expect.poll(() => text(page, pick)).not.toBe('')
  for (const t of grid) await expect.poll(() => w.count('terminal.detach', t), `t${t} let go`).toBe(1)
  expect(w.count('terminal.attach', pick)).toBe(1)
  expect(w.count('terminal.attach', still)).toBe(0)
  for (const t of shown) expect(w.count('terminal.attach', t)).toBe(1)
})

test('a paste arrives once', async ({ page, context }) => {
  const w = wire(page)
  const { project, ts } = await seed(13)
  await show(page, project)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: daemon.url })
  await page.evaluate((id) => window.harness.remote.tab(id), ts[10]!)
  const t = ts[2]!
  await pane(page, t).click()
  await expect.poll(() => typingIn(page, t)).toBe(true)
  await page.evaluate(() => {
    const counted = window as unknown as { pastes: number }
    counted.pastes = 0
    document.addEventListener('paste', () => counted.pastes++, { capture: true })
  })
  const pastes = () => page.evaluate(() => (window as unknown as { pastes: number }).pastes)

  const chords = { cmd: 'Meta+KeyV', ctrl: 'Control+Shift+KeyV', ctrlShift: 'Control+Shift+KeyV' } as const
  for (const [preset, chord] of Object.entries(chords) as [keyof typeof chords, string][]) {
    const marker = `pasted-${preset}-${Math.random().toString(36).slice(2, 8)}`
    await page.evaluate((p) => window.harness.preset(p), preset)
    await page.evaluate((m) => navigator.clipboard.writeText(m), marker)
    const from = w.input(t).length
    const before = await pastes()
    await page.keyboard.press(chord)
    // The browser pastes on the key where its platform does (Ctrl+Shift+V here); where it does not (⌘V off a Mac),
    // the paste event a Mac's browser sends after the key is handed over as it would be.
    if ((await pastes()) === before)
      await page.evaluate((m) => {
        const data = new DataTransfer()
        data.setData('text/plain', m)
        document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
      }, marker)
    expect(await pastes(), `${preset}: one paste event`).toBe(before + 1)
    // A last key: once it is in, the paste has been sent, as often as it will be.
    await page.keyboard.type('#')
    await expect.poll(() => w.input(t).slice(from).endsWith('#')).toBe(true)
    // Bracketed paste's markers are the terminal's, not the person's bytes.
    const got = w.input(t).slice(from).replace(BRACKETS, '')
    expect(got, `${preset}: the paste, once, and nothing of the key`).toBe(`${marker}#`)
    await expect.poll(async () => (await text(page, t)).split(marker).length - 1, `${preset}: on screen once`).toBe(1)
  }
})
