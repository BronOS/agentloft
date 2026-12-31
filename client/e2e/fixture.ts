// A real daemon for end-to-end tests, on throwaway data: its own data folder and HOME under /tmp, /bin/sh as the
// shell, and stdin held open so it exits with the test runner. It serves the client build embedded in the binary
// (never --client-dir). The owner signs in the way a person does: `aloft open --print` prints a one-time link, which
// only this daemon's socket in the temp data folder can answer.

import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { Client } from '@agentloft/sdk/client.ts'
import type { AccessInviteParams, InviteExpiry, ProjectId, ScopeKind, TerminalId } from '@agentloft/sdk/protocol.gen.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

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
  rmSync(dir, { recursive: true, force: true })
}
/** How old a data folder of this fixture must be before a later run removes it: no run lasts this long. */
const STALE_MS = 3 * 60 * 60 * 1000
let swept = false

/** Removes the folders a run stopped before its cleanup (a timeout, a kill) left behind: only this fixture's (`home`
 * beside a data folder `d` with a store in it; the desktop fixture's have `h`), and only hours old, so no live run loses
 * its folder. */
function sweepStale() {
  if (swept) return
  swept = true
  for (const name of readdirSync('/tmp')) {
    if (!name.startsWith('al-e2e-')) continue
    const dir = join('/tmp', name)
    try {
      if (Date.now() - statSync(dir).mtimeMs < STALE_MS) continue
      if (!existsSync(join(dir, 'home')) || !existsSync(join(dir, 'd', 'agentloft.db'))) continue
      removeTree(dir)
    } catch {
      // Another run's, or gone meanwhile.
    }
  }
}

const BIN = process.env.AGENTLOFT_BIN_DIR ?? join(ROOT, 'target', 'debug')
/** Every wait here is bounded. */
const START_MS = 15_000
const STOP_MS = 5_000

/** The system's own folders, where no agent CLI is installed: a test daemon's PATH ends with them, after its shims. */
export const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
/** The stand-in agent (`testkit/stand-in-agent`), built beside the daemon. */
export const STAND_IN = join(BIN, 'stand-in-agent')

/** Writes `<root>/shims/claude` and `<root>/shims/codex`: wrapper scripts (never links: a lookup by real path would
 * name them `stand-in-agent`) that run the stand-in as that CLI, keeping its sessions and logs in `<root>/stand-in`,
 * with the adapter's recorded texts when they are there. Answers the folder. */
export function writeShims(root: string): string {
  const shims = join(root, 'shims')
  mkdirSync(shims, { recursive: true })
  for (const name of ['claude', 'codex']) {
    const recorded = join(ROOT, 'bundled', `agentloft.${name}`, 'test', 'fixtures')
    const fixtures = existsSync(recorded) ? ` --fixtures '${recorded}'` : ''
    const file = join(shims, name)
    writeFileSync(file, `#!/bin/sh\nexec '${STAND_IN}' --as ${name} --state '${join(root, 'stand-in')}'${fixtures} "$@"\n`)
    chmodSync(file, 0o755)
  }
  // `aloft`, as a person who installed agentloft has it on their PATH: an agent runs plugin commands with it.
  const aloft = join(shims, 'aloft')
  writeFileSync(aloft, `#!/bin/sh\nexec '${join(BIN, 'aloft')}' "$@"\n`)
  chmodSync(aloft, 0o755)
  return shims
}

/** A computer with no agent on it: the shims without `claude` and `codex`, and the stand-in for the makers' installers
 * (`testkit/stand-in-installer`), which puts the stand-in agent into HOME's `~/.local/bin`. Answers what the daemon is
 * told of it; the address it asks in place of the maker's is the file `there`. */
function withoutAgents(root: string, shims: string): NonNullable<PluginKnobs['installer']> {
  for (const name of ['claude', 'codex']) {
    rmSync(join(shims, name))
    const found = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { env: { PATH: `${shims}:${SYSTEM_PATH}` } })
    if (found.status === 0) throw new Error(`${name} is on the test PATH of a computer that should have no agent`)
  }
  const program = join(root, 'installer')
  writeFileSync(program, `#!/bin/sh\nexec '${join(ROOT, 'testkit', 'stand-in-installer', 'install.sh')}' "$1" '${STAND_IN}' '${join(root, 'stand-in')}' '${join(ROOT, 'bundled')}/agentloft.'"$1"/test/fixtures\n`)
  chmodSync(program, 0o755)
  const there = join(root, 'there')
  writeFileSync(there, '')
  return { program, url: `file://${there}`, pauseMs: 700 }
}

/** Fails unless `claude` and `codex` on `path` are the shims in `shims`: a test daemon never reaches the real CLIs. */
export function guardShims(path: string, shims: string) {
  for (const name of ['claude', 'codex']) {
    const found = execFileSync('/bin/sh', ['-c', `command -v ${name}`], { env: { PATH: path }, encoding: 'utf8' }).trim()
    if (realpathSync(found) !== realpathSync(join(shims, name))) {
      throw new Error(`${name} resolves to ${found} on the test PATH, not to the stand-in's shim`)
    }
  }
}

export type InviteOpts = {
  project: ProjectId
  name?: string
  scope?: ScopeKind
  tabs?: TerminalId[]
  expires?: InviteExpiry
}

export type Seeded = { project: ProjectId; other: ProjectId; tabs: TerminalId[] }

export type Daemon = {
  /** The canonical origin, `http://localhost:<port>`; the same across restarts, so stored credentials still apply. */
  url: string
  /** The data folder; HOME is `home` beside it, never inside: the daemon grants nothing beneath its data folder. */
  dataDir: string
  /** All it wrote to stderr so far, when the test asked to keep it. */
  stderr(): string
  /** HOME for the daemon's shells: a place for test projects. */
  home: string
  /** The daemon's temp folder. */
  temp: string
  /** A fresh one-time owner sign-in link, from `aloft open --print`. */
  ownerLink(): Promise<string>
  /** The owner's connection over the sdk, signed in once per daemon run with a fresh link. Closed by stop(). */
  owner(): Promise<Client>
  /** Adds two projects under HOME and opens `tabs` shell tabs, titled t1, t2, …, in the first. */
  seed(tabs: number): Promise<Seeded>
  /** A one-time guest link, made by the owner. */
  invite(opts: InviteOpts): Promise<string>
  /** The token file's credential: the trusted device (this machine), which a plugin's linked install needs. The daemon
   * writes a fresh one at each start, so read it again after `restart()`. */
  localToken(): string
  /** A connection as the trusted device, signed in with `localToken()`. Closed by stop() and restart(). */
  trusted(): Promise<Client>
  /** Stops the daemon and starts it again on the same data and port. */
  restart(): Promise<void>
  /** Kills the daemon (SIGKILL: nothing of its own shutdown runs) and starts it again on the same data and port. */
  crash(): Promise<void>
  /** The PATH the daemon runs with: the stand-in's shims, then the system's folders. */
  path: string
  /** Where the shims keep the stand-in's sessions and logs (`<state>/<session>/…`). */
  standInState: string
  /** Stops the daemon and removes its data. */
  stop(): Promise<void>
}

/** Runs one of the workspace's binaries with the daemon's environment; rejects on a non-zero exit or a timeout. */
function run(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(join(BIN, bin), args, { env, timeout: START_MS }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${bin} ${args.join(' ')}: ${err.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

function launch(env: NodeJS.ProcessEnv, port: number, extra: string[], stderr: number | 'inherit'): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(join(BIN, 'agentloft-daemon'), ['--exit-with-stdin', '--port', String(port), ...extra], {
    env,
    stdio: ['pipe', 'pipe', stderr],
  })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`the daemon did not listen within ${START_MS} ms`))
    }, START_MS)
    child.once('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`the daemon exited (${code}) before listening`))
    })
    const lines = createInterface({ input: child.stdout! })
    lines.on('line', (line) => {
      const m = /^listening 127\.0\.0\.1:(\d+)$/.exec(line)
      if (!m) return
      clearTimeout(timer)
      child.removeAllListeners('exit')
      resolve({ child, port: Number(m[1]) })
    })
  })
}

/** Resolves once the daemon has exited: past `STOP_MS` it is killed, and then waited for too (bounded), so nothing it
 * writes on its way out (its last log line, its database pages) lands after its folder is removed. */
function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      setTimeout(resolve, STOP_MS)
    }, STOP_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    // Closing stdin is the daemon's signal to exit (--exit-with-stdin).
    child.stdin?.end()
  })
}

/** The secret from a link's fragment. */
export function secretOf(link: string): string {
  return new URL(link).hash.slice(1)
}

/** The debug build's test knobs for plugins (`--plugin-test`, refused by a release build): short waits, and where the
 * index and Deno are. Every field is optional. */
export type PluginKnobs = {
  idleMs?: number
  backoffMs?: [number, number, number]
  stopGraceMs?: number
  timerMinSeconds?: number
  netAllow?: string[]
  /** Names (`name:80` or `name:443`) this daemon connects to an address of `netAllow` instead, never looked up. */
  netNames?: Record<string, string>
  indexUrl?: string
  denoPath?: string
  heapMb?: number
  silenceMs?: number
  pingMs?: number
  readyMs?: number
  /** An agent silent this long after its start shows `unknown`. */
  noStatusMs?: number
  /** A hook's deadline. */
  hookMs?: number
  /** Where bundled plugins are looked for (absolute); absent, none. */
  bundledRoots?: string[]
  /** The PATH programs are found on, in place of the login shell's; the fixture sets it to the test PATH. */
  loginPath?: string
  /** How long an earlier run's program is waited for after it is killed, before a resume. */
  killWaitMs?: number
  /** An adapter's `trusted` deadline. */
  trustedMs?: number
  launchMs?: number
  sendsPerMinute?: number
  /** The data folder with this daemon's Trash (absolute); absent, it has none, and never the person's own. */
  trash?: string
  /** What runs in place of the makers' installers, and the address asked in place of theirs. */
  installer?: { program: string; url: string; pauseMs?: number }
}

/** `fakes`: folders of a test's own fake programs, put first on the daemon's PATH (before the shims). `keepStderr`: stderr
 * goes to a file, for the test to read, not to the runner's. `noAgents`: neither CLI is there; the stand-in for the makers'
 * installers puts it there. */
export async function startDaemon(opts: { dataDir?: string; plugins?: PluginKnobs; fakes?: string[]; keepStderr?: boolean; noAgents?: boolean } = {}): Promise<Daemon> {
  // Under /tmp, not the macOS temp folder: the socket path must stay short.
  if (!opts.dataDir) sweepStale()
  // The run's folder holds the data folder `d` and HOME side by side; a given data folder gets its HOME beside it.
  const root = opts.dataDir ? dirname(opts.dataDir) : mkdtempSync('/tmp/al-e2e-')
  const dataDir = opts.dataDir ?? join(root, 'd')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  // Files dropped on a terminal go to the system's temp folder: a test daemon has its own.
  const temp = join(root, 'tmp')
  mkdirSync(temp, { recursive: true, mode: 0o700 })
  // Never the runner's PATH, where the real `claude` and `codex` may be: a test's own fakes, the shims, the system's.
  const shims = writeShims(root)
  guardShims(`${shims}:${SYSTEM_PATH}`, shims)
  const installer = opts.noAgents ? withoutAgents(root, shims) : undefined
  const path = [...(opts.fakes ?? []), shims, SYSTEM_PATH].join(':')
  const env: NodeJS.ProcessEnv = {
    PATH: path,
    LANG: 'en_US.UTF-8',
    TERM: 'xterm-256color',
    AGENTLOFT_DATA_DIR: dataDir,
    HOME: home,
    TMPDIR: temp,
    SHELL: '/bin/sh',
  }
  // Always test knobs: programs are found on the test PATH (never the login shell's), and no bundled plugin shows up
  // unasked.
  // agentloft's own plugins are where an installed daemon has them: in its version's folder, inside the data folder.
  const plugins = { ...opts.plugins }
  if (plugins.bundledRoots) {
    plugins.bundledRoots = plugins.bundledRoots.map((from, i) => {
      const to = join(dataDir, 'versions', 'test', `plugins${i || ''}`)
      rmSync(to, { recursive: true, force: true })
      cpSync(from, to, { recursive: true })
      return to
    })
  }
  const extra = ['--plugin-test', JSON.stringify({ loginPath: path, ...(installer ? { installer } : {}), ...plugins })]
  const errFile = join(root, 'stderr.log')
  const start = async (at: number) => {
    if (!opts.keepStderr) return launch(env, at, extra, 'inherit')
    const fd = openSync(errFile, 'a')
    try {
      return await launch(env, at, extra, fd)
    } finally {
      closeSync(fd)
    }
  }
  let { child, port } = await start(0)
  const url = `http://localhost:${port}`
  const clients: Client[] = []
  const folder = (name: string) => {
    mkdirSync(join(home, name), { recursive: true })
    return join(home, name)
  }

  const ownerLink = async () => {
    const out = await run('aloft', ['open', '--print'], env)
    const link = out.trim().split('\n').find((l) => l.startsWith('http'))
    if (!link) throw new Error(`aloft open --print printed no link: ${out}`)
    // The link is on the daemon's origin; the canonical name is what the browser keeps credentials under.
    const at = new URL(link)
    return `${url}${at.pathname}${at.hash}`
  }

  const redeem = async (kind: 'pair' | 'invite', secret: string) => {
    const res = await fetch(`${url}/auth/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ kind, secret }),
      signal: AbortSignal.timeout(START_MS),
    })
    if (!res.ok) throw new Error(`redeem ${kind}: ${res.status}`)
    return ((await res.json()) as { credential: string }).credential
  }

  // One owner connection per run of the daemon: each new one would pair another device (a row on the Devices page)
  // and spend a redeem from the daemon's rate limit.
  let ownerClient: Promise<Client> | null = null
  const owner = () => {
    ownerClient ??= (async () => {
      const credential = await redeem('pair', secretOf(await ownerLink()))
      const client = await Client.connect(`ws://localhost:${port}/ws`, credential)
      clients.push(client)
      return client
    })()
    ownerClient.catch(() => (ownerClient = null))
    return ownerClient
  }

  const localToken = () => readFileSync(join(dataDir, 'local-token'), 'utf8').trim()
  let trustedClient: Promise<Client> | null = null
  const trusted = () => {
    trustedClient ??= (async () => {
      const client = await Client.connect(`ws://localhost:${port}/ws`, localToken())
      clients.push(client)
      return client
    })()
    trustedClient.catch(() => (trustedClient = null))
    return trustedClient
  }

  return {
    url,
    dataDir,
    stderr: () => readFileSync(errFile, 'utf8'),
    home,
    temp,
    ownerLink,
    owner,
    localToken,
    trusted,
    async seed(n) {
      const client = await owner()
      const project = (await client.call('project.add', { folder: folder('harbor') })).id
      const other = (await client.call('project.add', { folder: folder('tidepool') })).id
      const tabs: TerminalId[] = []
      for (let i = 1; i <= n; i++) {
        const opened = await client.call('terminal.open', {
          project,
          launch: { kind: 'shell' },
          title: `t${i}`,
          cols: 100,
          rows: 30,
        })
        tabs.push(opened.terminal)
      }
      return { project, other, tabs }
    },
    async invite(o) {
      const client = await owner()
      const params: AccessInviteParams = {
        project: o.project,
        name: o.name ?? 'Guest',
        scope: o.scope ?? 'all',
        tabs: o.tabs ?? [],
        expires: o.expires ?? 'hour',
      }
      const made = await client.call('access.invite', params)
      return `${url}/join#${secretOf(made.link)}`
    },
    async restart() {
      for (const c of clients.splice(0)) c.close()
      ownerClient = null
      trustedClient = null
      await exited(child)
      ;({ child } = await start(port))
    },
    async crash() {
      for (const c of clients.splice(0)) c.close()
      ownerClient = null
      trustedClient = null
      if (child.exitCode === null && child.signalCode === null) {
        const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()))
        child.kill('SIGKILL')
        await gone
      }
      ;({ child } = await start(port))
    },
    path,
    standInState: join(root, 'stand-in'),
    async stop() {
      for (const c of clients.splice(0)) c.close()
      await exited(child)
      if (opts.dataDir) return
      removeTree(root)
      // Killed past its wait, the daemon may still be on its way out: whatever it writes then goes when it exits.
      if (child.exitCode === null && child.signalCode === null) child.once('exit', () => removeTree(root))
    },
  }
}
