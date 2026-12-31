// The Files panel as a person uses it: the tree of docs/ux/screens/files.html, on from the start, in a real window over a
// real folder. The Trash is a folder of the test's.

import AxeBuilder from '@axe-core/playwright'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { row, side, text } from './goals/files-helpers.ts'
import { catTo, ctrlKeysEverywhere, freshProject, inStrip, open, rightPanel, topTab } from './goals/layout-helpers.ts'
import { signIn } from './pages.ts'

const FILES = 'agentloft.files'

let daemon: Daemon
let trash = ''
test.beforeAll(async () => {
  trash = mkdtempSync('/tmp/al-e2e-trash-')
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS, trash } })
  ctrlKeysEverywhere(daemon)
})
test.afterAll(async () => {
  await daemon?.stop()
  if (trash) rmSync(trash, { recursive: true, force: true })
})

let n = 0
async function project(files: string[] = ['docs/guide.md', 'src/deep/c.ts', 'src/a.ts', 'src/b.ts', 'README.md', 'run.log', '.gitignore'], on = daemon) {
  const owner = await on.owner()
  const name = `shop${++n}`
  const { project: id } = await freshProject(on, owner, name, 0)
  const folder = join(on.home, name)
  const write = (path: string, data = `// ${path}\n`) => {
    mkdirSync(join(folder, path, '..'), { recursive: true })
    writeFileSync(join(folder, path), data)
  }
  for (const f of files) write(f, f === '.gitignore' ? '*.log\n' : undefined)
  return { id, folder, owner, write, has: (path: string) => existsSync(join(folder, path)) }
}
type Project = Awaited<ReturnType<typeof project>>

const tree = (page: Page) => side(page).getByRole('tree')
const names = (page: Page) => tree(page).getByRole('treeitem').evaluateAll((all) => all.map((e) => e.getAttribute('aria-label')))
const panel = (page: Page) => page.getByRole('group', { name: 'Files', exact: true }).and(page.locator('.psec'))
const item = (page: Page, name: string | RegExp) => side(page).getByRole('menuitem', { name })

async function at(page: Page, p: Project, on = daemon) {
  await signIn(page, on)
  await page.goto(`${on.url}/p/${p.id}`)
  await expect(tree(page).getByRole('treeitem').first()).toBeVisible()
}


test('the panel is there in a new project, and a click opens folders and files', async ({ page }) => {
  const p = await project()
  await at(page, p)
  await expect(tree(page)).toHaveAccessibleName(`Files of shop${n}`)
  expect(await names(page)).toEqual(['docs', 'src', '.gitignore', 'README.md', 'run.log'])
  await expect(row(page, 'run.log')).toHaveClass(/ignored/)
  await row(page, 'src').click()
  await expect(row(page, 'src')).toHaveAttribute('aria-expanded', 'true')
  await expect.poll(() => names(page)).toEqual(['docs', 'src', 'deep', 'a.ts', 'b.ts', '.gitignore', 'README.md', 'run.log'])
  await expect(row(page, 'a.ts')).toHaveAttribute('aria-level', '2')
  await row(page, 'a.ts').click()
  await expect(text(page)).toContainText('// src/a.ts')
  await expect(row(page, 'a.ts')).toHaveAttribute('aria-selected', 'true')
  await expect(row(page, 'a.ts'), 'a look at a file leaves the keys in the tree').toBeFocused()
  await row(page, 'b.ts').click()
  await expect(text(page)).toContainText('// src/b.ts')
  await expect(topTab(page, 'a.ts'), 'a preview gives way to the next').toHaveCount(0)
  await row(page, 'a.ts').dblclick()
  await expect(topTab(page, 'a.ts')).toBeVisible()
  await row(page, 'README.md').click()
  await expect(text(page)).toContainText('// README.md')
  await expect(topTab(page, 'a.ts'), 'a double click keeps the tab').toBeVisible()
  await page.reload()
  await expect(row(page, 'deep'), 'open folders are open again').toBeVisible()
})

test('beside the tree, a page that comes by itself has no room in a window of the app’s first size: its icon says so, and shows it', async ({ page }) => {
  const p = await project()
  p.write('mock.html', '<title>Mock</title>the mock-up')
  await page.setViewportSize({ width: 1280, height: 820 })
  await at(page, p)
  await p.owner.call('browser.open', { project: p.id, address: 'mock.html', cwd: p.folder, new: true })
  const icon = inStrip(page, 'right', /mock/i)
  await expect(icon).toHaveAccessibleName(/, new$/)
  await expect(rightPanel(page)).toHaveCount(0)
  const mock = page.locator('.vframe[data-page] iframe').contentFrame().locator('iframe').contentFrame().getByText('the mock-up')
  await icon.click()
  await expect(mock).toBeVisible()
  await expect(icon).not.toHaveAccessibleName(/, new$/)
  await expect(panel(page)).toBeVisible()
  await page.setViewportSize({ width: 1900, height: 820 })
  await expect(rightPanel(page)).not.toHaveClass(/\bover\b/)
  await expect(mock).toBeVisible()
})

test('beside the tree, a page that comes by itself opens at the right in a MacBook’s window', async ({ page }) => {
  const p = await project()
  p.write('mock.html', '<title>Mock</title>the mock-up')
  await page.setViewportSize({ width: 1512, height: 860 })
  await at(page, p)
  expect((await panel(page).boundingBox())!.width).toBeCloseTo(260, 0)
  await p.owner.call('browser.open', { project: p.id, address: 'mock.html', cwd: p.folder, new: true })
  await expect(page.locator('.vframe[data-page] iframe').contentFrame().locator('iframe').contentFrame().getByText('the mock-up')).toBeVisible()
  await expect(rightPanel(page)).not.toHaveClass(/\bover\b/)
  await expect(panel(page)).toBeVisible()
})

test('a click on the next file right after one has the keys opens it, without a question', async ({ page }) => {
  const p = await project()
  await at(page, p)
  await row(page, 'src').click()
  // The keys leave one page as the click comes from another: whose word is first differs from time to time.
  for (let i = 0; i < 6; i++) {
    await row(page, 'a.ts').click()
    await expect(text(page)).toContainText('// src/a.ts')
    await page.keyboard.press('Enter')
    await expect(text(page)).toBeFocused()
    await row(page, 'README.md').click()
    await expect(text(page)).toContainText('// README.md')
    await row(page, 'b.ts').dblclick()
    await expect(topTab(page, 'b.ts')).toBeVisible()
    await row(page, 'run.log').click()
    await expect(text(page)).toContainText('// run.log')
    await expect(topTab(page, 'b.ts'), 'a double click keeps the tab').toBeVisible()
    await expect(page.getByText('It asked without a click from you')).toHaveCount(0)
    for (const name of ['a.ts', 'b.ts']) await page.getByRole('button', { name: `Close ${name}`, exact: true }).click()
  }
})

test('on a phone, where the tree covers the centre, a click on a file shows it, with the keys', async ({ page }) => {
  const p = await project()
  await page.setViewportSize({ width: 390, height: 760 })
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${p.id}`)
  await inStrip(page, 'left', 'Files').click()
  await row(page, 'src').click()
  await row(page, 'a.ts').click()
  await expect(page.locator('.panel')).toHaveCount(0)
  await expect(topTab(page, 'a.ts')).toHaveAttribute('aria-selected', 'true')
  await expect(text(page)).toContainText('// src/a.ts')
  await expect(text(page)).toBeFocused()
})

test('a click in the tree just as a double click’s file gets the keys opens the next file, without a question', async ({ page }) => {
  const p = await project()
  await at(page, p)
  await row(page, 'src').click()
  await expect(row(page, 'b.ts')).toBeVisible()
  const next = (await row(page, 'run.log').boundingBox())!
  // The window gives the file the keys a moment after it opened: somewhere here the click comes at that same moment.
  for (const ms of [0, 40, 80, 120, 160, 200, 250, 300, 400]) {
    await row(page, 'b.ts').dblclick()
    await page.waitForTimeout(ms)
    await page.mouse.click(next.x + 40, next.y + next.height / 2)
    await expect(text(page), `${ms} ms after`).toContainText('// run.log')
    await expect(page.getByText('It asked without a click from you')).toHaveCount(0)
    for (const name of ['run.log', 'b.ts']) {
      await page.getByRole('button', { name: `Close ${name}`, exact: true }).click()
      // A file on its way out would be opened again as the same one, and then go.
      await expect(topTab(page, name)).toHaveCount(0)
    }
  }
})

test('a press in the tree before a double click’s file gets the keys, let go of after, opens the next file, without a question', async ({ page }) => {
  // What the daemon says waits, from the double click until the next press is made.
  let waits: (() => void)[] | null = null
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => server.send(m))
    server.onMessage((m) => void (waits ? waits.push(() => ws.send(m)) : ws.send(m)))
  })
  const p = await project()
  await at(page, p)
  await row(page, 'src').click()
  await expect(row(page, 'b.ts')).toBeVisible()
  const next = (await row(page, 'run.log').boundingBox())!
  const keysAt = (what: string) => expect.poll(() => page.evaluate((s) => document.activeElement?.matches(s), what)).toBe(true)
  // The file's pane has them first, then its page, once that is drawn.
  for (const what of ['.file[data-file] *, .vframe[data-file] iframe', '.vframe[data-file] iframe']) {
    waits = []
    await row(page, 'b.ts').dblclick()
    await page.mouse.move(next.x + 40, next.y + next.height / 2)
    await page.mouse.down()
    const late = waits
    waits = null
    for (const say of late) say()
    await keysAt(what)
    await page.mouse.up()
    await expect(text(page), what).toContainText('// run.log')
    await expect.poll(() => tree(page).evaluate(() => document.hasFocus()), 'the keys are back in the tree').toBe(true)
    await expect(page.getByText('It asked without a click from you')).toHaveCount(0)
    for (const name of ['run.log', 'b.ts']) {
      await page.getByRole('button', { name: `Close ${name}`, exact: true }).click()
      // A file on its way out would be opened again as the same one, and then go.
      await expect(topTab(page, name)).toHaveCount(0)
    }
  }
})

test('the keyboard does everything, and its keys stay in the tree', async ({ page }) => {
  const p = await project()
  const typed = join(p.folder, '..', `typed-${n}`)
  await open(p.owner, p.id, 'cat', { launch: catTo(typed) })
  await expect.poll(() => existsSync(typed)).toBe(true)
  await at(page, p)
  await row(page, 'docs').click()
  await expect(row(page, 'guide.md')).toBeVisible()
  const press = (keys: string) => page.keyboard.press(keys)
  await press('ArrowRight')
  await expect(row(page, 'guide.md')).toBeFocused()
  await press('ArrowLeft')
  await expect(row(page, 'docs')).toBeFocused()
  await press('ArrowLeft')
  await expect(row(page, 'docs')).toHaveAttribute('aria-expanded', 'false')
  await press('End')
  await expect(row(page, 'run.log')).toBeFocused()
  await press('Home')
  await expect(row(page, 'docs')).toBeFocused()
  await press('s')
  await expect(row(page, 'src')).toBeFocused()
  await press('ArrowRight')
  await expect(row(page, 'a.ts')).toBeVisible()
  await page.keyboard.type('b.t')
  await expect(row(page, 'b.ts')).toBeFocused()
  await press('F2')
  const name = side(page).getByRole('textbox', { name: 'New name for b.ts' })
  await expect(name).toBeFocused()
  expect(await name.evaluate((e: HTMLInputElement) => e.value.slice(e.selectionStart!, e.selectionEnd!))).toBe('b')
  await page.keyboard.type('better')
  await press('Enter')
  await expect(row(page, 'better.ts')).toBeFocused()
  expect(p.has('src/better.ts')).toBe(true)
  await press('F2')
  await page.keyboard.type('worse')
  await press('Escape')
  await expect(row(page, 'better.ts')).toBeFocused()
  expect(p.has('src/worse.ts')).toBe(false)
  await press('Shift+F10')
  await expect(item(page, 'Open', ).first()).toBeFocused()
  await press('Escape')
  await expect(row(page, 'better.ts')).toBeFocused()
  expect(readFileSync(typed, 'utf8'), 'nothing reached the terminal').toBe('')
  await press('Enter')
  await expect(text(page)).toContainText('// src/b.ts')
  await expect(text(page), 'Enter opens it to work in').toBeFocused()
  await topTab(page, 'cat').click()
  await expect(page.locator('textarea.xterm-helper-textarea:focus')).toHaveCount(1)
  const before = await names(page)
  await page.keyboard.type('x')
  await expect.poll(() => readFileSync(typed, 'utf8')).toBe('x')
  expect(await names(page)).toEqual(before)
})

test('new files and folders: from the header, from the menu, and a name that is taken', async ({ page }) => {
  const p = await project()
  await at(page, p)
  await row(page, 'src').click()
  await panel(page).getByRole('button', { name: 'New file' }).click()
  const name = side(page).getByRole('textbox', { name: 'Name of the new file' })
  await expect(name).toBeFocused()
  await page.keyboard.type('new.ts')
  await page.keyboard.press('Enter')
  await expect(row(page, 'new.ts')).toHaveAttribute('aria-selected', 'true')
  await expect(topTab(page, 'new.ts')).toBeVisible()
  expect(p.has('src/new.ts')).toBe(true)
  await panel(page).getByRole('button', { name: 'New folder' }).click()
  await expect(side(page).getByRole('textbox', { name: 'Name of the new folder' })).toBeFocused()
  await page.keyboard.type('lib')
  await page.keyboard.press('Enter')
  await expect(row(page, 'lib')).toBeFocused()
  expect(p.has('src/lib')).toBe(true)
  await row(page, 'docs').click({ button: 'right' })
  await item(page, 'New file').click()
  await name.fill('guide.md')
  await page.keyboard.press('Enter')
  await expect(side(page).getByText('guide.md is there already')).toBeVisible()
  expect(readFileSync(join(p.folder, 'docs/guide.md'), 'utf8')).toBe('// docs/guide.md\n')
})

test('the right click has everything the design names, and Copy path copies the whole one', async ({ page, context, browserName }) => {
  const p = await project()
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: daemon.url })
  await at(page, p)
  await row(page, 'docs').click()
  const menu = async (name: string) => {
    await row(page, name).click({ button: 'right' })
    await expect(item(page, 'Copy path')).toBeVisible()
    return (await item(page, /./).allInnerTexts()).map((t) => t.split('\n')[0]!.trim())
  }
  const ups = ['Upload files…', 'Upload a folder…']
  expect(await menu('docs')).toEqual(['New file', 'New folder', ...ups, 'Rename', 'Copy path', 'Download as a .zip', 'Move to Trash'])
  await page.keyboard.press('Escape')
  await expect(item(page, 'Copy path')).toHaveCount(0)
  expect(await menu('guide.md')).toEqual(['Open', 'Open in an overlay', 'Open with…', 'New file', 'New folder', ...ups, 'Rename', 'Copy path', 'Download', 'Move to Trash'])
  await item(page, 'Copy path').click()
  await expect(row(page, 'guide.md')).toBeFocused()
  // Only Chromium lets a test read what was copied.
  if (browserName === 'chromium') await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(join(realpathSync(p.folder), 'docs/guide.md'))
})

test('the Trash asks first, however long the answer takes', async ({ page }) => {
  test.setTimeout(60_000)
  const p = await project()
  await at(page, p)
  await row(page, 'README.md').hover()
  await row(page, 'README.md').getByRole('button', { name: 'README.md: actions' }).click()
  await item(page, 'Move to Trash').click()
  const dialog = page.getByRole('dialog', { name: 'Move README.md to the Trash?' })
  await expect(dialog).toBeVisible()
  // Past the 10 seconds a page's message may take.
  await page.waitForTimeout(12_000)
  await dialog.getByRole('button', { name: 'Move to Trash' }).click()
  await expect(row(page, 'README.md')).toHaveCount(0)
  await expect(side(page).getByRole('status').last()).toHaveText('README.md is in the Trash')
  expect(p.has('README.md')).toBe(false)
})

test('a folder that is replaced, as by a build, stays open with what it has now; so does the project’s own', async ({ page }) => {
  test.setTimeout(90_000)
  const p = await project(['dist/js/old.js', 'dist/first.txt', 'a.md'])
  await at(page, p)
  await row(page, 'dist').click()
  await row(page, 'js').click()
  await expect(row(page, 'old.js')).toBeVisible()
  const dist = join(p.folder, 'dist')
  // At once, and with a pause that ends before, at and after the moment the watch tells of it.
  for (const [i, pause] of [0, 0, 20, 60, 100, 150, 250, 700, 0, 100].entries()) {
    rmSync(dist, { recursive: true })
    if (pause) await new Promise((go) => setTimeout(go, pause))
    mkdirSync(dist)
    p.write(`dist/js/app${i}.js`)
    p.write(`dist/new${i}.txt`)
    await expect.poll(() => names(page), `build ${i}, after ${pause} ms`).toEqual(['dist', 'js', `app${i}.js`, `new${i}.txt`, 'a.md'])
    // And it is followed again.
    p.write('dist/later.txt')
    await expect(row(page, 'later.txt')).toBeVisible()
  }
  renameSync(p.folder, `${p.folder}-away`)
  await expect(side(page).getByText('The project’s folder is not there')).toBeVisible()
  await page.waitForTimeout(1000)
  renameSync(`${p.folder}-away`, p.folder)
  await expect(row(page, 'app9.js')).toBeVisible()
  p.write('back.md')
  await expect(row(page, 'back.md')).toBeVisible()
})

test('the rows of a filter: the first has the keys, and each can be renamed, moved to the Trash and have a new file beside it', async ({ page }) => {
  const many = Array.from({ length: 1500 }, (_, i) => `big/item${i}.json`)
  const p = await project([...many, 'src/deep/c.ts', 'src/deep/cc.ts', ...Array.from({ length: 12 }, (_, i) => `z${i}.md`)])
  await at(page, p)
  await row(page, 'z9.md').click()
  const filter = side(page).getByRole('searchbox', { name: 'Filter files by path' })
  await filter.fill('deep c')
  await expect(row(page, 'cc.ts src/deep')).toBeVisible()
  const best = (await names(page))[0]!
  await filter.press('ArrowDown')
  await expect(row(page, best)).toBeFocused()

  // Its folder was not read before.
  await row(page, 'c.ts src/deep').click()
  await page.keyboard.press('F2')
  const name = side(page).getByRole('textbox', { name: 'New name for c.ts' })
  await expect(name).toBeFocused()
  await page.keyboard.type('better')
  await page.keyboard.press('Enter')
  await expect(row(page, 'better.ts')).toBeFocused()
  expect(p.has('src/deep/better.ts')).toBe(true)

  await page.reload()
  await expect(row(page, 'src')).toBeVisible()
  await filter.click()
  await filter.fill('item7.json')
  await row(page, 'item7.json big').click()
  await panel(page).getByRole('button', { name: 'New file' }).click()
  await expect(side(page).getByRole('textbox', { name: 'Name of the new file' })).toBeFocused()
  await page.keyboard.type('beside.txt')
  await page.keyboard.press('Enter')
  await expect.poll(() => p.has('big/beside.txt')).toBe(true)

  // Past the thousand entries that a folder shows at first. The new file takes the keys in some moment, and what is typed
  // here then with them (in WebKit it does not always: docs/backlog/safari-new-file-without-the-keys.md).
  await expect(async () => {
    await filter.click()
    await filter.fill('item999.json')
    await expect(filter).toHaveValue('item999.json', { timeout: 500 })
    await expect(row(page, 'item999.json big')).toBeVisible({ timeout: 2000 })
  }).toPass()
  await row(page, 'item999.json big').click()
  await page.keyboard.press('F2')
  await expect(side(page).getByRole('textbox', { name: 'New name for item999.json' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(row(page, 'item999.json')).toBeFocused()

  await filter.click()
  await filter.fill('item5')
  await row(page, 'item55.json big').click({ button: 'right' })
  await item(page, 'Move to Trash').click()
  await page.getByRole('dialog').getByRole('button', { name: 'Move to Trash' }).click()
  await expect(row(page, 'item55.json big')).toHaveCount(0)
  await expect(row(page, 'item5.json big')).toBeVisible()
})

test('more than a thousand entries come when asked for', async ({ page }) => {
  const p = await project(Array.from({ length: 1200 }, (_, i) => `f${i}.txt`))
  await at(page, p)
  await tree(page).focus().catch(() => {})
  await row(page, 'f0.txt').click()
  await page.keyboard.press('End')
  await expect(side(page).getByText('Show more (200 left)')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(side(page).getByText('Show more')).toHaveCount(0)
  await page.keyboard.press('End')
  await expect(row(page, 'f1199.txt')).toBeFocused()
})

test('names: only the case, spaces, markup, right to left, untouched, and into a folder that is not there', async ({ page }) => {
  const odd = ['<b>x.md', ' pad .md ', 'שלום.md']
  const p = await project([...odd, 'README.md', 'src/a.ts'])
  await at(page, p)
  const all = () => readdirSync(p.folder).filter((f) => f !== '.gitignore').toSorted()
  expect((await names(page)).toSorted()).toEqual([...odd, 'README.md', 'src'].toSorted())
  expect(await tree(page).locator('b').count()).toBe(0)
  const before = all()
  for (const f of odd) {
    await tree(page).locator('li', { hasText: f.trim().slice(0, 4) }).click()
    await page.keyboard.press('F2')
    await expect(side(page).getByRole('textbox', { name: /^New name for/ })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(side(page).getByRole('textbox', { name: /^New name for/ })).toHaveCount(0)
  }
  await page.waitForTimeout(200)
  expect(all(), 'a name nobody touched stays').toEqual(before)
  const rename = async (from: string, to: string) => {
    await row(page, from).click()
    await page.keyboard.press('F2')
    await side(page).getByRole('textbox', { name: `New name for ${from}` }).fill(to)
    await page.keyboard.press('Enter')
  }
  await rename('README.md', 'readme.md')
  await expect(row(page, 'readme.md')).toBeFocused()
  expect(all()).toContain('readme.md')
  await rename('readme.md', 'docs/new/readme.md')
  await expect(row(page, 'readme.md')).toHaveAttribute('aria-level', '3')
  expect(p.has('docs/new/readme.md')).toBe(true)
  await rename('src', 'src/in/src')
  await expect(side(page).getByText('src cannot go into itself')).toBeVisible()
  expect(p.has('src/a.ts')).toBe(true)
})

test('a name half typed waits while the keys are elsewhere, and a click on a row ends it and is that row’s', async ({ page }) => {
  const p = await project()
  await at(page, p)
  await row(page, 'README.md').click()
  await expect(text(page)).toContainText('// README.md')
  await page.keyboard.press('F2')
  const name = side(page).getByRole('textbox', { name: 'New name for README.md' })
  await expect(name).toBeFocused()
  await page.keyboard.type('half')
  await page.getByRole('banner').click()
  await page.waitForTimeout(300)
  expect(p.has('half.md')).toBe(false)
  await expect(name).toHaveValue('half.md')
  await name.click()
  await name.press('End')
  await page.keyboard.type('x')
  await page.keyboard.press('Enter')
  await expect.poll(() => p.has('half.mdx')).toBe(true)

  // The field is above the row: it goes, and the row moves up, once the click has come.
  await panel(page).getByRole('button', { name: 'New file' }).click()
  await expect(side(page).getByRole('textbox', { name: 'Name of the new file' })).toBeFocused()
  await row(page, 'run.log').click({ delay: 80 })
  await expect(text(page)).toContainText('// run.log')
  await expect(side(page).getByRole('textbox', { name: 'Name of the new file' })).toHaveCount(0)
  await expect(row(page, 'run.log')).toBeFocused()

  await row(page, 'run.log').click({ button: 'right' })
  await expect(item(page, 'Rename')).toBeVisible()
  await page.getByRole('banner').click()
  await expect(item(page, 'Rename'), 'the menu does not wait over the tree').toHaveCount(0)
})

test('a filter answers while files keep coming', async ({ page }) => {
  const p = await project(['a.md', 'retry.ts'])
  await at(page, p)
  const filter = side(page).getByRole('searchbox', { name: 'Filter files by path' })
  await filter.click()
  let i = 0
  const coming = setInterval(() => p.write(`new${i++}.tmp`), 40)
  try {
    await filter.fill('a.md')
    await expect(row(page, 'a.md')).toBeVisible()
    await filter.fill('retry')
    await expect.poll(() => names(page), { timeout: 3000 }).toEqual(['retry.ts'])
    // And what comes is found.
    await filter.fill('new')
    await expect(row(page, `new${i + 20}.tmp`)).toHaveCount(1, { timeout: 8000 })
  } finally {
    clearInterval(coming)
  }
})

test('two windows, a panel hidden and shown again, and a click in the tree with typed text on show', async ({ page, context }) => {
  const p = await project()
  await at(page, p)
  const other = await context.newPage()
  await other.goto(`${daemon.url}/p/${p.id}`)
  await row(other, 'src').click()
  await expect(row(other, 'a.ts')).toBeVisible()
  await row(page, 'docs').click()
  p.write('src/more.ts')
  p.write('docs/more.md')
  await expect(row(other, 'more.ts')).toBeVisible()
  await expect(row(page, 'more.md')).toBeVisible()
  await other.close()

  const icon = inStrip(page, 'left', /^Files/)
  await icon.click()
  await expect(panel(page)).toHaveCount(0)
  p.write('meanwhile.md')
  await icon.click()
  await expect(row(page, 'meanwhile.md')).toBeVisible()
  await expect(row(page, 'more.md')).toBeVisible()

  await row(page, 'README.md').click()
  await expect(text(page)).toBeVisible()
  await text(page).locator('.cm-line').first().click()
  await page.keyboard.type('mine ')
  await row(page, 'meanwhile.md').click()
  await expect(text(page)).toContainText('// meanwhile.md')
  await expect(topTab(page, 'README.md'), 'what was typed in keeps its tab').toBeVisible()
  await expect.poll(() => readFileSync(join(p.folder, 'README.md'), 'utf8')).toContain('mine ')
})

test('a backend that does not answer at first is asked again', async ({ page }) => {
  const p = await project()
  await signIn(page, daemon)
  let lost = 0
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      const said = typeof m === 'string' ? (JSON.parse(m) as { id?: number; method?: string; params?: { data?: { t?: string } } }) : {}
      if (said.method === 'view.post' && ['start', 'dirs'].includes(said.params?.data?.t ?? '') && lost < 3) {
        lost++
        return ws.send(JSON.stringify({ type: 'error', id: said.id, error: { code: 'unavailable', message: 'the plugin is starting' } }))
      }
      server.send(m)
    })
  })
  await page.goto(`${daemon.url}/p/${p.id}`)
  await expect(row(page, 'README.md')).toBeVisible({ timeout: 15_000 })
  expect(lost).toBe(3)
})

test('the filter finds by words of the path, and Esc goes back to the tree', async ({ page }) => {
  const p = await project()
  await at(page, p)
  const filter = side(page).getByRole('searchbox', { name: 'Filter files by path' })
  await filter.click()
  await page.keyboard.type('deep c')
  await expect(row(page, 'c.ts src/deep')).toBeVisible()
  expect(await names(page)).toEqual(['c.ts src/deep'])
  await page.keyboard.press('ArrowDown')
  await expect(row(page, 'c.ts src/deep')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(text(page)).toContainText('// src/deep/c.ts')
  await filter.click()
  await filter.fill('nowhere')
  await expect(side(page).getByText('No file has that in its path')).toBeVisible()
  await filter.fill(Array.from({ length: 20 }, (_, i) => `w${i}`).join(' '))
  await expect(side(page).getByText('That is too much to look for')).toBeVisible()
  await expect(side(page).getByRole('status').last()).toBeEmpty()
  await page.keyboard.press('Escape')
  await expect(filter).toHaveValue('')
  await expect(row(page, 'README.md')).toBeVisible()
})

test('what an agent does on the disk shows, and leaves the person where they were', async ({ page }) => {
  const many = Array.from({ length: 200 }, (_, i) => `f${1000 + i}.txt`)
  const p = await project([...many, 'src/a.ts'])
  await at(page, p)
  await row(page, 'src').click()
  await expect(row(page, 'a.ts')).toBeVisible()
  await tree(page).evaluate((e) => (e.scrollTop = 2600))
  await row(page, 'f1105.txt').click()
  await expect(text(page)).toContainText('// f1105.txt')
  await page.keyboard.press('F2')
  const name = side(page).getByRole('textbox', { name: 'New name for f1105.txt' })
  await name.fill('half a na')
  const place = () => name.evaluate((e) => Math.round(e.getBoundingClientRect().top))
  const was = await place()
  p.write('a-new.txt')
  p.write('src/agent.ts')
  rmSync(join(p.folder, 'f1002.txt'))
  await tree(page).evaluate((e) => (e.dataset.test = 'same page'))
  // 201 files, less one, one more here and one more in src, and src itself.
  await expect(row(page, 'f1106.txt')).toHaveAttribute('aria-setsize', '201')
  await expect.poll(place).toBe(was)
  await expect(name).toBeFocused()
  await expect(name).toHaveValue('half a na')
  await page.keyboard.press('Escape')
  await expect(row(page, 'f1105.txt')).toBeFocused()
  await tree(page).evaluate((e) => (e.scrollTop = 0))
  await expect(row(page, 'agent.ts')).toHaveClass(/new/)
  // A folder that gets another name from outside, and one that goes with the keys in it.
  renameSync(join(p.folder, 'src'), join(p.folder, 'lib'))
  await expect(row(page, 'lib')).toBeVisible()
  await expect(row(page, 'agent.ts')).toHaveCount(0)
  await row(page, 'lib').click()
  await row(page, 'a.ts').click()
  rmSync(join(p.folder, 'lib'), { recursive: true })
  await expect(row(page, 'lib')).toHaveCount(0)
  await expect(tree(page).locator(':focus')).toHaveCount(1)
})

test('the header’s menu: what git ignores, closing every folder, what opens which file', async ({ page }) => {
  const p = await project()
  await at(page, p)
  await row(page, 'src').click()
  await expect(row(page, 'deep')).toBeVisible()
  const more = panel(page).getByRole('button', { name: 'Files: more' })
  await more.click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Show what git ignores' })).toHaveAttribute('aria-checked', 'true')
  await page.screenshot({ path: test.info().outputPath('menu.png') })
  await page.getByRole('menuitemcheckbox', { name: 'Show what git ignores' }).click()
  await expect(row(page, 'run.log')).toHaveCount(0)
  await more.click()
  await page.getByRole('menuitem', { name: 'Close all folders' }).click()
  await expect(row(page, 'deep')).toHaveCount(0)
  await more.click()
  await page.getByRole('menuitem', { name: 'What opens which file…' }).click()
  await expect(page).toHaveURL(/\/settings\/files$/)
})

test('it is off where the person turns it off, and an update of agentloft puts it beside what they have', async ({ page }) => {
  test.setTimeout(90_000)
  const old = mkdtempSync('/tmp/al-e2e-old-')
  for (const root of BUNDLED_ROOTS) cpSync(root, old, { recursive: true, filter: (from) => !from.includes(FILES) })
  const mine = await startDaemon({ plugins: { bundledRoots: [old], trash } })
  try {
    const p = await project(undefined, mine)
    const kept = await open(p.owner, p.id, 'logs', { place: { kind: 'dock', where: 'left' } })
    const lists = async () => {
      const s = await (await mine.owner()).call('state.sync', {})
      return s.layouts.find((l) => l.project === p.id)!.layout.left
    }
    expect(await lists()).toMatchObject([{ terminal: kept }])
    // The new version of agentloft: the same roots, with Files in them.
    for (const root of BUNDLED_ROOTS) cpSync(join(root, FILES), join(mine.dataDir, 'versions/test/plugins', FILES), { recursive: true })
    await mine.restart()
    const after = await lists()
    expect(after).toMatchObject([{ terminal: kept }, { placement: expect.anything() }])
    await signIn(page, mine)
    await page.goto(`${mine.url}/p/${p.id}`)
    await expect(page.locator('.psec', { hasText: 'logs' })).toBeVisible()
    await expect(panel(page), 'only its icon came').toHaveCount(0)
    await page.getByRole('button', { name: /^Files/ }).first().click()
    await expect(row(page, 'README.md')).toBeVisible()
    await (await mine.owner()).call('plugin.enable', { plugin: FILES as never, project: null, on: false })
    await expect(panel(page)).toHaveCount(0)
    await mine.restart()
    expect(await lists()).toMatchObject([{ terminal: kept }])
    expect((await lists()).length).toBe(1)
  } finally {
    await mine.stop()
    rmSync(old, { recursive: true, force: true })
  }
})

test('twenty thousand files open, scroll and filter without a stall', async ({ page }) => {
  test.setTimeout(120_000)
  const files: string[] = []
  for (let d = 0; d < 100; d++) for (let f = 0; f < 150; f++) files.push(`pkg${d}/part${f % 5}/file${f}.ts`)
  for (let f = 0; f < 5000; f++) files.push(`big/item${f}.json`)
  const p = await project(files)
  const t0 = Date.now()
  await at(page, p)
  const opened = Date.now() - t0
  const frame = side(page)
  /** Does it, and answers the milliseconds until `ready`, and the longest time without a frame meanwhile. */
  const timed = async (act: () => Promise<unknown>, ready: () => Promise<unknown>) => {
    await tree(page).evaluate((e) => {
      const w = e.ownerDocument.defaultView as unknown as { gap: number; on: boolean }
      Object.assign(w, { gap: 0, on: true })
      let last = performance.now()
      const step = (now: number) => {
        w.gap = Math.max(w.gap, now - last)
        last = now
        if (w.on) requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })
    const since = Date.now()
    await act()
    await ready()
    const ms = Date.now() - since
    const gap = await tree(page).evaluate((e) => {
      const w = e.ownerDocument.defaultView as unknown as { gap: number; on: boolean }
      w.on = false
      return Math.round(w.gap)
    })
    return { ms, gap }
  }
  // What this machine gives a page that does nothing: a busy one leaves out frames by itself.
  const idle = await timed(() => page.waitForTimeout(1000), async () => {})
  const big = await timed(() => row(page, 'big').click(), () => expect(row(page, 'item0.json')).toBeVisible())
  await tree(page).evaluate((e) => (e.scrollTop = 0))
  const drawn = await tree(page).getByRole('treeitem').count()
  const scroll = await timed(
    () =>
      tree(page).evaluate(async (e) => {
        for (let i = 0; i < 60; i++) {
          e.scrollTop += 400
          await new Promise(requestAnimationFrame)
        }
      }),
    async () => {},
  )
  const box = frame.getByRole('searchbox')
  await box.click()
  const filter = await timed(() => page.keyboard.type('pkg7 file14'), () => expect(frame.getByText(/^file14/).first()).toBeVisible())
  const numbers = { idle: idle.gap, opened, big, drawn, scroll, filter }
  console.log(`20,000 files, ${test.info().project.name}: ${JSON.stringify(numbers)}`)
  expect(drawn).toBeLessThan(100)
  for (const x of [big, scroll, filter]) expect(x.gap, JSON.stringify(numbers)).toBeLessThan(250 + 2 * idle.gap)
})

for (const scheme of ['light', 'dark'] as const) {
  test(`it looks as designed and can be read by everybody: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme })
    const p = await project(['.agentloft/x', 'docs/guide.md', 'src/components/Cart.tsx', 'src/components/a-very-long-name-of-a-component-that-does-not-fit.tsx', 'src/api.ts', 'src/index.ts', 'package.json', 'README.md', 'run.log', '.gitignore'])
    await at(page, p)
    await row(page, 'src').click()
    await row(page, 'components').click()
    await row(page, 'Cart.tsx').click()
    await expect(text(page)).toBeVisible()
    p.write('src/agent.ts')
    await expect(row(page, 'agent.ts')).toHaveClass(/new/)
    const axe = async () => {
      await side(page).locator('body').evaluate((b) => Promise.all(b.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => {}))))
      const { violations } = await new AxeBuilder({ page }).include('.psec').include('.vframe:not([data-file]) iframe').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect(violations.map((v) => `${v.id} ${v.nodes.map((x) => x.html).join(' ')}`)).toEqual([])
    }
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${name}-${scheme}.png`) })
    await axe()
    await shot('tree')
    await row(page, 'api.ts').click({ button: 'right' })
    await expect(item(page, 'Rename')).toBeVisible()
    await axe()
    await shot('menu')
    await page.keyboard.press('Escape')
    await page.keyboard.press('F2')
    await shot('rename')
    await page.keyboard.press('Escape')
    await side(page).getByRole('searchbox').fill('src a')
    await expect(row(page, 'Cart.tsx src/components')).toBeVisible()
    await axe()
    await shot('filter')
    await page.keyboard.press('Escape')
    const grip = page.getByRole('separator').first()
    const b = (await grip.boundingBox())!
    await page.mouse.move(b.x + b.width / 2, b.y + 200)
    await page.mouse.down()
    await page.mouse.move(b.x + 260, b.y + 200, { steps: 4 })
    await page.mouse.up()
    await shot('wide')
  })
}
