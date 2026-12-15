// The daemon answers the program's queries as xterm.js 6 does, and a muted xterm.js answers none of them.

import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

import headless from '@xterm/headless'

import { muteQueries } from '../../src/mute-queries.ts'
import { buildTools, root, write } from './harness.ts'

const tool = join(root, 'target', 'debug', 'fidelity-snapshot')

/** Each query, in states that change its answer. */
const cases: Record<string, string> = {
  'DA1': '\x1b[c\x1b[0c',
  'DA2': '\x1b[>c\x1b[>0c',
  'DSR 5': '\x1b[5n',
  'DSR 6': 'abc\x1b[3;7H\x1b[6n',
  'DSR 6, wrap pending': 'x'.repeat(20) + '\x1b[6n',
  'DSR 6, origin mode': '\x1b[2;4r\x1b[?6h\x1b[2;2H\x1b[6n',
  'DECXCPR': '\x1b[2;3H\x1b[?6n',
  'DECRQM, modes reset': [1, 6, 7, 9, 12, 25, 45, 47, 66, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016, 1047, 1049, 2004, 2026, 2027]
    .map((m) => `\x1b[?${m}$p`)
    .join(''),
  'DECRQM, modes set': '\x1b[?1h\x1b=\x1b[?1002h\x1b[?1006h\x1b[?1004h\x1b[?2004h\x1b[?2026h\x1b[?7l\x1b[?25l\x1b[4h' +
    [1, 7, 25, 66, 1000, 1002, 1004, 1006, 2004, 2026].map((m) => `\x1b[?${m}$p`).join('') + '\x1b[4$p\x1b[20$p',
  'DECRQM, alternate screen': '\x1b[?1049h\x1b[?47$p\x1b[?1047$p\x1b[?1049$p',
  'DECRQM, other modes': [2, 12, 20].map((m) => `\x1b[${m}$p`).join('') +
    [8, 67, 1048].map((m) => `\x1b[?${m}$p`).join('') +
    '\x1b[20h\x1b[20$p\x1b[?1048h\x1b[?1048$p\x1b[?67h\x1b[?67$p\x1b[?8l\x1b[?8$p' +
    '\x1b[?45$p\x1b[?1016$p\x1b[?45h\x1b[?45$p\x1b[?1000h\x1b[?1016h\x1b[?1016$p\x1b[?1006$p',
  'DECRQSS': '\x1b[2;4r\x1bP$qr\x1b\\\x1bP$qm\x1b\\\x1bP$q q\x1b\\\x1bP$q"q\x1b\\\x1bP$q"p\x1b\\\x1bP$qzz\x1b\\',
  'cursor blink and style, apart': '\x1b[?12$p\x1bP$q q\x1b\\\x1b[5 q\x1b[?12$p\x1bP$q q\x1b\\' +
    '\x1b[?12h\x1b[?12$p\x1bP$q q\x1b\\\x1b[2 q\x1b[?12$p\x1b[0 q\x1bc\x1b[?12$p\x1b[?12l\x1b[?12$p',
  'unanswered: kitty keyboard and XTVERSION': '\x1b[?u\x1b[>q\x1b[>0q',
}

function daemonReplies(stream: string): string {
  return execFileSync(tool, ['--replies', '20', '5'], { input: stream, timeout: 30_000 }).toString('latin1')
}

async function xtermReplies(stream: string, muted: boolean): Promise<string> {
  const t = new headless.Terminal({ cols: 20, rows: 5, allowProposedApi: true })
  if (muted) muteQueries(t)
  let out = ''
  t.onData((d) => (out += d))
  await write(t, stream)
  t.dispose()
  return out
}

describe('query answers', () => {
  before(buildTools, { timeout: 600_000 })
  for (const [name, stream] of Object.entries(cases)) {
    it(`${name}: the daemon answers as xterm.js 6 does`, { timeout: 30_000 }, async () => {
      assert.equal(JSON.stringify(daemonReplies(stream)), JSON.stringify(await xtermReplies(stream, false)))
    })
    it(`${name}: a muted xterm.js answers nothing`, { timeout: 30_000 }, async () => {
      assert.equal(await xtermReplies(stream, true), '')
    })
  }
  it('colour queries reach no handler of a muted xterm.js, and colour settings still do', { timeout: 30_000 }, async () => {
    const t = new headless.Terminal({ cols: 20, rows: 5, allowProposedApi: true })
    const seen: string[] = []
    // Registered first, so it runs only if the mute's handlers pass a sequence on.
    for (const which of [10, 11, 12]) t.parser.registerOscHandler(which, (data) => (seen.push(`${which};${data}`), true))
    muteQueries(t)
    await write(t, '\x1b]10;?\x07\x1b]11;?\x1b\\\x1b]12;?\x07\x1b]10;?;?\x07')
    assert.deepEqual(seen, [])
    await write(t, '\x1b]11;#102030\x07')
    assert.deepEqual(seen, ['11;#102030'])
    t.dispose()
  })
  it('palette queries reach no handler of a muted xterm.js, and palette settings still do', { timeout: 30_000 }, async () => {
    // The browser's xterm.js answers `OSC 4 ; n ; ?` (the headless one does not): a page would type the reply.
    const t = new headless.Terminal({ cols: 20, rows: 5, allowProposedApi: true })
    const seen: string[] = []
    t.parser.registerOscHandler(4, (data) => (seen.push(data), true))
    muteQueries(t)
    await write(t, '\x1b]4;1;?\x07\x1b]4;1;?;2;?\x1b\\\x1b]4;1;#102030;2;?\x07')
    assert.deepEqual(seen, [])
    await write(t, '\x1b]4;1;#102030;2;rgb:10/20/30\x07')
    assert.deepEqual(seen, ['1;#102030;2;rgb:10/20/30'])
    t.dispose()
  })
  it('each colour query form: the mute swallows exactly what the daemon answers, a reply per slot asked', { timeout: 30_000 }, async () => {
    // [the OSC's data, the slots it asks]
    const forms: [string, number[]][] = [
      ['10;?', [10]],
      ['11;?', [11]],
      ['12;?', [12]],
      ['10;?;?', [10, 11]],
      ['10;?;?;?', [10, 11, 12]],
      ['10;?;?;?;?', [10, 11, 12]],
      ['11;?;?', [11, 12]],
      ['12;?;?', [12]],
      ['10;red;?', [11]],
      ['10;#102030;?;?', [11, 12]],
      ['10;?;#102030', [10]],
      [`10;${'x'.repeat(40)};?`, [11]],
      ['10;rgb:ffff/ffff/ffff;rgb:0000/0000/0000;?', [12]],
      ['12;red;?', []],
      ['11;#102030', []],
      ['10;??', []],
      ['10;', []],
    ]
    for (const [data, slots] of forms) {
      const t = new headless.Terminal({ cols: 20, rows: 5, allowProposedApi: true })
      let seen = false
      for (const which of [10, 11, 12]) t.parser.registerOscHandler(which, () => ((seen = true), true))
      muteQueries(t)
      await write(t, `\x1b]${data}\x07`)
      t.dispose()
      const reply = daemonReplies(`\x1b]${data}\x07`)
      const answered = [...reply.matchAll(/\x1b\](\d+);rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}\x07/g)]
      assert.equal(answered.map((m) => m[0]).join(''), reply, `${data}: only colour replies`)
      assert.deepEqual(answered.map((m) => Number(m[1])), slots, `${data}: the daemon answers the slots asked`)
      assert.equal(!seen, slots.length > 0, `${data}: swallowed exactly when answered`)
    }
  })
  it('palette queries are not answered by the daemon', { timeout: 30_000 }, () => {
    assert.equal(daemonReplies('\x1b]4;1;?\x07\x1b]4;1;?;2;?\x1b\\'), '')
  })
  it('colour queries are answered with the default theme, though xterm.js 6 answers none', { timeout: 30_000 }, () => {
    assert.equal(daemonReplies('\x1b]11;?\x07\x1b]10;?\x1b\\'), '\x1b]11;rgb:0000/0000/0000\x07\x1b]10;rgb:ffff/ffff/ffff\x1b\\')
  })
})
