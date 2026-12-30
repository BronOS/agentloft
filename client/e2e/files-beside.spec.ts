// What a page reaches beside its file (ADR 0079), in a real window: pictures, links, a file made for a link to none, a picture
// pasted, a web address, and what it keeps for its next page; and what a page of prose has of the SDK's editor: no line numbers,
// the key for bold, and the numbers of the notes in what it draws. The plugin here opens its files with `write` and has no right at all.

import AxeBuilder from '@axe-core/playwright'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { expect, test, type FrameLocator, type Locator, type Page, type WebSocketRoute } from '@playwright/test'
import type { FileInfo, LayoutItem, PluginInfo } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { said, shown, text } from './goals/files-helpers.ts'
import { ctrlKeysEverywhere, freshProject, mark, open, panelButton, topTab } from './goals/layout-helpers.ts'
import { linkAndApprove, wholeLayout } from './goals/plugin-helpers.ts'
import { ownSettings, paneOf, signIn } from './pages.ts'

// Without a trace's snapshots: they run code in every frame, which Chromium takes for an act of the person's there.
// Nor pictures: WebKit's leave surfaces behind on a Mac (`playwright.config.ts`).
test.use({ trace: { mode: 'retain-on-failure', snapshots: false, screenshots: false } })

let daemon: Daemon
let site: Server
let web = ''
let plugin: PluginInfo | null = null
test.beforeAll(async () => {
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
  await (await daemon.owner()).call('plugin.enable', { plugin: 'agentloft.files', project: null, on: false })
  site = createServer((_, res) => res.setHeader('Content-Type', 'text/html').end('<title>A site</title><p>hello'))
  await new Promise<void>((up) => site.listen(0, '127.0.0.1', up))
  web = `http://localhost:${(site.address() as AddressInfo).port}/`
})
test.afterAll(async () => {
  site?.close()
  await daemon?.stop()
})

/** 2 by 3 pixels. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+XHQpLUAAAAASUVORK5CYII=', 'base64')

const PAGE = `<!doctype html><html lang="en"><head><title>Doc</title><link rel="stylesheet" href="/sdk/1/al.css">
<script type="module" src="page.js"></script></head><body><main><h1></h1>
<p><label>Path <input id="path"></label> <label>Paste here <input id="paste"></label></p>
<p>${['Picture', 'Which', 'Open', 'Open twice', 'Open later', 'Beside', 'Save later', 'Keep', 'Greedy', 'Got', 'Long'].map((b) => `<button type="button">${b}</button>`).join(' ')}</p>
<output aria-label="Said">none</output> <output aria-label="Kept"></output><p id="drawn"></p></main></body></html>`
const SCRIPT = `import { view } from '/sdk/1/view.js'
await view.ready
const { file } = view
const $ = (q) => document.querySelector(q)
const said = $('[aria-label=Said]')
$('h1').textContent = file.name
$('[aria-label=Kept]').textContent = JSON.stringify(file.kept) ?? 'nothing'
const png = Uint8Array.from(atob('${PNG.toString('base64')}'), (c) => c.charCodeAt(0))
const why = (e) => 'refused ' + e.code + ' ' + e.reason
const save = () => file.savePicture(png, '../../shot.png')
const later = (job) => new Promise((r) => setTimeout(r, 6000)).then(job)
// A page that wants to go on at each chance: whenever the keys come to it.
let greedy = null
const got = []
addEventListener('focus', () => {
  if (greedy !== null) file.openLink(greedy).then(() => got.push('opened'), (e) => got.push(why(e)))
})
const verbs = {
  Greedy: async (p) => (greedy = p, 'greedy'),
  Got: async () => got.join(', '),
  Long: async () => JSON.stringify(await file.hasFiles(['b.md', 'x'.repeat(5000)])) + ' ' + (await file.picture('x'.repeat(5000)).catch(why)),
  Picture: async (p) => {
    const img = new Image()
    img.alt = 'drawn'
    img.src = URL.createObjectURL(await file.picture(p))
    await img.decode()
    $('#drawn').replaceChildren(img)
    return img.naturalWidth + ' by ' + img.naturalHeight
  },
  Which: async (p) => JSON.stringify(await file.hasFiles(p.split(' '))),
  Open: async (p) => (await file.openLink(p), 'opened'),
  'Open twice': async (p) => (await Promise.allSettled(p.split(' ').map((one) => file.openLink(one)))).map((r) => (r.reason ? why(r.reason) : 'opened')).join(', '),
  'Open later': (p) => later(() => file.openLink(p)),
  Beside: async (p) => (await file.openLink(p, { split: true }), 'opened'),
  'Save later': () => later(save),
  Keep: async (p) => (file.keep({ mode: p }), 'kept'),
}
const run = async (job) => {
  said.textContent = '…'
  try {
    said.textContent = await job()
  } catch (e) {
    said.textContent = why(e)
  }
}
for (const b of document.querySelectorAll('button')) b.addEventListener('click', () => run(() => verbs[b.textContent]($('#path').value)))
// Whatever is in the clipboard: the page has a picture of its own.
$('#paste').addEventListener('paste', (e) => {
  e.preventDefault()
  void run(save)
})
said.textContent = 'ready'
`

const PROSE = `<!doctype html><html lang="en"><head><title>Prose</title><link rel="stylesheet" href="/sdk/1/al.css">
<style>main { height: 320px }</style><script type="module" src="prose.js"></script></head><body><p><label>Title <input></label></p><main></main></body></html>`
/** Lines that begin with `|` are drawn as one block in their place, with the notes in it marked. */
const PROSE_SCRIPT = `import { view } from '/sdk/1/view.js'
import { createEditor, notesIn, state, view as cm } from '/sdk/1/editor.js'
await view.ready
class Block extends cm.WidgetType {
  constructor(text, notes) { super(); this.text = text; this.notes = notes }
  eq(o) { return o.text === this.text && JSON.stringify(o.notes) === JSON.stringify(this.notes) }
  toDOM() {
    const at = document.createElement('div')
    at.className = 'block'
    let from = 0
    for (const n of this.notes) {
      const mark = document.createElement('mark')
      mark.dataset.note = n.number
      mark.textContent = this.text.slice(n.from, n.to)
      at.append(this.text.slice(from, n.from), mark)
      from = n.to
    }
    at.append(this.text.slice(from))
    return at
  }
}
const draw = (s) => {
  const blocks = []
  for (let n = 1; n <= s.doc.lines; n++) {
    const first = n
    while (n <= s.doc.lines && s.doc.line(n).text.startsWith('|')) n++
    if (n === first) continue
    const from = s.doc.line(first).from
    const to = s.doc.line(n - 1).to
    const notes = notesIn(s).filter((x) => x.from >= from && x.to <= to).map((x) => ({ number: x.number, from: x.from - from, to: x.to - from }))
    blocks.push(cm.Decoration.replace({ widget: new Block(s.sliceDoc(from, to), notes), block: true }).range(from, to))
  }
  return cm.Decoration.set(blocks)
}
const drawn = state.StateField.define({
  create: draw,
  update: (was, tr) => (tr.docChanged || notesIn(tr.startState) !== notesIn(tr.state) ? draw(tr.state) : was),
  provide: (f) => cm.EditorView.decorations.from(f),
})
const bold = (v) => (v.dispatch(v.state.replaceSelection('**')), true)
const editor = (globalThis.editor = createEditor(document.querySelector('main'), {
  file: view.file,
  lineNumbers: false,
  // Its own binding too, for where the app has not the key: one press is never both.
  extensions: [drawn, cm.keymap.of([{ key: 'Meta-b', run: bold }])],
}))
view.file.onBold(() => editor.view.hasFocus && bold(editor.view))
`

function write(): string {
  const dir = join(daemon.home, 'plugins', 'doc')
  mkdirSync(join(dir, 'page'), { recursive: true })
  const manifest = {
    api: 2, id: 'test.doc', name: 'Test docs', version: '1.0.0', sdk: '^1.0', scope: 'project', main: 'main.js', description: 'Shows documents.',
    contributes: {
      views: [{ id: 'doc', page: 'page/index.html', title: 'Docs', hosts: ['file'] }, { id: 'prose', page: 'page/prose.html', title: 'Prose', hosts: ['file'] }],
      openers: [{ id: 'doc', title: 'Docs', view: 'doc', files: ['.md'], write: true }, { id: 'prose', title: 'Prose', view: 'prose', files: ['.prose'], write: true }],
    },
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'page/index.html'), PAGE)
  writeFileSync(join(dir, 'page/page.js'), SCRIPT)
  writeFileSync(join(dir, 'page/prose.html'), PROSE)
  writeFileSync(join(dir, 'page/prose.js'), PROSE_SCRIPT)
  writeFileSync(join(dir, 'main.js'), "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate() {} })\n")
  return dir
}

let n = 0
/** A project with `docs/a.md` on show in the plugin's page. */
async function at(page: Page) {
  const owner = await daemon.owner()
  const name = `beside${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  mkdirSync(join(folder, 'docs/pictures'), { recursive: true })
  for (const f of ['docs/a.md', 'docs/b.md', 'docs/notes.txt', '.env']) writeFileSync(join(folder, f), `text of ${f}\n`)
  writeFileSync(join(folder, 'docs/pictures/one.png'), PNG)
  await open(owner, id, 'lead')
  if (plugin) await owner.call('plugin.enable', { plugin: plugin.id, project: id, on: true })
  else plugin = await linkAndApprove(daemon, write(), [id])
  const file = paneOf(await owner.call('files.open', { project: id, path: 'docs/a.md', keep: true }))
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}/f/${file.id}`)
  await expect(shown(page).getByLabel('Said')).toHaveText('ready')
  return { id, owner, folder, file, files: async () => Object.values((await owner.call('state.sync', {})).files ?? {}).filter((f) => f.project === id) }
}

/** One pane's page: with a split there are two on show. */
const frame = (page: Page, f: FileInfo) => page.locator(`.vframe[data-file="${f.id}"] iframe`).contentFrame()

/** Clicked first, as a person does: the keys never go to a page that takes them by itself (ADR 0067). */
async function fill(where: FrameLocator, path: string) {
  await where.getByLabel('Path').click()
  await where.getByLabel('Path').fill(path)
}

async function press(page: Page, name: string, path: string, answer: string | RegExp | null = null) {
  await fill(shown(page), path)
  await shown(page).getByRole('button', { name, exact: true }).click()
  if (answer !== null) await expect(shown(page).getByLabel('Said')).toHaveText(answer)
}
/** Whatever Playwright looks at in a frame counts as an act of the person's there (it runs with `userGesture`), and in the window
 * that holds it. So where a page must have none, nobody looks for as long as that takes. */
const alone = (ms = 1500) => new Promise((r) => setTimeout(r, ms))
const heading = (page: Page) => shown(page).getByRole('heading')
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name })

test('a picture near the file is drawn, and the page hears which files are there, not why another is not', async ({ page }) => {
  await at(page)
  await press(page, 'Picture', 'pictures/one.png', '2 by 3')
  await expect(shown(page).getByRole('img', { name: 'drawn' })).toBeVisible()
  await press(page, 'Picture', '/docs/pictures/one.png', '2 by 3')
  for (const path of ['pictures/two.png', '../.env', '../../../../etc/passwd', 'pictures']) await press(page, 'Picture', path, 'refused failed notFound')
  await press(page, 'Which', 'b.md /docs/b.md c.md pictures ../../x', '[true,true,false,false,false]')
  await press(page, 'Long', '', '[true,false] refused failed notFound')
})

test('the click on a tab that gives a page the keys follows no link; the next one there does', async ({ page }) => {
  const p = await at(page)
  await press(page, 'Greedy', 'b.md', 'greedy')
  await p.owner.call('files.open', { project: p.id, path: 'docs/notes.txt', keep: true })
  await topTab(page, 'notes.txt').click()
  await expect(text(page)).toContainText('text of docs/notes.txt')
  const tab = (await topTab(page, 'a.md').boundingBox())!
  // Whatever Playwright did in the page counts as an act there: that is over.
  await alone(5500)
  await page.mouse.click(tab.x + tab.width / 2, tab.y + tab.height / 2)
  await alone()
  expect((await p.files()).map((f) => f.path).toSorted()).toEqual(['docs/a.md', 'docs/notes.txt'])
  await press(page, 'Got', '', /^refused refused noGesture/)
  await press(page, 'Open', 'b.md')
  await expect(heading(page)).toHaveText('b.md')
})

test('a link opens its file for one click: of its own kind here, of another in the editor, and none by itself', async ({ page }) => {
  const p = await at(page)
  await fill(shown(page), 'b.md notes.txt')
  // By the mouse alone: after a `click()` Playwright tidies up in the frame, which is an act more in WebKit.
  const { x, y } = (await shown(page).getByRole('button', { name: 'Open twice' }).boundingBox())!
  await page.mouse.click(x + 5, y + 5)
  await alone()
  expect((await p.files()).map((f) => f.path).toSorted()).toEqual(['docs/a.md', 'docs/b.md'])
  await expect(heading(page)).toHaveText('b.md')
  await topTab(page, 'a.md').click()
  await expect(shown(page).getByLabel('Said')).toHaveText('opened, refused refused noGesture')
  // Long after the click it was asked with.
  await press(page, 'Open later', 'notes.txt')
  await alone(7000)
  await expect(shown(page).getByLabel('Said')).toHaveText('refused refused noGesture')
  await expect(topTab(page, 'notes.txt')).toHaveCount(0)
  await press(page, 'Open', 'notes.txt')
  await expect(text(page)).toContainText('text of docs/notes.txt')
})

test('a link opens beside its file, also a web address, which is a page of the Browser', async ({ page }) => {
  const p = await at(page)
  await press(page, 'Beside', 'notes.txt')
  const beside = async () => {
    const { main } = await wholeLayout(p.owner, p.id)
    const leaf = (i: LayoutItem) => (i.kind === 'file' ? (i.file === p.file.id ? 'a.md' : 'a file') : i.kind)
    return main.flatMap((t) => (t.kind === 'split' ? [t.children.map((c) => (c.kind === 'split' ? 'split' : leaf(c as LayoutItem))).join(' | ')] : []))
  }
  await expect.poll(beside).toEqual(['a.md | a file'])
  await expect(frame(page, p.file).getByLabel('Said')).toHaveText('opened')

  const doc = frame(page, p.file)
  await fill(doc, web)
  await doc.getByRole('button', { name: 'Beside', exact: true }).click()
  await expect.poll(beside).toEqual(['a.md | page | a file'])
  await expect(doc.getByLabel('Said')).toHaveText('opened')
  const { pages } = await p.owner.call('state.sync', {})
  expect(Object.values(pages ?? {}).filter((g) => g.project === p.id)).toHaveLength(1)

  for (const no of ['javascript:alert(1)', 'file:///etc/passwd', 'mailto:me@example.com']) {
    await fill(doc, no)
    await doc.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(doc.getByLabel('Said')).toHaveText('refused refused notAllowed')
  }
})

test('a link to no file: core offers to make it, and opens it; one that may not be made is told of', async ({ page }) => {
  const p = await at(page)
  await press(page, 'Open', 'new.md')
  const ask = dialog(page, 'There is no docs/new.md. Make it?')
  await expect(ask).toBeVisible()
  expect((await new AxeBuilder({ page }).include('dialog[open]').analyze()).violations).toEqual([])
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(shown(page).getByLabel('Said')).toHaveText('refused failed notFound')
  expect(readdirSync(join(p.folder, 'docs'))).not.toContain('new.md')

  await press(page, 'Open', 'new.md')
  await expect(ask).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(heading(page)).toHaveText('new.md')
  expect(readFileSync(join(p.folder, 'docs/new.md'), 'utf8')).toBe('')

  await topTab(page, 'a.md').click()
  await press(page, 'Open', '../.envrc', 'refused failed notFound')
  await expect(said(page)).toContainText('Nothing opened: “../.envrc” is not there, or')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('a pasted picture is saved beside the file, twice under one name; without an act the person is asked', async ({ page }) => {
  const p = await at(page)
  await shown(page).getByLabel('Paste here').click()
  await page.keyboard.press('ControlOrMeta+V')
  await expect(shown(page).getByLabel('Said')).toHaveText('images/shot.png')
  await page.keyboard.press('ControlOrMeta+V')
  await expect(shown(page).getByLabel('Said')).toHaveText(/^images\/shot.+\.png$/)
  const saved = () => readdirSync(join(p.folder, 'docs/images')).filter((f) => f.endsWith('.png'))
  expect(saved()).toHaveLength(2)
  for (const f of saved()) expect(readFileSync(join(p.folder, 'docs/images', f))).toEqual(PNG)

  const ask = dialog(page, 'Test docs wants to save a picture')
  await press(page, 'Save later', '')
  await alone(7000)
  await expect(ask).toBeVisible()
  await expect(ask).toContainText('beside a.md')
  expect(saved()).toHaveLength(2)
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(shown(page).getByLabel('Said')).toHaveText(/^refused cancelled/)
  // Not again, until the person pastes one.
  await press(page, 'Save later', '')
  await alone(7000)
  await expect(ask).toHaveCount(0)
  await expect(shown(page).getByLabel('Said')).toHaveText(/^refused cancelled/)
  await shown(page).getByLabel('Paste here').click()
  await page.keyboard.press('ControlOrMeta+V')
  await expect(shown(page).getByLabel('Said')).toHaveText(/^images\/shot.+\.png$/)
  await press(page, 'Save later', '')
  await alone(7000)
  await ask.getByRole('button', { name: 'Save' }).click()
  await expect(shown(page).getByLabel('Said')).toHaveText(/^images\/shot.+\.png$/)
  expect(saved()).toHaveLength(4)
})

test('what a page keeps is there for the one that comes after a reconnect, and not for another file', async ({ page }) => {
  const sockets: WebSocketRoute[] = []
  await page.routeWebSocket('**/ws', (ws) => {
    ws.connectToServer()
    sockets.push(ws)
  })
  await at(page)
  await expect(shown(page).getByLabel('Kept')).toHaveText('nothing')
  await press(page, 'Keep', 'raw', 'kept')
  await sockets.at(-1)!.close({ code: 1012 })
  await expect(shown(page).getByLabel('Kept')).toHaveText('{"mode":"raw"}')
  await press(page, 'Open', 'b.md')
  await expect(heading(page)).toHaveText('b.md')
  await expect(shown(page).getByLabel('Kept')).toHaveText('nothing')
})

const TABLE = 'Before it\n\n| Name | Status |\n| Mail | done |\n\nAfter it\n'
/** A page of prose in front, in a tab or an overlay. */
async function prose(page: Page, place: 'tab' | 'overlay') {
  const p = await at(page)
  writeFileSync(join(p.folder, 'docs/a.prose'), TABLE)
  const file = paneOf(await p.owner.call('files.open', { project: p.id, path: 'docs/a.prose', keep: true, place }))
  await (place === 'tab' ? topTab(page, 'a.prose') : mark(page)).click()
  // The file behind an overlay is on show too.
  const doc = frame(page, file)
  const body = doc.getByRole('textbox', { name: 'a.prose: text' })
  await expect(body).toContainText('Before it')
  return { doc, body }
}
const typed = (body: Locator) => body.evaluate(() => (globalThis as unknown as { editor: { view: { state: { doc: object } } } }).editor.view.state.doc.toString())

test('⌘B is bold in the text of a page that asks for it, the left panel’s beside the text, and a command’s the person gave it to', async ({ page }) => {
  const { doc, body } = await prose(page, 'tab')
  await expect(doc.locator('.cm-gutters')).toHaveCount(0)
  await ownSettings(page.context(), { preset: 'cmd' })
  const left = panelButton(page, 'Left panel')
  const bottom = panelButton(page, 'Bottom panel')
  const [wasLeft, wasBottom] = [(await left.getAttribute('aria-pressed'))!, (await bottom.getAttribute('aria-pressed'))!]

  const line = doc.locator('.cm-line', { hasText: 'After it' })
  await line.click()
  await page.keyboard.press('End')
  await page.keyboard.press('Meta+b')
  await expect.poll(() => typed(body)).toBe(TABLE.replace('After it', 'After it**'))
  await expect(left).toHaveAttribute('aria-pressed', wasLeft)

  await doc.getByLabel('Title').click()
  await page.keyboard.press('Meta+b')
  await expect(left).not.toHaveAttribute('aria-pressed', wasLeft)
  await left.click()
  await expect(left).toHaveAttribute('aria-pressed', wasLeft)
  // A page's chord counts once until the keys were elsewhere, and a click on a button leaves them where they are in WebKit.
  await left.focus()

  // Given to a command while the page is open: it is that one's in the text too.
  await ownSettings(page.context(), { commandKeys: { bottomPanel: { code: 'KeyB', ctrl: false, alt: false, shift: false, meta: true } } })
  await line.click()
  await page.keyboard.press('Meta+b')
  await expect(bottom).not.toHaveAttribute('aria-pressed', wasBottom)
  await expect(left).toHaveAttribute('aria-pressed', wasLeft)
  expect(await typed(body)).toBe(TABLE.replace('After it', 'After it**'))
})

test('a note in a block drawn in place of lines has its number beside the block, and its place for the page to mark', async ({ page }) => {
  const { doc, body } = await prose(page, 'overlay')
  const over = page.locator('dialog.ovl[open]')
  const block = doc.locator('.block')
  await expect(block).toContainText('| Mail | done |')
  const note = async (on: string, words: string) => {
    // The click gives the text the keys: a page that takes them by itself is paused (ADR 0032).
    await doc.locator('.cm-line', { hasText: 'Before it' }).click()
    await expect(body).toBeFocused()
    await body.evaluate((_, what) => {
      const { view } = (globalThis as unknown as { editor: { view: { state: { doc: object }; dispatch(t: object): void } } }).editor
      const from = view.state.doc.toString().indexOf(what)
      view.dispatch({ selection: { anchor: from, head: from + what.length } })
    }, on)
    await over.getByRole('group', { name: 'Selected text' }).getByRole('button', { name: /^Add note/ }).click()
    await expect(over.getByRole('group', { name: 'New note' }).getByRole('textbox')).toBeFocused()
    // The words it is written on show, also in the block.
    if (on !== 'After it') await expect(block.locator('mark[data-note="0"]')).toHaveText(on)
    await page.keyboard.type(words)
    await page.keyboard.press('Enter')
    await expect(over.getByRole('group', { name: 'New note' })).toHaveCount(0)
  }
  await note('done', 'Since when?')
  await note('After it', 'Say more')
  await note('Name', 'Whose?')
  await note('Status', 'Which?')
  await note('Mail', 'Both?')
  await expect(block.locator('mark')).toHaveText(['Name', 'Status', 'Mail', 'done'])
  // Notes are numbered by where they are in the text.
  await expect(block.locator('mark').nth(0)).toHaveAttribute('data-note', '1')
  await expect(block.locator('mark').nth(1)).toHaveAttribute('data-note', '2')
  const numbers = doc.locator('.al-notes button')
  await expect(numbers).toHaveText(['1', '2', '3', '4', '5'])
  // Beside the block, not beside the line after it.
  const [b, one, two] = [(await block.boundingBox())!, (await numbers.nth(0).boundingBox())!, (await numbers.nth(4).boundingBox())!]
  expect(one.y).toBeGreaterThanOrEqual(b.y - 1)
  expect(one.y + one.height).toBeLessThanOrEqual(b.y + b.height + 1)
  expect(two.y).toBeGreaterThanOrEqual(b.y + b.height)
  // The block's four go into rows within it: in one row they would push the whole text aside.
  const four = (await numbers.nth(3).boundingBox())!
  expect(four.y).toBeGreaterThan(one.y)
  expect(four.y + four.height).toBeLessThanOrEqual(b.y + b.height + 1)
  expect((await doc.locator('.al-notes').boundingBox())!.width).toBeLessThanOrEqual(61)
  await page.screenshot({ path: test.info().outputPath('notes-in-a-block.png') })
  // Pressed, it shows its note, as one beside a line does.
  await numbers.nth(0).click()
  await expect(over.getByRole('complementary', { name: 'Notes' }).getByText('Whose?')).toBeVisible()
})
