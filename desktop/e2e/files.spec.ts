// Files in the app: what only the app has. Files from the disk are dropped by Chromium's own drag, since one that a script
// makes has no path; the system's apps, Finder and the save dialog are stand-ins in main.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { asScript, daemon, exited, freePort, launch, recordShell, sandbox, shell, shellDid, stubExternal, windowAt } from './fixture.ts'

const side = (page: Page) => page.locator('.vframe:not([data-file]):not([hidden]) iframe').contentFrame()
const row = (page: Page, name: string) => side(page).getByRole('tree').getByRole('treeitem', { name, exact: true })
const text = (page: Page) => page.locator('.vframe[data-file]:not([hidden]) iframe').contentFrame().getByRole('textbox', { name: /: text$/ })
const said = (page: Page) => page.locator('.toasts:not(.pnotices)')
const all = (folder: string) => (readdirSync(folder, { recursive: true }) as string[]).toSorted()

async function choose(page: Page, name: string, verb: string) {
  await row(page, name).click({ button: 'right' })
  await side(page).getByRole('menuitem', { name: verb, exact: true }).click()
}

/** The person's own folder beside the project, and the app on the project `harbor`; `far`: on another computer's daemon. */
async function ready(far = false) {
  const sb = sandbox()
  const there = far ? sandbox() : sb
  const port = await freePort()
  const d = await daemon(there, port)
  const local = await shell(there)
  const folder = join(there.home, 'harbor')
  mkdirSync(join(folder, 'docs'), { recursive: true })
  writeFileSync(join(folder, 'docs/plan.md'), 'their plan')
  writeFileSync(join(folder, 'notes.txt'), 'first\n')
  writeFileSync(join(folder, 'data.bin'), Buffer.from([1, 0, 2, 0]))
  const mine = join(sb.home, 'mine')
  mkdirSync(join(mine, 'site'), { recursive: true })
  for (const [path, words] of [['plan.md', 'my plan'], ['site/index.html', '<h1>'], ["it's new.md", 'new']] as const) writeFileSync(join(mine, path), words)
  const project = (await local.call('project.add', { folder })).id
  const origin = `http://${far ? 'far.' : ''}localhost:${port}`
  if (far) await local.call('network.set', { settings: { listen: '127.0.0.1', port, allow: '', publicUrl: origin } })
  const app = await launch(sb)
  await stubExternal(app)
  await recordShell(app)
  if (far) {
    const first = await windowAt(app, 'agentloft-app://first-run/')
    const { link } = await local.call('access.pairLink', { client: true })
    // The page goes as soon as it is in, so the answer may not come.
    await first.evaluate((l) => void (window as unknown as { agentloftFirstRun: { connect(l: string): Promise<string | null> } }).agentloftFirstRun.connect(l), link)
  }
  const page = await windowAt(app, `${origin}/`)
  // Elsewhere it signs in at `/open` first: gone from there before that is done, it is let in nowhere.
  await page.waitForURL((url) => url.pathname !== '/open')
  await page.goto(`${origin}/p/${project}`)
  await expect(row(page, 'docs')).toBeVisible()
  const done = async () => {
    local.close()
    await app.close().catch(() => {})
    d.stdin?.end()
    await exited(d)
    there.done()
    sb.done()
  }
  return { app, page, local, project, folder: realpathSync(folder), mine: realpathSync(mine), origin, done }
}

/** Chromium's own drag of these files from the disk, held over the middle of `on` until `taken`, then let go. Where the
 * window's cover comes over a page of another process, the system's drag enters it anew; the driver's does so only when told. */
async function dropFiles(page: Page, on: Locator, files: string[], taken: () => Promise<boolean>) {
  const cdp = await page.context().newCDPSession(page)
  const b = (await on.boundingBox())!
  const drag = (type: 'dragEnter' | 'dragOver' | 'drop') =>
    cdp.send('Input.dispatchDragEvent', { type, x: b.x + b.width / 2, y: b.y + b.height / 2, data: { items: [], files, dragOperationsMask: 1 } })
  await expect(async () => {
    await drag('dragEnter')
    await drag('dragOver')
    expect(await taken()).toBe(true)
  }).toPass({ intervals: [50], timeout: 10_000 })
  await drag('drop')
  await cdp.detach()
}

test('files dropped on the tree are copied by the daemon, and a taken name is asked about', async () => {
  const r = await ready()
  try {
    // What the page asks the daemon for, from a socket opened while the test listens.
    const calls: string[] = []
    r.page.on('websocket', (ws) => ws.on('framesent', ({ payload }) => void calls.push(...(String(payload).match(/"files\.(copy|upload)"/g) ?? []))))
    await r.page.reload()
    await expect(row(r.page, 'docs')).toBeVisible()
    await dropFiles(r.page, row(r.page, 'docs'), [join(r.mine, 'site'), join(r.mine, 'plan.md')], async () => /\bdrop\b/.test((await row(r.page, 'docs').getAttribute('class')) ?? ''))
    await r.page.getByRole('dialog', { name: 'plan.md is in docs/ already' }).getByRole('button', { name: 'Keep both' }).click()
    await expect(said(r.page)).toContainText('2 files are in docs/')
    expect(all(join(r.folder, 'docs'))).toEqual(['plan (2).md', 'plan.md', 'site', 'site/index.html'])
    expect(['plan.md', 'plan (2).md'].map((f) => readFileSync(join(r.folder, 'docs', f), 'utf8'))).toEqual(['their plan', 'my plan'])
    expect(all(r.mine), 'copied, not moved').toEqual(["it's new.md", 'plan.md', 'site', 'site/index.html'])
    expect(calls).toEqual(['"files.copy"'])
  } finally {
    await r.done()
  }
})

test('a file dropped on a terminal: its own path is typed there, quoted, without Enter', async () => {
  const r = await ready()
  try {
    const got = join(r.folder, '..', 'got')
    const { terminal } = await r.local.call('terminal.open', { project: r.project, launch: { kind: 'command', argv: ['sh', '-c', `cat > '${got}'`] }, title: 'cat', cols: 80, rows: 24 })
    await r.page.goto(`${r.origin}/p/${r.project}/t/${terminal}`)
    const screen = r.page.getByRole('main').locator('.xterm').first()
    await expect.poll(() => existsSync(got)).toBe(true)
    await dropFiles(r.page, screen, [join(r.mine, "it's new.md")], async () => (await r.page.locator('.pane.drop').count()) === 1)
    await r.page.waitForTimeout(500)
    expect(readFileSync(got, 'utf8'), 'no Enter: the line is still the terminal’s').toBe('')
    // The drop gave the terminal the keys.
    await r.page.keyboard.press('Enter')
    await expect.poll(() => readFileSync(got, 'utf8')).toBe(`'${join(r.mine, String.raw`it'\''s new.md`)}' \n`)
  } finally {
    await r.done()
  }
})

test('Reveal and the system’s app reach the system with the file’s own path', async () => {
  const r = await ready()
  try {
    await choose(r.page, 'docs', process.platform === 'darwin' ? 'Reveal in Finder' : 'Show in file manager')
    await expect.poll(() => shellDid(r.app)).toEqual([`reveal ${join(r.folder, 'docs')}`])
    await row(r.page, 'data.bin').click()
    await r.page.getByRole('button', { name: 'Open in its system app' }).click()
    await expect.poll(() => shellDid(r.app)).toEqual([`reveal ${join(r.folder, 'docs')}`, `open ${join(r.folder, 'data.bin')}`])
  } finally {
    await r.done()
  }
})

/** Hears each download after the app's own rule did: one it let through is saved at `to`, with no dialog, and what the dialog
 * would have started with is kept; one it refused is only noted. */
const stubSave = (app: ElectronApplication, prefix: string, to: string) =>
  app.evaluate(({ BrowserWindow }, [start, path]) => {
    const g = globalThis as { downloads?: string[] }
    g.downloads = []
    const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().startsWith(start!))!
    w.webContents.session.on('will-download', (e, item) => {
      if (e.defaultPrevented) return void g.downloads!.push('refused')
      g.downloads!.push(`dialog ${item.getSaveDialogOptions().defaultPath?.split('/').at(-1)}`)
      item.setSavePath(path!)
    })
  }, [prefix, to])
const downloads = (app: ElectronApplication) => app.evaluate(() => (globalThis as { downloads?: string[] }).downloads)

test('a window on another computer’s daemon saves a file through the save dialog, and only after a press', async () => {
  const r = await ready(true)
  try {
    const to = join(r.mine, 'saved.txt')
    await stubSave(r.app, r.origin, to)
    // A real address of a download, followed by a script on its own.
    const { token } = await r.local.call('files.download', { project: r.project, path: 'notes.txt' })
    await asScript(r.page, (t) => {
      const a = document.createElement('a')
      a.href = `/d/${t}`
      a.download = ''
      a.click()
    }, token)
    await expect.poll(() => downloads(r.app)).toEqual(['refused'])
    await choose(r.page, 'notes.txt', 'Download')
    await expect.poll(() => downloads(r.app)).toEqual(['refused', 'dialog notes.txt'])
    await expect.poll(() => (existsSync(to) ? readFileSync(to, 'utf8') : '')).toBe('first\n')
  } finally {
    await r.done()
  }
})

test('what is typed in a file is on the disk after its window is closed at once', async () => {
  const r = await ready()
  try {
    await row(r.page, 'notes.txt').dblclick()
    await expect(text(r.page)).toContainText('first')
    await text(r.page).click()
    await r.page.keyboard.type('typed ')
    const before = readFileSync(join(r.folder, 'notes.txt'), 'utf8')
    await r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
    expect(before, 'not saved by its own pause yet').toBe('first\n')
    await expect.poll(() => readFileSync(join(r.folder, 'notes.txt'), 'utf8')).toContain('typed ')
    await expect.poll(() => r.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0)
  } finally {
    await r.done()
  }
})
