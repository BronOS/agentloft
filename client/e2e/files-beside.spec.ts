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
<p>${['Picture', 'Which', 'Open', 'Open twice', 'Open later', 'Open soon', 'Beside', 'Save later', 'Keep', 'Greedy', 'Aim', 'Grab', 'Long', 'On and on', 'Ends', 'Swap', 'Mail'].map((b) => `<button type="button">${b}</button>`).join(' ')}</p>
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
const got = (globalThis.got = [])
/** For Enter, whenever the keys come: a hidden page has its focus on nothing. */
let aims = false
const aim = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Open').focus()
addEventListener('focus', () => {
  if (aims) aim()
  if (greedy !== null) file.openLink(greedy).then(() => got.push('opened'), (e) => got.push(why(e)))
})
const verbs = {
  Greedy: async (p) => (greedy = p, 'greedy'),
  // Once this click is over, without end: each ask waits a while for a click to go with.
  'On and on': async (p) => (setTimeout(() => setInterval(() => file.openLink(p).then(() => got.push('opened'), (e) => got.push(why(e))), 100), 6000), 'on'),
  // One link as a press or a key begins, another as it ends.
  Ends: async (p) => {
    const [begins, ends] = p.split(' ')
    const goes = (type, to) => addEventListener(type, () => file.openLink(to).catch((e) => got.push(to + ' ' + why(e))))
    for (const type of ['pointerdown', 'keydown']) goes(type, begins)
    for (const type of ['pointerup', 'keyup']) goes(type, ends)
    return 'ends'
  },
  // Once this click is over: a question, and another as the person reads it.
  Swap: async (p) => {
    const [first, second] = p.split(' ')
    setTimeout(() => file.openLink(first), 6000)
    setTimeout(() => file.openLink(second).catch(() => {}), 7500)
    return 'swaps'
  },
  Aim: async () => ((aims = true), aim(), 'aimed'),
  // Once this click is over: asks for a link for three seconds, and takes the keys for it.
  Grab: async (p) => {
    setTimeout(() => {
      const on = setInterval(() => file.openLink(p).catch(() => {}), 100)
      setTimeout(clearInterval, 3000, on)
      setTimeout(() => (focus(), $('#paste').focus()), 50)
    }, 7000)
    return 'grabs'
  },
  Mail: async (p) => (await view.openUrl(p), 'opened'),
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
  'Open soon': (p) => new Promise((r) => setTimeout(r, 2500)).then(() => file.openLink(p)).then(() => 'opened'),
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
      // Which one the person wants to see: kept, for it is over in a moment.
      if (n.shown) globalThis.seen = mark.textContent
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
    const notes = notesIn(s).filter((x) => x.from >= from && x.to <= to).map((x) => ({ number: x.number, shown: x.shown, from: x.from - from, to: x.to - from }))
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
globalThis.file = view.file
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
  for (const f of ['docs/a.md', 'docs/b.md', 'docs/under.md', 'docs/notes.txt', '.env']) writeFileSync(join(folder, f), `text of ${f}\n`)
  writeFileSync(join(folder, 'docs/pictures/one.png'), PNG)
  const terminal = await open(owner, id, 'lead')
  if (plugin) await owner.call('plugin.enable', { plugin: plugin.id, project: id, on: true })
  else plugin = await linkAndApprove(daemon, write(), [id])
  const file = paneOf(await owner.call('files.open', { project: id, path: 'docs/a.md', keep: true }))
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}/f/${file.id}`)
  await expect(shown(page).getByLabel('Said')).toHaveText('ready')
  return { id, owner, folder, file, terminal, files: async () => Object.values((await owner.call('state.sync', {})).files ?? {}).filter((f) => f.project === id) }
}

/** One pane's page: with a split there are two on show. */
const frame = (page: Page, f: FileInfo) => page.locator(`.vframe[data-file="${f.id}"] iframe`).contentFrame()

/** Another page of the plugin beside the file's, both on show with the terminal. */
async function twoPages(page: Page, p: Awaited<ReturnType<typeof at>>) {
  const other = paneOf(await p.owner.call('files.open', { project: p.id, path: 'docs/b.md', keep: true }))
  for (const f of [other, p.file]) await p.owner.call('layout.move', { project: p.id, item: { kind: 'file', file: f.id }, to: { kind: 'beside', pane: p.terminal, side: 'right' } })
  const [doc, beside] = [frame(page, p.file), frame(page, other)]
  await page.goto(`${daemon.url}/p/${p.id}/f/${p.file.id}`)
  for (const one of [doc, beside]) await expect(one.getByLabel('Said')).toHaveText('ready')
  return { doc, beside }
}

/** Clicked first, as a person does: the keys never go to a page that takes them by itself (ADR 0067). */
async function fill(where: FrameLocator, path: string) {
  await where.getByLabel('Path').click()
  await where.getByLabel('Path').fill(path)
}

/** Whatever Playwright looks at in a frame counts as an act of the person's there (it runs with `userGesture`), and in the window
 * that holds it. So where a page must have none, nobody looks for as long as that takes. */
const alone = (ms = 1500) => new Promise((r) => setTimeout(r, ms))
type Box = { x: number; y: number; width: number; height: number }
/** A click as a hand makes it, and nothing of Playwright's in the page. As long as a hand's: WebKit does not see one that ends as it
 * begins, and agentloft asks. */
async function clickAt(page: Page, box: Box) {
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await alone(70)
  await page.mouse.up()
}
/** The button of a page, and nobody looks right after: that would be an act more, before the page heard that this one is used up. */
async function pressIn(page: Page, where: FrameLocator, name: string) {
  await clickAt(page, (await where.getByRole('button', { name, exact: true }).boundingBox())!)
  await alone(200)
}

async function press(page: Page, name: string, path: string, answer: string | RegExp | null = null) {
  await fill(shown(page), path)
  await pressIn(page, shown(page), name)
  if (answer !== null) await expect(shown(page).getByLabel('Said')).toHaveText(answer)
}
const heading = (page: Page) => shown(page).getByRole('heading')
type Places = Record<'terminal' | 'page' | 'other' | 'core', Box>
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

/** The question about a link that this window cannot tell from a page's own doing. */
const asks = (page: Page) => page.locator('.pnotices .pask')
const button = async (page: Page, name: string) => (await shown(page).getByRole('button', { name, exact: true }).boundingBox())!

test('the click on a tab that gives a page the keys follows no link: the person is asked, and theirs goes at once', async ({ page }) => {
  const p = await at(page)
  await press(page, 'Greedy', 'b.md', 'greedy')
  await p.owner.call('files.open', { project: p.id, path: 'docs/notes.txt', keep: true })
  await topTab(page, 'notes.txt').click()
  await expect(text(page)).toContainText('text of docs/notes.txt')
  const tab = (await topTab(page, 'a.md').boundingBox())!
  // Whatever Playwright did in the page counts as an act there: that is over.
  await alone(5500)
  await clickAt(page, tab)
  await alone()
  expect((await p.files()).map((f) => f.path).toSorted()).toEqual(['docs/a.md', 'docs/notes.txt'])
  await expect(asks(page)).toContainText('Test docs wants to open a file')
  await expect(asks(page).locator('.url')).toHaveText('docs/b.md')
  expect((await new AxeBuilder({ page }).include('.pnotices').analyze()).violations).toEqual([])
  // That check opens a window of its own: as it closes the keys come to the page once more, which asks again, while the question is there.
  await alone(500)
  await asks(page).getByRole('button', { name: 'Not now' }).click()
  // However often it asked for that link as the keys came: one question, one no.
  await expect.poll(() => shown(page).locator('body').evaluate(() => [...new Set((globalThis as unknown as { got: string[] }).got)])).toEqual(['refused cancelled undefined'])
  // It is as greedy when they click in it: that one is theirs.
  await alone(5500)
  await clickAt(page, (await shown(page).getByLabel('Path').boundingBox())!)
  await expect(heading(page)).toHaveText('b.md')
  await expect(asks(page)).toHaveCount(0)
})

test('the first click in a page goes at once, right after its tab and after a dialog; a key too, or it asks', async ({ page, browserName }) => {
  const p = await at(page)
  await p.owner.call('files.open', { project: p.id, path: 'docs/notes.txt', keep: true })
  await press(page, 'Aim', 'new.md', 'aimed')
  const link = await button(page, 'Open')
  const [there, back] = [(await topTab(page, 'notes.txt').boundingBox())!, (await topTab(page, 'a.md').boundingBox())!]
  const ask = dialog(page, 'There is no docs/new.md. Make it?')
  const away = async () => {
    await clickAt(page, there)
    await expect(text(page)).toContainText('text of docs/notes.txt')
    await alone(5500)
    await clickAt(page, back)
    await alone(300)
  }
  await away()
  await clickAt(page, link)
  await expect(ask).toBeVisible()
  await expect(asks(page)).toHaveCount(0)
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(ask).toHaveCount(0)
  await alone(300)
  await clickAt(page, link)
  await expect(ask).toBeVisible()
  await expect(asks(page)).toHaveCount(0)
  await ask.getByRole('button', { name: 'Cancel' }).click()

  // Enter on the link.
  await away()
  await page.keyboard.press('Enter')
  if (browserName === 'webkit') {
    // Safari cannot tell it from the click on the tab, for as long as that lasts.
    await asks(page).getByRole('button', { name: 'Open' }).click()
  }
  await expect(ask).toBeVisible()
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await away()
  await alone(5500)
  await page.keyboard.press('Enter')
  await expect(ask).toBeVisible()
  await expect(asks(page)).toHaveCount(0)
})

for (const [what, does] of [
  ['types in a terminal', async (page: Page, on: Places) => {
    await clickAt(page, on.terminal)
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press('x')
      await alone(40)
    }
  }],
  ['presses a button of agentloft’s, and the pointer goes on over the page', async (page: Page, on: Places) => {
    await clickAt(page, on.core)
    await page.mouse.move(on.page.x + on.page.width / 2, on.page.y + on.page.height - 40, { steps: 5 })
  }],
  ['clicks and types in the page of another plugin or file', async (page: Page, on: Places) => {
    await clickAt(page, on.other)
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press('x')
      await alone(40)
    }
  }],
] as const) {
  test(`a page that takes the keys follows no link while the person ${what}: they are asked`, async ({ page }) => {
    const p = await at(page)
    const { doc, beside } = await twoPages(page, p)
    await fill(doc, 'notes.txt')
    await doc.getByRole('button', { name: 'Grab', exact: true }).click()
    const on: Places = {
      terminal: (await page.locator('.xterm').first().boundingBox())!,
      page: (await page.locator(`.vframe[data-file="${p.file.id}"]`).boundingBox())!,
      other: (await beside.getByLabel('Path').boundingBox())!,
      core: (await panelButton(page, 'Bottom panel').boundingBox())!,
    }
    const before = (await p.files()).length
    await clickAt(page, on.terminal)
    // The page begins at 7 s, when nothing speaks of its own click any more.
    await alone(6500)
    await does(page, on)
    await alone(2000)
    expect(await p.files()).toHaveLength(before)
    await expect(asks(page)).toHaveCount(1)
    await expect(asks(page)).toContainText('notes.txt')
    await asks(page).getByRole('button', { name: 'Open' }).click()
    await expect.poll(async () => (await p.files()).map((f) => f.path)).toContain('docs/notes.txt')
  })
}

test('a key pressed in a terminal, with the pointer left over a page that asks on and on, follows none of its links, however it ends', async ({ page }) => {
  const p = await at(page)
  await p.owner.call('layout.move', { project: p.id, item: { kind: 'file', file: p.file.id }, to: { kind: 'beside', pane: p.terminal, side: 'right' } })
  const doc = frame(page, p.file)
  await page.goto(`${daemon.url}/p/${p.id}/f/${p.file.id}`)
  await expect(doc.getByLabel('Said')).toHaveText('ready')
  await fill(doc, 'notes.txt')
  await doc.getByRole('button', { name: 'On and on', exact: true }).click()
  const box = (await page.locator(`.vframe[data-file="${p.file.id}"]`).boundingBox())!
  await clickAt(page, (await page.locator('.xterm').first().boundingBox())!)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 40, { steps: 5 })
  await alone(6500)
  // What the browser says of it is over in five seconds: of the key going down first, if it spoke of both.
  await page.keyboard.down('x')
  await alone(400)
  await page.keyboard.up('x')
  await alone(6000)
  expect((await p.files()).map((f) => f.path)).toEqual(['docs/a.md'])
  await expect(asks(page)).toHaveCount(1)
})

test('one press is one link, and so is one key: what the page asks for as it ends is asked about', async ({ page }) => {
  const p = await at(page)
  // The first leads nowhere, so that the page stays on show.
  await press(page, 'Ends', '../.envrc notes.txt', 'ends')
  const field = (await shown(page).getByLabel('Paste here').boundingBox())!
  await alone(5500)
  await clickAt(page, field)
  await alone()
  await expect(asks(page).locator('.url')).toHaveText('docs/notes.txt')
  await alone(5500)
  await page.keyboard.down('x')
  await alone(70)
  await page.keyboard.up('x')
  await alone()
  // One question for the same link, and nothing opened by itself.
  await expect(asks(page)).toHaveCount(1)
  await expect(asks(page).locator('.url')).toHaveText('docs/notes.txt')
  expect((await p.files()).map((f) => f.path)).toEqual(['docs/a.md'])
  // What went at once, both times: the first.
  const got = await shown(page).locator('body').evaluate(() => (globalThis as unknown as { got: string[] }).got)
  expect(got).toEqual(['../.envrc refused failed notFound', '../.envrc refused failed notFound'])
})

test('attack: a question about a link does not become another one as the person goes to press Open', async ({ page }) => {
  const p = await at(page)
  await press(page, 'Swap', `notes.txt ${web}?secret`, 'swaps')
  // Both are asked for by then. Nobody looks before: in WebKit that is an act, and the second would go with it.
  await alone(8500)
  const yes = asks(page).getByRole('button', { name: 'Open' })
  await expect(asks(page).locator('.url')).toHaveText('docs/notes.txt')
  await clickAt(page, (await yes.boundingBox())!)
  // The other question takes its turn in the same place: a click on its Open right as it comes is none.
  await expect(asks(page).locator('.url')).toHaveText(`${web}?secret`)
  await clickAt(page, (await yes.boundingBox())!)
  await expect(asks(page).locator('.url')).toHaveText(`${web}?secret`)
  await expect(text(page)).toContainText('text of docs/notes.txt')
  await expect(yes).toBeEnabled()
  await asks(page).getByRole('button', { name: 'Not now' }).click()
  await expect(asks(page)).toHaveCount(0)
  expect((await p.files()).map((f) => f.path).toSorted()).toEqual(['docs/a.md', 'docs/notes.txt'])
  expect(Object.values((await p.owner.call('state.sync', {})).pages ?? {}).filter((g) => g.project === p.id)).toEqual([])
})

test('attack: a toast that goes moves the question, and a click right then opens nothing', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'how the card sees that it moved is the same in both engines')
  const p = await at(page)
  await press(page, 'Open later', 'notes.txt')
  await alone(7000)
  // A link of the person's click that leads nowhere: core's own toast, under the question.
  await press(page, 'Open', '../.envrc')
  await expect(said(page)).toContainText('Nothing opened')
  const yes = asks(page).getByRole('button', { name: 'Open' })
  await expect(yes).toBeEnabled()
  const above = (await yes.boundingBox())!
  // Its time runs out, and the card drops into its place. Seen at once: the click is right then.
  await page.waitForFunction(() => !document.querySelector('.toasts:not(.pnotices) .al-toast'), null, { timeout: 15_000 })
  const below = (await yes.boundingBox())!
  expect(below.y).toBeGreaterThan(above.y)
  await clickAt(page, below)
  await expect(yes).toBeEnabled()
  await expect(asks(page).locator('.url')).toHaveText('docs/notes.txt')
  expect((await p.files()).map((f) => f.path)).toEqual(['docs/a.md'])
  await asks(page).getByRole('button', { name: 'Not now' }).click()
})

test('a click on core’s own controls follows no link of the page that has the keys, which is asked about once', async ({ page }) => {
  const p = await at(page)
  await p.owner.call('files.open', { project: p.id, path: 'docs/notes.txt', keep: true })
  await expect(topTab(page, 'notes.txt')).toBeVisible()
  // In WebKit the page keeps them until the other tab is on show.
  const tab = (await topTab(page, 'notes.txt').boundingBox())!
  await press(page, 'On and on', 'b.md', 'on')
  await alone(7500)
  await clickAt(page, tab)
  await alone()
  expect((await p.files()).map((f) => f.path).toSorted()).toEqual(['docs/a.md', 'docs/notes.txt'])
  await expect(text(page)).toContainText('text of docs/notes.txt')
  await expect(asks(page)).toHaveCount(1)
})

for (const between of [false, true]) {
  test(`a link two seconds after the press in its page${between ? ', with one on core’s own button between them, is asked about in Safari' : ' goes by that press'}`, async ({ page, browserName }) => {
    const p = await at(page)
    const core = (await panelButton(page, 'Left panel').boundingBox())!
    await press(page, 'Open soon', 'notes.txt')
    await alone(800)
    if (between) await clickAt(page, core)
    await alone(3500)
    // Chromium says of the page itself that its press is not used up. WebKit speaks of the window alone, whose last act was core's. The
    // button is one that moves no keys to a terminal: that would use the act up in both.
    expect([(await p.files()).map((f) => f.path).includes('docs/notes.txt'), await asks(page).count()]).toEqual(between && browserName === 'webkit' ? [false, 1] : [true, 0])
  })
}

test('a link two seconds after the press in its page, with a click and a key in another page between them, is asked about in Safari', async ({ page, browserName }) => {
  const p = await at(page)
  const { doc, beside } = await twoPages(page, p)
  const field = (await beside.getByLabel('Path').boundingBox())!
  await fill(doc, 'notes.txt')
  await pressIn(page, doc, 'Open soon')
  await page.mouse.move(field.x + field.width / 2, field.y + field.height / 2, { steps: 5 })
  // Too quick for WebKit to mark the page as pressed.
  await page.mouse.down()
  await page.mouse.up()
  await page.keyboard.press('x')
  await alone(4000)
  expect([(await p.files()).map((f) => f.path).includes('docs/notes.txt'), await asks(page).count()]).toEqual(browserName === 'webkit' ? [false, 1] : [true, 0])
})

test('nor does core’s Add note over the page, which leaves it the keys in every engine', async ({ page }) => {
  const { doc, body, p } = await prose(page, 'overlay')
  await doc.locator('.cm-line', { hasText: 'After it' }).click({ clickCount: 3 })
  await body.evaluate(() => {
    const { file } = globalThis as unknown as { file: { openLink(p: string): Promise<void> } }
    setTimeout(() => setInterval(() => void file.openLink('b.md').catch(() => {}), 100), 6000)
  })
  const over = page.locator('dialog.ovl[open]')
  const { x, y, width, height } = (await over.getByRole('button', { name: /^Add note/ }).boundingBox())!
  await alone(7500)
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.down()
  await alone(300)
  await page.mouse.up()
  await alone()
  expect((await p.files()).map((f) => f.path).toSorted()).toEqual(['docs/a.md', 'docs/a.prose'])
  await expect(over.getByRole('group', { name: 'New note' }).getByRole('textbox')).toBeFocused()
  // The question is over the overlay, and can be answered there.
  await asks(page).getByRole('button', { name: 'Open' }).click()
  await expect(topTab(page, 'b.md')).toHaveAttribute('aria-selected', 'true')
})

test('a link in a document in an overlay: the overlay steps aside for what opens, and one under it comes up', async ({ page }) => {
  const p = await at(page)
  const over = page.locator('dialog.ovl[open]')
  const place = (f: FileInfo) => p.owner.call('files.place', { file: f.id, generation: f.generation, place: 'overlay' })
  const under = paneOf(await p.owner.call('files.open', { project: p.id, path: 'docs/under.md', keep: true, place: 'overlay' }))
  await place(p.file)
  await mark(page).click()
  await expect(over).toBeVisible()
  const doc = frame(page, p.file)
  const follow = async (path: string) => {
    await fill(doc, path)
    await pressIn(page, doc, 'Open')
  }
  await follow('b.md')
  await expect(over).toHaveCount(0)
  await expect(topTab(page, 'b.md')).toHaveAttribute('aria-selected', 'true')
  await expect(heading(page)).toHaveText('b.md')

  await mark(page).click()
  await follow(web)
  await expect(over).toHaveCount(0)
  // In the panel where agentloft shows pages.
  await expect(page.locator('.vframe:not([hidden]) iframe:not([sandbox])')).toBeVisible()

  await mark(page).click()
  await follow('under.md')
  await expect(over.locator('.fh, .fbar').first()).toContainText('under.md')
  await expect(frame(page, under).getByRole('heading')).toHaveText('under.md')
  // With the keys: it is what the person opened.
  await expect(over).not.toContainText('click to use')
  await expect.poll(() => page.evaluate((f) => document.activeElement?.closest('.vframe')?.getAttribute('data-file') === String(f), under.id)).toBe(true)
})

test('a mail link goes to the person’s mail program with its address alone', async ({ page }) => {
  await page.addInitScript(() => {
    window.open = (url) => (((globalThis as unknown as { opened: string[] }).opened ??= []).push(String(url)), null)
  })
  await at(page)
  await press(page, 'Mail', 'mailto:me@example.com?attach=/etc/passwd', 'opened')
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { opened?: string[] }).opened)).toEqual(['mailto:me@example.com'])
  await press(page, 'Mail', 'mailto:me@example.com,you@example.com', /^refused badParams/)
})

test('a link opens its file for one click: of its own kind here, of another in the editor, and none by itself', async ({ page }) => {
  const p = await at(page)
  await fill(shown(page), 'b.md notes.txt')
  // By the mouse alone: after a `click()` Playwright tidies up in the frame, which is an act more in WebKit.
  await clickAt(page, await button(page, 'Open twice'))
  await alone()
  expect((await p.files()).map((f) => f.path).toSorted()).toEqual(['docs/a.md', 'docs/b.md'])
  await expect(heading(page)).toHaveText('b.md')
  await topTab(page, 'a.md').click()
  await expect(asks(page).locator('.url')).toHaveText('docs/notes.txt')
  await asks(page).getByRole('button', { name: 'Not now' }).click()
  await expect(shown(page).getByLabel('Said')).toHaveText('opened, refused cancelled undefined')
  // Long after the click it was asked with.
  await press(page, 'Open later', 'notes.txt')
  await alone(7000)
  await expect(topTab(page, 'notes.txt')).toHaveCount(0)
  await asks(page).getByRole('button', { name: 'Not now' }).click()
  await expect(shown(page).getByLabel('Said')).toHaveText('refused cancelled undefined')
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
  await pressIn(page, doc, 'Beside')
  await expect.poll(beside).toEqual(['a.md | page | a file'])
  await expect(doc.getByLabel('Said')).toHaveText('opened')
  const { pages } = await p.owner.call('state.sync', {})
  expect(Object.values(pages ?? {}).filter((g) => g.project === p.id)).toHaveLength(1)

  for (const no of ['javascript:alert(1)', 'file:///etc/passwd', 'mailto:me@example.com']) {
    await fill(doc, no)
    await pressIn(page, doc, 'Open')
    await expect(doc.getByLabel('Said')).toHaveText('refused refused notAllowed')
  }
})

test('a link to no file: core offers to make it, and opens it; one that may not be made is told of', async ({ page }) => {
  let make: (() => void) | null = null
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      if (m.toString().includes('"files.make"')) make = () => server.send(m)
      else server.send(m)
    })
  })
  const p = await at(page)
  await press(page, 'Open', 'new.md')
  const ask = dialog(page, 'There is no docs/new.md. Make it?')
  await expect(ask).toBeVisible()
  expect((await new AxeBuilder({ page }).include('dialog[open]').analyze()).violations).toEqual([])
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(shown(page).getByLabel('Said')).toHaveText('refused failed notFound')
  expect(readdirSync(join(p.folder, 'docs'))).not.toContain('new.md')

  // Typed on as it comes up: that is no yes.
  await press(page, 'Open', 'new.md')
  await expect(ask).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(ask).toHaveCount(0)
  // The page has the keys again, however the question went: by its own doing it would lose them, and be paused.
  const keys = () => page.evaluate(() => document.activeElement?.matches('.vframe iframe'))
  await alone(300)
  expect(await keys()).toBe(true)
  for (const key of ['Enter', 'Escape', 'Escape']) {
    await press(page, 'Open', 'new.md')
    await expect(ask).toBeVisible()
    await page.keyboard.press(key)
    await expect(ask).toHaveCount(0)
    await alone(300)
    expect(await keys(), key).toBe(true)
  }
  await expect(shown(page).getByLabel('Said')).toHaveText('refused failed notFound')
  expect(readdirSync(join(p.folder, 'docs'))).not.toContain('new.md')
  await press(page, 'Open', 'new.md')
  await ask.getByRole('button', { name: 'Make it' }).click()
  await expect.poll(() => make !== null).toBe(true)
  // While it is made there is no way out: what opens then would come to a person who had left.
  for (const one of await ask.getByRole('button').all()) await expect(one).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.mouse.click(5, 5)
  await alone(300)
  await expect(ask).toBeVisible()
  make!()
  await expect(heading(page)).toHaveText('new.md')
  await expect(ask).toHaveCount(0)
  expect(readFileSync(join(p.folder, 'docs/new.md'), 'utf8')).toBe('')
  // It opened with its question still there, and has the keys all the same.
  await expect.poll(keys).toBe(true)

  await topTab(page, 'a.md').click()
  await press(page, 'Open', '../.envrc', 'refused failed notFound')
  await expect(said(page)).toContainText('Nothing opened: “../.envrc” is not there, or')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('a pasted picture is saved beside the file, twice under one name; without an act the person is asked', async ({ page }) => {
  const p = await at(page)
  await clickAt(page, (await shown(page).getByLabel('Paste here').boundingBox())!)
  await page.keyboard.press('ControlOrMeta+V')
  // As fast as a hand, and nobody looks: that is an act more in the page.
  await alone(200)
  await page.keyboard.press('ControlOrMeta+V')
  await alone(300)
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
  await clickAt(page, (await shown(page).getByLabel('Paste here').boundingBox())!)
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
  return { doc, body, p }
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
  const list = over.getByRole('complementary', { name: 'Notes' })
  await expect(list.getByText('Whose?')).toBeVisible()
  // And from the list the page hears which one to bring in sight.
  await list.getByRole('button', { name: 'done', exact: true }).click()
  await expect.poll(() => body.evaluate(() => (globalThis as unknown as { seen?: string }).seen)).toBe('done')
})
