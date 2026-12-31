// The app and another computer's daemon: a second daemon on data of its own, reached by a public URL under another name of this
// machine (elsewhere, to that daemon: only `localhost` is here).

import { expect, test, type Page } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { answerDialogs, asked, asScript, daemon, exited, freePort, launch, noAgents, running, sandbox, shell, stubExternal, windowAt, type Sandbox } from './fixture.ts'

test.use({ actionTimeout: 8000 })

/** With `SHOTS=<folder>`: the screens as the app draws them, to look at beside the mock-up. */
const shot = async (page: Page, name: string) => void (process.env.SHOTS && (await page.screenshot({ path: join(process.env.SHOTS, `far-${name}.png`) })))

interface Far {
  sb: Sandbox
  port: number
  origin: string
  link(): Promise<string>
  stop(): Promise<void>
  start(): Promise<void>
  done(): Promise<void>
}

/** `bare`: with no coding agent on it. */
async function farDaemon(bare = false): Promise<Far> {
  const sb = sandbox()
  const port = await freePort()
  const args = bare ? noAgents(sb) : []
  let d = await daemon(sb, port, args)
  const origin = `http://far.localhost:${port}`
  const c = await shell(sb)
  await c.call('network.set', { settings: { listen: '127.0.0.1', port, allow: '', publicUrl: origin } })
  mkdirSync(join(sb.home, 'shop-api'))
  await c.call('project.add', { folder: join(sb.home, 'shop-api') })
  c.close()
  const stop = async () => {
    d.stdin?.end()
    await exited(d)
  }
  return {
    sb,
    port,
    origin,
    async link() {
      const s = await shell(sb)
      const { link } = await s.call('access.pairLink', { client: true })
      s.close()
      return link
    },
    stop,
    start: async () => void (d = await daemon(sb, port, args)),
    done: async () => {
      await stop()
      sb.done()
    },
  }
}

async function connect(app: Awaited<ReturnType<typeof launch>>, page: Page, far: Far): Promise<Page> {
  await page.getByRole('radio', { name: /^With a link/ }).check({ force: true })
  await page.getByRole('textbox', { name: 'Link' }).fill(await far.link())
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  const win = await windowAt(app, far.origin)
  await expect(win.getByRole('button', { name: /^Project: shop-api/ })).toBeVisible()
  return win
}

test('a link whose address sends the app elsewhere says where', async () => {
  const sb = sandbox()
  const far = await farDaemon()
  const app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    const said = await page.evaluate((l) => (window as unknown as { agentloftFirstRun: { connect(l: string): Promise<string | null> } }).agentloftFirstRun.connect(l), `http://127.0.0.1:${far.port}/open#x`)
    expect(said).toContain(`sends this address on to http://localhost:${far.port}`)
  } finally {
    await app.close()
    await far.done()
    sb.done()
  }
})

const daemonsFile = (sb: Sandbox) => join(sb.data, 'desktop/daemons.json')

test('with no daemon here: connect with a link, nothing installed, and the window comes back at the next start', async () => {
  const sb = sandbox()
  const far = await farDaemon()
  let app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    await shot(page, 'first')
    await page.getByText('Connect to another computer', { exact: true }).first().click()
    await page.getByRole('button', { name: 'Continue' }).click()
    const box = page.getByRole('textbox', { name: 'Link' })
    await shot(page, 'connect-ssh')
    await page.getByText('With a link', { exact: true }).click()
    await shot(page, 'connect')
    await box.fill(far.origin)
    await box.press('Enter')
    await expect(page.getByText('This is only the address.')).toBeVisible()
    await shot(page, 'wrong')
    await expect(box).toBeFocused()
    await box.fill(`${far.origin}/open#not-a-real-secret`)
    await box.press('Enter')
    await expect(page.getByText(/This link (has expired|does not work)/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeEnabled()

    const win = await connect(app, page, far)
    await expect.poll(() => app.windows().some((w) => w.url().startsWith('agentloft-app:'))).toBe(false)
    expect(existsSync(join(sb.data, 'run/aloft.sock')), 'no daemon was started here').toBe(false)

    // Its page opens nothing by itself, once the person's last click is a few seconds old.
    const byScript = () =>
      asScript(win, () => (window as unknown as { agentloft: { openDaemon(id: string): Promise<void> } }).agentloft.openDaemon('https://none.example').catch((e: Error) => e.message), undefined)
    await expect.poll(byScript, { timeout: 15_000, intervals: [1000] }).toMatch(/takes a click or a key/)
    // The smaller bridge.
    const verbs = await win.evaluate(() => Object.keys((window as unknown as { agentloft: object }).agentloft))
    for (const v of ['ticket', 'confirmWiden', 'seeUpdate', 'confirmUpdates', 'approveUpdate', 'chooseFolder', 'loginItem', 'setLoginItem']) expect(verbs).not.toContain(v)

    // The computer's name before the project's, and in the menu.
    const computer = JSON.parse(readFileSync(daemonsFile(sb), 'utf8'))[0].name as string
    await expect(win.getByRole('button', { name: `Project: shop-api on ${computer}` })).toBeVisible()
    await win.getByRole('button', { name: /^Project: shop-api/ }).click()
    await expect(win.getByText(`Projects on ${computer}`)).toBeVisible()
    await expect(win.getByText('Other computers'), 'there is no other').toHaveCount(0)
    await win.keyboard.press('Escape')

    // Its Network page offers a daemon here; its secret is in no file of the app's list.
    await win.goto(`${far.origin}/settings/network`)
    await expect(win.getByText('No daemon on this computer')).toBeVisible()
    await shot(win, 'network')
    await win.getByRole('link', { name: 'Daemons' }).click()
    await expect(win.getByText('No daemon installed')).toBeVisible()
    const kept = Object.keys(JSON.parse(readFileSync(daemonsFile(sb), 'utf8'))[0])
    expect(kept.filter((k) => !['last', 'name', 'origin'].includes(k))).toEqual([])
    await win.getByRole('button', { name: 'Install…' }).click()
    const own = await windowAt(app, 'agentloft-app://first-run/index.html#install')
    await expect(own.getByRole('heading', { name: /^Install the daemon on this/ })).toBeVisible()
    await shot(own, 'install')
    await own.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => app.windows().some((w) => w.url().startsWith('agentloft-app:'))).toBe(false)

    await app.close()
    app = await launch(sb)
    const again = await windowAt(app, far.origin)
    await expect(again.getByRole('button', { name: /^Project: shop-api on / })).toBeVisible()

    // Access removed there, then a new link: only the new page's word counts, not the old sign-in's.
    const s = await shell(far.sb)
    const theirs = (await s.sync()).access!.devices.filter((x) => x.announced)
    for (const x of theirs) await s.call('access.removeDevice', { device: x.id })
    s.close()
    await expect(again.getByRole('heading', { name: 'Not allowed' })).toBeVisible()
    await again.getByRole('button', { name: 'Connect with a link…' }).click()
    await connect(app, await windowAt(app, 'agentloft-app://first-run/'), far)
  } finally {
    await app.close().catch(() => {})
    await far.done()
    sb.done()
  }
})

test('a daemon here and one elsewhere: each window on its own, the menu goes between them, Remove gives up the access', async () => {
  const r = await running()
  const far = await farDaemon()
  try {
    const c = await shell(r.sb)
    mkdirSync(join(r.sb.home, 'harbor'))
    await c.call('project.add', { folder: join(r.sb.home, 'harbor') })
    c.close()
    const project = r.page.getByRole('button', { name: /^Project: / })
    await expect(project).toHaveAccessibleName('Project: harbor')
    await project.click()
    await expect(r.page.getByText('Other computers'), 'one daemon: the menu as it was').toHaveCount(0)
    await r.page.getByRole('menuitem', { name: 'Settings' }).click()
    await r.page.getByRole('link', { name: 'Daemons' }).click()
    await r.page.getByRole('button', { name: 'Connect to another daemon…' }).click()
    const win = await connect(r.app, await windowAt(r.app, 'agentloft-app://first-run/'), far)

    const s = await shell(far.sb)
    const devices = async () => (await s.sync()).access!.devices.length
    const before = await devices()
    const names = async (w: Page) => w.evaluate(async () => (await (window as unknown as { agentloft: { windows(): Promise<{ project: string | null }[]> } }).agentloft.windows()).length)
    expect(await names(win), 'each daemon sees its own windows').toBe(1)
    expect(await names(r.page)).toBe(1)

    await win.getByRole('button', { name: /^Project: shop-api/ }).click()
    await expect(win.getByRole('menuitem', { name: /^This (computer|Mac)/ })).toBeVisible()
    await shot(win, 'menu')
    await win.keyboard.press('Escape')

    await shot(r.page, 'daemons')
    // Its last window closed: a hidden page goes on saying how it is, and Open brings a window back.
    await win.close()
    const row = r.page.locator('.dev-row').filter({ hasText: far.origin })
    await expect(row).toContainText('connected · 1 project')
    await far.stop()
    await expect(row).toContainText('not answering', { timeout: 15_000 })
    await far.start()
    await expect(row).toContainText('connected · 1 project', { timeout: 20_000 })
    await row.getByRole('button', { name: /^Open/ }).click()
    await expect
      .poll(() => r.app.evaluate(({ BrowserWindow }, o) => BrowserWindow.getAllWindows().filter((w) => w.isVisible() && w.webContents.getURL().startsWith(o)).length, far.origin), { timeout: 15_000 })
      .toBe(1)

    await answerDialogs(r.app, 'yes')
    await row.getByRole('button', { name: /^Remove/ }).click()
    await expect(row).toHaveCount(0)
    expect((await asked(r.app)).at(-1)!.message).toMatch(/^Remove .* from this app\?$/)
    const s2 = await shell(far.sb)
    expect((await s2.sync()).access!.devices.length, 'its access there is gone').toBe(before - 1)
    s2.close()
    s.close()
    expect(JSON.parse(readFileSync(daemonsFile(r.sb), 'utf8'))).toEqual([])
    expect(r.app.windows().filter((w) => w.url().startsWith(far.origin))).toHaveLength(0)
  } finally {
    await r.done()
    await far.done()
  }
})

test('an agent is installed on the other computer from its window; no dialog of this one, which has no say there', async () => {
  const sb = sandbox()
  const far = await farDaemon(true)
  const app = await launch(sb)
  try {
    await answerDialogs(app, 'no')
    const page = await windowAt(app, 'agentloft-app://first-run/')
    await page.getByText('Connect to another computer', { exact: true }).first().click()
    await page.getByRole('button', { name: 'Continue' }).click()
    const win = await connect(app, page, far)
    await win.getByRole('checkbox', { name: 'Claude Code' }).check()
    await expect(win.getByText('Install also approves agentloft’s plugin for Claude Code')).toBeVisible()
    await win.getByRole('button', { name: 'Install Claude Code' }).click()
    // Signed in from here: the link it shows opens in this computer's browser, and the steps say so.
    await expect(win.getByText('Sign in to Claude Code, on its own screen below')).toBeVisible({ timeout: 20_000 })
    await expect(win.getByText('in the browser of your own computer')).toBeVisible()
    await shot(win, 'install-agent')
    expect(existsSync(join(far.sb.home, '.local/bin/claude')), 'there').toBe(true)
    expect(existsSync(join(sb.home, '.local/bin/claude')), 'not here').toBe(false)
    expect(await asked(app)).toEqual([])
  } finally {
    await app.close().catch(() => {})
    await far.done()
    sb.done()
  }
})

test('another computer’s page does nothing to this app without a click', async () => {
  const sb = sandbox()
  const far = await farDaemon()
  const app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    await page.getByText('Connect to another computer', { exact: true }).first().click()
    await page.getByRole('button', { name: 'Continue' }).click()
    const win = await connect(app, page, far)
    type Any = { agentloft: { quit(): Promise<void>; setClientSettings(c: object): Promise<void> } }
    // Once the last click is a few seconds old. The font size is the one it has already, for a try that is still let through.
    await expect
      .poll(() => asScript(win, () => (window as unknown as Any).agentloft.setClientSettings({ termSize: 13 }).then(() => 'done', (e: Error) => e.message), undefined), { timeout: 15_000, intervals: [1000] })
      .toMatch(/takes a click or a key/)
    expect(await asScript(win, () => (window as unknown as Any).agentloft.quit().then(() => 'done', (e: Error) => e.message), undefined)).toMatch(/takes a click or a key/)

    // It opens no dialog, and does not keep its window open.
    expect(await win.evaluate(() => { onbeforeunload = (e) => e.preventDefault(); return confirm('?') })).toBe(false)
    await win.getByRole('button', { name: /^Project: / }).click()
    const gone = win.waitForEvent('close')
    await app.evaluate(({ BrowserWindow }, o) => BrowserWindow.getAllWindows().find((w) => w.isVisible() && w.webContents.getURL().startsWith(o))!.close(), far.origin)
    await gone
  } finally {
    await app.close().catch(() => {})
    await far.done()
    sb.done()
  }
})

test('a daemon that does not answer says so in its window, which comes back by itself', async () => {
  const sb = sandbox()
  const far = await farDaemon()
  let app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    await page.getByText('Connect to another computer', { exact: true }).first().click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await connect(app, page, far)
    await app.close()
    await far.stop()
    app = await launch(sb)
    await stubExternal(app)
    const away = await windowAt(app, 'agentloft-app://first-run/away.html')
    await expect(away.getByRole('heading', { name: /is not answering$/ })).toBeVisible()
    await shot(away, 'away')
    await away.getByRole('button', { name: 'Daemons…' }).click()
    const own = await windowAt(app, 'agentloft-app://first-run/index.html#daemons')
    await expect(own.getByText(`${far.origin} · not answering`)).toBeVisible()
    await shot(own, 'list')
    await far.start()
    await expect(away.getByRole('button', { name: /^Project: shop-api/ })).toBeVisible({ timeout: 20_000 })
  } finally {
    await app.close().catch(() => {})
    await far.done()
    sb.done()
  }
})
