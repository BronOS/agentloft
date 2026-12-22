// Several clients and guests on one terminal, against the real daemon binary and a real pty: everyone sees every
// byte in order, a reconnect redraws what a client that stayed shows, the size moves only on a person's gesture, a
// guest's keys never reach the program (guests only watch), and another project's guest cannot tell a terminal exists.

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import headless from '@xterm/headless'
import type { Terminal } from '@xterm/headless'
import unicode11 from '@xterm/addon-unicode11'

import { Client, ProtocolError } from '../src/client.ts'
import { bin } from './bins.ts'
import { nextChunk, type Frame } from '../src/frames.ts'
import { muteQueries } from '../src/mute-queries.ts'
import { applySnapshot, type Writable } from '../src/xterm/apply.ts'
import type { TerminalSizeData } from '../src/protocol.gen.ts'
import { compareTerminals } from './fidelity/compare.ts'
import { addProject, guestToken, ownerToken } from './sign-in.ts'

let daemon: ChildProcess
let url = ''
let data = ''
let dir = ''
/** The owner, a guest of p1 and a guest of p2 (guests only watch). */
const tokens = { owner: '', reader: '', stranger: '' }
let p1 = ''

before(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentloft-terminal-')))
  // Under /tmp: the system temp folder can make the daemon's socket path too long for a Unix socket.
  data = mkdtempSync('/tmp/agentloft-data-')
  // --exit-with-stdin: the daemon exits (closing its terminals) when this runner's end of the pipe closes.
  daemon = spawn(bin('agentloft-daemon'), ['--exit-with-stdin', '--port', '0'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    // Its own data folder (token file, access log, socket), short enough for the socket path: never the person's.
    env: { ...process.env, HOME: dir, AGENTLOFT_DATA_DIR: data },
  })
  const line = await new Promise<string>((resolve, reject) => {
    createInterface({ input: daemon.stdout! }).once('line', resolve)
    daemon.once('exit', (code) => reject(new Error(`daemon exited (${code}) before listening`)))
  })
  url = `ws://${line.slice('listening '.length)}/ws`
  // Two projects need two folders: one folder is one project.
  mkdirSync(join(dir, 'one'))
  mkdirSync(join(dir, 'two'))
  tokens.owner = ownerToken(data)
  const setup = await Client.connect(url, tokens.owner)
  p1 = await addProject(setup, join(dir, 'one'))
  const p2 = await addProject(setup, join(dir, 'two'))
  tokens.reader = await guestToken(setup, p1)
  tokens.stranger = await guestToken(setup, p2)
  setup.close()
}, { timeout: 600_000 })

after(() => {
  daemon?.stdin?.end()
  if (data) rmSync(data, { recursive: true, force: true })
})

/** A headless xterm.js set up as every client's: Unicode 11 widths, queries muted. */
function xterm(cols: number, rows: number): Terminal {
  const t = new headless.Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true })
  t.loadAddon(new unicode11.Unicode11Addon())
  t.unicode.activeVersion = '11'
  muteQueries(t)
  return t
}

/** One client's view of one terminal: frames drawn into an xterm.js, raw output kept, size events recorded. */
class View {
  readonly client: Client
  readonly terminal: number
  readonly term: Terminal
  chunk = -1
  output = ''
  gaps = 0
  snapshots = 0
  sizes: TerminalSizeData[] = []

  constructor(client: Client, terminal: number, cols = 80, rows = 24) {
    this.client = client
    this.terminal = terminal
    this.term = xterm(cols, rows)
    client.onFrame((f) => this.#frame(f))
    client.on('terminal.size', (data) => {
      if (data.terminal === terminal) this.sizes.push(data)
    })
  }

  #frame(f: Frame): void {
    if (f.terminal !== this.terminal) return
    if (f.kind === 'snapshot') {
      this.snapshots++
      this.term.reset()
      this.term.resize(f.cols, f.rows)
      this.term.write(f.bytes)
      this.output = ''
    } else {
      if (this.chunk >= 0 && f.chunk !== nextChunk(this.chunk)) this.gaps++
      this.term.write(f.bytes)
      this.output += new TextDecoder().decode(f.bytes)
    }
    this.chunk = f.chunk
  }

  attach(cols = 80, rows = 24) {
    return this.client.call('terminal.attach', { terminal: this.terminal, cols, rows })
  }

  /** Every frame received so far is drawn (xterm.js applies writes in order). */
  drawn(): Promise<void> {
    return new Promise((r) => this.term.write('', r))
  }
}

async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function open(client: Client, argv: string[], cols = 80, rows = 24): Promise<number> {
  return (await client.call('terminal.open', { project: p1, launch: { kind: 'command', argv }, cols, rows })).terminal
}

describe('several clients on one terminal', { timeout: 60_000 }, () => {
  it('three owner connections type into cat; every client, a guest too, sees every byte in order', async () => {
    const clients = await Promise.all([tokens.owner, tokens.owner, tokens.owner, tokens.reader].map((t) => Client.connect(url, t)))
    const id = await open(clients[0]!, ['cat'])
    const views = clients.map((c) => new View(c, id))
    for (const v of views) await v.attach()
    const typists = views.slice(0, 3)
    const typed: string[] = []
    for (let round = 0; round < 3; round++) {
      for (const [i, v] of typists.entries()) {
        const word = `w${round}c${i}`
        typed.push(word)
        await v.client.call('terminal.input', { terminal: id, data: `${word}\r` })
        await until(word, () => views.every((x) => x.output.includes(word)))
      }
    }
    const last = views[0]!.chunk
    await until('the same last chunk', () => views.every((v) => v.chunk === views[0]!.chunk))
    assert.ok(last >= 0)
    for (const v of views) {
      assert.equal(v.gaps, 0)
      assert.equal(v.output, views[0]!.output, 'the same bytes')
      let at = 0
      for (const word of typed) {
        const next = v.output.indexOf(word, at)
        assert.ok(next >= at, `${word} in order`)
        at = next
      }
    }
    await clients[0]!.call('terminal.close', { terminal: id })
    for (const c of clients) c.close()
  })

  it('a client that disconnects mid-stream and reconnects draws what a client that stayed shows', async () => {
    const stay = await Client.connect(url, tokens.owner)
    const id = await open(stay, [
      'sh',
      '-c',
      // Bursts a viewer that reads keeps up with, so the client that stayed is live, never resynced.
      'for i in $(seq 1 60); do seq $((i * 1000)) $((i * 1000 + 150)); sleep 0.01; done; printf done; sleep 300',
    ], 80, 24)
    const stayed = new View(stay, id)
    await stayed.attach()
    const leaving = await Client.connect(url, tokens.owner)
    const left = new View(leaving, id)
    await left.attach()
    await until('some output', () => left.output.length > 1000)
    leaving.close() // mid-stream
    const shows = async (v: View, text: string) => {
      await v.drawn()
      return v.term.buffer.active.getLine(v.term.buffer.active.baseY + v.term.buffer.active.cursorY)?.translateToString(true).includes(text) === true
    }
    let flooded = false
    await until('the end of the flood', () => {
      void shows(stayed, 'done').then((yes) => (flooded ||= yes))
      return flooded
    })
    const back = await Client.connect(url, tokens.owner)
    const returned = new View(back, id)
    await returned.attach()
    await until('the snapshot', () => returned.snapshots === 1)
    await Promise.all([stayed.drawn(), returned.drawn()])
    assert.equal(stayed.snapshots, 1, 'the stayed client drew live output from its attach snapshot on')
    assert.equal(stayed.gaps, 0)
    assert.deepEqual(compareTerminals(stayed.term, returned.term), [])
    await stay.call('terminal.close', { terminal: id })
    stay.close()
    back.close()
  })

  it('moves the size only on input or fit, tells every viewer the owner, and keeps the size when the owner leaves', async () => {
    const [a, b] = await Promise.all([Client.connect(url, tokens.owner), Client.connect(url, tokens.owner)])
    const id = await open(a, ['cat'], 100, 30)
    const va = new View(a, id)
    const vb = new View(b, id)
    assert.deepEqual(await va.attach(70, 20), { cols: 100, rows: 30, chunk: 0, owner: null })
    await vb.attach(120, 40)
    await b.call('terminal.viewport', { terminal: id, cols: 110, rows: 35 })
    await a.call('terminal.viewport', { terminal: id, cols: 72, rows: 21 })
    await new Promise((r) => setTimeout(r, 100))
    assert.deepEqual([...va.sizes, ...vb.sizes], [], 'viewports never resize')

    await a.call('terminal.input', { terminal: id, data: 'x' })
    const byA = { terminal: id, cols: 72, rows: 21, owner: a.connection }
    await until('the size event', () => va.sizes.length > 0 && vb.sizes.length > 0)
    assert.deepEqual(va.sizes.at(-1), byA)
    assert.deepEqual(vb.sizes.at(-1), byA)

    assert.deepEqual(await b.call('terminal.fit', { terminal: id }), { cols: 110, rows: 35 })
    const byB = { terminal: id, cols: 110, rows: 35, owner: b.connection }
    await until('the fit', () => va.sizes.at(-1)?.owner === b.connection)
    assert.deepEqual(va.sizes.at(-1), byB)

    b.close()
    await until('the owner gone', () => va.sizes.at(-1)?.owner === null)
    assert.deepEqual(va.sizes.at(-1), { terminal: id, cols: 110, rows: 35, owner: null }, 'the size stays')
    await a.call('terminal.close', { terminal: id })
    a.close()
  })

  it("refuses a guest's input and fit; nothing it types reaches the program", async () => {
    const [owner, reader] = await Promise.all([Client.connect(url, tokens.owner), Client.connect(url, tokens.reader)])
    const id = await open(owner, ['cat'])
    const vo = new View(owner, id)
    const vr = new View(reader, id)
    await vo.attach()
    await vr.attach()
    await until('the guest receives frames', () => vr.snapshots === 1)
    await assert.rejects(reader.call('terminal.input', { terminal: id, data: 'guest-was-here\r' }), { code: 'refused' })
    await assert.rejects(reader.call('terminal.fit', { terminal: id }), { code: 'refused' })
    await owner.call('terminal.input', { terminal: id, data: 'marker\r' })
    await until('the marker and its echo', () => vr.output.replace(/\r\n/g, '\n') === 'marker\nmarker\n')
    assert.ok(!vo.output.includes('guest'), 'only the marker reached cat')
    assert.equal(vr.output.replace(/\r\n/g, '\n'), 'marker\nmarker\n')
    await owner.call('terminal.close', { terminal: id })
    owner.close()
    reader.close()
  })

  it("refuses another project's guest exactly as an unknown terminal", async () => {
    const [owner, stranger] = await Promise.all([Client.connect(url, tokens.owner), Client.connect(url, tokens.stranger)])
    const id = await open(owner, ['cat'])
    const refusal = async (terminal: number) => {
      try {
        await stranger.call('terminal.attach', { terminal, cols: 80, rows: 24 })
      } catch (e) {
        assert.ok(e instanceof ProtocolError)
        return [e.code, e.message]
      }
      throw new Error('attached')
    }
    assert.deepEqual(await refusal(id), await refusal(987654))
    assert.equal((await refusal(id))[0], 'refused')
    await owner.call('terminal.close', { terminal: id })
    owner.close()
    stranger.close()
  })
})

describe("the person's cursor blink", { timeout: 60_000 }, () => {
  it("a tab whose program never sent ?12 blinks after attach when the setting is on; one that did keeps its own", async () => {
    const owner = await Client.connect(url, tokens.owner)
    /** Draws one terminal as the web client does: each snapshot starts from the setting (on). */
    const watch = (id: number) => {
      const seen = { term: xterm(80, 24), snapshots: 0, output: '' }
      seen.term.options.cursorBlink = true
      owner.onFrame((f) => {
        if (f.terminal !== id) return
        if (f.kind === 'snapshot') {
          seen.snapshots++
          applySnapshot(seen.term as unknown as Writable, f.cols, f.rows, f.bytes, true)
        } else {
          seen.term.write(f.bytes)
          seen.output += new TextDecoder().decode(f.bytes)
        }
      })
      return seen
    }
    const drawn = (t: Terminal) => new Promise<void>((r) => t.write('', r))

    const plain = await open(owner, ['sh', '-c', 'printf ready; sleep 300'])
    const a = watch(plain)
    await owner.call('terminal.attach', { terminal: plain, cols: 80, rows: 24 })
    await until('the snapshot', () => a.snapshots === 1)
    await drawn(a.term)
    assert.equal(a.term.options.cursorBlink, true, 'the setting stands after attach')

    const own = await open(owner, ['sh', '-c', "printf '\\033[?12l'; printf ready; sleep 300"])
    const b = watch(own)
    await owner.call('terminal.attach', { terminal: own, cols: 80, rows: 24 })
    await until('the program has run', () => b.snapshots === 1 && (b.output.includes('ready') || b.term.buffer.active.getLine(0)?.translateToString(true).includes('ready') === true))
    // Attached again, the snapshot carries the program's own ?12l.
    await owner.call('terminal.attach', { terminal: own, cols: 80, rows: 24 })
    await until('a fresh snapshot', () => b.snapshots === 2)
    await drawn(b.term)
    assert.equal(b.term.options.cursorBlink, false, "the program's own ?12l")

    for (const id of [plain, own]) await owner.call('terminal.close', { terminal: id })
    owner.close()
  })
})
