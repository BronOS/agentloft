import { test } from 'node:test'
import assert from 'node:assert/strict'
import headless from '@xterm/headless'
import type { Terminal as BrowserTerminal } from '@xterm/xterm'
import { muteQueries } from '../src/mute-queries.ts'

const { Terminal } = headless

function replies(sequences: string[], mute: boolean): Promise<string[]> {
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
  if (mute) muteQueries(term as unknown as BrowserTerminal)
  const out: string[] = []
  term.onData((d) => out.push(d))
  for (const q of sequences) term.write(q)
  return new Promise((resolve) => term.write('', () => setTimeout(() => resolve(out), 10)))
}

const QUERIES = ['\x1b[c', '\x1b[0c', '\x1b[>c', '\x1b[5n', '\x1b[6n', '\x1b[?6n', '\x1b[?2004$p', '\x1b[4$p', '\x1b]10;?\x07', '\x1b]11;?\x1b\\', '\x1b]12;?\x07', '\x1bP$qm\x1b\\', '\x1bP$q"p\x1b\\']

test('unmuted, xterm.js answers the queries itself (why muting exists)', async () => {
  assert.ok((await replies(QUERIES, false)).length >= 5)
})

test('muted, no query produces input', async () => {
  assert.deepEqual(await replies(QUERIES, true), [])
})

test('muting leaves ordinary output alone', async () => {
  const term = new Terminal({ cols: 20, rows: 2, allowProposedApi: true })
  muteQueries(term as unknown as BrowserTerminal)
  await new Promise<void>((r) => term.write('hi\x1b[2;1Hthere', r))
  assert.equal(term.buffer.active.getLine(0)?.translateToString(true), 'hi')
  assert.equal(term.buffer.active.getLine(1)?.translateToString(true), 'there')
})
