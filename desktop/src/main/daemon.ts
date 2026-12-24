// Finding, confirming and starting the local daemon. No Electron here: main passes in what it needs.
//
// Identity first: before main sends anything to a port or loads a page from it, it confirms the daemon through the
// local socket, `<data>/run/aloft.sock`. The daemon checks the peer's uid there; Node cannot read it from this side, so
// main checks that the `run` folder is a real folder of this user at 0700 before it connects. The port the page loads
// from is the one the daemon names in its `welcome` on that socket, never a guess: a program squatting on 7433 gets
// nothing. On the socket main signs in with no token, as the local shell: it holds no credential at all.

import { execFile, spawn } from 'node:child_process'
import { lstat, mkdir, open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { connect } from 'node:net'
import { WebSocket as Ws } from 'ws'
import { Client } from '@agentloft/sdk/client.ts'
import { childEnv, importCommand, type Env } from './environment.ts'

export interface Paths {
  data: string
  socket: string
  port: number
}

/** Runs a program with fixed arguments, never a shell. */
export type Run = (
  program: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs?: number,
) => Promise<{ code: number; stdout: string; stderr: string }>

export const run: Run = (program, args, env, timeoutMs = 30_000) =>
  new Promise((resolve) => {
    execFile(program, args, { env, timeout: timeoutMs, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (error ? error.message : '') })
    })
  })

/** The two programs main runs, and where: the variables count only in an unpackaged app. */
export function binaries(env: Env, beside: string, packaged: boolean): { daemon: string; aloft: string } {
  return {
    daemon: (!packaged && env.AGENTLOFT_DAEMON) || join(beside, 'agentloft-daemon'),
    aloft: (!packaged && env.AGENTLOFT_ALOFT) || join(beside, 'aloft'),
  }
}

/** Reads `agentloft-daemon --paths`: `{ data, socket, port }`, absolute paths and a port, or an error. */
export function parsePaths(stdout: string): Paths | string {
  let v: unknown
  try {
    v = JSON.parse(stdout)
  } catch {
    return 'agentloft-daemon --paths did not print JSON'
  }
  const o = v as Partial<Paths> | null
  const abs = (p: unknown): p is string => typeof p === 'string' && p.startsWith('/') && !p.includes('\0')
  const port = (p: unknown): p is number => typeof p === 'number' && Number.isInteger(p) && p > 0 && p < 65536
  if (!o || !abs(o.data) || !abs(o.socket) || !port(o.port)) return 'agentloft-daemon --paths printed something else'
  return { data: o.data, socket: o.socket, port: o.port }
}

export async function paths(daemon: string, env: Env, r: Run = run): Promise<Paths | string> {
  const out = await r(daemon, ['--paths'], childEnv(env))
  if (out.code !== 0) return `${daemon} --paths failed: ${out.stderr.trim() || out.code}`
  return parsePaths(out.stdout)
}

/** Why the socket's folder, or the data folder above it, may not be trusted, or null: each a real folder (not a
 * link), this user's, mode 0700. */
export async function checkRunFolder(socket: string, uid = process.getuid?.() ?? -1): Promise<string | null> {
  const dir = dirname(socket)
  try {
    for (const d of [dirname(dir), dir]) {
      const s = await lstat(d)
      if (!s.isDirectory()) return `${d} is not a folder`
      if (s.uid !== uid) return `${d} belongs to another user`
      if ((s.mode & 0o777) !== 0o700) return `${d} is mode ${(s.mode & 0o777).toString(8)}, not 700`
    }
    const sock = await lstat(socket)
    if (!sock.isSocket() || sock.uid !== uid) return `${socket} is not this user's socket`
    return null
  } catch (e) {
    return (e as Error).message
  }
}

/** The port, and the release if it is one, from a `welcome` text frame; or null. */
export function readWelcome(text: string): { port: number; release: string | null } | null {
  try {
    const m = JSON.parse(text) as { type?: string; port?: unknown; release?: unknown }
    if (m.type !== 'welcome') return null
    if (!(typeof m.port === 'number' && Number.isInteger(m.port) && m.port > 0 && m.port < 65536)) return null
    return { port: m.port, release: typeof m.release === 'string' ? m.release : null }
  } catch {
    return null
  }
}

/**
 * The app's one connection: over the local socket, with no token (the local shell). It serves window tickets,
 * approvals, `daemon.stop` and the state. Null when the folder is not trusted, nobody answers, or the daemon names no
 * port.
 */
export async function connectMain(socket: string, timeoutMs = 5000): Promise<{ client: Client; port: number; release: string | null } | null> {
  if ((await checkRunFolder(socket)) !== null) return null
  const said: { port: number; release: string | null }[] = []
  const make = () => {
    // Dialled by its path as it is: a `ws+unix:` URL reads a space (macOS's "Application Support") or a colon.
    const ws = new Ws('ws://localhost/ws', { createConnection: () => connect(socket) })
    // Before the client's own listener: the welcome is the first text frame, and it carries the port.
    const first = (event: { data: unknown }) => {
      const w = typeof event.data === 'string' ? readWelcome(event.data) : null
      if (w) said.push(w)
      ws.removeEventListener('message', first)
    }
    ws.addEventListener('message', first)
    return ws as unknown as WebSocket
  }
  try {
    const client = await Client.connect('ws://localhost/ws', '', timeoutMs, make)
    if (client.principal.kind !== 'localShell' || !said[0]) {
      client.close()
      return null
    }
    return { client, ...said[0] }
  } catch {
    return null
  }
}

/** Where a daemon the app starts itself writes its output: beside the service's log, never in the data folder. */
export function logFile(env: Env, mac: boolean): string {
  const home = env.HOME || homedir()
  if (mac) return join(home, 'Library/Logs/agentloft/daemon.log')
  const state = env.XDG_STATE_HOME?.startsWith('/') ? env.XDG_STATE_HOME : join(home, '.local/state')
  return join(state, 'agentloft/daemon.log')
}

export interface StartDeps {
  env: Env
  mac: boolean
  daemon: string
  aloft: string
  socket: string
  /** A port other than the default (throwaway runs). */
  port?: number
  run?: Run
  /** How often and how long to look for the socket: bounded. */
  tries?: number
  everyMs?: number
  /** Told as each step starts, ends or fails. */
  onStep?: (step: Step) => void
}

export type Step = { step: 'login' | 'start'; state: 'busy' | 'done' | 'failed'; text?: string }

async function userManager(r: Run, env: Env): Promise<boolean> {
  const out = await r('/usr/bin/systemctl', ['--user', 'is-system-running'], childEnv(env))
  return ['running', 'degraded'].includes(out.stdout.trim())
}

/** Closes every descriptor but 0–2, then runs its arguments. Electron's main process keeps its files, locks and
 * sockets open without close-on-exec (Chromium closes them in the children it starts; Node's spawn does not), so a
 * daemon started straight from it would hold the app's caches, its Local Storage lock and its pipes while it runs. */
export const CLOSE_INHERITED = 'for f in /dev/fd/*; do n=${f##*/}; case $n in 0|1|2) ;; *) eval "exec $n>&-" 2>/dev/null ;; esac; done; exec "$@"'

/** The command that starts a detached daemon: through `shell` (bash where there is one: other shells may refuse
 * descriptors past 9) to close what it inherited, in a scope of its own when `scoped`. The shell comes first:
 * systemd-run expands `$` in the command it is given, which would empty the script's variables. */
export function detachedCommand(daemon: string, args: string[], o: { scoped: boolean; shell: string }): [string, string[]] {
  const scope = o.scoped ? ['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--'] : []
  return [o.shell, ['-c', CLOSE_INHERITED, 'agentloft-daemon', ...scope, daemon, ...args]]
}

/** Starts a daemon detached, its output to the log; on Linux in a scope of its own when the user manager answers, so
 * the session's tools, which end an app's unit with the app, leave it running. */
async function spawnDetached(d: StartDeps): Promise<void> {
  const log = logFile(d.env, d.mac)
  await mkdir(dirname(log), { recursive: true, mode: 0o700 })
  const fd = await open(log, 'a', 0o600)
  // Port 0: the daemon picks a free one (a throwaway run); main learns it from the welcome.
  const args = d.port !== undefined ? ['--port', String(d.port)] : []
  const r = d.run ?? run
  const exists = (p: string) =>
    stat(p).then(
      () => true,
      () => false,
    )
  const scoped = !d.mac && (await exists('/usr/bin/systemd-run')) && (await userManager(r, d.env))
  const shell = (await exists('/bin/bash')) ? '/bin/bash' : '/bin/sh'
  const [program, argv] = detachedCommand(d.daemon, args, { scoped, shell })
  const child = spawn(program, argv, { detached: true, stdio: ['ignore', fd.fd, fd.fd], env: childEnv(d.env) })
  child.on('error', () => {})
  child.unref()
  await fd.close()
}

/**
 * Starts the daemon, `service` (install the login service and start it, after importing the session's names) or
 * `spawn` (this once, detached), then waits a bounded time for its socket. The port, or why it did not start.
 */
export async function start(how: 'service' | 'spawn', d: StartDeps): Promise<{ port: number } | { failed: string }> {
  const r = d.run ?? run
  const step = d.onStep ?? (() => {})
  if (how === 'service') {
    step({ step: 'login', state: 'busy' })
    if (!d.mac) {
      const imp = importCommand(d.env)
      if (imp) await r(imp.program, imp.args, imp.env)
    }
    const args = ['service', 'install', ...(d.env.AGENTLOFT_DAEMON ? ['--daemon', d.daemon] : [])]
    const out = await r(d.aloft, args, childEnv(d.env))
    if (out.code !== 0) {
      const failed = out.stderr.trim().replace(/^aloft: /, '') || `aloft service install exited ${out.code}`
      step({ step: 'login', state: 'failed', text: failed })
      return { failed }
    }
    step({ step: 'login', state: 'done' })
  }
  step({ step: 'start', state: 'busy' })
  if (how === 'spawn') await spawnDetached(d)
  const tries = d.tries ?? 60
  for (let i = 0; i < tries; i++) {
    const main = await connectMain(d.socket, 2000)
    if (main) {
      main.client.close()
      step({ step: 'start', state: 'done', text: `on port ${main.port}` })
      return { port: main.port }
    }
    await new Promise((res) => setTimeout(res, d.everyMs ?? 250))
  }
  const failed = `agentloft did not answer on ${d.socket}`
  step({ step: 'start', state: 'failed', text: failed })
  return { failed }
}

/** `fn`, with the calls made while one is under way sharing its answer. */
export function coalesce<T>(fn: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null
  return () =>
    (running ??= fn().finally(() => {
      running = null
    }))
}

export type ServiceStatus = { file: 'ours' | 'foreign' | 'none'; running: boolean }

/** `aloft service status`: whether the login service is ours, someone else's or absent, and whether it runs. */
export async function serviceStatus(aloft: string, env: Env, r: Run = run): Promise<ServiceStatus | null> {
  const out = await r(aloft, ['service', 'status'], childEnv(env))
  if (out.code !== 0) return null
  try {
    const s = JSON.parse(out.stdout) as { file?: unknown; running?: unknown }
    if ((s.file === 'ours' || s.file === 'foreign' || s.file === 'none') && typeof s.running === 'boolean') {
      return { file: s.file, running: s.running }
    }
  } catch {
    // Not the one JSON line: unknown.
  }
  return null
}
