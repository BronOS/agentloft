// Goal 32: files of another computer's daemon. A browser under another name, over plain HTTP and through a proxy that does
// HTTPS, opens and changes them, takes them away (a file, a folder as a .zip), brings its own (into the project, and to a
// terminal's program), is asked about a taken name, and is offered nothing that means the daemon's own computer.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Client } from '@agentloft/sdk/client.ts'
import type { Browser, BrowserContext, Page } from '@playwright/test'
import { startDaemon, type Daemon } from '../fixture.ts'
import { BUNDLED_ROOTS } from './agent-helpers.ts'
import { forwardProxy, httpsProxy, NAME, signInElsewhere, type Proxy } from './elsewhere.ts'
import { choose, pane, row, shown, side, text } from './files-helpers.ts'
import { expect, test, textTerminals } from './helpers.ts'
import { ctrlKeysEverywhere, freshProject, open, textOf, topTab } from './layout-helpers.ts'

// Chromium takes what a trace's snapshots run in a page for the person's click there (28-browser.spec.ts).
test.use({ trace: { mode: 'retain-on-failure', snapshots: false } })

let daemon: Daemon
let owner: Client
let forward: Proxy
let tls: Proxy
/** The person's own computer: what they pick from, and where downloads go. */
let mine = ''
const contexts: BrowserContext[] = []

test.beforeAll(async () => {
  mine = mkdtempSync('/tmp/al-e2e-far-')
  mkdirSync(join(mine, 'site/css'), { recursive: true })
  writeFileSync(join(mine, 'site/index.html'), '<h1>')
  writeFileSync(join(mine, 'site/css/a.css'), 'a{}')
  writeFileSync(join(mine, 'README.md'), 'mine')
  writeFileSync(join(mine, 'my shot.txt'), 'a shot')
  daemon = await startDaemon({ plugins: { bundledRoots: BUNDLED_ROOTS } })
  ctrlKeysEverywhere(daemon)
  owner = await daemon.owner()
  forward = await forwardProxy()
  tls = await httpsProxy(Number(new URL(daemon.url).port))
})
test.afterEach(async () => {
  for (const c of contexts.splice(0)) await c.close()
})
test.afterAll(async () => {
  forward?.close()
  tls?.close()
  await daemon?.stop()
  if (mine) rmSync(mine, { recursive: true, force: true })
})

const plain = () => `http://${NAME}:${new URL(daemon.url).port}`
const secure = () => `https://${NAME}:${tls.port}`

let n = 0
/** A project on the daemon's computer, with a shell, in a window elsewhere. */
async function far(browser: Browser, url: string) {
  const name = `far${++n}`
  const { project: id } = await freshProject(daemon, owner, name, 0)
  const folder = join(daemon.home, name)
  mkdirSync(join(folder, 'docs/deep'), { recursive: true })
  writeFileSync(join(folder, 'README.md'), 'theirs')
  writeFileSync(join(folder, 'docs/deep/a.txt'), 'deep')
  writeFileSync(join(folder, 'shop.sqlite'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(3000)]))
  await open(owner, id, 'shell')
  const { context, page, blocked } = await signInElsewhere(daemon, browser, forward, url)
  contexts.push(context)
  await textTerminals(context)
  await page.goto(`${url}/p/${id}`)
  await expect(row(page, 'docs')).toBeVisible()
  return { page, blocked, name, folder, read: (path: string) => readFileSync(join(folder, path), 'utf8') }
}

const said = (page: Page) => page.locator('.toasts:not(.pnotices)')

/** What `start` makes the browser save: its name, and where it is on the person's computer. */
async function saved(page: Page, start: () => Promise<void>): Promise<{ name: string; path: string }> {
  const [download] = await Promise.all([page.waitForEvent('download'), start()])
  const path = join(mine, `down-${n}-${Math.random()}`)
  await download.saveAs(path)
  return { name: download.suggestedFilename(), path }
}

async function pick(page: Page, what: string, start: () => Promise<void>) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), start()])
  await chooser.setFiles(join(mine, what))
}

for (const [how, url] of [['plain HTTP', plain], ['HTTPS from a proxy', secure]] as const)
  test(`${how}: files are changed there, taken away and brought`, async ({ browser }) => {
    const { page, blocked, name, folder, read } = await far(browser, url())
    await row(page, 'README.md').dblclick()
    await expect(text(page)).toContainText('theirs')
    await shown(page).locator('.cm-line').first().click()
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.type('changed, ')
    // Taken away in the same breath, it has what was just typed.
    const bar = await saved(page, () => pane(page).getByRole('button', { name: 'Download README.md' }).click())
    expect([bar.name, readFileSync(bar.path, 'utf8')]).toEqual(['README.md', 'changed, theirs'])
    expect(read('README.md')).toBe('changed, theirs')
    const zip = await saved(page, () => choose(page, 'docs', 'Download as a .zip'))
    expect(zip.name).toBe('docs.zip')
    expect(execFileSync('unzip', ['-p', zip.path, 'docs/deep/a.txt'], { encoding: 'utf8' })).toBe('deep')

    // A name that is taken there is asked about, and the one there stays as it was. It goes where the chosen row is.
    await row(page, 'README.md').click()
    await expect(side(page).getByRole('menu')).toHaveCount(0)
    await pick(page, 'README.md', async () => {
      await side(page).getByRole('button', { name: 'Upload', exact: true }).click()
      await side(page).getByRole('menuitem', { name: /^Upload files…/ }).click()
    })
    await page.getByRole('dialog', { name: `README.md is in ${name} already` }).getByRole('button', { name: 'Keep both' }).click()
    await expect(row(page, 'README (2).md')).toBeVisible()
    expect([read('README.md'), read('README (2).md')]).toEqual(['changed, theirs', 'mine'])
    await pick(page, 'site', () => choose(page, 'docs', /^Upload a folder…/))
    await expect(row(page, 'site')).toBeVisible()
    await expect.poll(() => (readdirSync(join(folder, 'docs'), { recursive: true }) as string[]).toSorted()).toEqual(['deep', 'deep/a.txt', 'site', 'site/css', 'site/css/a.css', 'site/index.html'])
    expect(read('docs/site/css/a.css')).toBe('a{}')
    expect(blocked).toEqual([])
  })

test('a file dropped on a terminal: its program gets the path of a copy there, not in the project', async ({ browser }) => {
  const { page, folder, read } = await far(browser, plain())
  await topTab(page, 'shell').click()
  const term = page.getByRole('main').locator('.xterm-screen')
  await term.click()
  await page.keyboard.type('cat ')
  const data = await page.evaluateHandle(() => {
    const d = new DataTransfer()
    d.items.add(new File(['a shot'], 'my shot.txt'))
    return d
  })
  await term.dispatchEvent('dragover', { dataTransfer: data })
  await term.dispatchEvent('drop', { dataTransfer: data })
  await expect(textOf(page.getByRole('main'))).toContainText('my shot.txt')
  await page.keyboard.type('> got')
  expect(readdirSync(folder), 'nothing ran by itself').not.toContain('got')
  await page.keyboard.press('Enter')
  await expect.poll(() => (readdirSync(folder).includes('got') ? read('got') : '')).toBe('a shot')
  expect((readdirSync(folder, { recursive: true }) as string[]).filter((f) => f.includes('shot'))).toEqual([])
})

test('what means the daemon’s own computer is not offered: no Finder, no app of its system', async ({ browser }) => {
  const { page } = await far(browser, plain())
  const NOT = /Finder|file manager|system app/i
  await row(page, 'shop.sqlite').click()
  await expect(pane(page).getByRole('button', { name: 'Download', exact: true })).toBeVisible()
  await expect(pane(page).getByRole('button', { name: NOT })).toHaveCount(0)
  await row(page, 'shop.sqlite').click({ button: 'right' })
  await expect(side(page).getByRole('menuitem', { name: 'Download', exact: true })).toBeVisible()
  await expect(side(page).getByRole('menuitem', { name: NOT })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await topTab(page, 'shop.sqlite').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: 'Download', exact: true })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: NOT })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await pane(page).getByRole('button', { name: 'Open with…' }).click()
  const ask = page.getByRole('dialog', { name: 'Open shop.sqlite with' })
  await expect(ask.getByRole('radio', { name: 'A command' })).toBeVisible()
  await expect(ask.getByRole('radio', { name: NOT })).toHaveCount(0)
  await ask.getByRole('button', { name: 'Cancel' }).click()
  await expect(said(page)).toBeEmpty()
  await page.goto(`${plain()}/settings/files`)
  await expect(page.locator('[data-kind=".png"]')).toBeVisible()
  await expect(page.getByRole('option', { name: 'Editor' }).first()).toBeAttached()
  await expect(page.getByRole('option', { name: NOT })).toHaveCount(0)
})
