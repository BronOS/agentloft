// The Files panel as a person uses it: the tree of docs/ux/screens/files.html, on from the start, in a real window over a
// real folder. The Trash is a folder of the test's.

import AxeBuilder from '@axe-core/playwright'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { catTo, ctrlKeysEverywhere, freshProject, open, topTab } from './goals/layout-helpers.ts'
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
  const write = (path: string, text = `// ${path}\n`) => {
    mkdirSync(join(folder, path, '..'), { recursive: true })
    writeFileSync(join(folder, path), text)
  }
  for (const f of files) write(f, f === '.gitignore' ? '*.log\n' : undefined)
  return { id, folder, owner, write, has: (path: string) => existsSync(join(folder, path)) }
}
type Project = Awaited<ReturnType<typeof project>>

const side = (page: Page) => page.locator('.vframe:not([data-file]):not([hidden]) iframe').contentFrame()
const tree = (page: Page) => side(page).getByRole('tree')
const row = (page: Page, name: string) => tree(page).getByRole('treeitem', { name, exact: true })
const names = (page: Page) => tree(page).getByRole('treeitem').evaluateAll((all) => all.map((e) => e.getAttribute('aria-label')))
const panel = (page: Page) => page.getByRole('group', { name: 'Files', exact: true }).and(page.locator('.psec'))
const text = (page: Page) => page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame().getByRole('textbox', { name: /: text$/ })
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
  expect(p.has('README.md')).toBe(false)
  await expect(side(page).getByRole('status').last()).toBeEmpty()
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
