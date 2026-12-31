// Starts the built app (dist/) under Playwright on throwaway data: a new 0700 folder under /tmp with HOME, the
// config folder and the daemon's data inside it. On Linux the windows are drawn offscreen unless AGENTLOFT_E2E_SHOW
// is set (CI runs under xvfb either way). `daemon()` starts a real daemon on that data, tied to the test's stdin.

import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { Client } from '@agentloft/sdk/client.ts'
import { connect } from 'node:net'
import WebSocket from 'ws'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '../..')
export const BIN = {
  daemon: process.env.AGENTLOFT_DAEMON ?? join(repo, 'target/debug/agentloft-daemon'),
  aloft: process.env.AGENTLOFT_ALOFT ?? join(repo, 'target/debug/aloft'),
}

export interface Sandbox {
  dir: string
  home: string
  data: string
  env: Record<string, string>
  done(): void
  /** A process on this sandbox: what it writes after `done` (a daemon's last WAL page, its log) goes when it exits. */
  track(p: ChildProcess): void
}

/** How old a sandbox of this fixture must be before a later run removes it: no run lasts this long. */
const STALE_MS = 3 * 60 * 60 * 1000
let swept = false

/** Removes this fixture's sandboxes that a run stopped before its cleanup (a timeout, a kill) left behind: only those
 * with its own layout (`h` and the data folder beside it), and only when hours old, so no live run loses its folder. */
function sweepStale() {
  if (swept) return
  swept = true
  for (const name of readdirSync('/tmp')) {
    if (!name.startsWith('al-e2e-')) continue
    const dir = join('/tmp', name)
    try {
      if (Date.now() - statSync(dir).mtimeMs < STALE_MS || !existsSync(join(dir, 'h'))) continue
      removeTree(dir)
    } catch {
      // Another run's, or gone meanwhile.
    }
  }
}

export function sandbox(): Sandbox {
  sweepStale()
  const dir = mkdtempSync('/tmp/al-e2e-')
  const home = join(dir, 'h')
  // A space and a colon, as in macOS's "Application Support": the socket path must never pass through a URL.
  const data = join(dir, 'App Support:d')
  mkdirSync(home, { mode: 0o700 })
  mkdirSync(data, { mode: 0o700 })
  const keep = ['PATH', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'LANG']
  const env: Record<string, string> = Object.fromEntries(keep.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])))
  Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local/state'),
    AGENTLOFT_DATA_DIR: data,
    AGENTLOFT_DAEMON: BIN.daemon,
    AGENTLOFT_ALOFT: BIN.aloft,
    // `ssh` finds the person's ~/.ssh by their account, not by HOME: under test it reads this file only.
    AGENTLOFT_SSH_CONFIG: join(dir, 'ssh_config'),
    // No package to install elsewhere, and nobody to download one from.
    AGENTLOFT_PACKAGES: join(dir, 'packages'),
    AGENTLOFT_RELEASES: 'http://127.0.0.1:1',
  })
  writeFileSync(env.AGENTLOFT_SSH_CONFIG!, `UserKnownHostsFile ${join(dir, 'known_hosts')}\nGlobalKnownHostsFile none\nIdentityFile none\nIdentityAgent none\n`)
  let ended = false
  return {
    dir,
    home,
    data,
    env,
    done: () => {
      ended = true
      removeTree(dir)
    },
    track: (p) => void p.once('exit', () => ended && removeTree(dir)),
  }
}

export async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer()
    s.once('error', fail)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => ok(port))
    })
  })
}

/** The system's own folders, where no agent CLI is installed. */
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

/** Makes the sandbox a computer with no coding agent; answers the daemon's flags for it. An install runs the stand-in for the
 * makers' installers (`testkit/stand-in-installer`), which puts the stand-in agent, signed out, into the sandbox's home: never a
 * real installer, `claude` or `codex`. */
export function noAgents(sb: Sandbox): string[] {
  sb.env.PATH = SYSTEM_PATH
  for (const name of ['claude', 'codex'])
    if (spawnSync('/bin/sh', ['-c', `command -v ${name}`], { env: { PATH: SYSTEM_PATH } }).status === 0) throw new Error(`${name} is in the system's folders`)
  const standIn = join(BIN.daemon, '..', 'stand-in-agent')
  if (!existsSync(standIn)) throw new Error('build the stand-in agent first: cargo build -p stand-in-agent')
  const bundled = join(repo, 'bundled')
  const program = join(sb.dir, 'installer')
  writeFileSync(program, `#!/bin/sh\nexec '${join(repo, 'testkit/stand-in-installer/install.sh')}' "$1" '${standIn}' '${join(sb.dir, 'stand-in')}' '${bundled}/agentloft.'"$1"/test/fixtures\n`)
  chmodSync(program, 0o755)
  const there = join(sb.dir, 'there')
  writeFileSync(there, '')
  return ['--plugin-test', JSON.stringify({ loginPath: SYSTEM_PATH, bundledRoots: [bundled], installer: { program, url: `file://${there}`, pauseMs: 700 } })]
}

/** A daemon on the sandbox's data; it ends with the test (its stdin closes). `args` adds flags (`--plugin-test`). */
/** `port` 0: any free one, which the network settings may then change (a port on the command line wins over them). */
export async function daemon(sb: Sandbox, port: number, args: string[] = []): Promise<ChildProcess & { log(): string }> {
  const child = spawn(BIN.daemon, ['--port', String(port), '--exit-with-stdin', ...args], { env: sb.env, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout!.on('data', (b: Buffer) => (out += b.toString()))
  sb.track(child)
  let err = ''
  child.stderr!.on('data', (b: Buffer) => (err += b.toString()))
  Object.assign(child, { log: () => err })
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`the daemon exited ${child.exitCode}: ${err}`)
    const on = port || /^listening 127\.0\.0\.1:(\d+)$/m.exec(out)?.[1]
    const up = on !== undefined && (await fetch(`http://localhost:${on}/`).then(() => true, () => false))
    if (up) return child as ChildProcess & { log(): string }
    await new Promise((r) => setTimeout(r, 50))
  }
  child.kill()
  throw new Error('the daemon did not answer')
}

export async function launch(sb: Sandbox, args: string[] = []): Promise<ElectronApplication> {
  const show = process.env.AGENTLOFT_E2E_SHOW === '1' || process.platform === 'darwin'
  const app = await electron.launch({
    args: [join(import.meta.dirname, '..'), ...(show ? [] : ['--ozone-platform=headless']), ...args],
    env: sb.env,
    cwd: sb.dir,
  })
  sb.track(app.process())
  return app
}

/** Runs `fn(arg)` in the page as during a click (transient user activation), the way the app's own buttons call the
 * bridge: opening a window needs one. Playwright's own `evaluate` runs as a click too. */
export const asClick = <A>(page: Page, fn: (arg: A) => unknown, arg: A): Promise<unknown> => inPage(page, fn, arg, true)

/** Runs `fn(arg)` in the page as a script on its own does: no click or key behind it. */
export const asScript = <A>(page: Page, fn: (arg: A) => unknown, arg: A): Promise<unknown> => inPage(page, fn, arg, false)

async function inPage<A>(page: Page, fn: (arg: A) => unknown, arg: A, userGesture: boolean): Promise<unknown> {
  const cdp = await page.context().newCDPSession(page)
  try {
    const expression = `(${fn.toString()})(${JSON.stringify(arg)})`
    const r = await cdp.send('Runtime.evaluate', { expression, userGesture, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  } finally {
    await cdp.detach()
  }
}

/** A WebSocket on a Unix socket, dialled by its path as it is (a `ws+unix:` URL would read a space or a colon). */
export const overSocket = (socket: string): globalThis.WebSocket =>
  new WebSocket('ws://localhost/ws', { createConnection: () => connect(socket) }) as unknown as globalThis.WebSocket

/** A connection of the test's own on the daemon's socket, as the local shell (no token). */
export async function shell(sb: Sandbox): Promise<Client> {
  const socket = join(sb.data, 'run/aloft.sock')
  return Client.connect('ws://localhost/ws', '', 5000, () => overSocket(socket))
}

/** A connection signed in the way the app's pages are: with a window ticket the page asked the app for. */
export async function asPage(page: Page, port: number): Promise<Client> {
  const ticket = await page.evaluate(() => (window as unknown as { agentloft: { ticket(): Promise<string> } }).agentloft.ticket())
  return Client.connect(`ws://localhost:${port}/ws`, ticket, 5000, (u) => new WebSocket(u) as unknown as globalThis.WebSocket)
}

/** Answers every system dialog of the app the way `answer` says, and records what was asked. "yes" picks the
 * button that says yes; "no" what Esc would give (the cancel id); "throw" a dialog that fails. */
export async function answerDialogs(app: ElectronApplication, answer: 'yes' | 'no' | 'throw'): Promise<void> {
  await app.evaluate(({ dialog }, a) => {
    const g = globalThis as { asked?: unknown[] }
    g.asked = []
    dialog.showMessageBox = (async (...args: unknown[]) => {
      const o = args.at(-1) as { buttons: string[]; cancelId: number; defaultId: number }
      g.asked!.push(o)
      if (a === 'throw') throw new Error('the dialog crashed')
      const yes = o.buttons.findIndex((b) => ['Allow', 'Stop and quit', 'Start at login', 'Remove'].includes(b))
      return { response: a === 'yes' ? yes : o.cancelId, checkboxChecked: false }
    }) as typeof dialog.showMessageBox
  }, answer)
}

export async function asked(app: ElectronApplication): Promise<{ buttons: string[]; cancelId: number; defaultId: number; message: string; detail: string }[]> {
  return app.evaluate(() => (globalThis as { asked?: never[] }).asked ?? [])
}

/** Keeps the system's browser shut: records what the app would have handed to it. */
export async function stubExternal(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ shell }) => {
    const g = globalThis as { opened?: string[] }
    g.opened = []
    shell.openExternal = async (url: string) => void g.opened!.push(url)
  })
}

export async function opened(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as { opened?: string[] }).opened ?? [])
}

/** Keeps the system's apps and Finder shut: records what the app would have opened or shown there. */
export async function recordShell(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ shell }) => {
    const g = globalThis as { did?: string[] }
    g.did = []
    shell.openPath = async (path) => (g.did!.push(`open ${path}`), '')
    shell.showItemInFolder = (path) => void g.did!.push(`reveal ${path}`)
  })
}

export async function shellDid(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as { did?: string[] }).did ?? [])
}

/** A sandbox, a daemon on it, and the app showing its first project window. */
export async function running(): Promise<{
  sb: Sandbox
  port: number
  d: ChildProcess & { log(): string }
  app: ElectronApplication
  page: Page
  done(): Promise<void>
}> {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  const app = await launch(sb)
  let page: Page
  try {
    await stubExternal(app)
    page = await windowAt(app, `http://localhost:${port}/`)
  } catch (e) {
    await app.close().catch(() => {})
    d.stdin?.end()
    await exited(d)
    sb.done()
    throw e
  }
  return {
    sb,
    port,
    d,
    app,
    page,
    done: async () => {
      await app.close().catch(() => {})
      d.stdin?.end()
      await exited(d)
      sb.done()
    },
  }
}

export function exited(p: ChildProcess): Promise<number | null> {
  // A process ended by a signal has no exit code but has ended all the same.
  return p.exitCode !== null || p.signalCode !== null
    ? Promise.resolve(p.exitCode)
    : new Promise((r) => p.once('exit', (code) => r(code)))
}

/** The app's window whose URL starts with `prefix`. */
export async function windowAt(app: ElectronApplication, prefix: string): Promise<Page> {
  for (;;) {
    const found = app.windows().find((w) => w.url().startsWith(prefix))
    if (found) {
      // Its document, not only its address: a test that touches the page needs the body there.
      await found.waitForLoadState('domcontentloaded')
      return found
    }
    // A new window, or one of the open ones moving to another address; one that closes meanwhile (the first-run
    // window, once agentloft answers) only means looking again.
    await Promise.race([
      app.waitForEvent('window', { timeout: 0 }),
      ...app.windows().map((w) => w.waitForEvent('framenavigated', { timeout: 0 }).catch(() => {})),
    ])
  }
}

/** Removes a throwaway folder. The daemon installs the plugin host's runtime read-only, so the folders get their write
 * bit back first, or the removal stops at them. */
function removeTree(dir: string) {
  const writable = (d: string) => {
    chmodSync(d, 0o700)
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) writable(join(d, e.name))
  }
  try {
    writable(dir)
  } catch {
    // Gone already, or not ours to change: the removal says which.
  }
  // What the app just ended may still write its last file. `maxRetries` does not wait for it: Node 26's `rmSync` gave up after 45 ms.
  for (let left = 20; ; left--) {
    try {
      return rmSync(dir, { recursive: true, force: true })
    } catch (e) {
      if (left === 0 || (e as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
  }
}
