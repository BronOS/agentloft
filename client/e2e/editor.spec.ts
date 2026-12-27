// The SDK's editor (`/sdk/1/editor.js`) in a plugin's page, under the page's own rules: its looks and languages, keys that
// stay the window's, a file's bytes around one changed word, and a text from the disk under the caret. The plugin here is
// the smallest one, with an extension of its own: a mark on every line that says TODO.

import AxeBuilder from '@axe-core/playwright'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { FilesOpenParams, PluginInfo, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { ctrlKeysEverywhere, freshProject, open, panelButton, topTab } from './goals/layout-helpers.ts'
import { linkAndApprove } from './goals/plugin-helpers.ts'
import { paneOf, signIn } from './pages.ts'

let daemon: Daemon
let plugged: PluginInfo | null = null
test.beforeAll(async () => {
  daemon = await startDaemon()
  ctrlKeysEverywhere(daemon)
})
test.afterAll(() => daemon?.stop())

const PAGE = `<!doctype html><html lang="en"><head><title>Editor</title><link rel="stylesheet" href="/sdk/1/al.css">
<style>html, body, main { height: 100%; margin: 0 }</style><script type="module" src="page.js"></script></head><body><main></main></body></html>`
const SCRIPT = `import { view } from '/sdk/1/view.js'
import { createEditor, view as cm } from '/sdk/1/editor.js'
await view.ready
const todo = new cm.MatchDecorator({ regexp: /TODO/g, decoration: cm.Decoration.mark({ class: 'todo' }) })
const marks = cm.ViewPlugin.define((v) => ({ marks: todo.createDeco(v), update(u) { this.marks = todo.updateDeco(u, this.marks) } }), { decorations: (p) => p.marks })
globalThis.editor = createEditor(document.querySelector('main'), { file: view.file, extensions: [marks] })
// An editor of its own on a file of the test's, for what the daemon's files cannot make happen.
globalThis.stub = () => {
  const off = { dispose() {} }
  const box = document.createElement('div')
  document.body.append(box)
  let answer
  const first = new Promise((yes, no) => (answer = { yes, no }))
  const e = createEditor(box, { file: { name: 'c.txt', line: undefined, readOnly: false, text: () => first, edited() {}, onLine: () => off, onChange: () => off } })
  return { e, box, answer }
}
`

const opener = (id: string, files: string[], write: boolean) => ({ id, title: 'Ed', view: 'ed', files, ...(write ? { write } : {}) })

function plugin(): string {
  const dir = join(daemon.home, 'plugins', 'ed')
  mkdirSync(join(dir, 'page'), { recursive: true })
  const manifest = {
    api: 2, id: 'test.ed', name: 'Ed', version: '1.0.0', sdk: '^1.0', scope: 'project', main: 'main.ts', description: 'Changes text.',
    contributes: { views: [{ id: 'ed', page: 'page/index.html', title: 'Ed', hosts: ['file'] }], openers: [opener('ed', ['*'], true), opener('look', ['.look'], false)] },
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'page/index.html'), PAGE)
  writeFileSync(join(dir, 'page/page.js'), SCRIPT)
  writeFileSync(join(dir, 'main.ts'), "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate() {} })\n")
  return dir
}

let n = 0
async function project() {
  const owner = await daemon.owner()
  const name = `ed${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  await open(owner, id, 'lead')
  if (plugged) await owner.call('plugin.enable', { plugin: plugged.id, project: id, on: true })
  else plugged = await linkAndApprove(daemon, plugin(), [id])
  const file = async (path: string, over: Partial<FilesOpenParams> = {}) => paneOf(await owner.call('files.open', { project: id, path, keep: true, ...over }))
  return { id, file, bytes: (path: string) => readFileSync(join(folder, path)), write: (path: string, text: string | Buffer) => writeFileSync(join(folder, path), text) }
}

async function at(page: Page, id: ProjectId, file: number) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}/f/${file}`)
}

const frame = (page: Page) => page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame()
const text = (page: Page) => frame(page).getByRole('textbox', { name: /: text$/ })
const saved = (page: Page) => page.locator('.file output.saved')
const doc = (page: Page) => text(page).evaluate(() => (globalThis as unknown as { editor: { view: { state: { doc: { toString(): string } } } } }).editor.view.state.doc.toString())
const scrolled = (page: Page) => frame(page).locator('.cm-scroller').evaluate((e) => e.scrollTop)

const RETRY = `import { delay } from '../lib/time'

// TODO: read these from the settings
const STEPS = [1, 5, 15, 60]

export async function retry(d, send) {
  for (const seconds of STEPS) {
    if (await send(d)) return { ok: true, tries: d.tries }
    await delay(seconds * 1000)
  }
  return { ok: false, tries: d.tries }
}
`

for (const scheme of ['light', 'dark'] as const) {
  test(`a file in our colours, with the plugin’s own extension and no rule of the page broken: ${scheme}`, async ({ page }) => {
    const broken: string[] = []
    page.on('console', (m) => m.type() === 'error' && broken.push(m.text()))
    page.on('pageerror', (e) => broken.push(String(e)))
    await page.emulateMedia({ colorScheme: scheme })
    const p = await project()
    p.write('retry.ts', RETRY)
    await at(page, p.id, (await p.file('retry.ts', { line: 6 })).id)
    await expect(text(page)).toContainText('export async function retry')
    await expect(frame(page).locator('.todo')).toHaveText('TODO')
    // The keyword has its colour once the language is there.
    const colour = (of: string) => frame(page).locator('.cm-line span', { hasText: new RegExp(`^${of}$`) }).first().evaluate((e) => getComputedStyle(e).color)
    await expect(frame(page).locator('.cm-line span', { hasText: /^export$/ })).toBeVisible()
    expect(await colour('export')).not.toBe(await text(page).evaluate((e) => getComputedStyle(e).color))
    await expect(frame(page).locator('.cm-activeLine')).toContainText('export async function')
    await text(page).click()
    await page.keyboard.press('ControlOrMeta+f')
    await page.keyboard.type('tries')
    await expect(frame(page).getByRole('status')).toHaveText('4 found')
    await page.keyboard.press('Enter')
    await expect(frame(page).getByRole('status')).toHaveText('1 of 4')
    await page.screenshot({ path: test.info().outputPath(`editor-${scheme}.png`) })
    // Before axe, which asks for the page's stylesheets itself.
    expect(broken).toEqual([])
    const { violations } = await new AxeBuilder({ page }).include('.vframe').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((x) => x.html).join(' ')}`)).toEqual([])
  })
}

test('one word changed: every other byte of the file stays', async ({ page }) => {
  const p = await project()
  const cases: [string, string][] = [
    ['crlf-bom.txt', '\ufeffone\r\nword\r\nlast'],
    ['mixed.txt', 'one\nword\r\ntwo\rthree\n\r\nlast\n'],
    ['lf.txt', 'one\nword\n\n'],
    ['tabs.go', 'func a() {\n\tword  \n}'],
  ]
  for (const [name, was] of cases) {
    p.write(name, was)
    await at(page, p.id, (await p.file(name)).id)
    await expect(text(page)).toContainText('word')
    await text(page).click()
    await text(page).evaluate(() => {
      const { view } = (globalThis as unknown as { editor: { view: { state: { doc: { toString(): string } }; dispatch(t: object): void } } }).editor
      const anchor = view.state.doc.toString().indexOf('word')
      view.dispatch({ selection: { anchor, head: anchor + 4 } })
    })
    await page.keyboard.type('other')
    await expect(saved(page)).toHaveText('Saved')
    expect(p.bytes(name).equals(Buffer.from(was.replace('word', 'other'))), name).toBe(true)
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(() => p.bytes(name).equals(Buffer.from(was)), { message: name }).toBe(true)
  }
})

test('a text from the disk leaves the caret, the scroll and the undo', async ({ page }) => {
  const p = await project()
  const lines = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`)
  p.write('long.txt', `${lines.join('\n')}\n`)
  await at(page, p.id, (await p.file('long.txt', { line: 200 })).id)
  await expect(frame(page).locator('.cm-activeLine')).toHaveText('line 200')
  await frame(page).locator('.cm-activeLine').click()
  await page.keyboard.type(' mine')
  await expect(saved(page)).toHaveText('Saved')
  const place = () => frame(page).locator('.cm-activeLine').evaluate((e) => e.getBoundingClientRect().top)
  const before = { place: await place(), scroll: await scrolled(page) }
  lines[199] += ' mine'
  p.write('long.txt', `${['new 1', 'new 2', ...lines.slice(0, 250), 'changed', ...lines.slice(251)].join('\n')}\n`)
  await expect(saved(page)).toHaveText('Changed on disk just now')
  await expect(frame(page).locator('.cm-activeLine')).toHaveText('line 200 mine')
  // The scroll follows the lines that came above in the next frame.
  await expect.poll(async () => Math.abs((await place()) - before.place)).toBeLessThan(2)
  expect(await scrolled(page)).toBeCloseTo(before.scroll + 2 * 19, -1)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(frame(page).locator('.cm-activeLine')).toHaveText('line 200')
  await expect.poll(() => p.bytes('long.txt').toString()).toBe(`${['new 1', 'new 2', ...lines.slice(0, 199), 'line 200', ...lines.slice(200, 250), 'changed', ...lines.slice(251)].join('\n')}\n`)
})

test('the window’s keys stay the window’s, and Tab users get out', async ({ page }) => {
  const p = await project()
  p.write('a.txt', 'one\ntwo\n')
  const f = await p.file('a.txt')
  await at(page, p.id, f.id)
  await text(page).click()
  await expect(text(page)).toBeFocused()
  // Ctrl+J is the bottom panel's; CodeMirror has a key of its own on Ctrl+K and Ctrl+D beside it.
  const was = await panelButton(page, 'Bottom panel').getAttribute('aria-pressed')
  await page.keyboard.press('Control+j')
  await expect(panelButton(page, 'Bottom panel')).not.toHaveAttribute('aria-pressed', was!)
  expect(await doc(page)).toBe('one\ntwo\n')

  await text(page).click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.press('Tab')
  await expect.poll(() => doc(page)).toBe('  one\ntwo\n')
  await expect(text(page)).toBeFocused()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Tab')
  await expect(text(page)).not.toBeFocused()
  expect(await doc(page)).toBe('  one\ntwo\n')

  // Go to line, also by its button: a page's form is never sent.
  await text(page).click()
  await page.keyboard.press('ControlOrMeta+Alt+g')
  await frame(page).getByLabel('Go to line').fill('2')
  await frame(page).getByRole('button', { name: 'Go' }).click()
  await expect(frame(page).locator('.cm-activeLine')).toHaveText('two')
  await expect(text(page)).toBeFocused()

  // Replace, with the pointer: the field keeps the keys, and closing gives them back to the text.
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.type('TWO')
  await frame(page).getByRole('button', { name: 'Match case' }).click()
  await expect(frame(page).getByRole('status')).toHaveText('Nothing found')
  await frame(page).getByRole('button', { name: 'Match case' }).click()
  await expect(frame(page).getByRole('status')).toHaveText('1 found')
  await expect(frame(page).getByRole('textbox', { name: 'Find' })).toBeFocused()
  await frame(page).getByRole('textbox', { name: 'Replace with' }).fill('three')
  await frame(page).getByRole('button', { name: 'Replace all' }).click()
  expect(await doc(page)).toBe('  one\nthree\n')
  await frame(page).getByRole('button', { name: 'Close find' }).click()
  await expect(text(page)).toBeFocused()
})

test('the text has the keys when the person opens its file, and a file that cannot be read says so', async ({ page }) => {
  const p = await project()
  p.write('a.txt', 'one\n')
  p.write('b.txt', 'two\n')
  const a = await p.file('a.txt')
  await p.file('b.txt')
  await at(page, p.id, a.id)
  await topTab(page, 'b.txt').click()
  await expect(text(page)).toHaveText(/two/)
  await expect(text(page)).toBeFocused()
  await page.keyboard.type('x')
  await expect.poll(() => p.bytes('b.txt').toString()).toBe('xtwo\n')

  // The window has no answer for one read, and has one for the next.
  const said = await text(page).evaluate(async () => {
    const { createEditor } = (await import('/sdk/1/editor.js' as string)) as { createEditor(e: Element, o: object): { ready: Promise<void>; view: { state: { doc: { toString(): string } } }; destroy(): void } }
    const reads = [() => Promise.reject(new Error('it is busy')), () => Promise.resolve('here now')]
    const off = { dispose() {} }
    const box = document.createElement('div')
    document.body.append(box)
    const e = createEditor(box, { file: { name: 'c.txt', line: undefined, readOnly: true, text: () => reads.shift()!(), onLine: () => off, onChange: () => off } })
    await new Promise((r) => setTimeout(r, 50))
    const shown = box.querySelector('.cm-dialog')!.textContent
    box.querySelector<HTMLButtonElement>('.cm-dialog button')!.click()
    // `ready` waited for the try that worked.
    const failed = await e.ready.then(() => '', (x: Error) => x.message)
    const out = [failed, shown, e.view.state.doc.toString(), box.querySelector('.cm-dialog')]
    e.destroy()
    return [...out, box.childElementCount]
  })
  expect(said).toEqual(['', 'The file could not be read: it is busy Try again×', 'here now', null, 0])
})

type Stub = {
  e: { ready: Promise<void>; find(): void; destroy(): void; view: { state: { doc: { length: number } }; dispatch(t: object): void } }
  box: HTMLElement
  answer: { yes(text: string): void; no(e: Error): void }
}

test('the find bar gets Replace once the text is there; ready and the 16 MB refusal keep their word', async ({ page }) => {
  const p = await project()
  p.write('a.txt', 'one\n')
  await at(page, p.id, (await p.file('a.txt')).id)
  await expect(text(page)).toHaveText(/one/)
  const said = await text(page).evaluate(async () => {
    const make = (globalThis as unknown as { stub: () => Stub }).stub
    const out: unknown[] = []

    const a = make()
    a.e.find()
    const replace = () => a.box.querySelector('[aria-label="Replace with"]') !== null
    out.push(replace())
    a.answer.yes('two')
    await a.e.ready
    out.push(replace())
    for (let i = 0; i < 3; i++) {
      a.e.view.dispatch({ changes: { from: 0, insert: 'x'.repeat(16 * 1024 * 1024) } })
      await new Promise((r) => setTimeout(r, 50))
    }
    out.push(a.box.querySelectorAll('.cm-dialog').length, a.e.view.state.doc.length)
    a.e.destroy()
    a.box.remove()

    // Destroyed while the read is on its way.
    const b = make()
    b.e.destroy()
    b.answer.yes('late')
    out.push(await b.e.ready.then(() => 'resolved', (x: Error) => x.message))
    b.box.remove()

    // The person closes what says it could not be read.
    const c = make()
    c.answer.no(new Error('it is gone'))
    await new Promise((r) => setTimeout(r, 50))
    c.box.querySelector<HTMLElement>('.cm-dialog-close')!.click()
    out.push(await c.e.ready.then(() => 'resolved', (x: Error) => x.message))
    c.e.destroy()
    c.box.remove()
    return out
  })
  expect(said).toEqual([false, true, 1, 3, 'the editor was closed', 'it is gone'])
})

test('Esc in an overlay closes the find bar first, then the overlay', async ({ page }) => {
  const p = await project()
  p.write('a.txt', 'one\ntwo\n')
  await at(page, p.id, (await p.file('a.txt')).id)
  await topTab(page, 'a.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to an overlay' }).click()
  const over = page.locator('dialog.ovl[open]')
  const inside = over.locator('iframe').contentFrame()
  await inside.getByRole('textbox', { name: 'a.txt: text' }).click()
  await page.keyboard.press('ControlOrMeta+f')
  await expect(inside.getByRole('textbox', { name: 'Find' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(inside.getByRole('search')).toHaveCount(0)
  await expect(inside.getByRole('textbox', { name: 'a.txt: text' })).toBeFocused()
  await expect(over).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(over).toHaveCount(0)
})

test('Esc in an overlay is the editor’s when a dialog, a binding or the list of problems uses it', async ({ page }) => {
  const p = await project()
  p.write('a.txt', 'one\ntwo\n')
  await at(page, p.id, (await p.file('a.txt')).id)
  await topTab(page, 'a.txt').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to an overlay' }).click()
  const over = page.locator('dialog.ovl[open]')
  const inside = over.locator('iframe').contentFrame()
  const field = inside.getByRole('textbox', { name: 'a.txt: text' })
  await field.click()

  // A dialog, from its close button.
  await page.keyboard.press('ControlOrMeta+Alt+g')
  await inside.locator('.cm-dialog-close').focus()
  await page.keyboard.press('Escape')
  await expect(inside.locator('.cm-dialog')).toHaveCount(0)
  await expect(field).toBeFocused()
  await expect(over).toBeVisible()

  // A plugin's own binding, which answers once.
  await field.evaluate(async () => {
    const sdk = (await import('/sdk/1/editor.js' as string)) as any
    const w = globalThis as any
    w.pressed = 0
    w.editor.view.dispatch({ effects: sdk.state.StateEffect.appendConfig.of(sdk.state.Prec.high(sdk.view.keymap.of([{ key: 'Escape', run: () => w.pressed++ === 0 }]))) })
    w.lint = sdk.lint
  })
  await page.keyboard.press('Escape')
  expect(await field.evaluate(() => (globalThis as any).pressed)).toBe(1)
  await expect(over).toBeVisible()

  // The list of problems, with the keys in it.
  await field.evaluate(() => {
    const w = globalThis as any
    w.editor.view.dispatch(w.lint.setDiagnostics(w.editor.view.state, [{ from: 0, to: 3, severity: 'error', message: 'wrong' }]))
    w.lint.openLintPanel(w.editor.view)
  })
  await inside.locator('.cm-panel-lint ul').focus()
  await page.keyboard.press('Escape')
  await expect(inside.locator('.cm-panel-lint')).toHaveCount(0)
  await expect(field).toBeFocused()
  await expect(over).toBeVisible()

  // Nothing uses it now: the overlay closes.
  await page.keyboard.press('Escape')
  await expect(over).toHaveCount(0)
})

test('a file only looked at: found in, walked through, never changed', async ({ page }) => {
  const p = await project()
  p.write('a.look', 'one\ntwo\n')
  const f = await p.file('a.look')
  await at(page, p.id, f.id)
  await text(page).click()
  await expect(text(page)).toHaveAttribute('aria-readonly', 'true')
  await page.keyboard.type('x')
  await page.keyboard.press('ControlOrMeta+f')
  await expect(frame(page).getByRole('textbox', { name: 'Find' })).toBeFocused()
  await expect(frame(page).getByRole('button', { name: 'Replace all' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(await doc(page)).toBe('one\ntwo\n')
  await p.file('a.look', { line: 2 })
  await expect(frame(page).locator('.cm-activeLine')).toHaveText('two')
  await page.keyboard.press('Tab')
  await expect(text(page)).not.toBeFocused()
})

test('under the system’s own colours its selection is used, and a still caret for who asked for less motion', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit has no forced colours')
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' })
  const p = await project()
  p.write('a.txt', 'one\ntwo\n')
  await at(page, p.id, (await p.file('a.txt')).id)
  await text(page).click()
  await expect(frame(page).locator('.cm-selectionLayer')).toHaveCount(0)
  await page.emulateMedia({ forcedColors: 'none', reducedMotion: 'reduce' })
  await expect(frame(page).locator('.cm-cursorLayer')).toHaveCSS('animation-duration', '0s')
})

const code = (bytes: number) => RETRY.repeat(Math.ceil(bytes / RETRY.length)).slice(0, bytes)

test('typing in a large text, and in a very long line, stays quick', async ({ page }) => {
  test.setTimeout(180_000)
  const p = await project()
  const cases: [string, string][] = [
    ['1 MB.ts', code(1_000_000)],
    ['5 MB.ts', code(5_000_000)],
    ['line of 1 MB.json', `{"a": [${'12, '.repeat(250_000)}1]}`],
    ['16 MB.look', code(16_000_000)],
  ]
  for (const [name, body] of cases) {
    p.write(name, body)
    const f = await p.file(name)
    const from = Date.now()
    await at(page, p.id, f.id)
    await expect(frame(page).locator('.cm-lineNumbers')).toContainText('1', { timeout: 60_000 })
    await expect(text(page)).toContainText(body.slice(0, 5), { timeout: 60_000 })
    const opened = Date.now() - from
    await text(page).click({ position: { x: 60, y: 14 } })
    const took = await text(page).evaluate(async () => {
      const { view } = (globalThis as unknown as { editor: { view: { state: { doc: { length: number }; replaceSelection(s: string): object }; dispatch(...t: object[]): void } } }).editor
      const out: number[] = []
      for (let i = 0; i < 60; i++) {
        const t = performance.now()
        view.dispatch(view.state.replaceSelection('x'))
        // Its style and layout too.
        document.body.getBoundingClientRect()
        out.push(performance.now() - t)
        await new Promise((r) => setTimeout(r, 20))
      }
      return out.toSorted((a, b) => a - b)
    })
    const said = `${name}: opened in ${opened} ms; a key ${took[30]!.toFixed(1)} ms, the slowest ${took.at(-1)!.toFixed(1)} ms`
    test.info().annotations.push({ type: 'measured', description: said })
    console.log(said)
    expect(took[30]!, said).toBeLessThan(50)
  }
})
