// What clients draw: three clients typing into one `cat` see the same bytes in order; a client that reconnects
// mid-flood draws what a client that stayed draws; a snapshot frame's size bytes match the attach result; and frames
// of the wrong length or kind are refused.

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import headless from '@xterm/headless'
import type { Terminal } from '@xterm/headless'
import unicode11 from '@xterm/addon-unicode11'

import { Client } from '../../src/client.ts'
import { FrameError, decodeFrame, nextChunk, type Frame } from '../../src/frames.ts'
import { muteQueries } from '../../src/mute-queries.ts'
import type { Launch } from '../../src/protocol.gen.ts'
import { compareTerminals } from '../fidelity/compare.ts'
import { Raw, buildDaemon, connect, sleep, startDaemon, until, type Daemon } from './daemon.ts'

let d: Daemon

before(async () => {
  buildDaemon()
  d = await startDaemon()
}, { timeout: 600_000 })

after(() => d?.stop())

const cat: Launch = { kind: 'command', argv: ['cat'] }

function xterm(cols: number, rows: number): Terminal {
  const t = new headless.Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true })
  t.loadAddon(new unicode11.Unicode11Addon())
  t.unicode.activeVersion = '11'
  muteQueries(t)
  return t
}

/** Draws one terminal's frames as a client does; counts gaps. */
function draw(c: Client, terminal: number, cols = 80, rows = 24) {
  const term = xterm(cols, rows)
  let last = -1
  let gaps = 0
  let text = ''
  c.onFrame((f: Frame) => {
    if (f.terminal !== terminal) return
    if (f.kind === 'snapshot') {
      term.reset()
      term.resize(f.cols, f.rows)
      text = ''
    } else {
      if (last >= 0 && f.chunk !== nextChunk(last)) gaps++
      text += new TextDecoder().decode(f.bytes)
    }
    term.write(f.bytes)
    last = f.chunk
  })
  return {
    term,
    gaps: () => gaps,
    text: () => text,
    drawn: () => new Promise<void>((r) => term.write('', r)),
  }
}

describe('what clients draw', { timeout: 60_000 }, () => {
  it('three clients typing into one cat all see the same bytes in order', async () => {
    // Three owner connections: guests only watch.
    const [a, b, w] = [await connect(d.url, d.tokens.owner), await connect(d.url, d.tokens.owner), await connect(d.url, d.tokens.owner)]
    const t = (await a.call('terminal.open', { project: d.projects.p1, launch: cat, cols: 80, rows: 24 })).terminal
    const views = [a, b, w].map((c) => draw(c, t))
    for (const c of [a, b, w]) await c.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    const typists = [a, b, w]
    for (let i = 0; i < 300; i++) {
      const who = typists[i % 3]!
      await who.call('terminal.input', { terminal: t, data: `${'abc'[i % 3]}${i % 10}` })
      if (i % 20 === 19) await who.call('terminal.input', { terminal: t, data: '\r' })
    }
    await a.call('terminal.input', { terminal: t, data: '\rEND\r' })
    await until('all three saw the end twice', () => views.every((v) => v.text().split('END').length >= 3))
    const texts = views.map((v) => v.text())
    assert.equal(texts[1], texts[0])
    assert.equal(texts[2], texts[0])
    assert.ok(texts[0]!.includes('a0b1c2a3'), 'keys in the order they were sent')
    assert.deepEqual(views.map((v) => v.gaps()), [0, 0, 0])
    await a.call('terminal.close', { terminal: t })
    for (const c of [a, b, w]) c.close()
  })

  it('a client that reconnects mid-flood draws what a client that stayed draws', async () => {
    const stay = await connect(d.url, d.tokens.owner)
    const script = 'i=0; while [ $i -lt 3000 ]; do printf "\\033[3%dmline %d \\033[1m%s\\033[0m\\n" $((i%8)) $i "$(date +%N)"; i=$((i+1)); done; echo FLOOD-END; sleep 60'
    const launch: Launch = { kind: 'command', argv: ['/bin/sh', '-c', script] }
    const t = (await stay.call('terminal.open', { project: d.projects.p1, launch, cols: 80, rows: 24 })).terminal
    const stayed = draw(stay, t)
    await stay.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    let leaver = await connect(d.url, d.tokens.reader)
    draw(leaver, t)
    await leaver.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    await sleep(150)
    leaver.close()
    await sleep(100)
    leaver = await connect(d.url, d.tokens.reader)
    const back = draw(leaver, t)
    await leaver.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    await until('flood end in both', () => stayed.text().includes('FLOOD-END') && back.text().includes('FLOOD-END'), 30_000)
    await sleep(300)
    await stayed.drawn()
    await back.drawn()
    assert.deepEqual(compareTerminals(stayed.term, back.term), [])
    assert.equal(back.gaps(), 0)
    await stay.call('terminal.close', { terminal: t })
    stay.close()
    leaver.close()
  })

  it("puts the attach result's size in the snapshot frame's bytes 9-12", async () => {
    const owner = await connect(d.url, d.tokens.owner)
    const t = (await owner.call('terminal.open', { project: d.projects.p1, launch: cat, cols: 97, rows: 31 })).terminal
    const r = await Raw.connect(d.url, d.tokens.owner)
    const { msg } = await r.request('terminal.attach', { terminal: t, cols: 50, rows: 10 })
    const result = (msg as unknown as { result: { cols: number; rows: number } }).result
    await until('snapshot', () => r.log.some((m) => m.kind === 'binary'))
    const raw = r.log.find((m) => m.kind === 'binary') as { frame: Frame }
    assert.deepEqual([result.cols, result.rows], [97, 31], 'the terminal keeps its size; attach takes nothing')
    assert.equal(raw.frame.kind, 'snapshot')
    assert.deepEqual([(raw.frame as { cols: number }).cols, (raw.frame as { rows: number }).rows], [97, 31])
    r.ws.close()
    await owner.call('terminal.close', { terminal: t })
    owner.close()
  })

  it('refuses frames shorter than their header, and unknown kinds', () => {
    for (let n = 0; n < 9; n++) assert.throws(() => decodeFrame(new Uint8Array(n)), FrameError, `${n} bytes`)
    assert.throws(() => decodeFrame(new Uint8Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 80, 0])), FrameError, 'short snapshot')
    assert.throws(() => decodeFrame(new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 1])), FrameError, 'kind 2')
    const f = decodeFrame(new Uint8Array([0, 0xff, 0xff, 0xff, 0xff, 0x80, 0, 0, 1, 65]))
    assert.deepEqual([f.kind, f.terminal, f.chunk, [...f.bytes]], ['output', 0xffffffff, 0x80000001, [65]])
  })
})
