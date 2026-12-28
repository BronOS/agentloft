import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { BrowserWindow, Session, WebContents } from 'electron'
import { ACT_MS, guardDownloads, isOwn, MOST, RATE, RATE_MS, safeName, watchActs } from '../src/main/downloads.ts'

const ORIGIN = 'https://far.example'
const TOKEN = 'aB3-_'.repeat(8) + 'xyz'
const URL_OK = `${ORIGIN}/d/${TOKEN}`

type Over = { url?: string; from?: string; chain?: string[]; name?: string; size?: number }

function world(elsewhere = true, origin: string | null = ORIGIN) {
  const session = new EventEmitter()
  const told: string[] = []
  const page = Object.assign(new EventEmitter(), { send: (channel: string, token: string) => void told.push(`${channel} ${token}`) })
  const hidden = new EventEmitter()
  const window = { isDestroyed: () => false } as BrowserWindow
  const said: string[] = []
  const w = { now: 100_000, shown: Promise.resolve() as Promise<unknown> }
  for (const p of [page, hidden]) watchActs(p as unknown as WebContents, () => w.now)
  guardDownloads(session as unknown as Session, {
    origin: () => origin,
    window: (wc) => ((wc as unknown) === page ? window : null),
    elsewhere,
    folder: () => '/home/me/Downloads',
    say: (_w, message, detail) => (said.push(`${message}: ${detail}`), w.shown),
    now: () => w.now,
  })
  const press = (on: EventEmitter = page) => on.emit('before-mouse-event', {}, { type: 'mouseDown' })
  /** One download the session is told of: the dialog's start, or null when it is refused. */
  const offer = (o: Over = {}, on: EventEmitter | null = page) => {
    const it = Object.assign(new EventEmitter(), {
      path: null as string | null,
      cancelled: false,
      got: 0,
      getURL: () => o.url ?? URL_OK,
      getURLChain: () => o.chain ?? [o.url ?? URL_OK],
      getInitiatorOrigin: () => o.from ?? ORIGIN,
      getFilename: () => o.name ?? 'a.pdf',
      getTotalBytes: () => o.size ?? 10,
      getReceivedBytes: () => it.got,
      setSaveDialogOptions: (s: { defaultPath: string }) => void (it.path = s.defaultPath),
      cancel: () => {
        it.cancelled = true
        it.emit('done', {}, 'cancelled')
      },
    })
    let refused = false
    session.emit('will-download', { preventDefault: () => void (refused = true) }, it, on)
    assert.equal(refused, it.path === null, 'refused, or asked where to save it')
    return refused ? null : it
  }
  const settle = () => new Promise((done) => setImmediate(done))
  return Object.assign(w, { page, hidden, said, told, press, offer, settle })
}

test('a file of its own daemon, right after a press, goes to the save dialog', () => {
  for (const elsewhere of [true, false]) {
    const w = world(elsewhere)
    w.press()
    w.now += ACT_MS
    assert.equal(w.offer()!.path, '/home/me/Downloads/a.pdf')
    assert.deepEqual(w.said, [])
  }
})

test('only the address of a download, on its own origin, asked for by its own page', () => {
  const item = (o: Over = {}) => ({ getURL: () => o.url ?? URL_OK, getURLChain: () => o.chain ?? [URL_OK], getInitiatorOrigin: () => o.from ?? ORIGIN })
  assert.equal(isOwn(item(), ORIGIN), true)
  assert.equal(isOwn(item(), null), false, 'while the daemon is not confirmed')
  for (const url of [
    `https://other.example/d/${TOKEN}`,
    `http://far.example/d/${TOKEN}`,
    `https://far.example:8443/d/${TOKEN}`,
    `https://me@far.example/d/${TOKEN}`,
    `https://far.example.evil.example/d/${TOKEN}`,
    `${URL_OK}?x=1`,
    `${URL_OK}#x`,
    `${URL_OK}/x`,
    `${URL_OK}a`,
    `${ORIGIN}/d/short`,
    `${ORIGIN}/d//${TOKEN.slice(1)}`,
    `${ORIGIN}/v/${TOKEN}`,
    `${ORIGIN}/x/d/${TOKEN}`,
    `blob:${ORIGIN}/${TOKEN}`,
    'data:text/plain,x',
    'file:///etc/passwd',
    '',
  ])
    assert.equal(isOwn(item({ url }), ORIGIN), false, url)
  assert.equal(isOwn(item({ chain: [`${ORIGIN}/go`, URL_OK] }), ORIGIN), false, 'after a redirect')
  for (const from of ['null', '', 'https://other.example']) assert.equal(isOwn(item({ from }), ORIGIN), false, `from ${from}`)
  // And the session's rule asks it.
  const w = world()
  w.press()
  assert.equal(w.offer({ from: 'null' }), null)
  assert.deepEqual(w.said, [])
})

test('only after a press in that window, one download a press, and a window nobody sees gets none', () => {
  const w = world(false)
  assert.equal(w.offer(), null, 'no press at all')
  w.press()
  w.now += ACT_MS + 1
  assert.equal(w.offer(), null, 'too long ago')
  w.page.emit('before-mouse-event', {}, { type: 'mouseMove' })
  for (const k of [{ type: 'keyUp', key: 'Enter' }, { type: 'keyDown', key: 'a' }, { type: 'keyDown', key: 'Enter', isAutoRepeat: true }]) w.page.emit('before-input-event', {}, k)
  assert.equal(w.offer(), null, 'nothing that presses a button')
  w.page.emit('before-input-event', {}, { type: 'keyDown', key: 'Enter', isAutoRepeat: false })
  assert.ok(w.offer())
  assert.equal(w.offer(), null, 'that press is spent')
  w.press(w.hidden)
  assert.equal(w.offer({}, w.hidden), null)
  assert.equal(w.offer({}, null), null)
  assert.deepEqual(w.said, [], 'a page cannot make the app talk')
})

test('a page hears that its download was not taken for want of a press, and no other page does', () => {
  const w = world()
  assert.equal(w.offer(), null)
  assert.deepEqual(w.told.splice(0), [`agentloft:downloadRefused ${TOKEN}`])
  assert.equal(w.offer({ from: 'null' }), null)
  assert.equal(w.offer({}, w.hidden), null)
  w.press()
  assert.ok(w.offer())
  assert.deepEqual(w.told, [])
})

test('elsewhere: one at a time, and three in ten seconds, said in words', async () => {
  const w = world()
  const one = () => (w.press(), w.offer())
  const first = one()!
  assert.equal(one(), null)
  assert.match(w.said.splice(0).join(), /^“a\.pdf” was not downloaded: Another download from that computer is still running/)
  first.emit('done', {}, 'completed')
  await w.settle()
  for (let i = 1; i < RATE; i++) one()!.emit('done', {}, 'completed')
  assert.equal(one(), null)
  assert.match(w.said.splice(0).join(), /several downloads in a few seconds/)
  await w.settle()
  w.now += RATE_MS
  assert.ok(one())
})

test('here there is no such limit', () => {
  const w = world(false)
  for (let i = 0; i < 6; i++) {
    w.press()
    const it = w.offer({ size: MOST * 2 })!
    it.got = MOST * 2
    it.emit('updated', {}, 'progressing')
    assert.equal(it.cancelled, false)
  }
  assert.deepEqual(w.said, [])
})

test('elsewhere: 4 GB at most, by what it says and by what comes', async () => {
  const w = world()
  w.press()
  assert.equal(w.offer({ size: MOST + 1 }), null)
  assert.match(w.said.splice(0).join(), /over 4 GB/)
  await w.settle()
  // It says nothing of its size.
  w.press()
  const it = w.offer({ size: 0 })!
  it.got = MOST
  it.emit('updated', {}, 'progressing')
  assert.equal(it.cancelled, false)
  it.got = MOST + 1
  it.emit('updated', {}, 'progressing')
  assert.equal(it.cancelled, true)
  assert.match(w.said.join(), /over 4 GB/)
})

test('one word at a time, however often the page asks', () => {
  const w = world()
  w.shown = new Promise(() => {})
  for (let i = 0; i < 4; i++) {
    w.press()
    w.offer({ size: MOST + 1 })
  }
  assert.equal(w.said.length, 1)
})

test('one that broke off is given up: its address works once', () => {
  const w = world(false)
  w.press()
  const it = w.offer()!
  it.emit('updated', {}, 'interrupted')
  assert.equal(it.cancelled, true)
})

test('a name is one plain line, no folder, not hidden, and keeps its ending', () => {
  for (const [given, want] of [
    ['report.pdf', 'report.pdf'],
    ['Отчёт "1".md', 'Отчёт "1".md'],
    ['../../.zshrc', '_.._.zshrc'],
    ['.bashrc', 'bashrc'],
    ['..', 'download'],
    ['', 'download'],
    ['a/b\\c:d.txt', 'a_b_c_d.txt'],
    ['fdp\u202Eexe.app', 'fdpexe.app'],
    ['a\n\u0000\u2028b\u200B.txt', 'ab.txt'],
  ] as const)
    assert.equal(safeName(given), want, JSON.stringify(given))
  const long = safeName('я'.repeat(400) + '.zip')
  assert.ok(Buffer.byteLength(long) <= 200 && /^я+\.zip$/.test(long), long)
  assert.ok(Buffer.byteLength(safeName('a.' + 'b'.repeat(900))) <= 200)
})
