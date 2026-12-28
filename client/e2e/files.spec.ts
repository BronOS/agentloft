// A project's open files in a real window: text with its lines, the preview that the next file takes over, a file an
// agent opens (marked, never shown over what the person does), a daemon restart, the overlay, a file that is gone, one
// that is not text, a split, a panel, and what a guest sees. The person's opens go over the sdk: the tree comes later.

import AxeBuilder from '@axe-core/playwright'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { Client } from '@agentloft/sdk/client.ts'
import type { FilesOpenParams, PluginInfo, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { catTo, ctrlKeysEverywhere, freshProject, open, rightPanel, tabRow, topTab } from './goals/layout-helpers.ts'
import { BIN } from './goals/helpers.ts'
import { copyPlugin, linkAndApprove, RUNTIME, shown, signInTrusted } from './goals/plugin-helpers.ts'
import { joinAsGuest, paneOf, signIn } from './pages.ts'

let daemon: Daemon
test.beforeAll(async () => {
  daemon = await startDaemon()
  ctrlKeysEverywhere(daemon)
})
test.afterAll(() => daemon?.stop())

const RETRY = `import { delay } from '../lib/time'

const STEPS = [1, 5, 15, 60]

export async function retry(d, send) {
  for (const seconds of STEPS) {
    if (await send(d)) return { ok: true, tries: d.tries }
    d.tries += 1
    await delay(seconds * 1000)
  }
  return { ok: false, tries: d.tries }
}
`

let n = 0
/** A project of its own, with files, and one terminal whose keys go to a file. */
async function project() {
  const owner = await daemon.owner()
  const name = `files${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  mkdirSync(join(folder, 'src/webhooks'), { recursive: true })
  writeFileSync(join(folder, 'src/webhooks/retry.ts'), RETRY)
  writeFileSync(join(folder, 'src/app.css'), ':root {\n  --accent: #b5562f;\n}\n')
  writeFileSync(join(folder, 'README.md'), '# harbor\n')
  writeFileSync(join(folder, 'harbor.sqlite'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(38 * 1024 - 16)]))
  const typed = join(folder, 'typed')
  const terminal = await open(owner, id, 'lead', { launch: catTo(typed) })
  const file = async (path: string, over: Partial<FilesOpenParams> = {}) => paneOf(await owner.call('files.open', { project: id, path, ...over }))
  return { id, folder, terminal, owner, file, typed: () => readFileSync(typed, 'utf8') }
}

const pane = (page: Page) => page.getByRole('main').locator('.file')
const body = (page: Page, name: string) => page.getByRole('group', { name: `${name}: content` })
const overlay = (page: Page) => page.locator('dialog.ovl[open]')
const row = (page: Page) => tabRow(page).getByRole('tab')
const slant = (t: Locator) => t.locator('.lbl').evaluate((e) => getComputedStyle(e).fontStyle)

async function at(page: Page, id: ProjectId, file?: number) {
  await signIn(page, daemon)
  await page.goto(`${daemon.url}/p/${id}${file === undefined ? '' : `/f/${file}`}`)
}

/** The tab's menu: over the work. */
async function toOverlay(page: Page, name: string) {
  await topTab(page, name).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to an overlay' }).click()
}

/** The terminal has the keys. */
async function typingIn(page: Page) {
  await page.getByRole('main').locator('.xterm').click()
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
}

/** `aloft`'s way in, for a program in a terminal of `id`: the token the terminal has, over the daemon's own socket. */
async function agentIn(p: { id: ProjectId; folder: string; owner: Client }): Promise<{ client: Client; end(): void }> {
  const kept = join(p.folder, 'token')
  await open(p.owner, p.id, 'agent', { launch: { kind: 'command', argv: ['sh', '-c', `umask 077; printf %s "$AGENTLOFT_TOKEN" > '${kept}.part'; mv '${kept}.part' '${kept}'; exec sleep 600`] } })
  const token = () => {
    try {
      return readFileSync(kept, 'utf8')
    } catch {
      return ''
    }
  }
  await expect.poll(token).not.toBe('')
  const relay: Server = createServer((c) => {
    const d = connect(join(daemon.dataDir, 'run/aloft.sock'))
    c.pipe(d).pipe(c)
    for (const s of [c, d]) s.on('error', () => (c.destroy(), d.destroy()))
  }).listen(0, '127.0.0.1')
  await new Promise((done) => relay.once('listening', done))
  const { port } = relay.address() as { port: number }
  const client = await Client.connect(`ws://localhost:${port}/ws`, token())
  return { client, end: () => (client.close(), relay.close()) }
}

test('a file shows its text and lines, at the line it was opened at, and closes to the next tab', async ({ page }) => {
  const p = await project()
  const f = await p.file('src/webhooks/retry.ts', { line: 7, keep: true })
  await at(page, p.id, f.id)
  await expect(pane(page).locator('.where')).toHaveText('src/webhooks/retry.ts')
  await expect(pane(page).locator('pre')).toHaveText(RETRY, { useInnerText: false })
  await expect(pane(page).locator('.at')).toHaveAttribute('data-line', '7')
  await expect(body(page, 'retry.ts')).toHaveAccessibleDescription('Opened at line 7')
  // The mark is on the line's own text.
  const [mark, text] = await Promise.all([pane(page).locator('.at').boundingBox(), pane(page).locator('pre').boundingBox()])
  expect(Math.round(mark!.y - text!.y)).toBe(6 * 19)
  await expect(page).toHaveTitle(/^retry\.ts — /)
  // Its address is its own: a reload shows it again.
  await page.reload()
  await expect(topTab(page, 'retry.ts')).toHaveAttribute('aria-selected', 'true')
  await expect(pane(page).locator('pre')).toContainText('STEPS')
  await topTab(page, 'retry.ts').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Close file' }).click()
  await expect(topTab(page, 'retry.ts')).toHaveCount(0)
  await expect(topTab(page, 'lead')).toHaveAttribute('aria-selected', 'true')
  // Its terminal is drawn for the first time here, and then has the keys with nothing clicked.
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
  await page.keyboard.type('x')
  await expect.poll(p.typed).toBe('x')
})

test('the next file takes the preview’s place; a double click keeps it', async ({ page }) => {
  const p = await project()
  const first = await p.file('README.md')
  await at(page, p.id, first.id)
  const tab = topTab(page, 'README.md')
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  expect(await slant(tab)).toBe('italic')
  expect((await p.file('src/app.css')).id).toBe(first.id)
  await expect(row(page)).toHaveCount(2)
  await expect(pane(page).locator('pre')).toContainText('--accent')
  await expect(pane(page).locator('.where')).toHaveText('src/app.css')

  await topTab(page, 'app.css').dblclick()
  await expect.poll(() => slant(topTab(page, 'app.css'))).toBe('normal')
  await p.file('README.md')
  await expect(row(page)).toHaveCount(3)
  // The same by the keyboard's way, the menu.
  await topTab(page, 'README.md').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Keep this tab' }).click()
  await expect.poll(() => slant(topTab(page, 'README.md'))).toBe('normal')
})

test('an agent’s file is marked new: the tab on show and the keys stay', async ({ page }) => {
  const p = await project()
  const agent = await agentIn(p)
  try {
    await at(page, p.id, undefined)
    await topTab(page, 'lead').click()
    await typingIn(page)
    await agent.client.call('files.open', { project: p.id, path: 'src/webhooks/retry.ts', line: 3 })
    const tab = topTab(page, 'retry.ts')
    await expect(tab.getByText('new', { exact: true })).toBeVisible()
    await expect(tab).toHaveAttribute('aria-selected', 'false')
    await expect(topTab(page, 'lead')).toHaveAttribute('aria-selected', 'true')
    await page.keyboard.type('still here')
    await expect.poll(p.typed).toBe('still here')
    await tab.click()
    await expect(tab.getByText('new', { exact: true })).toHaveCount(0)
    await expect(pane(page).locator('.at')).toHaveAttribute('data-line', '3')
    // In sight, another line is no news: the pane goes there.
    await agent.client.call('files.open', { project: p.id, path: 'src/webhooks/retry.ts', line: 9 })
    await expect(pane(page).locator('.at')).toHaveAttribute('data-line', '9')
    await expect(tab.getByText('new', { exact: true })).toHaveCount(0)
    // Out of sight, it is.
    await topTab(page, 'lead').click()
    await agent.client.call('files.open', { project: p.id, path: 'src/webhooks/retry.ts', line: 1 })
    await expect(tab.getByText('new', { exact: true })).toBeVisible()
  } finally {
    agent.end()
  }
})

test('a person’s file that an agent opens out of sight is marked, and the mark waits out Settings', async ({ page }) => {
  const p = await project()
  const mine = await p.file('README.md', { keep: true })
  const agent = await agentIn(p)
  const settingsAndBack = async (meanwhile: () => Promise<unknown>) => {
    await page.getByRole('button', { name: /^Project:/ }).click()
    await page.getByRole('menuitem', { name: 'Settings' }).click()
    await expect(page.getByRole('complementary', { name: 'Settings' })).toBeVisible()
    await meanwhile()
    await page.keyboard.press('Escape')
  }
  try {
    await at(page, p.id, mine.id)
    await expect(pane(page).locator('pre')).toContainText('# harbor')
    await topTab(page, 'lead').click()
    const tab = topTab(page, 'README.md')
    const mark = tab.getByText('new', { exact: true })
    // At no line, and at the one it has: the same file, told again.
    await agent.client.call('files.open', { project: p.id, path: 'README.md' })
    await expect(mark).toBeVisible()
    await settingsAndBack(async () => {})
    await expect(mark).toBeVisible()
    await tab.click()
    await expect(mark).toHaveCount(0)
    await topTab(page, 'lead').click()
    // Opened while the window showed something else.
    await settingsAndBack(() => agent.client.call('files.open', { project: p.id, path: 'README.md' }))
    await expect(mark).toBeVisible()
  } finally {
    agent.end()
  }
})

test('a file closed elsewhere leaves the keys nowhere; one closed beside its terminal gives them back', async ({ page }) => {
  const p = await project()
  const f = await p.file('src/app.css', { keep: true })
  await at(page, p.id)
  await typingIn(page)
  await topTab(page, 'app.css').click()
  await expect(body(page, 'app.css')).toBeFocused()
  await p.owner.call('files.close', { file: f.id, generation: f.generation })
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()
  // A terminal that took them would show it within these frames.
  await page.evaluate(() => new Promise((done) => setTimeout(done, 200)))
  await page.keyboard.type(' gone')
  await typingIn(page)
  await page.keyboard.type('ok')
  await expect.poll(p.typed).toBe('ok')

  const beside = await p.file('src/app.css', { keep: true })
  await p.owner.call('layout.move', { project: p.id, item: { kind: 'file', file: beside.id }, to: { kind: 'beside', pane: p.terminal, side: 'right' } })
  await body(page, 'app.css').click()
  await pane(page).getByRole('button', { name: 'Close app.css' }).click()
  await expect(pane(page)).toHaveCount(0)
  await expect(page.getByRole('main').locator('textarea.xterm-helper-textarea')).toBeFocused()
})

test('open files come back after the daemon restarts, with what they hold now', async ({ page }) => {
  const p = await project()
  await p.file('README.md', { keep: true })
  const css = await p.file('src/app.css')
  await at(page, p.id, css.id)
  await expect(pane(page).locator('pre')).toContainText('--accent')
  writeFileSync(join(p.folder, 'src/app.css'), '.after { color: white; }\n')
  await daemon.restart()
  await expect(pane(page).locator('pre')).toContainText('.after', { timeout: 20_000 })
  await expect(topTab(page, 'README.md')).toBeVisible()
  await expect(topTab(page, 'app.css')).toHaveClass(/preview/)
  await topTab(page, 'README.md').click()
  await expect(pane(page).locator('pre')).toContainText('# harbor')
})

test('over the work: one header, a move to a tab, and Esc closes it', async ({ page }) => {
  const p = await project()
  await at(page, p.id)
  await typingIn(page)
  await p.file('src/app.css')
  await toOverlay(page, 'app.css')
  await expect(overlay(page).locator('pre')).toContainText('--accent')
  await expect(topTab(page, 'app.css')).toHaveCount(0)
  await expect(body(page, 'app.css')).toBeFocused()
  await expect(overlay(page)).toHaveAccessibleName(/app\.css/)
  await overlay(page).getByRole('button', { name: 'Move to a tab' }).click()
  await expect(overlay(page)).toHaveCount(0)
  await expect(topTab(page, 'app.css')).toHaveAttribute('aria-selected', 'true')
  await expect(body(page, 'app.css')).toBeFocused()

  await toOverlay(page, 'app.css')
  await expect(overlay(page).locator('pre')).toContainText('--accent')
  await body(page, 'app.css').click()
  await page.keyboard.press('Escape')
  await expect(overlay(page)).toHaveCount(0)
  await expect(topTab(page, 'app.css')).toHaveCount(0)
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()
})

test('a file that is gone says so, and shows once it is back', async ({ page }) => {
  const p = await project()
  const f = await p.file('README.md', { keep: true })
  renameSync(join(p.folder, 'README.md'), join(p.folder, 'away'))
  let reads = 0
  page.on('websocket', (ws) => ws.on('framesent', (sent) => void (String(sent.payload).includes('"files.read"') && reads++)))
  await at(page, p.id, f.id)
  await expect(pane(page).getByText('This file is gone')).toBeVisible()
  // Asked while it is still away: the daemon follows a file that is gone, so once it is back the notice goes by itself.
  const before = reads
  await pane(page).getByRole('button', { name: 'Look again' }).click()
  await expect.poll(() => reads).toBeGreaterThan(before)
  await expect(pane(page).getByText('This file is gone')).toBeVisible()
  await expect(body(page, 'README.md')).toBeFocused()
  renameSync(join(p.folder, 'away'), join(p.folder, 'README.md'))
  await expect(pane(page).locator('pre')).toContainText('# harbor')
  rmSync(join(p.folder, 'README.md'))
  await page.reload()
  await pane(page).getByRole('button', { name: 'Close it' }).click()
  await expect(topTab(page, 'README.md')).toHaveCount(0)
})

test('what is not text is core’s card, and one that may not be read says why', async ({ page }) => {
  const p = await project()
  const f = await p.file('harbor.sqlite', { keep: true })
  await at(page, p.id, f.id)
  await expect(pane(page)).toContainText('38 KB. This is not text, and nothing here opens .sqlite files yet.')
  await expect(body(page, 'harbor.sqlite').getByRole('button')).toHaveText(['Download'])
  await p.file('src/app.css', { keep: true })
  chmodSync(join(p.folder, 'src/app.css'), 0o000)
  await topTab(page, 'app.css').click()
  await expect(pane(page).getByText('app.css can’t be shown')).toBeVisible()
  chmodSync(join(p.folder, 'src/app.css'), 0o600)
})

test('in a split and in a panel it closes there, and nothing beside it does', async ({ page }) => {
  const p = await project()
  const f = await p.file('src/app.css', { keep: true })
  await p.owner.call('layout.move', { project: p.id, item: { kind: 'file', file: f.id }, to: { kind: 'beside', pane: p.terminal, side: 'right' } })
  await at(page, p.id)
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()
  await expect(pane(page).locator('pre')).toContainText('--accent')
  await pane(page).getByRole('button', { name: 'Close app.css' }).click()
  await expect(pane(page)).toHaveCount(0)
  await expect(page.getByRole('main').locator('.xterm')).toBeVisible()

  await p.file('README.md', { keep: true })
  await topTab(page, 'README.md').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to the right panel' }).click()
  await expect(rightPanel(page).locator('.file pre')).toContainText('# harbor')
  await expect(topTab(page, 'README.md')).toHaveCount(0)
})

test('a guest sees that a file is open, and nothing of it', async ({ context }) => {
  const p = await project()
  await p.file('src/webhooks/retry.ts', { keep: true })
  const guest = await joinAsGuest(context, await daemon.invite({ project: p.id }))
  await topTab(guest, 'File').click()
  await expect(pane(guest).getByText('The host has a file open here')).toBeVisible()
  await expect(guest).toHaveURL(/\/guest\/f\/\d+$/)
  expect(await guest.content()).not.toContain('retry')
})

/** The page over a file's pane, wherever the pane is. */
const pageOf = (page: Page, file: number) => page.locator(`.vframe[data-file="${file}"]:not([hidden]) iframe`).contentFrame()

/** `test.runtime`, on in a project: linked once for them all. */
let runtime: PluginInfo | null = null
async function probeIn(p: { id: ProjectId; owner: Client }): Promise<PluginInfo> {
  if (runtime) await p.owner.call('plugin.enable', { plugin: RUNTIME, project: p.id, on: true })
  return (runtime ??= await linkAndApprove(daemon, copyPlugin(daemon, 'test.runtime'), [p.id]))
}

test('a plugin’s page shows the file: its name, line, text and bytes, and the next file gets a page of its own', async ({ page }) => {
  const p = await project()
  writeFileSync(join(p.folder, 'src/plan.probe'), 'été\n')
  writeFileSync(join(p.folder, 'Probefile'), Buffer.from([0, 159, 146, 150]))
  const approved = await probeIn(p)
  expect(JSON.stringify(approved.permissions)).toContain('Reads the files you open with it')
  const f = await p.file('src/plan.probe', { line: 3 })
  await at(page, p.id, f.id)
  const seen = pageOf(page, f.id)
  await expect(shown(seen, 'Loads')).toHaveText('1')
  await expect(shown(seen, 'Host')).toHaveText('file')
  await expect(shown(seen, 'Name')).toHaveText('plan.probe')
  await expect(shown(seen, 'Line')).toHaveText('3')
  await expect(shown(seen, 'Read only')).toHaveText('true')
  await expect(shown(seen, 'Text')).toHaveText('été', { useInnerText: true })
  await expect(shown(seen, 'Bytes')).toHaveText('6')
  await expect(shown(seen, 'Backend heard')).toHaveText('plan.probe')
  await expect(pane(page).locator('.where')).toHaveText('src/plan.probe')
  await expect(pane(page).locator('.by')).toHaveText('Probe')
  await expect(pane(page).locator('pre')).toHaveCount(0)
  // The page has no way to where the file is.
  expect(await page.locator(`.vframe[data-file="${f.id}"] iframe`).getAttribute('src')).not.toContain('plan')

  // The same file at another line: the page stays, and hears it.
  // A click first: a page takes the keys only from the person.
  await shown(seen, 'Search').click()
  await page.keyboard.type('kept')
  await expect(shown(seen, 'Search')).toHaveValue('kept')
  await p.file('src/plan.probe', { line: 9 })
  await expect(shown(seen, 'Line')).toHaveText('9')
  await expect(shown(seen, 'Search')).toHaveValue('kept')
  // What it reads is what the file holds now.
  writeFileSync(join(p.folder, 'src/plan.probe'), 'later\n')
  await seen.getByRole('button', { name: 'Read again' }).click()
  await expect(shown(seen, 'Text')).toHaveText('later')

  // The preview goes on to another file of its kind, then to one that core shows, and back.
  expect((await p.file('Probefile')).id).toBe(f.id)
  await expect(shown(seen, 'Name')).toHaveText('Probefile')
  await expect(shown(seen, 'Line')).toHaveText('none')
  await expect(shown(seen, 'Text')).toHaveText('refused failed notText')
  await expect(shown(seen, 'Bytes')).toHaveText('4')
  await expect(shown(seen, 'Search')).toHaveValue('')
  await p.file('README.md')
  await expect(pane(page).locator('pre')).toContainText('# harbor')
  await expect(page.locator('.vframe[data-file]')).toHaveCount(0)
  await p.file('src/plan.probe')
  await expect(shown(seen, 'Name')).toHaveText('plan.probe')

  // Off in this project, core shows the text and says why; on again, the page is back.
  await p.owner.call('plugin.enable', { plugin: RUNTIME, project: p.id, on: false })
  await expect(pane(page).locator('pre')).toHaveText('later\n', { useInnerText: false })
  await expect(pane(page).getByText('Test runtime can’t show it now')).toBeVisible()
  await p.owner.call('plugin.enable', { plugin: RUNTIME, project: p.id, on: true })
  await expect(shown(seen, 'Text')).toHaveText('later')
})

test('a plugin’s page has the keys of its file: it hears Esc first over the work, and moves with the pane', async ({ page }) => {
  const p = await project()
  writeFileSync(join(p.folder, 'plan.probe'), 'one\n')
  await probeIn(p)
  const f = await p.file('plan.probe', { keep: true })
  await at(page, p.id, f.id)
  const seen = pageOf(page, f.id)
  await expect(shown(seen, 'Loads')).toHaveText('1')
  // From the terminal to the file by its tab: the page gets the keys.
  await topTab(page, 'lead').click()
  await typingIn(page)
  await topTab(page, 'plan.probe').click()
  await expect(page.locator(`.vframe[data-file="${f.id}"] iframe`)).toBeFocused()

  await toOverlay(page, 'plan.probe')
  const over = overlay(page).locator(`.vframe[data-file="${f.id}"] iframe`)
  await expect(shown(over.contentFrame(), 'Loads')).toHaveText('1')
  await shown(over.contentFrame(), 'Search').fill('abc')
  await page.keyboard.press('Escape')
  await expect(shown(over.contentFrame(), 'Search')).toHaveValue('')
  await expect(overlay(page)).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(overlay(page)).toHaveCount(0)
  await expect(topTab(page, 'plan.probe')).toHaveCount(0)
})

test('an opener without any right to files opens the one it is given, for an agent too', async ({ page }) => {
  const p = await project()
  const dir = join(daemon.home, 'plugins', 'small')
  mkdirSync(join(dir, 'view'), { recursive: true })
  const manifest = {
    api: 2, id: 'test.small', name: 'Small', version: '1.0.0', sdk: '^1.0', scope: 'project', main: 'main.ts', description: 'Shows style sheets.',
    contributes: { views: [{ id: 'css', page: 'view/index.html', title: 'Styles', hosts: ['file'] }], openers: [{ id: 'css', title: 'Styles', view: 'css', files: ['.css'] }] },
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'main.ts'), "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate() {} })\n")
  writeFileSync(join(dir, 'view/index.html'), '<!doctype html><html lang="en"><title>Styles</title><script type="module" src="page.js"></script><body><pre></pre></body></html>')
  writeFileSync(join(dir, 'view/page.js'), "import { view } from '/sdk/1/view.js'\nawait view.ready\ndocument.querySelector('pre').textContent = await view.file.text()\n")
  const small = await linkAndApprove(daemon, dir, [p.id])
  expect(small.permissions).toHaveLength(1)
  // An agent opens it by `aloft`: a tab marked new, in the background.
  await at(page, p.id)
  await typingIn(page)
  const agent = await agentIn(p)
  const file = paneOf(await agent.client.call('files.open', { project: p.id, path: 'src/app.css' }))
  agent.end()
  expect(file.opener).toEqual({ kind: 'plugin', plugin: 'test.small', opener: 'css' })
  await topTab(page, 'app.css').click()
  await expect(pageOf(page, file.id).locator('pre')).toContainText('--accent')
  await expect(page.locator(`.vframe[data-file="${file.id}"] iframe`)).toBeFocused()
})

/** A plugin that shows files of these kinds, as a folder to link. */
function shower(id: string, title: string, files: string[], version = '1.0.0') {
  const dir = join(daemon.home, 'plugins', id)
  mkdirSync(join(dir, 'view'), { recursive: true })
  const manifest = {
    api: 2, id: `test.${id}`, name: title, version, sdk: '^1.0', scope: 'project', main: 'main.ts', description: 'Shows files.',
    contributes: { views: [{ id: 'v', page: 'view/index.html', title, hosts: ['file'] }], openers: [{ id: 'o', title, view: 'v', files }] },
  }
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  writeFileSync(join(dir, 'main.ts'), "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate() {} })\n")
  writeFileSync(join(dir, 'view/index.html'), `<!doctype html><html lang="en"><title>${title}</title><body>${title}</body></html>`)
  return dir
}

for (const scheme of ['light', 'dark'] as const)
  test(`the latest plugin opens a type; its update takes none, a tick taken off neither, and gone it gives it back: ${scheme}`, async ({ context, page }) => {
    await page.emulateMedia({ colorScheme: scheme })
    const p = await project()
    // Types of this run's own: the rules are the daemon's.
    const [sh, md] = [`.sh${n}`, `.md${n}`]
    const [first, second, third] = ['first', 'second', 'third'].map((id) => `${id}${n}`) as [string, string, string]
    const opener = async (ending: string) => {
      writeFileSync(join(p.folder, `a${ending}`), 'x')
      const f = await p.file(`a${ending}`)
      await p.owner.call('files.close', { file: f.id, generation: f.generation })
      return f.opener.kind === 'plugin' ? f.opener.plugin : f.opener.kind
    }
    await linkAndApprove(daemon, shower(first, 'First', [sh, md]), [p.id])
    expect(await opener(sh)).toBe(`test.${first}`)

    // In Settings, as a person adds it: the line names what is taken from whom.
    const add = async (dir: string) => {
      // Settings is about the project it was opened from.
      await page.goto(`${daemon.url}/p/${p.id}`)
      await expect(row(page).first()).toBeVisible()
      await page.keyboard.press('Control+Comma')
      await page.getByRole('complementary', { name: 'Settings' }).getByRole('link', { name: 'Plugins', exact: true }).click()
      await page.getByRole('button', { name: /^Add/ }).click()
      await page.getByRole('menuitem', { name: /From a folder/ }).click()
      await page.getByRole('textbox', { name: 'Folder on this computer' }).fill(dir)
      await page.getByRole('button', { name: 'Read the folder' }).click()
      return page.getByRole('checkbox', { name: `Opens ${sh} files, instead of First` })
    }
    // Only this machine's own window links a folder.
    await signInTrusted(context, page, daemon)
    const tick = await add(shower(second, 'Second', [sh]))
    await expect(tick).toBeChecked()
    await page.screenshot({ path: test.info().outputPath('approve.png') })
    await page.getByRole('button', { name: 'Add and turn on' }).click()
    await expect(page.getByRole('button', { name: 'Add and turn on' })).toHaveCount(0)
    await expect.poll(() => opener(sh)).toBe(`test.${second}`)

    // Its update names what First has, and a closer type of the same files: First keeps them all.
    shower(second, 'Second', [sh, md, `.x${md}`], '1.1.0')
    await linkAndApprove(daemon, join(daemon.home, 'plugins', second), [p.id])
    expect(await opener(md)).toBe(`test.${first}`)
    expect(await opener(`.x${md}`)).toBe(`test.${first}`)
    // Its page says so.
    await page.goto(`${daemon.url}/settings/plugin/test.${second}`)
    const added = page.getByText(/An update added file types/)
    await expect(added).toContainText(`.x${md}`)
    await added.scrollIntoViewIfNeeded()
    await page.screenshot({ path: test.info().outputPath('added.png') })

    // Without the tick it is only offered.
    await p.owner.call('plugin.enable', { plugin: `test.${second}`, project: p.id, on: false })
    expect(await opener(sh), 'off here: passed over').toBe(`test.${first}`)
    const no = await add(shower(third, 'Third', [sh]))
    await no.uncheck()
    await page.getByRole('button', { name: 'Add and turn on' }).click()
    await expect(page.getByRole('button', { name: 'Add and turn on' })).toHaveCount(0)
    expect(await opener(sh)).toBe(`test.${first}`)
    const f = await p.file(`a${sh}`)
    const { openers } = await p.owner.call('files.openers', { file: f.id, generation: f.generation })
    expect(openers.map((o) => o.title).toSorted()).toEqual(['First', 'Third'])
    await p.owner.call('files.close', { file: f.id, generation: f.generation })

    await p.owner.call('plugin.enable', { plugin: `test.${second}`, project: p.id, on: true })
    expect(await opener(sh)).toBe(`test.${second}`)
    await (await daemon.trusted()).call('plugin.uninstall', { plugin: `test.${second}`, deleteData: false })
    expect(await opener(sh)).toBe(`test.${first}`)
  })

test('a linked plugin whose opener gets another view, then goes, leaves no dead page over the file', async ({ page }) => {
  const p = await project()
  const dir = join(daemon.home, 'plugins', 'moving')
  const write = (view: string | null) => {
    const manifest = {
      api: 2, id: 'test.moving', name: 'Moving', version: '1.0.0', sdk: '^1.0', scope: 'project', main: 'main.ts', description: 'Shows logs.',
      contributes: { views: ['one', 'two'].map((id) => ({ id, page: `${id}/index.html`, title: 'Logs', hosts: ['file'] })), openers: view === null ? [] : [{ id: 'log', title: 'Logs', view, files: ['.log'] }] },
    }
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  }
  for (const id of ['one', 'two']) {
    mkdirSync(join(dir, id), { recursive: true })
    writeFileSync(join(dir, id, 'index.html'), `<!doctype html><html lang="en"><title>Logs</title><script type="module" src="page.js"></script><body><pre></pre></body></html>`)
    writeFileSync(join(dir, id, 'page.js'), `import { view } from '/sdk/1/view.js'\nawait view.ready\ndocument.querySelector('pre').textContent = '${id}: ' + (await view.file.text())\n`)
  }
  write('one')
  writeFileSync(join(dir, 'main.ts'), "import { definePlugin } from 'agentloft:plugin'\nexport default definePlugin({ activate() {} })\n")
  const moving = await linkAndApprove(daemon, dir, [p.id])
  writeFileSync(join(p.folder, 'out.log'), 'started\n')
  const f = await p.file('out.log')
  await at(page, p.id, f.id)
  await expect(pageOf(page, f.id).locator('pre')).toHaveText('one: started')
  // Nothing more is asked for, so the folder's change is taken at the restart, with no approval.
  write('two')
  await p.owner.call('plugin.restart', { plugin: moving.id })
  await expect(pageOf(page, f.id).locator('pre')).toHaveText('two: started')
  write(null)
  await p.owner.call('plugin.restart', { plugin: moving.id })
  await expect(page.locator('.vframe[data-file]')).toHaveCount(0)
  await expect(pane(page).locator('pre')).toHaveText('started\n', { useInnerText: false })
})

test('aloft file open shows a file in the window, at its line', async ({ page }) => {
  const p = await project()
  await at(page, p.id)
  const said = execFileSync(join(BIN, 'aloft'), ['file', 'open', 'retry.ts:4'], { cwd: join(p.folder, 'src/webhooks'), env: { PATH: daemon.path, HOME: daemon.home, AGENTLOFT_DATA_DIR: daemon.dataDir }, encoding: 'utf8' })
  expect(JSON.parse(said)).toMatchObject({ path: 'src/webhooks/retry.ts', line: 4 })
  await topTab(page, 'retry.ts').click()
  await expect(pane(page).locator('.at')).toHaveAttribute('data-line', '4')
})

/** A shell the person types in, where `aloft` is this build's. */
async function shell(p: Awaited<ReturnType<typeof project>>, over: Partial<Parameters<typeof open>[3]> = {}) {
  return open(p.owner, p.id, 'shell', { launch: { kind: 'shell' }, ...over })
}
const OPEN_IT = `'${join(BIN, 'aloft')}' file open src/webhooks/retry.ts:4`

test('typed in the person’s own shell, the file comes in front with the keys', async ({ page }) => {
  const p = await project()
  await shell(p)
  await at(page, p.id)
  await topTab(page, 'shell').click()
  await typingIn(page)
  await page.keyboard.type(OPEN_IT)
  await page.keyboard.press('Enter')
  const tab = topTab(page, 'retry.ts')
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(tab.getByText('new', { exact: true })).toHaveCount(0)
  await expect(pane(page).locator('.at')).toHaveAttribute('data-line', '4')
  await expect(body(page, 'retry.ts')).toBeFocused()
  // Open already: again in front, from the shell.
  await topTab(page, 'shell').click()
  await typingIn(page)
  await page.keyboard.type(OPEN_IT.replace(':4', ':9'))
  await page.keyboard.press('Enter')
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(pane(page).locator('.at')).toHaveAttribute('data-line', '9')
})

test('the person went on to another terminal: the file they asked for waits, marked new, and takes no key', async ({ page }) => {
  const p = await project()
  await shell(p)
  await at(page, p.id)
  await topTab(page, 'shell').click()
  await typingIn(page)
  await page.keyboard.type(`touch began; sleep 2; ${OPEN_IT}`)
  await page.keyboard.press('Enter')
  await expect.poll(() => existsSync(join(p.folder, 'began'))).toBe(true)
  await topTab(page, 'lead').click()
  await typingIn(page)
  const tab = topTab(page, 'retry.ts')
  await expect(tab.getByText('new', { exact: true })).toBeVisible()
  await expect(topTab(page, 'lead')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.type('still here')
  await expect.poll(p.typed).toBe('still here')
})

test('typed in a shell over the work, the overlay steps aside for the file and its shell runs on', async ({ page }) => {
  const p = await project()
  await at(page, p.id)
  await topTab(page, 'lead').click()
  await typingIn(page)
  // The quick terminal: a shell of the person's.
  await page.keyboard.press('Control+Backquote')
  const keys = overlay(page).locator('textarea.xterm-helper-textarea')
  await expect(keys).toBeFocused()
  await page.keyboard.type(OPEN_IT)
  await page.keyboard.press('Enter')
  await expect(topTab(page, 'retry.ts')).toHaveAttribute('aria-selected', 'true')
  await expect(overlay(page)).toHaveCount(0)
  await expect(body(page, 'retry.ts')).toBeFocused()
  const { layouts } = await p.owner.call('state.sync', {})
  expect(layouts.find((l) => l.project === p.id)!.layout.overlays).toHaveLength(1)
})

test('typed in a shell in a panel, the file comes in front in the middle', async ({ page }) => {
  const p = await project()
  await shell(p)
  await at(page, p.id)
  await topTab(page, 'shell').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Move to the right panel' }).click()
  const keys = page.locator('textarea.xterm-helper-textarea:focus')
  await page.locator('.panel .xterm').click()
  await expect(keys).toHaveCount(1)
  await page.keyboard.type(OPEN_IT)
  await page.keyboard.press('Enter')
  await expect(topTab(page, 'retry.ts')).toHaveAttribute('aria-selected', 'true')
  await expect(body(page, 'retry.ts')).toBeFocused()
})

for (const scheme of ['light', 'dark'] as const)
  test(`axe finds nothing: ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme })
    const p = await project()
    const text = await p.file('src/webhooks/retry.ts', { line: 7, keep: true })
    const card = await p.file('harbor.sqlite', { keep: true })
    const shot = async (name: string) => {
      const dir = process.env.FILES_SHOTS
      if (!dir) return
      for (const width of [1360, 390]) {
        await page.setViewportSize({ width, height: 820 })
        await page.screenshot({ path: `${dir}/ours-${name}-${width}-${scheme}.png` })
      }
      await page.setViewportSize({ width: 1360, height: 820 })
    }
    const axe = async () => {
      const found = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).exclude('.xterm-screen').analyze()
      // The tab row's own buttons beside its tabs: the one finding let through (a11y.spec.ts).
      return found.violations.filter((v) => v.id !== 'aria-required-children').map((v) => `${v.id}: ${v.nodes.map((x) => x.target.join(' ')).join(', ')}`)
    }
    await at(page, p.id, text.id)
    await expect(pane(page).locator('pre')).toBeVisible()
    expect(await axe(), 'text').toEqual([])
    await shot('text')
    await topTab(page, 'harbor.sqlite').click()
    await expect(pane(page).getByText('This is not text', { exact: false })).toBeVisible()
    expect(await axe(), 'a card').toEqual([])
    await shot('card')
    await toOverlay(page, 'retry.ts')
    await expect(overlay(page).locator('pre')).toBeVisible()
    expect(await axe(), 'an overlay').toEqual([])
    await shot('overlay')
    await page.keyboard.press('Escape')
    await expect(overlay(page)).toHaveCount(0)
    rmSync(join(p.folder, 'harbor.sqlite'))
    await page.reload()
    await expect(page.getByText('This file is gone')).toBeVisible()
    expect(await axe(), 'gone').toEqual([])
    await shot('gone')
    await probeIn(p)
    writeFileSync(join(p.folder, 'src/plan.probe'), 'one line\nand another\n')
    const probed = await p.file('src/plan.probe', { keep: true })
    await topTab(page, 'plan.probe').click()
    await expect(shown(pageOf(page, probed.id), 'Loads')).toHaveText('1')
    expect(await axe(), 'a plugin’s page').toEqual([])
    await shot('page')
    await p.owner.call('plugin.enable', { plugin: RUNTIME, project: p.id, on: false })
    await expect(pane(page).getByText('Test runtime can’t show it now')).toBeVisible()
    expect(await axe(), 'without its plugin').toEqual([])
    await shot('without')
    expect(card.preview).toBe(false)
  })
