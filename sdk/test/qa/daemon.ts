// Shared setup for the black-box checks in this folder: a real daemon binary started for one test file, with its
// stderr kept (the access log and the resync lines are part of what is checked), and a raw WebSocket for checks the
// typed client hides on purpose (the order of text and binary frames, event sequence numbers).

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { Client } from '../../src/client.ts'
import { decodeFrame, type Frame } from '../../src/frames.ts'
import type { ServerMessage } from '../../src/protocol.gen.ts'

export const root = join(import.meta.dirname, '..', '..', '..')

export function buildDaemon(): void {
  execFileSync('cargo', ['build', '-q', '-p', 'agentloft-daemon'], { cwd: root, stdio: 'inherit' })
}

export interface Daemon {
  url: string
  dir: string
  proc: ChildProcess
  stderr: string[]
  exited: Promise<number | null>
  stop(): void
}

export interface Options {
  args?: string[]
  /** The daemon's whole environment (not merged with this process's). */
  env?: Record<string, string>
  /** Extra projects beyond p1 and p2, by id. */
  projects?: Record<string, { name: string; dir?: string }>
}

/** Owner, read and write guests of p1, read and write guests of p2. Projects p1 and p2 share one temp folder. */
export async function startDaemon(options: Options = {}): Promise<Daemon> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentloft-qa-')))
  const principals = join(dir, 'principals.json')
  writeFileSync(
    principals,
    JSON.stringify({
      tokens: {
        owner: { kind: 'owner' },
        reader: { kind: 'guest', project: 'p1', write: false },
        writer: { kind: 'guest', project: 'p1', write: true },
        strangerR: { kind: 'guest', project: 'p2', write: false },
        strangerW: { kind: 'guest', project: 'p2', write: true },
      },
      projects: { p1: { name: 'One', dir }, p2: { name: 'Two', dir }, ...(options.projects ?? {}) },
    }),
  )
  const env = options.env ?? { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: dir, LANG: 'en_US.UTF-8' }
  const proc = spawn(
    process.env['QA_DAEMON_BIN'] ?? join(root, 'target', 'debug', 'agentloft-daemon'),
    ['--principals', principals, '--exit-with-stdin', ...(options.args ?? [])],
    { stdio: ['pipe', 'pipe', 'pipe'], env },
  )
  const stderr: string[] = []
  createInterface({ input: proc.stderr! }).on('line', (l) => stderr.push(l))
  const exited = new Promise<number | null>((r) => proc.once('exit', (code) => r(code)))
  const line = await new Promise<string>((resolve, reject) => {
    createInterface({ input: proc.stdout! }).once('line', resolve)
    proc.once('exit', (code) => reject(new Error(`daemon exited (${code}) before listening: ${stderr.join('\n')}`)))
  })
  return {
    url: `ws://${line.slice('listening '.length)}`,
    dir,
    proc,
    stderr,
    exited,
    stop: () => proc.stdin?.end(),
  }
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
    ws.send(JSON.stringify({ type: 'hello', token, protocol: 1 }))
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
