// What a tree of the project's files does through the plugin API, in a real window: one file for one click, with what the
// person chose for it; core's question before the Trash; and a file that gets another name, or goes, while the person
// types in it. The plugin here has the tree's rights and a button for each thing. The Trash is a folder of the test's.

import AxeBuilder from '@axe-core/playwright'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { FilesOpenParams, PluginInfo } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { ctrlKeysEverywhere, freshProject, open, topTab } from './goals/layout-helpers.ts'
import { linkAndApprove } from './goals/plugin-helpers.ts'
import { paneOf, signIn } from './pages.ts'

// A trace's snapshots run code in every frame, and in the window whenever a frame comes; Chromium takes that for an act of
// the person's in it. What a page may do without one is what is tested here, so the traces come without them.
test.use({ trace: { mode: 'retain-on-failure', snapshots: false } })

let daemon: Daemon
let trash = ''
let tree: PluginInfo | null = null
test.beforeAll(async () => {
  trash = mkdtempSync('/tmp/al-e2e-trash-')
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS, trash } })
  ctrlKeysEverywhere(daemon)
  // The plugin here is the tree: agentloft's own would be the panel on show.
  await (await daemon.owner()).call('plugin.enable', { plugin: 'agentloft.files', project: null, on: false })
})
test.afterAll(async () => {
  await daemon?.stop()
  if (trash) rmSync(trash, { recursive: true, force: true })
})

const PAGE = `<!doctype html><html lang="en"><head><title>Tree</title><link rel="stylesheet" href="/sdk/1/al.css">
<script type="module" src="page.js"></script></head><body><main>
<label>File <input id="path"></label> <label>New name <input id="to"></label>
<p>${['Open', 'Open two', 'Open later', 'Open with', 'Rename', 'New folder', 'Search', 'Trash'].map((b) => `<button type="button">${b}</button>`).join(' ')}</p>
<p><button type="button" data-flood="Open">Open for ever</button> <button type="button" data-flood="Trash">Ask for ever</button>
<label>Type <input id="type"></label></p>
<output aria-label="Said">none</output> <output aria-label="Reveal"></output></main></body></html>`

const SCRIPT = `import { view } from '/sdk/1/view.js'
await view.ready
const $ = (q) => document.querySelector(q)
const said = $('[aria-label=Said]')
$('[aria-label=Reveal]').textContent = view.reveal ?? 'no reveal'
view.onMessage((m) => (m.nth === undefined ? (said.textContent = m.said) : heard.push(m.said)))
// A page that goes on asking: one file after the other, or the same question, for four seconds.
const heard = []
let file = 0
function flood(what) {
  said.textContent = '…'
  let nth = 0
  const more = setInterval(() => {
    if (nth === 40) {
      clearInterval(more)
      return setTimeout(() => (said.textContent = 'over ' + JSON.stringify(heard)), 500)
    }
    void view.post({ do: what, path: what === 'Open' ? 'src/' + file++ + '.txt' : 'src/a.ts', keep: true, nth: nth++ })
  }, 100)
}
for (const b of document.querySelectorAll('[data-flood]')) b.addEventListener('click', () => flood(b.dataset.flood))
let typed
$('#type').addEventListener('input', () => {
  void view.post({ do: 'Nothing' })
  clearTimeout(typed)
  typed = setTimeout(flood, 500, 'Open')
})
for (const b of document.querySelectorAll('button:not([data-flood])')) b.addEventListener('click', () => {
  said.textContent = '…'
  void view.post({ do: b.textContent, path: $('#path').value, to: $('#to').value })
})
said.textContent = 'ready'
`

const MAIN = `import { definePlugin } from 'agentloft:plugin'
export default definePlugin({
  activate(ctx) {
    ctx.commands.register('tree-show', async () => {
      await ctx.views.open({ view: 'tree', host: 'zone', key: 'tree' })
      return { code: 0 }
    })
    const verbs = {
      Nothing: async () => 'nothing',
      Open: async (m) => (await ctx.files.open(m.path, m.keep ? { keep: true } : {}), 'opened'),
      'Open two': async (m) => {
        const [a, b] = await Promise.allSettled([ctx.files.open(m.path), ctx.files.open(m.to)])
        return a.status + ' ' + (b.status === 'rejected' ? b.reason.code : 'asked')
      },
      'Open later': async (m) => {
        await new Promise((r) => setTimeout(r, 6000))
        await ctx.files.open(m.path)
        return 'told'
      },
      'Open with': async (m) => (await ctx.files.openWith(m.path), 'asked'),
      Rename: async (m) => (await ctx.files.rename(m.path, m.to), 'renamed'),
      'New folder': async (m) => (await ctx.files.makeFolder(m.path), 'made'),
      Search: async (m) => (await ctx.files.search(m.path)).files.map((f) => f.path).join(' '),
    }
    ctx.views.onMessage('tree', async (m, instance) => {
      const why = (e) => 'refused ' + e.code + ' ' + e.reason
      if (m.do === 'Trash') {
        // The person may take minutes, and this handler may not.
        const tell = (said) => instance.post({ said, nth: m.nth })
        return void ctx.files.trash(m.path).then((gone) => tell(gone ? 'gone' : 'kept'), (e) => tell(why(e)))
      }
      let said
      try {
        said = await verbs[m.do](m)
      } catch (e) {
        said = why(e)
      }
      await instance.post({ said, nth: m.nth })
    })
  },
})
`

function plugin(): string {
  const dir = join(daemon.home, 'plugins', 'tree')
  mkdirSync(join(dir, 'page'), { recursive: true })
  const manifest = {
    api: 2, id: 'test.tree', name: 'Test tree', version: '1.0.0', sdk: '^1.0', scope: 'project', main: 'main.js', description: 'Shows the files.',
    capabilities: { files: [{ root: '$project', access: 'write' }], protocol: ['files.open'] },
    contributes: {
      views: [{ id: 'tree', page: 'page/index.html', title: 'Test tree', hosts: ['zone'], zone: 'right' }],
      commands: [{ name: 'tree-show', summary: 'Show the tree' }],
    },
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'page/index.html'), PAGE)
  writeFileSync(join(dir, 'page/page.js'), SCRIPT)
  writeFileSync(join(dir, 'main.js'), MAIN)
  return dir
}

let n = 0
async function project() {
  const owner = await daemon.owner()
  const name = `tree${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  mkdirSync(join(folder, 'src/deep'), { recursive: true })
  for (const f of ['src/a.ts', 'src/b.ts', 'src/deep/c.ts', 'run.say']) writeFileSync(join(folder, f), `// ${f}\n`)
  await open(owner, id, 'lead')
  if (tree) await owner.call('plugin.enable', { plugin: tree.id, project: id, on: true })
  else tree = await linkAndApprove(daemon, plugin(), [id])
  await owner.call('command.run', { run: n, name: 'tree-show', argv: [], cwd: '/', project: id })
  const file = async (path: string, over: Partial<FilesOpenParams> = {}) => paneOf(await owner.call('files.open', { project: id, path, keep: true, ...over }))
  return { id, folder, owner, file, read: (path: string) => readFileSync(join(folder, path), 'utf8'), has: (path: string) => existsSync(join(folder, path)) }
}
type Project = Awaited<ReturnType<typeof project>>

const side = (page: Page) => page.locator('.vframe:not([data-file]):not([hidden]) iframe').contentFrame()
const said = (page: Page) => side(page).getByLabel('Said')
const text = (page: Page) => page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame().getByRole('textbox', { name: /: text$/ })
const state = (page: Page) => page.locator('.file output.saved')

async function at(page: Page, p: Project, file?: number) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.id}${file === undefined ? '' : `/f/${file}`}`)
  await expect(said(page)).toHaveText('ready')
}

/** With a click first: agentloft pauses a page that takes the keyboard without one. */
async function fill(page: Page, field: string, value: string) {
  await side(page).getByLabel(field).click()
  await side(page).getByLabel(field).fill(value)
}

async function does(page: Page, what: string, path: string, to = '') {
  await fill(page, 'File', path)
  await fill(page, 'New name', to)
  await side(page).getByRole('button', { name: what, exact: true }).click()
}

/** Types at the end of the first line of the file on show. */
async function type(page: Page, words: string) {
  await expect(text(page)).toBeVisible()
  await text(page).locator('.cm-line').first().click()
  await page.keyboard.press('End')
  await page.keyboard.type(words)
  await expect(text(page)).toContainText(words)
}

test('a click opens one file; a second one, and one that comes late, ask the person', async ({ page }) => {
  const p = await project()
  await at(page, p)
  await does(page, 'Open', 'src/a.ts')
  await expect(text(page)).toContainText('// src/a.ts')
  await expect(said(page)).toHaveText('opened')
  await does(page, 'Open two', 'src/b.ts', 'src/deep/c.ts')
  await expect(text(page)).toContainText('// src/b.ts')
  const ask = page.getByText('Test tree wants to open a file')
  await expect(ask).toBeVisible()
  await expect(topTab(page, 'c.ts')).toHaveCount(0)
  await page.getByRole('button', { name: 'Open', exact: true }).last().click()
  await expect(text(page)).toContainText('// src/deep/c.ts')
  await expect(ask).toBeHidden()
  await does(page, 'Open later', 'src/a.ts')
  await expect(ask).toBeVisible({ timeout: 15_000 })
  await expect(text(page)).toContainText('// src/deep/c.ts')
  await page.getByRole('button', { name: 'Not now' }).click()
  await expect(ask).toBeHidden()
  await expect(topTab(page, 'a.ts')).toHaveCount(0)
})

test('a page that goes on asking after one click gets one file, or one question; typing banks no clicks', async ({ page }) => {
  const p = await project()
  for (let i = 0; i < 80; i++) writeFileSync(join(p.folder, 'src', `${i}.txt`), `${i}\n`)
  await at(page, p)
  // Nothing looks at the page while it goes on: that makes it active in Chromium, as a click does.
  const over = async () => {
    await page.waitForTimeout(5000)
    await expect(said(page)).toContainText('over')
  }
  const tabs = page.getByRole('tablist', { name: 'Tabs' }).getByRole('tab', { name: /\.txt/ })
  await side(page).getByRole('button', { name: 'Open for ever' }).click()
  await over()
  await expect(tabs).toHaveCount(1)
  await expect(page.getByText('Test tree wants to open a file')).toHaveCount(1)
  await page.getByRole('button', { name: 'Not now' }).click()

  // A plugin may do three things in ten seconds: nothing here is that limit's.
  await page.waitForTimeout(6000)
  await side(page).getByLabel('Type').click()
  await page.keyboard.type('some words', { delay: 30 })
  await over()
  await expect(tabs).toHaveCount(2)
  await expect(page.getByText('Test tree wants to open a file')).toHaveCount(1)
  await page.getByRole('button', { name: 'Not now' }).click()

  await side(page).getByRole('button', { name: 'Ask for ever' }).click()
  const dialog = page.getByRole('dialog', { name: 'Move a.ts to the Trash?' })
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Enter')
  await over()
  await expect(dialog).toBeHidden()
  const said1 = (await said(page).textContent())!
  expect(said1.match(/kept/g)).toHaveLength(1)
  expect(said1).toContain('noGesture')
  expect(p.has('src/a.ts')).toBe(true)
})

test('a command of the person’s does not start through a plugin that may start none', async ({ page }) => {
  const p = await project()
  await p.owner.call('files.setType', { kind: '.say', choice: { opener: { kind: 'command', argv: ['sh', '-c', 'echo ran > ran; exec sleep 600', 'x', '{file}'] }, place: 'tab' } })
  await at(page, p)
  await does(page, 'Open with', 'run.say')
  const dialog = page.getByRole('dialog', { name: /run\.say/ })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  // WebKit does not tell the window that the pointer came back over the page (`docs/backlog/`,
  // `safari-click-after-a-dialog.md`).
  if (test.info().project.name === 'webkit') await page.getByRole('banner').hover()
  await does(page, 'Open', 'run.say')
  await expect(page.locator('.file')).toBeVisible()
  await expect(text(page)).toContainText('// run.say')
  expect(p.has('ran')).toBe(false)
  await p.owner.call('files.setType', { kind: '.say' })
})

for (const scheme of ['light', 'dark'] as const) {
  test(`agentloft asks before the Trash, and names what goes: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme })
    const p = await project()
    await at(page, p)
    await does(page, 'Trash', 'src/deep')
    const dialog = page.getByRole('dialog', { name: 'Move deep to the Trash?' })
    await expect(dialog).toContainText('The folder and the file in it go.')
    await expect(dialog).toContainText('Test tree asked for this.')
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
    await page.screenshot({ path: test.info().outputPath(`trash-${scheme}.png`) })
    const { violations } = await new AxeBuilder({ page }).include('dialog[open]').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect(violations.map((v) => v.id)).toEqual([])
    await page.keyboard.press('Enter')
    await expect(dialog).toBeHidden()
    await expect(said(page)).toHaveText('kept')
    expect(p.has('src/deep/c.ts')).toBe(true)
    await does(page, 'Trash', 'src/deep')
    await dialog.getByRole('button', { name: 'Move to Trash' }).click()
    await expect(said(page)).toHaveText('gone')
    expect(p.has('src/deep')).toBe(false)
    expect(readdirSync(trash, { recursive: true }).some((f) => String(f).endsWith('c.ts'))).toBe(true)
  })
}

test('a file keeps its tab and what is typed in it under another name, and under another folder’s', async ({ page }) => {
  const p = await project()
  await at(page, p, (await p.file('src/a.ts')).id)
  await type(page, ' mine')
  await does(page, 'Rename', 'src/a.ts', 'src/new.ts')
  await expect(said(page)).toHaveText('renamed')
  await expect(topTab(page, 'new.ts')).toBeVisible()
  await expect(topTab(page, 'a.ts')).toHaveCount(0)
  await expect(state(page)).toHaveText('Saved')
  await expect.poll(() => p.read('src/new.ts')).toBe('// src/a.ts mine\n')
  expect(p.has('src/a.ts')).toBe(false)
  await type(page, ' more')
  await does(page, 'Rename', 'src', 'lib')
  await expect(said(page)).toHaveText('renamed')
  await expect.poll(() => p.has('lib/new.ts') && p.read('lib/new.ts')).toBe('// src/a.ts mine more\n')
  await expect(text(page)).toContainText('// src/a.ts mine more')
  expect(p.has('src')).toBe(false)
})

const goes = (page: Page) => page.getByRole('dialog', { name: 'Move a.ts to the Trash?' }).getByRole('button', { name: 'Move to Trash' }).click()

test('what is typed just before the question goes to the Trash with the file', async ({ page }) => {
  const p = await project()
  await at(page, p, (await p.file('src/a.ts')).id)
  await fill(page, 'File', 'src/a.ts')
  // The click takes the keys from the editor, which saves then: that crosses the question.
  await type(page, ' mine')
  await side(page).getByRole('button', { name: 'Trash' }).click()
  await goes(page)
  await expect(said(page)).toHaveText('gone')
  expect(p.has('src/a.ts')).toBe(false)
  const all = readdirSync(join(trash, 'Trash/files')).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(trash, 'Trash/files', f), 'utf8'))
  expect(all).toContain('// src/a.ts mine\n')
})

test('a text that is not on the disk stays when its file goes to the Trash, also after a reload', async ({ page }) => {
  const p = await project()
  await at(page, p, (await p.file('src/a.ts')).id)
  await type(page, ' mine')
  writeFileSync(join(p.folder, 'src/a.ts'), 'theirs\n')
  await expect(page.locator('.file')).toContainText('This file changed on disk while you were typing')
  await does(page, 'Trash', 'src/a.ts')
  await goes(page)
  await expect(said(page)).toHaveText('gone')
  await expect(page.locator('.file')).toContainText('This file is gone')
  await expect(text(page)).toContainText('// src/a.ts mine')
  await page.screenshot({ path: test.info().outputPath('gone.png') })
  await page.reload()
  await page.getByRole('button', { name: 'Save it again' }).click()
  await expect.poll(() => p.has('src/a.ts') && p.read('src/a.ts')).toBe('// src/a.ts mine\n')
})

test('a search, a new folder, and no way to reveal in a browser', async ({ page }) => {
  const p = await project()
  await at(page, p)
  await expect(side(page).getByLabel('Reveal')).toHaveText('no reveal')
  await does(page, 'Search', 'deep C')
  await expect(said(page)).toHaveText('src/deep/c.ts')
  await does(page, 'New folder', 'one/two')
  await expect(said(page)).toHaveText('made')
  expect(p.has('one/two')).toBe(true)
  await does(page, 'New folder', '../out')
  await expect(said(page)).toContainText('refused')
})
