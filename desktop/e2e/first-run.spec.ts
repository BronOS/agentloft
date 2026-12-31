import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { PROTOCOL_VERSION } from '@agentloft/sdk/protocol.gen.ts'
import { WebSocketServer } from 'ws'
import { daemon, exited, freePort, launch, sandbox, shell, windowAt, type Sandbox } from './fixture.ts'

test('nothing happens without a click', async () => {
  const sb = sandbox()
  const app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    await expect(page.getByRole('heading', { name: 'Welcome to agentloft' })).toBeVisible()
    // The page is shown only after the launch has decided: nothing answered, nothing of ours installed, no choice
    // remembered. By then nothing may have been installed or started.
    expect(daemonFilesIn(sb), 'no daemon ran on this data').toEqual([])
    expect(existsSync(join(sb.home, '.config/systemd/user/agentloft.service'))).toBe(false)
    expect(existsSync(join(sb.home, 'Library/LaunchAgents/dev.agentloft.daemon.plist'))).toBe(false)
    expect(app.windows()).toHaveLength(1)
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('heading', { name: 'How should agentloft start?' })).toBeVisible()
    // The sandbox is a throwaway data folder, so only "when I open the app" is offered (see below).
    await expect(page.getByRole('radio', { name: /Only when I open the app/ })).toBeChecked()
    expect(daemonFilesIn(sb), 'choosing is not starting').toEqual([])
  } finally {
    await app.close()
    sb.done()
  }
})

test('two pages, two bridges: the app’s own page gets its few verbs only', async () => {
  const sb = sandbox()
  const app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    const seen = await page.evaluate(() => ({
      firstRun: Object.keys((window as { agentloftFirstRun?: object }).agentloftFirstRun ?? {}).toSorted(),
      project: typeof (window as { agentloft?: unknown }).agentloft,
      node: typeof (window as { require?: unknown }).require,
      process: typeof (window as { process?: unknown }).process,
    }))
    expect(seen).toEqual({ firstRun: ['answer', 'cancelConnect', 'chooseKey', 'close', 'connect', 'connectSsh', 'daemons', 'forgetDaemon', 'keys', 'onDaemons', 'onInstalling', 'onProgress', 'onQuestion', 'openDaemon', 'platform', 'reconnect', 'reconnecting', 'start', 'throwaway', 'update', 'updateDaemon', 'updating'], project: 'undefined', node: 'undefined', process: 'undefined' })
    // A bad argument is refused by main before anything runs.
    const bad = await page.evaluate(() =>
      (window as unknown as { agentloftFirstRun: { start(h: unknown): Promise<void> } }).agentloftFirstRun.start('service').then(
        () => 'answered',
        () => 'refused',
      ),
    )
    expect(bad).toBe('refused')
    expect(daemonFilesIn(sb)).toEqual([])
  } finally {
    await app.close()
    sb.done()
  }
})

/** What a daemon would have written to the data folder: everything but the app's own profile (`desktop/`, kept beside
 * a throwaway folder's data). */
const daemonFilesIn = (sb: Sandbox) => readdirSync(sb.data).filter((n) => n !== 'desktop')

/** Stops the daemon the app started on this sandbox's data, and waits until it no longer answers. */
async function stopDaemon(sb: Sandbox): Promise<void> {
  const s = await shell(sb).catch(() => null)
  if (!s) return
  await s.call('daemon.stop', {}).catch(() => {})
  s.close()
  await expect.poll(() => shell(sb).then((c) => (c.close(), true), () => false), { timeout: 15_000 }).toBe(false)
}

/** What the daemon the app started holds open (Linux, from /proc): the process whose program is the daemon and whose
 * environment names this sandbox's data folder. Null elsewhere, or while there is none. */
function daemonFiles(sb: Sandbox): string[] | null {
  if (process.platform !== 'linux') return null
  for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    try {
      if (!readlinkSync(`/proc/${pid}/exe`).endsWith('/agentloft-daemon')) continue
      if (!readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`AGENTLOFT_DATA_DIR=${sb.data}`)) continue
      return readdirSync(`/proc/${pid}/fd`).map((fd) => {
        try {
          return readlinkSync(`/proc/${pid}/fd/${fd}`)
        } catch {
          return ''
        }
      })
    } catch {
      continue
    }
  }
  return null
}

type FirstRun = { agentloftFirstRun: { start(h: unknown): Promise<void>; onProgress(cb: (p: unknown) => void): void } }

test('a throwaway data folder starts agentloft for this session, with no login item', async () => {
  const sb = sandbox()
  const app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('radio', { name: /Start when I log in/ })).toBeDisabled()
    await expect(page.getByRole('radio', { name: /Only when I open the app/ })).toBeChecked()
    const login = page.evaluate(
      () => new Promise((ok) => (window as unknown as FirstRun).agentloftFirstRun.onProgress((p) => (p as { step?: string }).step === 'login' && ok(p))),
    )
    await page.getByRole('button', { name: 'Start agentloft' }).click()
    expect(await login).toMatchObject({ step: 'login', state: 'skipped' })
    // The project window, on a port of the daemon's own choosing: a throwaway run never takes the real one's.
    const win = await windowAt(app, 'http://localhost:')
    expect(new URL(win.url()).port).not.toBe('7433')
    expect(existsSync(join(sb.home, '.config/systemd/user/agentloft.service'))).toBe(false)
    expect(existsSync(join(sb.home, 'Library/LaunchAgents/dev.agentloft.daemon.plist'))).toBe(false)
    expect(existsSync(join(sb.data, 'desktop/start.json')), 'a throwaway run is not remembered').toBe(false)
  } finally {
    // The daemon first: the app ends with it (Linux) or stays in the Dock (macOS), and closes either way.
    await stopDaemon(sb)
    await app.close().catch(() => {})
    sb.done()
  }
})

test('main adds no login item for a throwaway data folder, whatever the page asks', async () => {
  const sb = sandbox()
  const app = await launch(sb, ['--port', String(await freePort())])
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    // Not awaited: the page closes once agentloft answers.
    await page.evaluate(() => void (window as unknown as FirstRun).agentloftFirstRun.start('login'))
    await windowAt(app, 'http://localhost:')
    // A daemon started from the app holds none of the app's files, locks or pipes.
    const files = daemonFiles(sb)
    if (files) expect(files.filter((f) => f.startsWith(join(sb.data, 'desktop'))), 'the app’s own files').toEqual([])
    expect(existsSync(join(sb.home, '.config/systemd/user/agentloft.service'))).toBe(false)
    expect(existsSync(join(sb.home, 'Library/LaunchAgents/dev.agentloft.daemon.plist'))).toBe(false)
  } finally {
    // The daemon first: the app ends with it (Linux) or stays in the Dock (macOS), and closes either way.
    await stopDaemon(sb)
    await app.close().catch(() => {})
    sb.done()
  }
})

test('the first-run window shows each step whole, from its heading to its button', async () => {
  const sb = sandbox()
  const app = await launch(sb)
  try {
    const page = await windowAt(app, 'agentloft-app://first-run/')
    const whole = async (heading: string, button: string) => {
      const h = (await page.getByRole('heading', { name: heading }).boundingBox())!
      const b = (await page.getByRole('button', { name: button }).boundingBox())!
      const view = await page.evaluate(() => ({ h: innerHeight, top: scrollY }))
      expect({ top: view.top, heading: h.y >= 0, button: b.y + b.height <= view.h }, heading).toEqual({ top: 0, heading: true, button: true })
    }
    await whole('Welcome to agentloft', 'Continue')
    expect(await page.evaluate(() => document.activeElement?.textContent), 'Enter continues').toBe('Continue')
    await page.getByRole('button', { name: 'Continue' }).click()
    await whole('How should agentloft start?', 'Start agentloft')
  } finally {
    await app.close()
    sb.done()
  }
})

// The daemon answers its welcome and goes before its state, right after a first start: the first-run window must not
// close before a project window opens, or the app (on Linux) ends with its last window.
test('first run keeps its window until a project window opens', async () => {
  const sb = sandbox()
  const port = await freePort()
  const app = await launch(sb, ['--port', String(port)])
  const proc = app.process()
  const socket = join(sb.data, 'run/aloft.sock')
  // The port is held, so the daemon first run starts finds this data folder's socket answering and leaves it be.
  const holder = createServer()
  const server = createServer()
  const wss = new WebSocketServer({ server })
  let real: Awaited<ReturnType<typeof daemon>> | null = null
  try {
    await new Promise<void>((ok) => holder.listen(port, '127.0.0.1', ok))
    const page = await windowAt(app, 'agentloft-app://first-run/')
    // In the daemon's place: the welcome, then the connection drops at the first request.
    mkdirSync(join(sb.data, 'run'), { mode: 0o700 })
    let dropped = 0
    wss.on('connection', (ws) => {
      let n = 0
      ws.on('message', () => {
        if (n++ === 0) ws.send(JSON.stringify({ type: 'welcome', protocol: PROTOCOL_VERSION, principal: { kind: 'localShell' }, connection: 1, client: '', port }))
        else {
          dropped++
          ws.terminate()
        }
      })
    })
    await new Promise<void>((ok) => server.listen(socket, ok))
    await page.getByRole('button', { name: 'Continue' }).click()
    await page.getByRole('button', { name: 'Start agentloft' }).click()
    // Two drops: first run's own, then main looking again. Before, the first run closed its window between them, and
    // the app ended.
    await expect.poll(() => dropped, { timeout: 15_000 }).toBeGreaterThan(1)
    expect(proc.exitCode, 'the app is still there').toBeNull()
    wss.close()
    await new Promise<void>((ok) => server.close(() => ok()))
    await new Promise<void>((ok) => holder.close(() => ok()))
    rmSync(socket, { force: true })
    // agentloft is back: the project window opens, and only then does first run go.
    real = await daemon(sb, port)
    const urls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()))
    await expect.poll(urls, { timeout: 15_000 }).toEqual([`http://localhost:${port}/`])
  } finally {
    wss.close()
    server.close()
    holder.close()
    await app.close().catch(() => {})
    if (real) {
      real.stdin?.end()
      await exited(real)
    }
    sb.done()
  }
})
