// Files and folders dropped on the tree from outside, in a browser, where a drop is an upload: which folder takes them, what
// shows it, and that nothing else in the window opens them. The page hears that files are held over it, then the window lays
// its cover over the page and takes the drop. The drops are made by script, which has no folders: those are told by a
// stand-in for the browser's own, and in Chromium also by a drag of the browser's from the disk.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type JSHandle, type Locator, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { all, row, said, side } from './goals/files-helpers.ts'
import { ctrlKeysEverywhere, freshProject } from './goals/layout-helpers.ts'
import { signIn } from './pages.ts'

let daemon: Daemon
/** The person's own computer. */
let mine = ''
test.beforeAll(async () => {
  mine = mkdtempSync('/tmp/al-e2e-drop-')
  for (const dir of ['site/css', 'site/.git']) mkdirSync(join(mine, dir), { recursive: true })
  for (const [path, text] of [['new.md', 'new'], ['plan.md', 'my plan'], ['site/index.html', '<h1>'], ['site/css/a.css', 'a{}'], ['site/.git/config', 'SECRET']] as const) writeFileSync(join(mine, path), text)
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
})
test.afterAll(async () => {
  await daemon?.stop()
  if (mine) rmSync(mine, { recursive: true, force: true })
})

let n = 0
async function at(page: Page) {
  const name = `drop${++n}`
  const { project } = await freshProject(daemon, await daemon.owner(), name, 0)
  const folder = join(daemon.home, name)
  mkdirSync(join(folder, 'docs/old'), { recursive: true })
  writeFileSync(join(folder, 'README.md'), 'theirs')
  writeFileSync(join(folder, 'docs/plan.md'), 'their plan')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${project}`)
  await expect(row(page, 'docs')).toBeVisible()
  return { folder, name }
}

const tree = (page: Page) => side(page).getByRole('tree')

/** What is in the person's hand: files by their names, a folder by its name and a slash. */
async function carry(page: Page, ...names: string[]): Promise<JSHandle<DataTransfer>> {
  const told = names.map((name) => {
    if (!name.endsWith('/')) return { name, inside: null, text: readFileSync(join(mine, name), 'utf8') }
    const dir = name.slice(0, -1)
    const files = (readdirSync(join(mine, dir), { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
    return { name: dir, inside: files.map((f) => [f.slice(join(mine, dir).length + 1), readFileSync(f, 'utf8')] as const), text: '' }
  })
  return page.evaluateHandle((tops) => {
    const data = new DataTransfer()
    for (const { name, text } of tops) data.items.add(new File([text], name))
    const folder = (name: string, inside: (readonly [string, string])[]): unknown => ({
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => {
        const entries = [...new Set(inside.map(([path]) => path.split('/')[0]!))]
        let read = false
        return {
          readEntries: (yes: (all: unknown[]) => void) => {
            const more = read ? [] : entries.map((one) => {
              const file = inside.find(([path]) => path === one)
              if (file) return { isFile: true, isDirectory: false, name: one, file: (has: (f: File) => void) => has(new File([file[1]], one)) }
              return folder(one, inside.filter(([path]) => path.startsWith(`${one}/`)).map(([path, t]) => [path.slice(one.length + 1), t] as const))
            })
            read = true
            yes(more)
          },
        }
      },
    })
    DataTransferItem.prototype.webkitGetAsEntry = function () {
      const top = tops.find((t) => t.name === this.getAsFile()?.name)
      return (top?.inside ? folder(top.name, top.inside) : null) as FileSystemEntry | null
    }
    return data
  }, told)
}
/** The tree's; every page of a plugin has one, out of the way until files are over it. */
const cover = (page: Page) => page.locator('.vframe:not([data-file]) .dropcover')
/** Holds it over the middle of `on`, or over a place in it, as often as a browser says so, until `done`. */
async function over(page: Page, on: Locator, dataTransfer: JSHandle<DataTransfer>, done: () => Promise<boolean>, y?: number) {
  const b = (await on.boundingBox())!
  const point = { clientX: b.x + b.width / 2, clientY: b.y + (y ?? b.height / 2) }
  await expect(async () => {
    // The browser tells the page first, which has no cover yet.
    if (!(await cover(page).isVisible())) await side(page).locator('body').evaluate((to) => {
      const data = new DataTransfer()
      data.items.add(new File([], 'x'))
      to.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }))
    })
    await cover(page).dispatchEvent('dragover', { dataTransfer, ...point }, { timeout: 500 })
    expect(await done()).toBe(true)
  }).toPass({ intervals: [50] })
  return { drop: () => cover(page).dispatchEvent('drop', { dataTransfer, ...point }), leave: () => cover(page).dispatchEvent('dragleave', { dataTransfer }) }
}
const isMarked = (on: Locator) => async () => / ?\bdrop\b/.test((await on.getAttribute('class')) ?? '')
const marked = (page: Page) => side(page).locator('.drop')

test('a file goes into the folder it is dropped on; on a file, into the folder that one is in', async ({ page }) => {
  const p = await at(page)
  const one = await carry(page, 'new.md')
  const first = await over(page, row(page, 'docs'), one, isMarked(row(page, 'docs')))
  await expect(marked(page)).toHaveCount(1)
  await first.drop()
  await expect(cover(page)).toBeHidden()
  await expect(marked(page)).toHaveCount(0)
  await expect(said(page)).toHaveText('new.md is in docs/')
  expect(readFileSync(join(p.folder, 'docs/new.md'), 'utf8')).toBe('new')
  // It is shown, chosen, in the folder that opened.
  await expect(row(page, 'new.md')).toHaveAttribute('aria-selected', 'true')

  // Several, on a file in that folder, one of a taken name.
  const two = await carry(page, 'new.md', 'plan.md')
  const second = await over(page, row(page, 'plan.md'), two, isMarked(row(page, 'docs')))
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.screenshot({ path: test.info().outputPath(`over-${scheme}.png`) })
  }
  await second.drop()
  await page.getByRole('dialog', { name: 'new.md is in docs/ already' }).getByRole('button', { name: 'Keep both' }).click()
  await page.getByRole('dialog', { name: 'plan.md is in docs/ already' }).getByRole('button', { name: 'Replace' }).click()
  await expect(said(page)).toContainText('2 files are in docs/')
  expect(all(join(p.folder, 'docs'))).toEqual(['new (2).md', 'new.md', 'old', 'plan.md'])
  expect(readFileSync(join(p.folder, 'docs/plan.md'), 'utf8')).toBe('my plan')
})

test('a closed folder opens under what is held over it, and a folder comes with all that is in it but .git', async ({ page }) => {
  const p = await at(page)
  const site = await carry(page, 'site/', 'new.md')
  await over(page, row(page, 'docs'), site, isMarked(row(page, 'docs')))
  expect(await row(page, 'docs').getAttribute('aria-expanded')).toBe('false')
  await over(page, row(page, 'docs'), site, async () => (await row(page, 'docs').getAttribute('aria-expanded')) === 'true')
  await expect(row(page, 'old')).toBeVisible()
  const held = await over(page, row(page, 'old'), site, isMarked(row(page, 'old')))
  await expect(row(page, 'docs')).not.toHaveClass(/\bdrop\b/)
  await held.drop()
  await expect(said(page)).toHaveText('3 files are in docs/old/')
  expect(all(join(p.folder, 'docs/old'))).toEqual(['new.md', 'site', 'site/css', 'site/css/a.css', 'site/index.html'])
  await expect(row(page, 'site')).toHaveAttribute('aria-selected', 'true')
})

test('the empty space is the project’s own folder; Esc, leaving and a drop elsewhere do nothing', async ({ page }) => {
  const p = await at(page)
  const before = all(p.folder)
  const one = await carry(page, 'new.md')
  const filter = side(page).getByRole('searchbox')
  const low = 300
  const gone = async () => {
    await expect(marked(page)).toHaveCount(0)
    await expect(cover(page)).toBeHidden()
  }
  await (await over(page, tree(page), one, isMarked(tree(page)), low)).leave()
  await gone()
  await over(page, row(page, 'docs'), one, isMarked(row(page, 'docs')))
  await page.keyboard.press('Escape')
  await gone()
  // A drag that ended without a word, as outside the window: the pointer is free again.
  await over(page, row(page, 'docs'), one, isMarked(row(page, 'docs')))
  await page.mouse.move(5, 5)
  await row(page, 'docs').hover()
  await gone()
  // Over the filter it has no place.
  await (await over(page, filter, one, async () => (await marked(page).count()) === 0)).drop()
  await gone()

  // Beside the tree nobody takes it, and the browser is told not to open it: in this page and in the window.
  const url = page.url()
  for (const el of [filter, side(page).locator('body'), page.getByRole('banner')]) {
    const opens = await el.evaluate((to) => {
      const data = new DataTransfer()
      data.items.add(new File(['x'], 'x.html'))
      return ['dragover', 'drop'].map((type) => to.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true })))
    })
    expect(opens).toEqual([false, false])
  }
  // A text or a link that is dragged is not files.
  const text = await tree(page).evaluate((to) => {
    const data = new DataTransfer()
    data.setData('text/plain', '/etc/passwd')
    return to.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }))
  })
  expect(text, 'left to the browser').toBe(true)
  await expect(marked(page)).toHaveCount(0)
  await page.waitForTimeout(500)
  expect([page.url(), all(p.folder)]).toEqual([url, before])

  await (await over(page, tree(page), one, isMarked(tree(page)), low)).drop()
  await expect(said(page)).toHaveText(`new.md is in ${p.name}`)
  expect(readFileSync(join(p.folder, 'new.md'), 'utf8')).toBe('new')
})

test('a drop still counts when the cover was put away under the files', async ({ page }) => {
  const p = await at(page)
  const one = await carry(page, 'new.md')
  const held = await over(page, row(page, 'docs'), one, isMarked(row(page, 'docs')))
  // Nothing is heard of the drag for a while. Safari still gives the drop to what the files were over last, and opens the file
  // when that is no longer in the document.
  const was = await cover(page).elementHandle()
  await expect(cover(page)).toBeHidden({ timeout: 5000 })
  expect(await was!.evaluate((el) => el.isConnected)).toBe(true)
  await held.drop()
  await expect(said(page)).toHaveText('new.md is in docs/')
  expect(readFileSync(join(p.folder, 'docs/new.md'), 'utf8')).toBe('new')
})

test('at the edge the tree scrolls under what is held, and the marked folder is the one that takes it', async ({ page }) => {
  const p = await at(page)
  const names = Array.from({ length: 80 }, (_, i) => `f${String(i).padStart(2, '0')}`)
  for (const name of names) mkdirSync(join(p.folder, name))
  await expect(row(page, 'f05')).toBeVisible()
  const one = await carry(page, 'new.md')
  const top = () => tree(page).evaluate((el) => el.scrollTop)
  const { height } = (await tree(page).boundingBox())!
  const held = await over(page, tree(page), one, async () => (await top()) > 300, height - 6)
  await held.drop()
  await expect(said(page)).toContainText('new.md is in f')
  const where = /is in (f\d\d)\//.exec((await said(page).textContent())!)![1]!
  expect(existsSync(join(p.folder, where, 'new.md'))).toBe(true)
  // Nothing is held any more, and it stands still.
  await expect(marked(page)).toHaveCount(0)
  const then = await top()
  await page.waitForTimeout(400)
  expect(await top()).toBe(then)

  // The marked row, whenever the files are let go: also right after a scroll that nobody asked for.
  const two = await carry(page, 'plan.md')
  const last = await over(page, tree(page), two, async () => (await marked(page).count()) === 1 && (await top()) > then + 100, height - 6)
  // The page says itself which one is marked when it is asked for the last time.
  await side(page).locator('body').evaluate(() => {
    const w = window as unknown as { marks: string[] }
    w.marks = []
    const say = () => {
      const el = document.querySelector<HTMLElement>('.ti.drop')
      if (el) w.marks.push(el.dataset.key!)
    }
    say()
    new MutationObserver(say).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] })
  })
  await last.drop()
  await expect(said(page).last()).toContainText('plan.md is in f')
  const to = readdirSync(p.folder).find((name) => existsSync(join(p.folder, name, 'plan.md')) && name !== 'docs')!
  const marks = await side(page).locator('body').evaluate(() => (window as unknown as { marks: string[] }).marks)
  expect(marks.at(-1)).toBe(to)
})

test('a page that takes no files does not go away for them', async ({ page }) => {
  const p = await at(page)
  writeFileSync(join(p.folder, 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
  await row(page, 'dot.png').click()
  const picture = page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame()
  await expect(picture.locator('img')).toBeVisible()
  const goes = await picture.locator('body').evaluate((to) =>
    ['dragenter', 'dragover', 'drop'].map((type) => {
      const data = new DataTransfer()
      data.items.add(new File(['x'], 'x.html'))
      return to.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }))
    }),
  )
  expect(goes).toEqual([false, false, false])
  await expect(page.locator('.dropcover.on')).toHaveCount(0)
})

test('a drag of the browser’s own, from the disk', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium can be told to drag files')
  const p = await at(page)
  const cdp = await page.context().newCDPSession(page)
  const drag = async (type: 'dragEnter' | 'dragOver' | 'drop', on: Locator) => {
    const b = (await on.boundingBox())!
    await cdp.send('Input.dispatchDragEvent', { type, x: b.x + b.width / 2, y: b.y + b.height / 2, data: { items: [], files: [join(mine, 'site'), join(mine, 'new.md')], dragOperationsMask: 1 } })
  }
  await drag('dragEnter', row(page, 'docs'))
  await expect(async () => {
    await drag('dragOver', row(page, 'docs'))
    expect(await isMarked(row(page, 'docs'))()).toBe(true)
  }).toPass({ intervals: [50] })
  await drag('drop', row(page, 'docs'))
  await expect(said(page)).toHaveText('3 files are in docs/')
  expect(all(join(p.folder, 'docs'))).toEqual(['new.md', 'old', 'plan.md', 'site', 'site/css', 'site/css/a.css', 'site/index.html'])
})
