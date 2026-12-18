// Shared setup for the black-box checks in this folder: a real daemon binary started for one test file, with its
// stderr kept (the access log and the resync lines are part of what is checked), and a raw WebSocket for checks the
// typed client hides on purpose (the order of text and binary frames, event sequence numbers).

import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { Client } from '../../src/client.ts'
import { decodeFrame, type Frame } from '../../src/frames.ts'
import { PROTOCOL_VERSION, type ServerMessage } from '../../src/protocol.gen.ts'
import { bin } from '../bins.ts'
import { addProject, guestToken, ownerToken } from '../sign-in.ts'

export const root = join(import.meta.dirname, '..', '..', '..')

export function buildDaemon(): void {
  bin('agentloft-daemon')
}

export interface Daemon {
  url: string
  dir: string
  /** The data folder: the token file, `access.log` and the socket. */
  data: string
  proc: ChildProcess
  stderr: string[]
  exited: Promise<number | null>
  stop(): void
  /** The owner, a guest of p1 and a guest of p2 (guests only watch). */
  tokens: { owner: string; reader: string; strangerR: string }
  /** The daemon's ids of the projects p1 and p2. */
  projects: { p1: string; p2: string }
  /** Their folders, `one` and `two` in `dir` (one folder is one project). */
  folders: { p1: string; p2: string }
}

export interface Options {
  args?: string[]
  /** The daemon's whole environment (not merged with this process's). */
  env?: Record<string, string>
}

/** A daemon with two projects, p1 and p2, the owner's token, and a guest of each project, signed in as clients do. */
export async function startDaemon(options: Options = {}): Promise<Daemon> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentloft-qa-')))
  const folders = { p1: join(dir, 'one'), p2: join(dir, 'two') }
  for (const folder of Object.values(folders)) mkdirSync(folder)
  // Under /tmp: the system temp folder can make the daemon's socket path too long for a Unix socket.
  const data = mkdtempSync('/tmp/agentloft-qa-data-')
  const env = {
    ...(options.env ?? { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: dir, LANG: 'en_US.UTF-8', SHELL: '/bin/sh' }),
    AGENTLOFT_DATA_DIR: data,
  }
  const proc = spawn(
    process.env['QA_DAEMON_BIN'] ?? bin('agentloft-daemon'),
    ['--exit-with-stdin', '--port', '0', ...(options.args ?? [])],
    { stdio: ['pipe', 'pipe', 'pipe'], env },
  )
  const stderr: string[] = []
  createInterface({ input: proc.stderr! }).on('line', (l) => stderr.push(l))
  // Its folders go once it has exited (it closes its terminals first), however it ended.
  const exited = new Promise<number | null>((r) =>
    proc.once('exit', (code) => {
      // A program its terminals started may still be writing there: a folder left behind is no failure.
      for (const folder of [data, dir]) removeTree(folder)
      r(code)
    }),
  )
  // A start that stalls or fails is bounded and takes its daemon with it: a daemon left running keeps this test file's
  // process alive, and the runner then waits for the file for good instead of reporting the failure.
  let timer: NodeJS.Timeout | undefined
  const stalled = new Promise<never>((_, reject) => {
    const late = () => reject(new Error(`the daemon was not ready in ${START_MS} ms:\n${stderr.join('\n')}`))
    timer = setTimeout(late, START_MS)
  })
  try {
    const listening = new Promise<string>((resolve, reject) => {
      createInterface({ input: proc.stdout! }).once('line', resolve)
      proc.once('exit', (code) => reject(new Error(`daemon exited (${code}) before listening: ${stderr.join('\n')}`)))
    })
    // The loser of each race settles later, when the daemon is killed: not an unhandled rejection.
    listening.catch(() => {})
    const line = await Promise.race([stalled, listening])
    const url = `ws://${line.slice('listening '.length)}/ws`
    const owner = ownerToken(data)
    const ready = async () => {
      // The setup's own connection is closed before any test runs, so no test sees an extra viewer.
      const setup = await Client.connect(url, owner)
      try {
        const projects = { p1: await addProject(setup, folders.p1), p2: await addProject(setup, folders.p2) }
        const reader = await guestToken(setup, projects.p1)
        const strangerR = await guestToken(setup, projects.p2)
        return { projects, tokens: { owner, reader, strangerR } }
      } finally {
        setup.close()
      }
    }
    const setUp = ready()
    setUp.catch(() => {})
    const { projects, tokens } = await Promise.race([stalled, setUp])
    return { url, dir, data, proc, stderr, exited, stop: () => proc.stdin?.end(), tokens, projects, folders }
  } catch (e) {
    proc.kill('SIGKILL')
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/** How long a daemon may take to listen and answer the setup's calls. */
const START_MS = 30_000

/** Removes a folder the daemon wrote. A plugin host's runtime is installed read-only: the folders get their write bit
 * back first, or the removal stops at them and leaves the data folder in /tmp. */
function removeTree(folder: string): void {
  const writable = (d: string) => {
    chmodSync(d, 0o700)
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) writable(join(d, e.name))
  }
  try {
    writable(folder)
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  } catch {}
}

export async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Output of one terminal as one client receives it, decoded as text (snapshots reset it). */
export function collect(client: Client, terminal: number): { text: () => string; frames: Frame[] } {
  const frames: Frame[] = []
  let text = ''
  const dec = new TextDecoder()
  client.onFrame((f) => {
    if (f.terminal !== terminal) return
    frames.push(f)
    if (f.kind === 'snapshot') text = dec.decode(f.bytes)
    else text += dec.decode(f.bytes, { stream: true })
  })
  return { text: () => text, frames }
}

/** Every message one raw connection received, in arrival order. */
export type RawMessage = { kind: 'text'; msg: ServerMessage } | { kind: 'binary'; frame: Frame }

export class Raw {
  readonly log: RawMessage[] = []
  readonly ws: WebSocket
  #id = 1
  closed: Promise<{ code: number; reason: string }>

  private constructor(ws: WebSocket) {
    this.ws = ws
    this.closed = new Promise((r) => ws.addEventListener('close', (e) => r({ code: e.code, reason: e.reason })))
    ws.addEventListener('message', (e) => {
      if (typeof e.data === 'string') this.log.push({ kind: 'text', msg: JSON.parse(e.data) as ServerMessage })
      else this.log.push({ kind: 'binary', frame: decodeFrame(e.data as ArrayBuffer) })
    })
  }

  static async connect(url: string, token: string): Promise<Raw> {
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    const raw = new Raw(ws)
    ws.send(JSON.stringify({ type: 'hello', token, protocol: PROTOCOL_VERSION }))
    await until('welcome', () => raw.log.length > 0)
    return raw
  }

  /** Sends a request; resolves with its index in `log` once answered. */
  async request(method: string, params: unknown): Promise<{ at: number; msg: ServerMessage }> {
    const id = this.#id++
    this.ws.send(JSON.stringify({ type: 'request', id, method, params }))
    let at = -1
    await until(`answer to ${method}`, () => {
      at = this.log.findIndex((m) => m.kind === 'text' && 'id' in m.msg && m.msg.id === id)
      return at >= 0
    })
    const m = this.log[at]!
    return { at, msg: (m as { msg: ServerMessage }).msg }
  }
}

export async function connect(url: string, token: string): Promise<Client> {
  return Client.connect(url, token)
}
