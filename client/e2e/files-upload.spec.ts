// Uploads as a person makes them in a browser: files and folders picked from the tree's menus, what becomes of taken names,
// and files dropped on terminals, whose paths the daemon types when nobody is in its way.

import AxeBuilder from '@axe-core/playwright'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import { expect, test, type Page } from '@playwright/test'
import { startDaemon, type Daemon } from './fixture.ts'
import { approveBundled, BUNDLED_ROOTS, standInLog, standInSessions, untilStatus, openAgent } from './goals/agent-helpers.ts'
import { ctrlKeysEverywhere, freshProject, textOf, topTab } from './goals/layout-helpers.ts'
import { textTerminals } from './goals/helpers.ts'
import { joinAsGuest, screen, signIn } from './pages.ts'

const ODD = `it's "1" $HOME.txt`
/** A joiner in it, as in a family emoji: on the daemon's disk it is `a_b.txt`. */
const JOINED = 'a\u200db.txt'

let daemon: Daemon
/** The person's own computer: what they pick from. */
let mine = ''
test.beforeAll(async () => {
  mine = mkdtempSync('/tmp/al-e2e-up-')
  for (const dir of ['site/css', 'site/.git']) mkdirSync(join(mine, dir), { recursive: true })
  writeFileSync(join(mine, 'new.md'), 'new')
  writeFileSync(join(mine, 'empty.txt'), '')
  writeFileSync(join(mine, 'long.txt'), 'long '.repeat(100))
  writeFileSync(join(mine, 'README.md'), 'mine')
  writeFileSync(join(mine, 'plan.md'), 'my plan')
  writeFileSync(join(mine, ODD), 'odd')
  writeFileSync(join(mine, JOINED), 'new')
  writeFileSync(join(mine, 'big.bin'), Buffer.alloc(9 * 1024 * 1024, 'big '))
  writeFileSync(join(mine, 'site/index.html'), '<h1>')
  writeFileSync(join(mine, 'site/css/a.css'), 'a{}')
  writeFileSync(join(mine, 'site/.git/config'), 'SECRET')
  for (let i = 0; i < 2000; i++) {
    const dir = join(mine, `photos/${Math.floor(i / 100)}`)
    if (i % 100 === 0) mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${i}.txt`), `photo ${i}`)
  }
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
})
test.afterAll(async () => {
  await daemon?.stop()
  if (mine) rmSync(mine, { recursive: true, force: true })
})

let n = 0
async function at(page: Page, tabs = 0) {
  const owner = await daemon.owner()
  const name = `up${++n}`
  const { project: id, tabs: shells } = await freshProject(daemon, owner, name, tabs)
  const folder = join(daemon.home, name)
  mkdirSync(join(folder, 'docs'), { recursive: true })
  writeFileSync(join(folder, 'README.md'), 'theirs')
  writeFileSync(join(folder, 'plan.md'), 'their plan')
  writeFileSync(join(folder, 'docs/site'), 'a file of that name')
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}`)
  await expect(row(page, 'docs')).toBeVisible()
  return { id, folder, owner, shells }
}

const side = (page: Page) => page.locator('.vframe:not([data-file]):not([hidden]) iframe').contentFrame()
const row = (page: Page, name: string) => side(page).getByRole('tree').getByRole('treeitem', { name, exact: true })
const said = (page: Page) => page.locator('.toasts:not(.pnotices)')
const all = (folder: string) => (readdirSync(folder, { recursive: true }) as string[]).toSorted()

/** Picks `what` in the system's dialog that `verb` of the header's Upload, or of a row's menu, opens. */
async function pick(page: Page, what: string | string[], verb = /^Upload files…/, on?: string) {
  await expect(side(page).getByRole('menu')).toHaveCount(0)
  if (on) await row(page, on).click({ button: 'right' })
  else await side(page).getByRole('button', { name: 'Upload', exact: true }).click()
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), side(page).getByRole('menuitem', { name: verb }).click()])
  // Longer than a browser remembers a press: the person looks for their file.
  await page.waitForTimeout(5500)
  await chooser.setFiles(Array.isArray(what) ? what.map((w) => join(mine, w)) : join(mine, what))
}

test('files and a folder go up from the tree, and are shown there, with no second question', async ({ page }) => {
  test.setTimeout(60_000)
  const p = await at(page)
  await pick(page, ['new.md', 'empty.txt', ODD])
  await expect(said(page)).toHaveText(`3 files are in ${`up${n}`}`)
  await expect(row(page, 'new.md')).toHaveAttribute('aria-selected', 'true')
  expect(readFileSync(join(p.folder, 'new.md'), 'utf8')).toBe('new')
  expect(readFileSync(join(p.folder, ODD), 'utf8')).toBe('odd')
  expect(statSync(join(p.folder, 'empty.txt')).size).toBe(0)

  // Into a folder by its own menu. A file there has the folder's name: the folder gets another.
  await pick(page, 'site', /^Upload a folder…/, 'docs')
  const taken = page.getByRole('dialog', { name: 'site is in docs/ already' })
  await expect(taken).toContainText('Keep both gives the new folder another name')
  await expect(taken.getByRole('button', { name: 'Replace' })).toHaveCount(0)
  await taken.getByRole('button', { name: 'Keep both' }).click()
  await expect(row(page, 'site (2)')).toHaveAttribute('aria-selected', 'true')
  expect(all(join(p.folder, 'docs'))).toEqual(['site', 'site (2)', 'site (2)/css', 'site (2)/css/a.css', 'site (2)/index.html'])
  expect(readFileSync(join(p.folder, 'docs/site'), 'utf8')).toBe('a file of that name')
})

test('a taken name is the person’s to decide: Keep both, Replace, Skip, and the same for the others', async ({ page }) => {
  test.setTimeout(90_000)
  const p = await at(page)
  const text = (name: string) => readFileSync(join(p.folder, name), 'utf8')
  const asks = (name: string) => page.getByRole('dialog', { name: `${name} is in up${n} already` })
  await pick(page, ['README.md', 'plan.md', 'new.md'])
  await expect(asks('README.md').getByRole('button', { name: 'Keep both' })).toBeFocused()
  await page.keyboard.press('Enter')
  await asks('plan.md').getByRole('button', { name: 'Skip' }).click()
  await expect(said(page)).toHaveText(`2 files are in up${n}`)
  expect([text('README.md'), text('README (2).md'), text('plan.md'), existsSync(join(p.folder, 'plan (2).md'))]).toEqual(['theirs', 'mine', 'their plan', false])

  // One that is open is as if another program had changed it.
  await row(page, 'plan.md').dblclick()
  const editor = page.locator('.vframe[data-file] iframe').contentFrame()
  await expect(editor.getByText('their plan')).toBeVisible()
  await pick(page, ['README.md', 'plan.md'])
  await asks('README.md').getByRole('checkbox', { name: 'The same for the other one' }).check()
  await asks('README.md').getByRole('button', { name: 'Replace' }).click()
  await expect(editor.getByText('my plan')).toBeVisible()
  expect([text('README.md'), text('plan.md')]).toEqual(['mine', 'my plan'])

  // Esc takes the whole of it back.
  const before = all(p.folder)
  await pick(page, ['new.md', 'empty.txt'])
  await expect(asks('new.md')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(all(p.folder)).toEqual(before)
})

test('Skip and Replace are for a file whose name became another one on the disk too', async ({ page }) => {
  test.setTimeout(60_000)
  const p = await at(page)
  writeFileSync(join(p.folder, 'a_b.txt'), 'theirs')
  const before = all(p.folder)
  const asks = page.getByRole('dialog', { name: `a_b.txt is in up${n} already` })
  for (const [choice, said_, text] of [['Skip', 'Nothing was uploaded: you skipped them all', 'theirs'], ['Replace', `a_b.txt is in up${n}`, 'new']] as const) {
    await pick(page, JOINED)
    await asks.getByRole('button', { name: choice }).click()
    await expect(said(page).getByText(said_)).toBeVisible()
    expect(readFileSync(join(p.folder, 'a_b.txt'), 'utf8')).toBe(text)
    expect(all(p.folder)).toEqual(before)
  }
})

for (const scheme of ['light', 'dark'] as const) {
  test(`one that takes its time shows how it goes; Cancel leaves nothing: ${scheme}`, async ({ page }) => {
    test.setTimeout(60_000)
    await page.emulateMedia({ colorScheme: scheme })
    const p = await at(page)
    const before = all(p.folder)
    const wcag = async (within: string) => {
      const { violations } = await new AxeBuilder({ page }).include(within).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()
      expect(violations.map((v) => `${v.id} ${v.nodes.map((x) => x.html).join(' ')}`)).toEqual([])
    }
    await row(page, 'docs').click({ button: 'right' })
    await expect(side(page).getByRole('menuitem', { name: /^Upload files…\s*to docs\/$/ })).toBeVisible()
    await page.screenshot({ path: test.info().outputPath(`menu-${scheme}.png`), animations: 'disabled' })
    await page.keyboard.press('Escape')

    // From a file's own menu they go beside it.
    await pick(page, ['README.md', 'plan.md'], undefined, 'README.md')
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.screenshot({ path: test.info().outputPath(`taken-${scheme}.png`), animations: 'disabled' })
    await wcag('dialog')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)

    // The first piece gets there, the next ones hang.
    let pieces = 0
    await page.route('**/u/*', async (route) => {
      if (pieces++ > 0) return
      await route.continue()
    })
    await pick(page, 'big.bin')
    const bar = said(page).getByRole('progressbar', { name: `Uploading big.bin to up${n}` })
    await expect.poll(() => bar.evaluate((e: HTMLProgressElement) => e.value / e.max)).toBeGreaterThan(0.05)
    await page.screenshot({ path: test.info().outputPath(`line-${scheme}.png`), animations: 'disabled' })
    await wcag('.toasts')
    expect(all(p.folder).length, 'its temporary file is on the disk').toBe(before.length + 1)
    await expect(side(page).getByRole('treeitem'), 'and not in the tree').toHaveCount(3)
    await said(page).getByRole('button', { name: `Cancel: Uploading big.bin to up${n}` }).click()
    await expect(said(page)).toHaveText('Upload cancelled. Nothing half done is left.')
    expect(all(p.folder)).toEqual(before)
  })
}

test('two thousand files go up; one answer is for all the taken names, and Cancel in the middle keeps what is whole', async ({ page }) => {
  test.setTimeout(240_000)
  const p = await at(page)
  const files = () => all(join(p.folder, 'photos')).filter((f) => f.endsWith('.txt'))
  await pick(page, 'photos', /^Upload a folder…/)
  await expect(page.locator('.moveline')).toContainText(`Uploading 2,000 files to up${n}`)
  await expect(said(page)).toHaveText(`2,000 files are in up${n}`, { timeout: 120_000 })
  expect(files()).toHaveLength(2000)
  expect(readFileSync(join(p.folder, 'photos/19/1999.txt'), 'utf8')).toBe('photo 1999')

  for (const f of files()) writeFileSync(join(p.folder, 'photos', f), 'theirs')
  // The new folder is the chosen one now: beside it, not into it.
  await pick(page, 'photos', /^Upload a folder…/, 'README.md')
  const taken = page.getByRole('dialog', { name: /^\d+\.txt is in photos\/\d+\/ already$/ })
  await taken.getByRole('checkbox', { name: 'The same for the other 1,999' }).check()
  await taken.getByRole('button', { name: 'Replace' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByRole('button', { name: `Cancel: Uploading 2,000 files to up${n}` }).click()
  await expect(said(page)).toHaveText(/^Upload cancelled\. ([\d,]+ files are|\d+\.txt is) in up\d+ already\.$/, { timeout: 30_000 })
  // Each is the old one or the new one, whole; and nothing else is there.
  const texts = files().map((f) => readFileSync(join(p.folder, 'photos', f), 'utf8'))
  const mineNow = texts.filter((t) => /^photo \d+$/.test(t)).length
  expect(texts.filter((t) => t === 'theirs').length + mineNow).toBe(2000)
  expect(mineNow).toBeGreaterThan(0)
  expect(mineNow).toBeLessThan(2000)
  await expect.poll(() => all(p.folder).filter((f) => f.includes('.al-'))).toEqual([])
})

test('a piece that is lost goes again; a window closed in the middle leaves nothing', async ({ page }) => {
  test.setTimeout(60_000)
  const p = await at(page)
  let tries = 0
  await page.route('**/u/*', (route) => (++tries === 2 ? route.abort('connectionreset') : route.continue()))
  await pick(page, 'big.bin')
  await expect(said(page)).toHaveText(`big.bin is in up${n}`)
  expect(tries).toBeGreaterThan(2)
  expect(readFileSync(join(p.folder, 'big.bin')).equals(readFileSync(join(mine, 'big.bin')))).toBe(true)
  await page.unroute('**/u/*')

  const before = all(p.folder)
  let pieces = 0
  await page.route('**/u/*', async (route) => {
    if (pieces++ === 0) await route.continue()
  })
  await pick(page, 'big.bin', undefined, 'docs')
  await expect.poll(() => all(p.folder).length).toBe(before.length + 1)
  await page.close()
  await expect.poll(() => all(p.folder)).toEqual(before)
})

// ── Terminals ──

/** Drops files of these names on the terminal called `title`, as a browser would tell the page. */
async function drop(page: Page, title: string, names: string[]) {
  const files = names.map((name) => ({ name, text: readFileSync(join(mine, name), 'utf8') }))
  const data = await page.evaluateHandle((of) => {
    const d = new DataTransfer()
    for (const f of of) d.items.add(new File([f.text], f.name))
    return d
  }, files)
  const on = screen(page, title).locator('.xterm-screen')
  await on.dispatchEvent('dragover', { dataTransfer: data })
  return { over: page.locator('.pane.drop'), let: () => on.dispatchEvent('drop', { dataTransfer: data }) }
}
const dropsOf = () => all(daemon.temp).filter((f) => /^agentloft-drops-\d+\/[^/]+\/./.test(f))

test('files dropped on a shell: their paths are typed there, quoted, with no Enter', async ({ page, context }) => {
  await textTerminals(context)
  const p = await at(page, 1)
  await topTab(page, 't1').click()
  await screen(page, 't1').locator('.xterm-screen').click()
  await page.keyboard.type('cat ')
  const d = await drop(page, 't1', [ODD, 'new.md'])
  await expect(d.over).toHaveCount(1)
  await page.screenshot({ path: test.info().outputPath('over.png') })
  await d.let()
  await expect(d.over).toHaveCount(0)
  await expect(textOf(screen(page, 't1'))).toContainText('new.md')
  await page.keyboard.type(`> ${p.folder}/got`)
  expect(existsSync(join(p.folder, 'got')), 'nothing ran by itself').toBe(false)
  await page.keyboard.press('Enter')
  await expect.poll(() => (existsSync(join(p.folder, 'got')) ? readFileSync(join(p.folder, 'got'), 'utf8') : '')).toBe('oddnew')
  const [root] = readdirSync(daemon.temp).filter((f) => f.startsWith('agentloft-drops-'))
  expect(statSync(join(daemon.temp, root!)).mode & 0o777).toBe(0o700)
  expect(all(p.folder).filter((f) => f.includes('new')), 'nothing in the project').toEqual([])
})

test('a shell typed into meanwhile gets the path when the person says so', async ({ page, context }) => {
  await textTerminals(context)
  await at(page, 1)
  await topTab(page, 't1').click()
  await screen(page, 't1').locator('.xterm-screen').click()
  // Held in the page: Playwright's own WebKit loses the body of a request it holds.
  const go = await page.evaluateHandle(() => {
    const own = window.fetch
    const held = { go: () => {} }
    const until = new Promise<void>((r) => (held.go = r))
    window.fetch = async (...of) => {
      if (String(of[0]).includes('/u/')) await until
      return own(...of)
    }
    return held
  })
  await (await drop(page, 't1', ['new.md'])).let()
  await page.keyboard.type('echo ')
  await expect(textOf(screen(page, 't1'))).toContainText('echo')
  await go.evaluate((held) => held.go())
  const paste = said(page).getByRole('button', { name: 'Paste the path' })
  await expect(paste).toBeVisible()
  await expect(said(page)).toContainText('new.md is uploaded for t1')
  await expect(textOf(screen(page, 't1'))).not.toContainText('new.md')
  await page.screenshot({ path: test.info().outputPath('paste.png') })
  await paste.click()
  await expect(textOf(screen(page, 't1'))).toContainText('new.md')
  await expect(paste).toHaveCount(0)
})

test('an agent gets the path at its empty prompt, else when the person says so', async ({ page }) => {
  test.setTimeout(60_000)
  const p = await at(page)
  await approveBundled(daemon, [p.id])
  const trusted: Client = await daemon.trusted()
  const t = await openAgent(trusted, p.id, 'claude', 'Claude Code')
  await untilStatus(trusted, t, 'waiting')
  const session = standInSessions(daemon).at(-1)!
  const pastes = () => standInLog(daemon, session, 'paste.log').filter((l) => 'paste' in l).map((l) => String(l.paste))
  await topTab(page, 'Claude Code').click()
  await screen(page, 'Claude Code').locator('.xterm-screen').click()
  await (await drop(page, 'Claude Code', ['new.md'])).let()
  await expect.poll(pastes).toHaveLength(1)
  expect(pastes()[0]).toMatch(/^\/.*\/agentloft-drops-\d+\/[0-9a-f]+\/new\.md $/)
  // That text is a draft now: the next one waits for the person.
  await (await drop(page, 'Claude Code', ['plan.md'])).let()
  await expect(said(page).getByRole('button', { name: 'Paste the path' })).toBeVisible()
  expect(pastes()).toHaveLength(1)
  await said(page).getByRole('button', { name: 'Paste the path' }).click()
  await expect.poll(pastes).toHaveLength(2)
})

test('a drop that is cancelled leaves nothing of what was up already', async ({ page, context }) => {
  await textTerminals(context)
  await at(page, 1)
  await topTab(page, 't1').click()
  await screen(page, 't1').locator('.xterm-screen').click()
  const before = dropsOf()
  // The big one's pieces hang; the small one is up.
  await page.evaluate(() => {
    const own = window.fetch
    window.fetch = (url, init) =>
      String(url).includes('/u/') && (init!.body as Blob).size > 100 ? new Promise((_, no) => init!.signal!.addEventListener('abort', () => no(init!.signal!.reason))) : own(url, init)
  })
  await (await drop(page, 't1', ['new.md', 'long.txt'])).let()
  await expect.poll(() => dropsOf().filter((f) => !before.includes(f)).map((f) => f.split('/').at(-1))).toEqual(['new.md'])
  await said(page).getByRole('button', { name: 'Cancel: Uploading 2 files for t1' }).click()
  await expect(said(page)).toHaveText('Upload cancelled')
  expect(dropsOf()).toEqual(before)
})

test('a guest’s terminal takes no files, and a file dropped beside one never replaces the page', async ({ page, context }) => {
  const p = await at(page, 1)
  const before = dropsOf()
  const beside = await page.getByRole('banner').evaluate((el) => {
    const d = new DataTransfer()
    d.items.add(new File(['x'], 'x.html'))
    return el.dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true }))
  })
  expect(beside, 'the browser is told not to open it').toBe(false)
  const guest = await joinAsGuest(context, await daemon.invite({ project: p.id }))
  await expect(guest.locator('.xterm-screen')).toBeVisible()
  await guest.locator('.xterm-screen').evaluate((el) => {
    const d = new DataTransfer()
    d.items.add(new File(['x'], 'x.md'))
    for (const type of ['dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { dataTransfer: d, bubbles: true, cancelable: true }))
  })
  await expect(guest.locator('.pane.drop')).toHaveCount(0)
  await guest.waitForTimeout(500)
  expect(dropsOf()).toEqual(before)
})
