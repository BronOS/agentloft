// Black-box checks of the terminal methods over the wire, against the real daemon binary and real ptys: the grant
// matrix (who may do what to which terminal, and that a foreign terminal is refused exactly as an unknown one), the
// handler rules, the child environment, the size owner seen from inside the pty, and the order of frames.

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { Client, ProtocolError } from '../../src/client.ts'
import { nextChunk } from '../../src/frames.ts'
import type { Launch, TerminalSizeData } from '../../src/protocol.gen.ts'
import { Raw, buildDaemon, collect, connect, sleep, startDaemon, until, type Daemon } from './daemon.ts'
import { guestToken } from '../sign-in.ts'

let d: Daemon

before(async () => {
  buildDaemon()
  d = await startDaemon()
}, { timeout: 600_000 })

after(() => d?.stop())

type Outcome = { ok: true } | { ok: false; code: string; message: string }

async function outcome(p: Promise<unknown>): Promise<Outcome> {
  try {
    await p
    return { ok: true }
  } catch (e) {
    if (!(e instanceof ProtocolError)) throw e
    return { ok: false, code: e.code, message: e.message }
  }
}

/** Calls through the client without its types: this is what any client may send. */
function raw(c: Client, method: string, params: unknown): Promise<unknown> {
  return (c as unknown as { call(m: string, p: unknown): Promise<unknown> }).call(method, params)
}

async function open(c: Client, project: string, argv: string[], cols = 80, rows = 24): Promise<number> {
  return (await c.call('terminal.open', { project, launch: { kind: 'command', argv }, cols, rows })).terminal
}

const cat: Launch = { kind: 'command', argv: ['cat'] }

describe('grants (every principal, every method, own, foreign and unknown terminals)', { timeout: 60_000 }, () => {
  it('matches the grant table, and refuses a foreign terminal exactly as an unknown one', async () => {
    const owner = await connect(d.url, d.tokens.owner)
    const own = await open(owner, d.projects.p1, ['cat'])
    const foreign = await open(owner, d.projects.p2, ['cat'])
    const unknown = 99_999
    // What each principal may do to a terminal of its own project (p1). Close is checked on its own below. Guests
    // only watch: they attach, report a viewport and detach, but never type or take the size.
    const may: Record<string, Record<string, boolean>> = {
      owner: { attach: true, viewport: true, input: true, fit: true, detach: true },
      reader: { attach: true, viewport: true, input: false, fit: false, detach: true },
      // The guest of p2: the same rights on p2's terminal, none on p1's.
      strangerR: { attach: true, viewport: true, input: false, fit: false, detach: true },
    }
    const params = (terminal: number): Record<string, unknown> => ({
      attach: { terminal, cols: 80, rows: 24 },
      viewport: { terminal, cols: 80, rows: 24 },
      input: { terminal, data: 'q' },
      fit: { terminal },
      detach: { terminal },
    })
    for (const [token, rights] of Object.entries(may)) {
      const c = token === 'owner' ? owner : await connect(d.url, d.tokens[token as keyof Daemon['tokens']])
      const [mine, theirs] = token.startsWith('stranger') ? [foreign, own] : [own, foreign]
      for (const method of ['attach', 'viewport', 'input', 'fit', 'detach']) {
        const onOwn = await outcome(raw(c, `terminal.${method}`, params(mine)[method]))
        const onForeign = await outcome(raw(c, `terminal.${method}`, params(theirs)[method]))
        const onUnknown = await outcome(raw(c, `terminal.${method}`, params(unknown)[method]))
        assert.deepEqual(onUnknown.ok ? 'ok' : onUnknown.code, 'refused', `${token} ${method} on an unknown terminal`)
        if (rights[method]) {
          assert.ok(onOwn.ok, `${token} ${method} on its own terminal: ${JSON.stringify(onOwn)}`)
        } else {
          assert.deepEqual(onOwn, onUnknown, `${token} ${method} on its own terminal`)
        }
        if (token === 'owner') assert.ok(onForeign.ok, `owner ${method} on p2's terminal: ${JSON.stringify(onForeign)}`)
        else assert.deepEqual(onForeign, onUnknown, `${token} ${method}: foreign and unknown must answer the same`)
      }
      // No guest opens or closes a terminal, or changes its project; the owner may.
      if (token !== 'owner') {
        const ownProject = token.startsWith('stranger') ? d.projects.p2 : d.projects.p1
        const openOwn = await outcome(c.call('terminal.open', { project: ownProject, launch: cat, cols: 80, rows: 24 }))
        assert.equal(openOwn.ok ? 'ok' : openOwn.code, 'refused', `${token} open`)
        const updateOwn = await outcome(c.call('project.update', { project: ownProject, name: 'Mine now' }))
        assert.equal(updateOwn.ok ? 'ok' : updateOwn.code, 'refused', `${token} project.update`)
        const closeOwn = await outcome(c.call('terminal.close', { terminal: mine }))
        const closeUnknown = await outcome(c.call('terminal.close', { terminal: unknown }))
        assert.equal(closeOwn.ok ? 'ok' : closeOwn.code, 'refused', `${token} close`)
        assert.deepEqual(closeOwn, closeUnknown, `${token} close: own and unknown must answer the same`)
        c.close()
      }
    }
    // The terminal survived every guest's close.
    assert.ok((await outcome(owner.call('terminal.attach', { terminal: own, cols: 80, rows: 24 }))).ok)
    await owner.call('terminal.close', { terminal: own })
    await owner.call('terminal.close', { terminal: foreign })
    owner.close()
  })

  it('refuses an unknown project, and a guest learns nothing from unknown against foreign', async () => {
    const owner = await connect(d.url, d.tokens.owner)
    const unknownOpen = await outcome(owner.call('terminal.open', { project: 'nope', launch: cat, cols: 80, rows: 24 }))
    assert.equal(unknownOpen.ok ? 'ok' : unknownOpen.code, 'refused')
    // A project is added only on a folder that exists; this one's folder is deleted after.
    const gone = join(d.dir, 'gone')
    mkdirSync(gone)
    const p3 = (await owner.call('project.add', { folder: gone })).id
    rmSync(gone, { recursive: true })
    const noFolder = await outcome(owner.call('terminal.open', { project: p3, launch: cat, cols: 80, rows: 24 }))
    assert.equal(noFolder.ok ? 'ok' : noFolder.code, 'failed', 'a project whose folder is gone')
    for (const token of ['reader', 'strangerR'] as const) {
      const c = await connect(d.url, d.tokens[token])
      const foreignProject = token === 'strangerR' ? d.projects.p1 : d.projects.p2
      for (const [method, p] of [
        ['terminal.open', (project: string) => ({ project, launch: cat, cols: 80, rows: 24 })],
        ['project.update', (project: string) => ({ project, name: 'x' })],
      ] as const) {
        const a = await outcome(raw(c, method, p(foreignProject)))
        const b = await outcome(raw(c, method, p('nope')))
        assert.equal(a.ok ? 'ok' : a.code, 'refused', `${token} ${method}`)
        assert.deepEqual(a, b, `${token} ${method}: foreign and unknown project answer the same`)
      }
      c.close()
    }
    owner.close()
  })

  it('logs every refusal to the access log', async () => {
    const refusals = () => {
      const log = join(d.data, 'access.log')
      if (!existsSync(log)) return 0
      return readFileSync(log, 'utf8')
        .split('\n')
        .filter((l) => l && JSON.parse(l).event === 'refused').length
    }
    // A guest of its own: refusals are rate-limited per identity, and the reader spent its burst on the grants above.
    const owner = await connect(d.url, d.tokens.owner)
    const fresh = await guestToken(owner, d.projects.p1)
    owner.close()
    const before = refusals()
    const c = await connect(d.url, fresh)
    await outcome(c.call('terminal.input', { terminal: 77_777, data: 'x' }))
    c.close()
    await until('access line', () => refusals() > before)
  })
})

describe('handler rules over the wire', { timeout: 60_000 }, () => {
  it('answers attach first, bad sizes and oversized input', async () => {
    const owner = await connect(d.url, d.tokens.owner)
    const t = await open(owner, d.projects.p1, ['cat'])
    for (const method of ['terminal.input', 'terminal.fit', 'terminal.viewport']) {
      const o = await outcome(raw(owner, method, { terminal: t, data: 'x', cols: 80, rows: 24 }))
      assert.deepEqual(o.ok ? 'ok' : [o.code, o.message], ['failed', 'failed: attach first'], method)
    }
    for (const [cols, rows] of [
      [0, 24],
      [80, 0],
      [1001, 24],
      [80, 1001],
    ] as const) {
      const o = await outcome(owner.call('terminal.attach', { terminal: t, cols, rows }))
      assert.equal(o.ok ? 'ok' : o.code, 'badParams', `attach ${cols}x${rows}`)
    }
    await owner.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    const big = await outcome(owner.call('terminal.input', { terminal: t, data: 'x'.repeat(64 * 1024 + 1) }))
    assert.equal(big.ok ? 'ok' : big.code, 'badParams')
    await owner.call('terminal.close', { terminal: t })
    owner.close()
  })

  it('never reuses a terminal id', async () => {
    const owner = await connect(d.url, d.tokens.owner)
    const ids: number[] = []
    for (let i = 0; i < 3; i++) {
      const t = await open(owner, d.projects.p1, ['cat'])
      ids.push(t)
      await owner.call('terminal.close', { terminal: t })
      await sleep(100)
    }
    assert.equal(new Set(ids).size, 3, `ids ${ids}`)
    owner.close()
  })

  it('shows a program exit to a late viewer, keeps it attachable, and refuses input to it', async () => {
    const owner = await connect(d.url, d.tokens.owner)
    await owner.call('settings.set', { key: 'closeOnExit', value: 'never' }) // the exited tab stays
    const t = await open(owner, d.projects.p1, ['/bin/sh', '-c', 'exit 3'])
    await sleep(500)
    // Its end is its tab's state: a client that comes later reads it in the snapshot.
    const tab = (await owner.sync()).tabs.find((x) => x.terminal === t)
    assert.deepEqual(tab?.state, { kind: 'exited', code: 3, closed: false })
    await owner.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    const o = await outcome(owner.call('terminal.input', { terminal: t, data: 'x' }))
    assert.deepEqual(o.ok ? 'ok' : [o.code, o.message], ['failed', 'failed: terminal exited'])
    await owner.call('terminal.close', { terminal: t })
    await owner.call('settings.set', { key: 'closeOnExit', value: 'success' })
    owner.close()
  })

  it('tells every viewer, a guest included, when a terminal is closed; then it is unknown', async () => {
    // Ten rounds: the miss this guards against is a race, seen in about half of the rounds.
    const owner = await connect(d.url, d.tokens.owner)
    const reader = await connect(d.url, d.tokens.reader)
    const missed: string[] = []
    for (let round = 0; round < 10; round++) {
      const t = await open(owner, d.projects.p1, ['cat'])
      const seen = new Set<string>()
      const ended = (x: { terminal: number; state: { kind: string } }) => x.terminal === t && x.state.kind === 'exited'
      const offA = owner.on('terminal.changed', (x) => ended(x) && seen.add('owner'))
      const offB = reader.on('terminal.changed', (x) => ended(x) && seen.add('reader'))
      await owner.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
      await reader.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
      await owner.call('terminal.close', { terminal: t })
      await until('the close settles', () => seen.size === 2, 3000).catch(() => {})
      if (seen.size !== 2) missed.push(`round ${round}: only ${[...seen].join(',') || 'nobody'} told`)
      offA()
      offB()
      const again = await outcome(owner.call('terminal.attach', { terminal: t, cols: 80, rows: 24 }))
      assert.equal(again.ok ? 'ok' : again.code, 'refused', 'a closed terminal is unknown')
    }
    assert.deepEqual(missed, [], 'the end must reach every viewer on close')
    owner.close()
    reader.close()
  })
})

describe('the child environment and folder', { timeout: 60_000 }, () => {
  // Stopped here as well as in the test's `finally`: a test that times out never reaches its `finally`, and a daemon
  // still running would keep the whole run alive.
  let e: Daemon | undefined
  after(() => e?.stop())

  it('strips AGENTLOFT_*, sets TERM and COLORTERM, adds a UTF-8 locale, and starts in the project folder', async () => {
    e = await startDaemon({
      env: {
        PATH: '/usr/bin:/bin',
        HOME: '/nonexistent-qa-home',
        LANG: 'C',
        TERM: 'dumb',
        AGENTLOFT_TOKEN: 'must-not-leak',
        AGENTLOFT_ANYTHING: 'must-not-leak',
      },
    })
    try {
      const owner = await connect(e.url, e.tokens.owner)
      // Each program here may exit before the attach below; with the default, a clean exit would close its tab first.
      await owner.call('settings.set', { key: 'closeOnExit', value: 'never' })
      // Listened for before the open: the daemon may report a program's end before it answers the open that started it.
      const ended = new Set<number>()
      owner.on('terminal.changed', (x) => x.state.kind === 'exited' && ended.add(x.terminal))
      const out = async (argv: string[]): Promise<string> => {
        const t = await open(owner, e!.projects.p1, argv)
        const got = collect(owner, t)
        await owner.call('terminal.attach', { terminal: t, cols: 200, rows: 50 })
        await until(`the end of ${argv.join(' ')}`, () => ended.has(t))
        await sleep(100)
        return got.text()
      }
      const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '\n')
      const env = plain(await out(['/usr/bin/env']))
      // The child gets its own agent token and the daemon's data folder (so `aloft` in it reaches this daemon), and
      // nothing else of the daemon's environment.
      assert.match(env, /^AGENTLOFT_TOKEN=[A-Za-z0-9_-]{43}\r?$/m, env)
      assert.ok(env.split(/\r?\n/).includes(`AGENTLOFT_DATA_DIR=${e!.data}`), env)
      const rest = env.replace(/^AGENTLOFT_TOKEN=.*$/m, '').replace(`AGENTLOFT_DATA_DIR=${e!.data}`, '')
      assert.doesNotMatch(rest, /AGENTLOFT_/, env)
      assert.match(env, /^TERM=xterm-256color\r?$/m)
      assert.match(env, /^COLORTERM=truecolor\r?$/m)
      assert.match(env, /^HOME=\/nonexistent-qa-home\r?$/m, 'the rest of the environment passes through')
      const ctype = await out(['/bin/sh', '-c', 'locale | grep LC_CTYPE'])
      assert.match(ctype, /UTF-8/i, `with LANG=C the child gets a UTF-8 LC_CTYPE: ${ctype}`)
      const pwd = plain(await out(['/bin/pwd']))
      assert.match(pwd, new RegExp(`^${e.folders.p1}\\r?$`, 'm'), pwd)
      owner.close()
    } finally {
      e.stop()
      await e.exited
    }
  })
})

describe('the size owner, seen from inside the pty', { timeout: 60_000 }, () => {
  it('moves only on input or fit, stays when the owner leaves, and every viewer hears it', async () => {
    // a and b are two owner connections; c is a guest, who only watches.
    const a = await connect(d.url, d.tokens.owner)
    const b = await connect(d.url, d.tokens.owner)
    const c = await connect(d.url, d.tokens.reader)
    const t = await open(a, d.projects.p1, ['/bin/sh', '-c', 'while :; do stty size; sleep 0.05; done'])
    const views = [a, b, c].map((x) => collect(x, t))
    const sizes: Record<string, TerminalSizeData[]> = { a: [], b: [], c: [] }
    for (const [k, x] of [
      ['a', a],
      ['b', b],
      ['c', c],
    ] as const)
      x.on('terminal.size', (s) => s.terminal === t && sizes[k]!.push(s))
    // What the pty says its size is: the last `stty size` line printed after `since` chars of a's output.
    const ptySize = async (): Promise<string> => {
      const mark = views[0]!.text().length
      await until('a fresh stty line', () => /\d+ \d+\r?\n/.test(views[0]!.text().slice(mark + 1)))
      const lines = views[0]!.text().slice(mark).match(/\d+ \d+/g)!
      return lines[lines.length - 1]!
    }
    await a.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    await b.call('terminal.attach', { terminal: t, cols: 100, rows: 30 })
    await c.call('terminal.attach', { terminal: t, cols: 90, rows: 20 })
    assert.equal(await ptySize(), '24 80', 'attach takes nothing')
    await b.call('terminal.viewport', { terminal: t, cols: 120, rows: 40 })
    await c.call('terminal.viewport', { terminal: t, cols: 70, rows: 21 })
    await sleep(200)
    assert.equal(await ptySize(), '24 80', 'a viewport report takes nothing')
    // The guest can neither type nor fit: both are refused, and the size does not move.
    for (const [method, params] of [
      ['terminal.input', { terminal: t, data: ' ' }],
      ['terminal.fit', { terminal: t }],
    ] as const) {
      const o = await outcome(raw(c, method, params))
      assert.equal(o.ok ? 'ok' : o.code, 'refused', `a guest's ${method}`)
    }
    await sleep(200)
    assert.equal(await ptySize(), '24 80', "a guest's input or fit takes nothing")
    assert.deepEqual([...sizes['a']!, ...sizes['b']!, ...sizes['c']!], [], 'no size event')
    // b's typing takes the size, at its last reported viewport.
    await b.call('terminal.input', { terminal: t, data: ' ' })
    await sleep(200)
    assert.equal(await ptySize(), '40 120', 'input takes the size')
    for (const k of ['a', 'b', 'c']) {
      const last = sizes[k]!.at(-1)
      assert.deepEqual(last, { terminal: t, cols: 120, rows: 40, owner: b.connection }, `viewer ${k} told`)
    }
    // The guest still cannot take it.
    assert.equal((await outcome(c.call('terminal.fit', { terminal: t }))).ok, false)
    // The size owner's own viewport report resizes (it owns the size).
    await b.call('terminal.viewport', { terminal: t, cols: 110, rows: 35 })
    await sleep(200)
    assert.equal(await ptySize(), '35 110', "the owner's viewport moves the pty")
    // Fit by a: a takes it, at a's viewport.
    assert.deepEqual(await a.call('terminal.fit', { terminal: t }), { cols: 80, rows: 24 })
    await sleep(200)
    assert.equal(await ptySize(), '24 80')
    // The owner detaches: the size stays, nobody owns it.
    await a.call('terminal.detach', { terminal: t })
    await until('owner null', () => sizes['b']!.at(-1)?.owner === null)
    assert.equal(await (async () => {
      const mark = views[1]!.text().length
      await until('a fresh stty line', () => /\d+ \d+\r?\n/.test(views[1]!.text().slice(mark + 1)))
      return views[1]!.text().slice(mark).match(/\d+ \d+/g)!.at(-1)
    })(), '24 80', 'the size stays after the owner detaches')
    // b takes it, then disconnects: owner null again, size stays.
    await b.call('terminal.fit', { terminal: t })
    await until('b owns', () => sizes['c']!.at(-1)?.owner === b.connection)
    b.close()
    await until('owner null after b leaves', () => sizes['c']!.at(-1)?.owner === null)
    assert.deepEqual(sizes['c']!.at(-1), { terminal: t, cols: 110, rows: 35, owner: null })
    await a.call('terminal.close', { terminal: t })
    a.close()
    c.close()
  })

  it("never lets a guest's keys reach the program", async () => {
    const owner = await connect(d.url, d.tokens.owner)
    const reader = await connect(d.url, d.tokens.reader)
    const t = await open(owner, d.projects.p1, ['cat'])
    const seen = collect(owner, t)
    await owner.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    await reader.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    for (let i = 0; i < 5; i++) {
      const o = await outcome(reader.call('terminal.input', { terminal: t, data: 'XQX\r' }))
      assert.equal(o.ok ? 'ok' : o.code, 'refused')
    }
    await owner.call('terminal.input', { terminal: t, data: 'OK1\r' })
    await until('the marker twice (echo and cat)', () => seen.text().split('OK1').length >= 3)
    assert.doesNotMatch(seen.text(), /XQX/)
    await owner.call('terminal.close', { terminal: t })
    owner.close()
    reader.close()
  })
})

describe('frame order on one connection', { timeout: 60_000 }, () => {
  it('queues the attach response before its snapshot, then numbers output from the snapshot on; events count from 1', async () => {
    const owner = await connect(d.url, d.tokens.owner)
    const t = await open(owner, d.projects.p1, ['/bin/sh', '-c', 'seq 1 200000; sleep 1; stty cols 77; sleep 30'])
    await sleep(150) // mid-flood
    const r = await Raw.connect(d.url, d.tokens.owner)
    const { at, msg } = await r.request('terminal.attach', { terminal: t, cols: 80, rows: 24 })
    assert.equal(msg.type, 'response')
    const result = (msg as unknown as { result: { chunk: number } }).result
    const before = r.log.slice(0, at).filter((m) => m.kind === 'binary')
    assert.equal(before.length, 0, 'no binary frame for this terminal before the attach response')
    await sleep(300)
    // a resize by the owner mid-flood (input takes the size at this viewport)
    await r.request('terminal.viewport', { terminal: t, cols: 100, rows: 30 })
    await r.request('terminal.input', { terminal: t, data: '' })
    await until('flood done', () => r.log.filter((m) => m.kind === 'text' && m.msg.type === 'event').length > 0, 15_000)
    await sleep(1500)
    const frames = r.log.flatMap((m) => (m.kind === 'binary' ? [m.frame] : []))
    assert.equal(frames[0]!.kind, 'snapshot')
    assert.equal(frames[0]!.chunk, result.chunk)
    let gaps = 0
    let snapshots = 0
    for (let i = 1; i < frames.length; i++) {
      if (frames[i]!.kind === 'snapshot') snapshots++
      else if (frames[i]!.chunk !== nextChunk(frames[i - 1]!.chunk)) gaps++
    }
    assert.equal(gaps, 0, 'output chunks are contiguous')
    assert.equal(snapshots, 0, 'no resync for a reader that keeps up')
    const seqs = r.log.flatMap((m) => (m.kind === 'text' && m.msg.type === 'event' ? [m.msg.seq] : []))
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1), `event seq per connection from 1: ${seqs}`)
    r.ws.close()
    await owner.call('terminal.close', { terminal: t })
    owner.close()
  })

  it('closes a connection that sends a binary frame', async () => {
    const r = await Raw.connect(d.url, d.tokens.owner)
    r.ws.send(new Uint8Array([1, 2, 3]))
    const closed = await Promise.race([r.closed, sleep(3000).then(() => null)])
    assert.ok(closed, 'closed within 3 s')
  })
})
