// What a person types in a file, on every way it could be lost: the window has it from 100 ms after the key, whatever
// becomes of the page, the pane, the window, the connection and the daemon. The plugin here is a plain text field; its
// `.look` files are opened without the right to change them.

import AxeBuilder from '@axe-core/playwright'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { Client } from '@agentloft/sdk/client.ts'
import type { FilesOpenParams, PluginInfo, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { ctrlKeysEverywhere, freshProject, open, tabRow, topTab } from './goals/layout-helpers.ts'
import { linkAndApprove } from './goals/plugin-helpers.ts'
import { joinAsGuest, paneOf, signIn } from './pages.ts'

let daemon: Daemon
let notes: PluginInfo | null = null
test.beforeAll(async () => {
  daemon = await startDaemon()
  ctrlKeysEverywhere(daemon)
})
test.afterAll(() => daemon?.stop())

const PAGE = `<!doctype html><html lang="en"><head><title>Notes</title><link rel="stylesheet" href="/sdk/1/al.css">
<style>html, body { height: 100%; margin: 0 } body { display: flex; flex-direction: column } textarea { flex: 1; border: 0; padding: 12px 14px; resize: none; outline: none; font: 12.5px/19px var(--al-mono, monospace); color: inherit; background: transparent }</style>
<script type="module" src="page.js"></script></head><body><textarea aria-label="Text" readonly></textarea><p></p></body></html>`
const SCRIPT = `import { view } from '/sdk/1/view.js'
await view.ready
const t = document.querySelector('textarea')
const show = (text) => {
  const at = t.selectionStart
  t.value = text
  t.setSelectionRange(at, at)
}
view.file.onChange(show)
show(await view.file.text())
t.readOnly = false
t.dataset.readOnly = view.file.readOnly
t.addEventListener('input', () => {
  try {
    view.file.edited(t.value)
  } catch (e) {
    document.querySelector('p').textContent = e.code + ' ' + e.reason
  }
})
`

function plugin(): string {
  const dir = join(daemon.home, 'plugins', 'notes')
  mkdirSync(join(dir, 'page'), { recursive: true })
  const manifest = {
    api: 2, id: 'test.notes', name: 'Notes', version: '1.0.0', sdk: '^1.0', scope: 'project', main: 'main.ts', description: 'Changes notes.',
    contributes: { views: [{ id: 'note', page: 'page/index.html', title: 'Notes', hosts: ['file'] }], openers: [{ id: 'note', title: 'Notes', view: 'note', files: ['.note'], write: true }, { id: 'look', title: 'Notes', view: 'note', files: ['.look'] }] },
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'page/index.html'), PAGE)
  writeFileSync(join(dir, 'page/page.js'), SCRIPT)
  writeFileSync(join(dir, 'main.ts'), "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate() {} })\n")
  return dir
}

let n = 0
/** A project with the plugin on, one terminal and three notes. */
async function project() {
  const owner = await daemon.owner()
  const name = `notes${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  mkdirSync(join(folder, 'docs'))
  for (const f of ['a', 'b', 'c']) writeFileSync(join(folder, 'docs', `${f}.note`), `${f}: first\nsecond\n`)
  await open(owner, id, 'lead')
  if (notes) await owner.call('plugin.enable', { plugin: notes.id, project: id, on: true })
  else notes = await linkAndApprove(daemon, plugin(), [id])
  const file = async (path: string, over: Partial<FilesOpenParams> = {}, by: Client = owner) => paneOf(await by.call('files.open', { project: id, path, ...over }))
  return { id, folder, owner, file, read: (path: string) => readFileSync(join(folder, path), 'utf8'), write: (path: string, text: string) => writeFileSync(join(folder, path), text) }
}

async function at(page: Page, id: ProjectId, file?: number) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}${file === undefined ? '' : `/f/${file}`}`)
}

const A = 'docs/a.note'
const pane = (page: Page) => page.locator('.file')
const field = (page: Page) => page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame().getByLabel('Text')
const state = (page: Page) => pane(page).locator('output.saved')
const press = (page: Page, name: string) => pane(page).getByRole('button', { name, exact: true }).click()

/** Types at the start of the file on show. */
async function type(page: Page, text: string) {
  // The page has its text.
  await expect(field(page)).toBeEditable()
  await field(page).click()
  await field(page).evaluate((e: HTMLTextAreaElement) => e.setSelectionRange(0, 0))
  await page.keyboard.type(text)
}

/** A text typed over a file somebody else then changed: it stays unsaved until the person chooses. */
async function conflict(page: Page, p: Awaited<ReturnType<typeof project>>, path = A) {
  await type(page, 'mine ')
  p.write(path, 'theirs\nsecond\n')
  await expect(pane(page).getByText('This file changed on disk while you were typing')).toBeVisible()
  await expect(state(page)).toHaveText('Not saved')
}

test('typing keeps the preview, is saved a second later, at once on Ctrl+S, and at once when the keys leave', async ({ page }) => {
  const p = await project()
  const f = await p.file(A)
  await at(page, p.id, f.id)
  await expect(field(page)).toHaveValue('a: first\nsecond\n')
  await expect(topTab(page, 'a.note')).toHaveClass(/preview/)
  await type(page, 'one ')
  await expect(topTab(page, 'a.note')).not.toHaveClass(/preview/)
  await expect(state(page)).toHaveText('Editing…')
  await expect(state(page)).toHaveText('Saved')
  expect(p.read(A)).toBe('one a: first\nsecond\n')
  // The page stayed, with its caret.
  await page.keyboard.type('two ')
  await page.keyboard.press('Control+s')
  await expect.poll(() => p.read(A), { timeout: 800 }).toBe('one two a: first\nsecond\n')
  await page.keyboard.type('three ')
  await topTab(page, 'lead').click()
  await expect.poll(() => p.read(A), { timeout: 800 }).toBe('one two three a: first\nsecond\n')
  await topTab(page, 'a.note').click()
  await expect(field(page)).toHaveValue('one two three a: first\nsecond\n')
})

test('a file changed on disk shows its new text, with the caret where it was', async ({ page }) => {
  const p = await project()
  await at(page, p.id, (await p.file(A)).id)
  await expect(field(page)).toHaveValue('a: first\nsecond\n')
  await field(page).click()
  await field(page).evaluate((e: HTMLTextAreaElement) => e.setSelectionRange(3, 3))
  p.write(A, 'a: other\nsecond\nthird\n')
  await expect(field(page)).toHaveValue('a: other\nsecond\nthird\n')
  await expect(state(page)).toHaveText('Changed on disk just now')
  await page.keyboard.type('x')
  await expect.poll(() => p.read(A)).toBe('a: xother\nsecond\nthird\n')
  await expect(pane(page).locator('.note')).toHaveCount(0)
})

test('changed by both: nothing is written until the person chose, and each choice does what it says', async ({ page }) => {
  const p = await project()
  await at(page, p.id, (await p.file(A)).id)
  await conflict(page, p)
  // The keys in the page go on, and save nothing.
  await type(page, 'more ')
  await page.keyboard.press('Control+s')
  await press(page, 'Compare')
  await expect(pane(page).locator('.compare mark')).toHaveText(['more mine a: first', 'theirs'])
  expect(p.read(A)).toBe('theirs\nsecond\n')
  await press(page, 'Keep mine')
  await expect(state(page)).toHaveText('Saved')
  expect(p.read(A)).toBe('more mine a: first\nsecond\n')
  await expect(field(page)).toHaveValue('more mine a: first\nsecond\n')

  await conflict(page, p)
  // Changed again while the two are compared: Keep mine goes over what is shown there, never over the newer one.
  await press(page, 'Compare')
  p.write(A, 'theirs, later\n')
  await expect(pane(page).getByRole('button', { name: 'It changed again: show it' })).toBeVisible()
  await press(page, 'Keep mine')
  await expect(pane(page).getByText('This file changed on disk while you were typing')).toBeVisible()
  expect(p.read(A)).toBe('theirs, later\n')
  await press(page, 'Take the one on disk')
  await expect(field(page)).toHaveValue('theirs, later\n')
  await expect(pane(page).locator('.note')).toHaveCount(0)
  expect(p.read(A)).toBe('theirs, later\n')
})

test('typed in the moment the daemon goes, it is saved once one is back', async ({ page }) => {
  const p = await project()
  await at(page, p.id, (await p.file(A, { keep: true })).id)
  // The page goes with the connection, before its own 100 ms are over.
  await type(page, 'typed ')
  await daemon.crash()
  await expect(state(page)).toHaveText('Saved', { timeout: 30_000 })
  expect(p.read(A)).toBe('typed a: first\nsecond\n')
  await expect(field(page)).toHaveValue('typed a: first\nsecond\n')
  await type(page, 'and more ')
  await daemon.restart()
  await expect.poll(() => p.read(A), { timeout: 30_000 }).toBe('and more typed a: first\nsecond\n')
  await expect(field(page)).toHaveValue('and more typed a: first\nsecond\n')
  await expect(pane(page).locator('.note')).toHaveCount(0)
})

test('a page thrown away for seven others, and a plugin turned off, take nothing typed with them', async ({ page }) => {
  const p = await project()
  await at(page, p.id, (await p.file(A, { keep: true })).id)
  await conflict(page, p)
  for (let i = 0; i < 8; i++) {
    p.write(`docs/n${i}.note`, `${i}\n`)
    await p.file(`docs/n${i}.note`, { keep: true })
    await topTab(page, `n${i}.note`).click()
    await expect(field(page)).toHaveValue(`${i}\n`)
  }
  await topTab(page, 'a.note').click()
  await expect(field(page)).toHaveValue('mine a: first\nsecond\n')
  await expect(state(page)).toHaveText('Not saved')

  await p.owner.call('plugin.enable', { plugin: notes!.id, project: p.id, on: false })
  await expect(page.locator('.vframe[data-file]')).toHaveCount(0)
  await expect(pane(page).getByText('This file changed on disk while you were typing')).toBeVisible()
  await press(page, 'Compare')
  await expect(pane(page).locator('.compare mark')).toHaveText(['mine a: first', 'theirs'])
  await press(page, 'Back')
  await p.owner.call('plugin.enable', { plugin: notes!.id, project: p.id, on: true })
  await expect(field(page)).toHaveValue('mine a: first\nsecond\n')
  await press(page, 'Keep mine')
  await expect.poll(() => p.read(A)).toBe('mine a: first\nsecond\n')
})

test('Settings, another project, a move over the work: typed text goes with none of them', async ({ page }) => {
  const p = await project()
  const other = await project()
  await at(page, p.id, (await p.file(A, { keep: true })).id)
  await type(page, '1 ')
  await page.getByRole('button', { name: /^Project:/ }).click()
  await page.getByRole('menuitem', { name: 'Settings' }).click()
  await expect(page.getByRole('complementary', { name: 'Settings' })).toBeVisible()
  await expect.poll(() => p.read(A)).toBe('1 a: first\nsecond\n')
  await page.keyboard.press('Escape')
  await expect(field(page)).toHaveValue('1 a: first\nsecond\n')

  await conflict(page, p)
  await page.evaluate((to) => (history.pushState(null, '', to), dispatchEvent(new PopStateEvent('popstate'))), `/p/${other.id}`)
  await expect(topTab(page, 'a.note')).toHaveCount(0)
  await page.goBack()
  await topTab(page, 'a.note').click()
  await expect(field(page)).toHaveValue('mine 1 a: first\nsecond\n')
  await topTab(page, 'a.note').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to an overlay' }).click()
  const over = page.locator('dialog.ovl[open]')
  await expect(over.locator('iframe').contentFrame().getByLabel('Text')).toHaveValue('mine 1 a: first\nsecond\n')
  await expect(over.getByText('This file changed on disk while you were typing')).toBeVisible()
  await over.getByRole('button', { name: 'Keep mine' }).click()
  await expect.poll(() => p.read(A)).toBe('mine 1 a: first\nsecond\n')
})

test('a window that goes: its text is on the disk, or the next window offers it', async ({ page, context }) => {
  const p = await project()
  const f = await p.file(A, { keep: true })
  await at(page, p.id, f.id)
  await type(page, 'last words ')
  // The window has it; the second until the save has not passed.
  await expect(state(page)).toHaveText('Editing…')
  await page.reload()
  await expect(field(page)).toHaveValue('last words a: first\nsecond\n')
  if (await pane(page).getByText('Text you typed here was not saved').isVisible()) await press(page, 'Keep mine')
  await expect.poll(() => p.read(A)).toBe('last words a: first\nsecond\n')

  await conflict(page, p)
  await page.close()
  const next = await context.newPage()
  await next.goto(`${daemon.url}/p/${p.id}/f/${f.id}`)
  await expect(pane(next).getByText('Text you typed here was not saved')).toBeVisible()
  await expect(field(next)).toHaveValue('mine last words a: first\nsecond\n')
  await press(next, 'Compare')
  await expect(pane(next).locator('.compare mark')).toHaveText(['mine last words a: first', 'theirs'])
  expect(p.read(A)).toBe('theirs\nsecond\n')
  await press(next, 'Take this one')
  await expect(field(next)).toHaveValue('theirs\nsecond\n')
  // Decided: nobody is asked again.
  await next.reload()
  await expect(field(next)).toHaveValue('theirs\nsecond\n')
  await expect(pane(next).locator('.note')).toHaveCount(0)
})

test('a second window does not take the draft of one that is there', async ({ page, context }) => {
  const p = await project()
  const f = await p.file(A, { keep: true })
  await at(page, p.id, f.id)
  await conflict(page, p)
  const other = await context.newPage()
  await other.goto(`${daemon.url}/p/${p.id}/f/${f.id}`)
  await expect(field(other)).toHaveValue('theirs\nsecond\n')
  await expect(pane(other).locator('.note')).toHaveCount(0)
  await page.close()
  await other.reload()
  await expect(field(other)).toHaveValue('mine a: first\nsecond\n')
})

test('renamed while typing: the text stays, and is saved again when the person says so', async ({ page }) => {
  const p = await project()
  await at(page, p.id, (await p.file(A, { keep: true })).id)
  await type(page, 'mine ')
  renameSync(join(p.folder, A), join(p.folder, 'docs/moved.note'))
  await expect(pane(page).getByText('This file is gone')).toBeVisible()
  await expect(field(page)).toHaveValue('mine a: first\nsecond\n')
  await type(page, 'still ')
  await press(page, 'Save it again')
  await expect(state(page)).toHaveText('Saved')
  expect(p.read(A)).toBe('still mine a: first\nsecond\n')
  expect(p.read('docs/moved.note')).toBe('a: first\nsecond\n')
})

test('two windows: one types, the other clicks the next file', async ({ page }) => {
  const p = await project()
  const f = await p.file(A)
  await at(page, p.id, f.id)
  await expect(field(page)).toHaveValue('a: first\nsecond\n')
  await field(page).click()
  await field(page).evaluate((e: HTMLTextAreaElement) => e.setSelectionRange(0, 0))
  await page.keyboard.type('mine ')
  // The pane goes on to the next file before the window said that it is typed in.
  const next = await p.file('docs/b.note')
  await expect.poll(() => p.read(A)).toBe('mine a: first\nsecond\n')
  expect(p.read('docs/b.note')).toBe('b: first\nsecond\n')
  await expect(topTab(page, 'a.note')).toBeVisible()
  await expect(topTab(page, 'b.note')).toBeVisible()
  expect(next.path).toBe('docs/b.note')
  await topTab(page, 'a.note').click()
  await expect(field(page)).toHaveValue('mine a: first\nsecond\n')
})

test('two windows on one file: a clean one follows, and two that type lose neither text', async ({ page, context }) => {
  const p = await project()
  const f = await p.file(A, { keep: true })
  await at(page, p.id, f.id)
  const other = await context.newPage()
  await other.goto(`${daemon.url}/p/${p.id}/f/${f.id}`)
  await expect(field(other)).toHaveValue('a: first\nsecond\n')
  await page.bringToFront()
  await type(page, 'one ')
  await expect(field(other)).toHaveValue('one a: first\nsecond\n')
  await expect(pane(other).locator('.note')).toHaveCount(0)

  // Both at once: the first save stands, the other window asks.
  await field(page).evaluate((e: HTMLTextAreaElement) => ((e.value = 'from the first'), e.dispatchEvent(new Event('input'))))
  await field(other).evaluate((e: HTMLTextAreaElement) => ((e.value = 'from the second'), e.dispatchEvent(new Event('input'))))
  const asks = (w: Page) => pane(w).getByText('This file changed on disk while you were typing').isVisible()
  await expect.poll(async () => [await asks(page), await asks(other)].filter(Boolean).length).toBe(1)
  const [lost, won] = (await asks(page)) ? [page, other] : [other, page]
  const texts = [await field(lost).inputValue(), await field(won).inputValue()]
  expect(texts.toSorted()).toEqual(['from the first', 'from the second'])
  expect(p.read(A)).toBe(texts[1])
})

test('a file that cannot be written: the bar and the notice say so, and closing asks', async ({ page }) => {
  const p = await project()
  await at(page, p.id, (await p.file(A, { keep: true })).id)
  await expect(field(page)).toHaveValue('a: first\nsecond\n')
  chmodSync(join(p.folder, 'docs'), 0o500)
  try {
    await type(page, 'mine ')
    await expect(pane(page).getByText('Your text is not saved')).toBeVisible()
    await expect(state(page)).toHaveText('Not saved')
    await topTab(page, 'a.note').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Close file' }).click()
    const ask = page.getByRole('dialog', { name: 'Close a.note without saving?' })
    await expect(ask).toBeVisible()
    await ask.getByRole('button', { name: 'Go back to it' }).click()
    await expect(field(page)).toHaveValue('mine a: first\nsecond\n')
  } finally {
    chmodSync(join(p.folder, 'docs'), 0o700)
  }
  await press(page, 'Try again')
  await expect(state(page)).toHaveText('Saved')
  expect(p.read(A)).toBe('mine a: first\nsecond\n')
  // Typed and closed at once: saved first, with no question.
  await type(page, 'and ')
  await topTab(page, 'a.note').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Close file' }).click()
  await expect(topTab(page, 'a.note')).toHaveCount(0)
  expect(p.read(A)).toBe('and mine a: first\nsecond\n')
  await expect(tabRow(page).getByRole('tab')).toHaveCount(1)

  // Closed without saving, the text is gone, and is not offered again.
  await p.file(A, { keep: true })
  await topTab(page, 'a.note').click()
  await conflict(page, p)
  await topTab(page, 'a.note').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Close file' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Close without saving' }).click()
  await expect(topTab(page, 'a.note')).toHaveCount(0)
  await p.file(A, { keep: true })
  await topTab(page, 'a.note').click()
  await expect(field(page)).toHaveValue('theirs\nsecond\n')
  await expect(pane(page).locator('.note')).toHaveCount(0)
})

test('while a file closes nothing more is typed in it, and what was is saved', async ({ page }) => {
  const p = await project()
  let go: (() => void) | null = null
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      if (m.toString().includes('"files.close"')) go = () => server.send(m)
      else server.send(m)
    })
  })
  await at(page, p.id, (await p.file(A, { keep: true })).id)
  await type(page, 'mine ')
  const frame = (await page.locator('.vframe[data-file]:not([hidden]) iframe').boundingBox())!
  await topTab(page, 'a.note').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Close file' }).click()
  await expect.poll(() => go !== null).toBe(true)
  // The daemon has not closed it yet. A click brings the keys to the page no more.
  await page.mouse.click(frame.x + frame.width / 2, frame.y + frame.height / 2)
  await page.keyboard.type('late')
  await page.waitForTimeout(300)
  await expect(field(page)).toHaveValue('mine a: first\nsecond\n')
  go!()
  await expect(topTab(page, 'a.note')).toHaveCount(0)
  await page.waitForTimeout(1500)
  await expect(topTab(page, 'a.note')).toHaveCount(0)
  expect(p.read(A)).toBe('mine a: first\nsecond\n')
})

test('a file that may be changed now, or no more, tells its page, which keeps the keys', async ({ page }) => {
  const p = await project()
  chmodSync(join(p.folder, A), 0o400)
  await at(page, p.id, (await p.file(A, { keep: true })).id)
  const note = pane(page).getByText('Read only', { exact: true })
  await expect(field(page)).toHaveValue('a: first\nsecond\n')
  await field(page).click()
  const readOnly = () => field(page).getAttribute('data-read-only')
  await expect.poll(readOnly).toBe('true')
  await expect(note).toBeVisible()
  chmodSync(join(p.folder, A), 0o600)
  await expect.poll(readOnly).toBe('false')
  await expect(note).toHaveCount(0)
  // Without another click.
  await expect.poll(() => field(page).evaluate(() => document.hasFocus())).toBe(true)
  await type(page, 'now ')
  await expect.poll(() => p.read(A)).toBe('now a: first\nsecond\n')
  chmodSync(join(p.folder, A), 0o400)
  await expect.poll(readOnly).toBe('true')
  await expect(field(page)).toHaveValue(p.read(A))
})

test('without a storage in the browser, the window says that it has the only copy, and a reload asks', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(globalThis, 'indexedDB', { get: () => undefined }))
  const p = await project()
  await at(page, p.id, (await p.file(A, { keep: true })).id)
  await conflict(page, p)
  await expect(pane(page).getByText('This browser keeps no copy of it', { exact: false })).toBeVisible()
  const asked = page.waitForEvent('dialog')
  const gone = page.close({ runBeforeUnload: true })
  const d = await asked
  expect(d.type()).toBe('beforeunload')
  await d.dismiss()
  await gone
  await expect(field(page)).toHaveValue('mine a: first\nsecond\n')
  await press(page, 'Keep mine')
  await expect.poll(() => p.read(A)).toBe('mine a: first\nsecond\n')
})

test('an opener that only shows its files changes none, and a guest has no page at all', async ({ page, context, browser }) => {
  const p = await project()
  p.write('docs/a.look', 'look\n')
  await at(page, p.id, (await p.file('docs/a.look', { keep: true })).id)
  await expect(field(page)).toHaveValue('look\n')
  await type(page, 'x')
  await expect(page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame().locator('p')).toHaveText('refused readOnly')
  await page.waitForTimeout(1500)
  expect(p.read('docs/a.look')).toBe('look\n')
  expect(context.pages()).toHaveLength(1)
  const strangers = await browser.newContext()
  const guest = await joinAsGuest(strangers, await daemon.invite({ project: p.id }))
  await topTab(guest, 'File').click()
  await expect(pane(guest).getByText('The host has a file open here')).toBeVisible()
  await expect(guest.locator('iframe')).toHaveCount(0)
  await strangers.close()
})

for (const scheme of ['light', 'dark'] as const)
  test(`axe finds nothing: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme })
    const p = await project()
    const seen = async (name: string) => {
      const found = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).exclude('.xterm-screen').exclude('.vframe').analyze()
      // The tab row's own buttons beside its tabs: the one finding let through (a11y.spec.ts).
      expect(found.violations.filter((v) => v.id !== 'aria-required-children').map((v) => `${v.id}: ${v.nodes.map((x) => x.target.join(' ')).join(', ')}`), name).toEqual([])
      const dir = process.env.FILES_SHOTS
      if (!dir) return
      for (const width of [1360, 390]) {
        await page.setViewportSize({ width, height: 820 })
        await page.screenshot({ path: `${dir}/typing-${name}-${width}-${scheme}.png` })
      }
      await page.setViewportSize({ width: 1360, height: 820 })
    }
    await at(page, p.id, (await p.file(A, { keep: true })).id)
    await type(page, 'one ')
    await expect(state(page)).toHaveText('Saved')
    await seen('saved')
    await conflict(page, p)
    await seen('conflict')
    await press(page, 'Compare')
    await expect(pane(page).locator('.compare')).toBeVisible()
    await seen('compare')
    await press(page, 'Back')
    await topTab(page, 'a.note').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Close file' }).click()
    await expect(page.getByRole('dialog', { name: 'Close a.note without saving?' })).toBeVisible()
    await seen('close')
    await page.getByRole('button', { name: 'Go back to it' }).click()
    await page.reload()
    await expect(pane(page).getByText('Text you typed here was not saved')).toBeVisible()
    await seen('draft')
    await press(page, 'Take the one on disk')
    p.write('docs/big.note', 'line of text\n'.repeat(500_000))
    await p.file('docs/big.note', { keep: true })
    await topTab(page, 'big.note').click()
    await expect(pane(page).getByText('Read only: this file is', { exact: false })).toBeVisible()
    await expect.poll(() => field(page).evaluate((e: HTMLTextAreaElement) => e.value.length)).toBe(6_500_000)
    await seen('read-only')
  })

test('a download has what was typed a moment before; one that would be without it is refused in words', async ({ page }) => {
  const p = await project()
  const f = await p.file(A)
  await at(page, p.id, f.id)
  await type(page, 'one ')
  const [got] = await Promise.all([page.waitForEvent('download'), press(page, 'Download a.note')])
  expect(readFileSync(await got.path(), 'utf8')).toBe('one a: first\nsecond\n')
  await expect(state(page)).toHaveText('Saved')

  await conflict(page, p)
  let more = 0
  page.on('download', () => more++)
  const words = 'a.note did not download: what you typed in it is not saved, and the download would be without it. Look at the file first.'
  await press(page, 'Download a.note')
  await expect(page.locator('.toasts:not(.pnotices)')).toHaveText(words)
  await topTab(page, 'a.note').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Download', exact: true }).click()
  await expect(page.locator('.toasts:not(.pnotices)')).toHaveText(words + words)
  expect(more).toBe(0)
})
