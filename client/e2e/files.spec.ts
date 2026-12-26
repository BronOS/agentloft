// A project's open files in a real window: text with its lines, the preview that the next file takes over, a file an
// agent opens (marked, never shown over what the person does), a daemon restart, the overlay, a file that is gone, one
// that is not text, a split, a panel, and what a guest sees. The person's opens go over the sdk: the tree comes later.

import AxeBuilder from '@axe-core/playwright'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { Client } from '@agentloft/sdk/client.ts'
import type { FilesOpenParams, ProjectId } from '@agentloft/sdk/protocol.gen.ts'
import { startDaemon, type Daemon } from './fixture.ts'
import { catTo, ctrlKeysEverywhere, freshProject, open, rightPanel, tabRow, topTab } from './goals/layout-helpers.ts'
import { joinAsGuest, signIn } from './pages.ts'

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
  const file = async (path: string, over: Partial<FilesOpenParams> = {}) => (await owner.call('files.open', { project: id, path, ...over })).file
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
  await at(page, p.id, f.id)
  await expect(pane(page).getByText('This file is gone')).toBeVisible()
  renameSync(join(p.folder, 'away'), join(p.folder, 'README.md'))
  await pane(page).getByRole('button', { name: 'Look again' }).click()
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
  await expect(pane(page).getByRole('button')).toHaveCount(0)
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
    expect(card.preview).toBe(false)
  })
