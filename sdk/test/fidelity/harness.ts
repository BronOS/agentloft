// The fidelity harness: replays a recorded fixture into headless xterm.js twice, once whole and once from the daemon
// grid's snapshot at a cut point followed by the rest, and compares the two (`compareTerminals`) right after the
// snapshot is written (against a terminal fed the same prefix) and at the stream's end. Cut points: every chunk
// boundary of the recording and 200 seeded random byte offsets, which land inside escapes and UTF-8 characters.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import headless from '@xterm/headless'
import type { Terminal } from '@xterm/headless'
import unicode11 from '@xterm/addon-unicode11'

import { muteQueries } from '../../src/mute-queries.ts'
import { compareTerminals } from './compare.ts'

export const root = join(import.meta.dirname, '..', '..', '..')
export const fixturesDir = join(root, 'fixtures', 'terminal')
const snapshotTool = join(root, 'target', 'debug', 'fidelity-snapshot')

/** The scrollback every terminal here keeps: what a snapshot carries. */
export const SCROLLBACK = 1000
const RANDOM_CUTS = 200

export interface Header {
  cols: number
  rows: number
  argv: string[]
  note: string
}

type Event =
  | { kind: 'output'; at: number; bytes: Uint8Array }
  | { kind: 'resize'; at: number; cols: number; rows: number }

export interface Fixture {
  name: string
  header: Header
  events: Event[]
  /** Output bytes in total. */
  length: number
  /** Where each output chunk ends. */
  boundaries: number[]
}

export function readFixture(path: string): Fixture {
  const bytes = new Uint8Array(readFileSync(path))
  const newline = bytes.indexOf(0x0a)
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, newline))) as Header
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const events: Event[] = []
  const boundaries: number[] = []
  let at = 0
  for (let i = newline + 1; i < bytes.length; ) {
    const kind = bytes[i]
    const len = view.getUint32(i + 1)
    const payload = bytes.subarray(i + 5, i + 5 + len)
    if (kind === 0x6f) {
      events.push({ kind: 'output', at, bytes: payload })
      at += len
      boundaries.push(at)
    } else {
      events.push({ kind: 'resize', at, cols: view.getUint16(i + 5), rows: view.getUint16(i + 7) })
    }
    i += 5 + len
  }
  return { name: basename(path), header, events, length: at, boundaries }
}

/** Encodes a fixture (for tests that build one). */
export function encodeFixture(header: Header, chunks: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [new TextEncoder().encode(JSON.stringify(header) + '\n')]
  for (const chunk of chunks) {
    const head = new Uint8Array(5)
    head[0] = 0x6f
    new DataView(head.buffer).setUint32(1, chunk.length)
    parts.push(head, chunk)
  }
  return Uint8Array.from(parts.flatMap((p) => [...p]))
}

export function buildTools(): void {
  execFileSync('cargo', ['build', '-q', '-p', 'agentloft-daemon', '--bin', 'fidelity-snapshot'], {
    cwd: root,
    stdio: 'inherit',
    timeout: 600_000,
  })
}

export interface Snapshot {
  cols: number
  rows: number
  bytes: Uint8Array
}

/** The grid's snapshots at `cuts` (byte offsets) of the fixture at `path`. */
export function snapshotsAt(grid: string, path: string, cuts: number[]): Map<number, Snapshot> {
  const out = execFileSync(snapshotTool, ['--grid', grid, path], {
    input: cuts.join(' '),
    maxBuffer: 1 << 30,
    timeout: 300_000,
  })
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  const snapshots = new Map<number, Snapshot>()
  for (let i = 0; i < out.length; ) {
    const at = view.getUint32(i)
    const cols = view.getUint16(i + 4)
    const rows = view.getUint16(i + 6)
    const len = view.getUint32(i + 8)
    snapshots.set(at, { cols, rows, bytes: new Uint8Array(out.subarray(i + 12, i + 12 + len)) })
    i += 12 + len
  }
  return snapshots
}

/** A headless xterm.js set up as every client's: the pinned version, Unicode 11 widths, queries muted. */
export function newTerminal(cols: number, rows: number): Terminal {
  const t = new headless.Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true })
  t.loadAddon(new unicode11.Unicode11Addon())
  t.unicode.activeVersion = '11'
  muteQueries(t)
  return t
}

export function write(t: Terminal, bytes: Uint8Array | string): Promise<void> {
  return new Promise((resolve) => t.write(bytes, resolve))
}

/**
 * Feeds `t` the fixture's output in [from, to). A resize at offset p belongs to p: it is applied by a feed that
 * reaches p (so a snapshot at p has it), and not by a feed that starts at p.
 */
export async function feed(
  t: Terminal,
  fixture: Fixture,
  from: number,
  to: number,
  fromStart = false,
  carry: Carry = { bytes: new Uint8Array() },
): Promise<void> {
  // Output between two resizes goes in one write: xterm.js parses it the same, and a write per chunk is slow.
  let pending: Uint8Array[] = [carry.bytes]
  const flush = async (): Promise<void> => {
    const bytes = concat(pending)
    // As the daemon's chunks: no write ends inside a character, but the output's own end.
    const keep = to < fixture.length ? incompleteTail(bytes) : 0
    if (bytes.length > keep) await write(t, bytes.subarray(0, bytes.length - keep))
    carry.bytes = bytes.slice(bytes.length - keep)
    pending = [carry.bytes]
  }
  for (const e of fixture.events) {
    if (e.kind === 'resize') {
      if ((e.at > from || (fromStart && e.at === from)) && e.at <= to) {
        await flush()
        t.resize(e.cols, e.rows)
      }
      continue
    }
    const start = Math.max(from, e.at)
    const end = Math.min(to, e.at + e.bytes.length)
    if (start < end) pending.push(e.bytes.subarray(start - e.at, end - e.at))
  }
  await flush()
}

/** The start of a character that a write would cut, held for the next write. */
export interface Carry {
  bytes: Uint8Array
}

/**
 * How many bytes at the end start a UTF-8 character that is not complete. xterm.js 6 loses a three-byte character
 * whose first two bytes end a write, so the daemon never ends a chunk inside a character; the harness writes as it does.
 */
export function incompleteTail(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const b = bytes[bytes.length - back]!
    if (b >= 0x80 && b <= 0xbf) continue
    const length = b >= 0xc2 && b <= 0xdf ? 2 : b >= 0xe0 && b <= 0xef ? 3 : b >= 0xf0 && b <= 0xf4 ? 4 : 0
    return length > back ? back : 0
  }
  return 0
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export interface Failure {
  cut: number
  phase: 'after the snapshot' | 'at the end'
  diffs: string[]
}

export interface Result {
  fixture: string
  grid: string
  cuts: number
  /** Cut points where both comparisons matched. */
  passed: number
  failures: Failure[]
}

/** A seeded generator (mulberry32), so the random cut points are the same on every run. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function cutPoints(fixture: Fixture): number[] {
  let seed = 0
  for (const ch of fixture.name) seed = (Math.imul(seed, 31) + ch.charCodeAt(0)) >>> 0
  const random = seeded(seed)
  const cuts = new Set(fixture.boundaries)
  for (let i = 0; i < RANDOM_CUTS && fixture.length > 1; i++) cuts.add(1 + Math.floor(random() * (fixture.length - 1)))
  return [...cuts].sort((a, b) => a - b)
}

export interface Options {
  cuts?: number[]
  /** Changes a snapshot before it is written (to show the harness catches a broken one). */
  tamper?: (snapshot: Uint8Array, cut: number) => Uint8Array
}

export async function runFixture(path: string, grid: string, options: Options = {}): Promise<Result> {
  const fixture = readFixture(path)
  const { cols, rows } = fixture.header
  const cuts = options.cuts ?? cutPoints(fixture)
  const snapshots = snapshotsAt(grid, path, cuts)

  const whole = newTerminal(cols, rows)
  await feed(whole, fixture, 0, fixture.length, true)
  const prefix = newTerminal(cols, rows)
  const prefixCarry: Carry = { bytes: new Uint8Array() }
  let fed = 0
  let fromStart = true

  const failures: Failure[] = []
  let passed = 0
  for (const cut of cuts) {
    await feed(prefix, fixture, fed, cut, fromStart, prefixCarry)
    fed = cut
    fromStart = false
    const snapshot = snapshots.get(cut)
    if (!snapshot) throw new Error(`no snapshot at ${cut} of ${fixture.name}`)
    // As a client does: reset, take the snapshot's size, write it.
    const t = newTerminal(cols, rows)
    t.reset()
    t.resize(snapshot.cols, snapshot.rows)
    const bytes = options.tamper ? options.tamper(snapshot.bytes, cut) : snapshot.bytes
    const keep = incompleteTail(bytes)
    await write(t, bytes.subarray(0, bytes.length - keep))
    const after = compareTerminals(prefix, t)
    await feed(t, fixture, cut, fixture.length, false, { bytes: bytes.slice(bytes.length - keep) })
    const end = compareTerminals(whole, t)
    t.dispose()
    if (after.length) failures.push({ cut, phase: 'after the snapshot', diffs: after })
    if (end.length) failures.push({ cut, phase: 'at the end', diffs: end })
    if (!after.length && !end.length) passed++
  }
  whole.dispose()
  prefix.dispose()
  return { fixture: fixture.name, grid, cuts: cuts.length, passed, failures }
}
