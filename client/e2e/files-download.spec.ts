// Downloads as a person starts them in a browser: from a file's bar, its card, its tab's menu and the tree, a file or a
// folder as a .zip, saved by the browser itself. WebKit and Chromium take a download each in its own way.

import AxeBuilder from '@axe-core/playwright'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Download, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { BUNDLED_ROOTS } from './goals/agent-helpers.ts'
import { ctrlKeysEverywhere, freshProject, topTab } from './goals/layout-helpers.ts'
import { signIn } from './pages.ts'

const ODD = 'Отчёт "1".md'

let daemon: Daemon
let out = ''
test.beforeAll(async () => {
  out = mkdtempSync('/tmp/al-e2e-down-')
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
})
test.afterAll(async () => {
  await daemon?.stop()
  if (out) rmSync(out, { recursive: true, force: true })
})

let n = 0
async function at(page: Page) {
  const owner = await daemon.owner()
  const name = `down${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  for (const dir of ['docs/deep', 'docs/.git', 'slow', 'huge']) mkdirSync(join(folder, dir), { recursive: true })
  writeFileSync(join(folder, 'README.md'), '# shop\n')
  writeFileSync(join(folder, 'page.html'), '<script>document.title = "ran"</script>')
  writeFileSync(join(folder, 'shop.sqlite'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(3000)]))
  writeFileSync(join(folder, 'docs', ODD), 'report')
  writeFileSync(join(folder, 'docs/deep/日本語.txt'), 'deep')
  writeFileSync(join(folder, 'docs/.git/config'), 'SECRET')
  // Holes: no room on the disk, and time to pack.
  for (const [file, size] of [['slow/a', 2 ** 31 - 2 ** 27], ['huge/a', 2 ** 31 + 1]] as const) {
    writeFileSync(join(folder, file), '')
    truncateSync(join(folder, file), size)
  }
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}`)
  await expect(row(page, 'docs')).toBeVisible()
  return { id, folder, owner }
}

const side = (page: Page) => page.locator('.vframe:not([data-file]):not([hidden]) iframe').contentFrame()
const row = (page: Page, name: string) => side(page).getByRole('tree').getByRole('treeitem', { name, exact: true })
const said = (page: Page) => page.locator('.toasts:not(.pnotices)')

/** What `start` makes the browser save: its name, and where a copy of it is. */
async function saved(page: Page, start: () => Promise<void>): Promise<{ name: string; path: string }> {
  const [download] = await Promise.all([page.waitForEvent('download'), start()])
  const path = join(out, `${n}-${Math.random()}`)
  await download.saveAs(path)
  return { name: download.suggestedFilename(), path }
}

async function fromTree(page: Page, name: string, verb: string) {
  await row(page, name).click({ button: 'right' })
  await side(page).getByRole('menuitem', { name: verb, exact: true }).click()
}

test('a file: from its bar, its tab’s menu, its card and the tree, and never as a page', async ({ page }) => {
  await at(page)
  await row(page, 'page.html').dblclick()
  await expect(topTab(page, 'page.html')).toBeVisible()
  const bar = await saved(page, () => page.getByRole('button', { name: 'Download page.html' }).click())
  expect([bar.name, readFileSync(bar.path, 'utf8')]).toEqual(['page.html', '<script>document.title = "ran"</script>'])
  const menu = await saved(page, async () => {
    await topTab(page, 'page.html').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Download', exact: true }).click()
  })
  expect(menu.name).toBe('page.html')
  await expect(page).not.toHaveTitle('ran')

  await row(page, 'shop.sqlite').click()
  const card = await saved(page, () => page.getByRole('button', { name: 'Download', exact: true }).click())
  expect([card.name, readFileSync(card.path).length]).toEqual(['shop.sqlite', 3016])

  await row(page, 'docs').click()
  const tree = await saved(page, () => fromTree(page, ODD, 'Download'))
  // A browser may put another letter for a quote, and WebKit takes the ё apart.
  expect(tree.name.normalize('NFC')).toMatch(/^Отчёт ["_-]1["_-]\.md$/)
  expect(readFileSync(tree.path, 'utf8')).toBe('report')
  await expect(said(page)).toBeEmpty()
  await expect(topTab(page, 'page.html'), 'the window is where it was').toBeVisible()
})

test('a folder comes as a .zip that opens, without .git; what is left out is said', async ({ page }) => {
  const p = await at(page)
  symlinkSync('/etc/hosts', join(p.folder, 'docs/out'))
  const zip = await saved(page, () => fromTree(page, 'docs', 'Download as a .zip'))
  expect(zip.name).toBe('docs.zip')
  execFileSync('unzip', ['-t', zip.path])
  const names = execFileSync('unzip', ['-Z1', zip.path], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'en_US.UTF-8' } })
  expect(names).toContain('docs/deep/')
  expect(names).not.toMatch(/\.git|out/)
  await expect(said(page)).toHaveText('docs.zip is without one link or file that could not be put in')
})

test('one too big is refused in words, and nothing is downloaded', async ({ page }) => {
  await at(page)
  const none: Download[] = []
  page.on('download', (d) => none.push(d))
  await fromTree(page, 'huge', 'Download as a .zip')
  await expect(said(page)).toContainText('huge did not download: a folder downloads up to 2 GB and 20,000 files')
  expect(none).toEqual([])
})

for (const scheme of ['light', 'dark'] as const) {
  test(`one that takes its time shows how it goes, and Cancel ends it: ${scheme}`, async ({ page }) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: scheme })
    await at(page)
    const [download] = await Promise.all([page.waitForEvent('download'), fromTree(page, 'slow', 'Download as a .zip')])
    const bar = said(page).getByRole('progressbar', { name: 'Downloading slow.zip' })
    await expect(bar).toBeVisible()
    await expect.poll(() => bar.evaluate((e: HTMLProgressElement) => e.value / e.max)).toBeGreaterThan(0.01)
    await page.screenshot({ path: test.info().outputPath(`line-${scheme}.png`) })
    const { violations } = await new AxeBuilder({ page }).include('.toasts').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
    expect(violations.map((v) => `${v.id} ${v.nodes.map((x) => x.html).join(' ')}`)).toEqual([])
    await said(page).getByRole('button', { name: 'Cancel: Downloading slow.zip' }).click()
    await expect(said(page)).toHaveText('The download of slow.zip is cancelled')
    expect(await download.failure(), 'broken, not a short file taken for a whole one').not.toBeNull()
    await row(page, 'shop.sqlite').click()
    await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeVisible()
    await page.screenshot({ path: test.info().outputPath(`card-${scheme}.png`) })
    await row(page, 'docs').click({ button: 'right' })
    await expect(side(page).getByRole('menuitem', { name: 'Download as a .zip' })).toBeVisible()
    await page.screenshot({ path: test.info().outputPath(`menu-${scheme}.png`) })
  })
}
