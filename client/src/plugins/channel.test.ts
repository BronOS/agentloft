import { afterEach, describe, expect, it, vi } from 'vitest'
import { acts as windowActs } from './gesture.ts'
const system = vi.hoisted(() => ({ opens: false }))
vi.mock('../files/system.ts', () => ({
  get openInSystem() {
    return system.opens ? async () => {} : null
  },
}))
import { MAX_FILES, MAX_PATHS, MAX_PICTURE, openChannel, readPage, type FrameLike, type FromPage, type Inbox, type Init } from './channel.ts'
import { giveFrameFocus, giveStandInFocus, guardFrameFocus } from './frameFocus.ts'

const INIT: Init = {
  host: 'tab',
  width: 800,
  height: 600,
  from: { principal: 'owner' },
  theme: { name: 'hearth', scheme: 'light', colors: { '--al-bg': '#fff' }, mono: { family: 'Mono', size: 13 } },
  keys: { app: [], declared: [] },
  backend: 'up',
  blob: '/v/t/blob',
}

/** A frame whose window records what it is sent, and an inbox the test delivers to by hand. */
function rig(activation = false, focused = true) {
  const keys = { here: focused, crossed: false }
  const word = { isActive: activation, hasBeenActive: activation }
  const sent: { message: unknown; transfer?: Transferable[] }[] = []
  const win = {
    postMessage: (message: unknown, _o: string, transfer?: Transferable[]) => void sent.push(transfer ? { message, transfer } : { message }),
  }
  let onLoad: (() => void) | null = null
  const frame: FrameLike = {
    contentWindow: win,
    addEventListener: (_t, l) => void (onLoad = l),
    removeEventListener: () => void (onLoad = null),
  }
  let onMessage: ((e: MessageEvent) => void) | null = null
  const inbox: Inbox = {
    addEventListener: (_t, l) => void (onMessage = l),
    removeEventListener: () => void (onMessage = null),
  }
  const got: { m: FromPage; gesture: boolean }[] = []
  const acts: (number | undefined)[] = []
  let wake: (() => void) | null = null
  const arrives = () => new Promise<void>((res) => (wake = res))
  let left = 0
  const ch = openChannel({
    frame,
    nonce: 'n0nce',
    init: () => INIT,
    onMessage: (m, gesture, act) => {
      got.push({ m, gesture })
      acts.push(act)
      wake?.()
    },
    onLeft: () => void left++,
    inbox,
    activation: { userActivation: word as UserActivation },
    focused: () => keys.here,
    actedIn: () => word.isActive && keys.here,
    crossed: () => {
      if (!keys.crossed) return false
      keys.crossed = false
      return (keys.here = true)
    },
  })
  const ready = (source: unknown, nonce = 'n0nce') => onMessage?.({ source, data: { type: 'al-ready', nonce }, origin: 'null' } as unknown as MessageEvent)
  const load = () => onLoad?.()
  return { word, keys, ch, win, sent, got, acts, arrives, ready, load, left: () => left }
}

/** The page's end of the port the rig handed over. */
const pagePort = (sent: { transfer?: Transferable[] }[]) => sent[0]!.transfer![0] as MessagePort
const next = (p: MessagePort) =>
  new Promise<unknown>((res) => {
    p.addEventListener('message', (e) => res(e.data), { once: true })
    p.start()
  })

describe('the handshake', () => {
  it('a_ready_from_another_window_gets_no_port', () => {
    const r = rig()
    r.ready({ postMessage() {} })
    expect(r.sent).toEqual([])
    expect(r.ch.ready).toBe(false)
  })

  it('a_wrong_nonce_gets_no_port', () => {
    const r = rig()
    r.ready(r.win, 'other')
    expect(r.sent).toEqual([])
  })

  it('a_port_is_never_sent_twice', () => {
    const r = rig()
    r.ready(r.win)
    r.ready(r.win)
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]!.message).toEqual({ type: 'al-port', nonce: 'n0nce' })
    expect(r.ch.ready).toBe(true)
    r.ch.close()
  })

  it('the_first_port_message_is_init', async () => {
    const r = rig()
    r.ready(r.win)
    const p = pagePort(r.sent)
    const first = next(p)
    r.ch.send({ t: 'state', backend: 'down' })
    expect(await first).toEqual({ t: 'init', ...INIT })
    p.close()
    r.ch.close()
  })

  it('a_second_load_ends_the_instance', () => {
    const r = rig()
    r.load()
    r.ready(r.win)
    expect(r.left()).toBe(0)
    r.load()
    expect(r.left()).toBe(1)
    expect(r.ch.ready).toBe(false)
  })
})

describe('what a page sends', () => {
  it('gesture_is_the_clients_own', async () => {
    for (const active of [false, true]) {
      const r = rig(active)
      r.ready(r.win)
      const p = pagePort(r.sent)
      const arrived = r.arrives()
      // The page claims a gesture; only the client's reading counts.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      p.postMessage({ t: 'msg', data: { hi: 1 }, gesture: true })
      await arrived
      expect(r.got).toEqual([{ m: { t: 'msg', data: { hi: 1 } }, gesture: active }])
      expect(r.acts).toEqual([active ? expect.any(Number) : undefined])
      p.close()
      r.ch.close()
    }
  })

  it('a link is of the same press as the message before it, so that one press is not a link and a hand-over', async () => {
    const r = rig(true)
    r.ready(r.win)
    const p = pagePort(r.sent)
    const open = { t: 'act', id: 1, act: { kind: 'open', url: 'https://example.com/' } }
    for (const m of [{ t: 'msg', data: 1 }, open, { t: 'act', id: 2, act: { kind: 'sendToAgent' } }]) {
      const arrived = r.arrives()
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      p.postMessage(m)
      await arrived
    }
    expect(r.acts).toEqual([expect.any(Number), r.acts[0], undefined])
    p.close()
    r.ch.close()
  })

  it('a click elsewhere in the window is no gesture for a page whose frame does not have the focus', async () => {
    // The window's activation lasts seconds after a click on core's own chrome (a tab, a project); a page that acts
    // then, without the person touching it, is not clicked.
    const r = rig(true, false)
    r.ready(r.win)
    const p = pagePort(r.sent)
    const arrived = r.arrives()
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    p.postMessage({ t: 'act', id: 1, act: { kind: 'open', url: 'https://example.com/' } })
    await arrived
    expect(r.got).toEqual([{ m: { t: 'act', id: 1, act: { kind: 'open', url: 'https://example.com/' } }, gesture: false }])
    expect(r.acts).toEqual([undefined])
    p.close()
    r.ch.close()
  })

  it('reads a page’s word that it gave up on an act, by the act’s id', () => {
    expect(readPage({ t: 'cancel', id: 6 })).toEqual({ t: 'cancel', id: 6 })
    expect(readPage({ t: 'cancel', id: -1 })).toBeNull()
    expect(readPage({ t: 'cancel' })).toBeNull()
  })

  it('reads a page’s ask to send a text to an agent: its text and the agent it suggests, both optional', () => {
    expect(readPage({ t: 'act', id: 3, act: { kind: 'sendToAgent' } })).toEqual({ t: 'act', id: 3, act: { kind: 'sendToAgent' } })
    expect(readPage({ t: 'act', id: 3, act: { kind: 'sendToAgent', text: 'hi', to: 12 } })).toEqual({ t: 'act', id: 3, act: { kind: 'sendToAgent', text: 'hi', to: 12 } })
    // 64 KiB of UTF-8 at most, as the daemon takes. A text past it is refused as limited, and a text or a `to` of the
    // wrong kind as bad: the page hears either, never waits on an ask that went nowhere.
    expect(readPage({ t: 'act', id: 3, act: { kind: 'sendToAgent', text: 'é'.repeat(32 * 1024) } })).toMatchObject({ t: 'act' })
    expect(readPage({ t: 'act', id: 3, act: { kind: 'sendToAgent', text: 'é'.repeat(32 * 1024 + 1) } })).toEqual({ t: 'refused', id: 3, error: { code: 'limited', reason: 'tooBig' } })
    const bad = { t: 'refused', id: 3, error: { code: 'badParams' } }
    expect(readPage({ t: 'act', id: 3, act: { kind: 'sendToAgent', text: 7 } })).toEqual(bad)
    // The line typed after the text goes on to the window as the page gave it; one that is no text is bad.
    expect(readPage({ t: 'act', id: 3, act: { kind: 'sendToAgent', text: 'hi', typed: 'Please read it.' } })).toEqual({
      t: 'act',
      id: 3,
      act: { kind: 'sendToAgent', text: 'hi', typed: 'Please read it.' },
    })
    expect(readPage({ t: 'act', id: 3, act: { kind: 'sendToAgent', typed: 7 } })).toEqual(bad)
    expect(readPage({ t: 'act', id: 3, act: { kind: 'sendToAgent', to: 'webhooks' } })).toEqual(bad)
    expect(readPage({ t: 'act', id: 3, act: { kind: 'sendToAgent', to: -1 } })).toEqual(bad)
  })

  it('answers every act it can name: a copy past its cap is limited, an act it does not know is bad', () => {
    expect(readPage({ t: 'act', id: 4, act: { kind: 'copy', text: 'x'.repeat(1024 * 1024 + 1) } })).toEqual({ t: 'refused', id: 4, error: { code: 'limited', reason: 'tooBig' } })
    expect(readPage({ t: 'act', id: 4, act: { kind: 'focus' } })).toEqual({ t: 'refused', id: 4, error: { code: 'badParams' } })
    expect(readPage({ t: 'act', id: 4, act: 'open' })).toEqual({ t: 'refused', id: 4, error: { code: 'badParams' } })
    // Without an id it could be answered by, it is dropped.
    expect(readPage({ t: 'act', id: -1, act: { kind: 'open', url: 'https://a' } })).toBeNull()
  })

  it('reads a page’s ask for its file, and nothing about which file', () => {
    expect(readPage({ t: 'read', id: 4, form: 'bytes', path: '../.env', file: 9 })).toEqual({ t: 'read', id: 4, form: 'bytes' })
    for (const bad of [{ t: 'read', id: 4 }, { t: 'read', id: 4, form: 'facts' }, { t: 'read', id: -1, form: 'text' }, { t: 'read', form: 'text' }]) expect(readPage(bad)).toBeNull()
  })

  it('reads what a page asks of what lies near its file, and drops or refuses what is not so', () => {
    expect(readPage({ t: 'picture', id: 1, path: '../a.png', file: 9 })).toEqual({ t: 'picture', id: 1, path: '../a.png' })
    expect(readPage({ t: 'hasFiles', id: 1, paths: ['a', '/b'], project: 'p2' })).toEqual({ t: 'hasFiles', id: 1, paths: ['a', '/b'] })
    expect(readPage({ t: 'hasFiles', id: 1, paths: many(MAX_PATHS) })).not.toBeNull()
    const long = 'x'.repeat(4097)
    for (const paths of [undefined, 'a', [1], ['a', null], many(MAX_PATHS + 1)]) expect(readPage({ t: 'hasFiles', id: 1, paths })).toBeNull()
    for (const x of [{ id: 1 }, { id: 1, path: 3 }, { path: 'a' }, { id: -1, path: 'a' }]) expect(readPage({ t: 'picture', ...x })).toBeNull()
    // One too long is nowhere, and the page is answered so, about the others too.
    expect(readPage({ t: 'picture', id: 1, path: long })).toEqual({ t: 'picture', id: 1, path: '' })
    expect(readPage({ t: 'hasFiles', id: 1, paths: ['a', long] })).toEqual({ t: 'hasFiles', id: 1, paths: ['a', ''] })

    // An ask for an act is answered whenever it can be.
    const bad = { t: 'refused', id: 2, error: { code: 'badParams' } }
    expect(readPage({ t: 'follow', id: 2, path: 'x.md', by: 'other' })).toEqual({ t: 'follow', id: 2, path: 'x.md' })
    expect(readPage({ t: 'follow', id: 2, path: 'x.md', line: 7, split: true })).toEqual({ t: 'follow', id: 2, path: 'x.md', line: 7, split: true })
    for (const wrong of [{ path: null }, { path: long }, { line: 0 }, { line: 1.5 }, { line: '7' }, { split: 1 }]) expect(readPage({ t: 'follow', id: 2, path: 'x.md', ...wrong })).toEqual(bad)
    expect(readPage({ t: 'follow', path: 'x.md' })).toBeNull()

    const bytes = new Uint8Array([1]).buffer
    expect(readPage({ t: 'addPicture', id: 2, name: 'a.png', bytes, folder: '/' })).toEqual({ t: 'addPicture', id: 2, name: 'a.png', bytes })
    for (const wrong of [{ name: 1 }, { name: long }, { bytes: 'x' }, { bytes: new Uint8Array([1]) }, { bytes: new ArrayBuffer(0) }]) expect(readPage({ t: 'addPicture', id: 2, name: 'a.png', bytes, ...wrong })).toEqual(bad)
    expect(readPage({ t: 'addPicture', id: 2, name: 'a.png', bytes: new ArrayBuffer(MAX_PICTURE + 1) })).toEqual({ t: 'refused', id: 2, error: { code: 'limited', reason: 'tooBig' } })

    // Half a letter would spoil the whole message to the daemon.
    expect(readPage({ t: 'hasFiles', id: 1, paths: ['a\ud83d.md', '\u{1f600}.md'] })).toEqual({ t: 'hasFiles', id: 1, paths: ['a\ufffd.md', '\u{1f600}.md'] })
  })

  it('reads a small value to keep, as plain JSON, and no bigger one', () => {
    expect(readPage({ t: 'keep', value: { a: [1, null], gone: undefined } })).toEqual({ t: 'keep', value: { a: [1, null] } })
    expect(readPage({ t: 'keep', value: null })).toEqual({ t: 'keep', value: null })
    expect(readPage({ t: 'keep', value: 'x'.repeat(1022) })).not.toBeNull()
    const round: unknown[] = []
    round.push(round)
    for (const value of [undefined, 1n, round, 'x'.repeat(1023), 'é'.repeat(512)]) expect(readPage({ t: 'keep', value })).toBeNull()
  })

  it('reads where notes are and what is selected, each a whole passage, and drops the rest', () => {
    const p = { line: 2, column: 0, endLine: 3, endColumn: 4, quote: 'ab\ncd' }
    const at = { left: 10, top: -5, bottom: 20.5 }
    expect(readPage({ t: 'takesNotes', on: true })).toEqual({ t: 'takesNotes', on: true })
    expect(readPage({ t: 'selected', passage: { ...p, more: 1 }, at })).toEqual({ t: 'selected', passage: p, at })
    expect(readPage({ t: 'selected', passage: null })).toEqual({ t: 'selected', passage: null, at: null })
    expect(readPage({ t: 'selected', passage: p, at: { ...at, top: Infinity } })).toEqual({ t: 'selected', passage: p, at: null })
    expect(readPage({ t: 'moved', notes: [{ id: 1, gone: true, quote: 7 }, { id: 2, ...p }] })).toEqual({ t: 'moved', notes: [{ id: 1, gone: true }, { id: 2, ...p }] })
    expect(readPage({ t: 'pressed', id: 4 })).toEqual({ t: 'pressed', id: 4 })
    for (const wrong of [{ line: 0 }, { line: 1.5 }, { endLine: 1 }, { endLine: 2, endColumn: 0 }, { quote: '' }, { quote: 'x'.repeat(4001) }, { quote: null }]) {
      expect(readPage({ t: 'selected', passage: { ...p, ...wrong } })).toBeNull()
      expect(readPage({ t: 'moved', notes: [{ id: 2, ...p, ...wrong }] })).toBeNull()
    }
    // A place in a page's own text: all of it whole numbers, its end after its start.
    const own = { start: 4, end: 9, quote: 'hello' }
    expect(readPage({ t: 'selected', passage: { ...own, more: 1 }, at })).toEqual({ t: 'selected', passage: own, at })
    expect(readPage({ t: 'moved', notes: [{ id: 2, ...own }] })).toEqual({ t: 'moved', notes: [{ id: 2, ...own }] })
    for (const wrong of [{ start: -1 }, { start: 1.5 }, { end: 4 }, { end: '9' }, { quote: '' }, { quote: 'x'.repeat(4001) }, { line: 0 }, { line: null }]) {
      expect(readPage({ t: 'selected', passage: { ...own, ...wrong } })).toBeNull()
      expect(readPage({ t: 'moved', notes: [{ id: 2, ...own, ...wrong }] })).toBeNull()
    }
    expect(readPage({ t: 'moved', notes: Array.from({ length: 201 }, (_, i) => ({ id: i + 1, gone: true })) })).toBeNull()
    expect(readPage({ t: 'takesNotes', on: 1 })).toBeNull()
    expect(readPage({ t: 'pressed', id: '4' })).toBeNull()
  })

  it('drops what it does not know', () => {
    expect(readPage({ t: 'press', action: 'x' })).toBeNull()
    expect(readPage({ t: 'msg', data: 1, req: 7 })).toEqual({ t: 'msg', data: 1, req: 7 })
    expect(readPage({ t: 'msg', data: 1, req: 'x' })).toBeNull()
    expect(readPage({ t: 'msg', data: 1, req: -1 })).toBeNull()
    // A post that wants its answer carries its own id; a message is a post or a request, never both.
    expect(readPage({ t: 'msg', data: 1, post: 3 })).toEqual({ t: 'msg', data: 1, post: 3 })
    expect(readPage({ t: 'msg', data: 1, post: 'x' })).toBeNull()
    expect(readPage({ t: 'msg', data: 1, post: 3, req: 4 })).toBeNull()
    expect(readPage({ t: 'act', id: -1, act: { kind: 'open', url: 'https://a' } })).toBeNull()
    expect(readPage({ t: 'key', chord: { code: 'KeyP', ctrl: 1 } })).toBeNull()
    expect(readPage({ t: 'dirty', dirty: 'yes' })).toBeNull()
    // Its content's height, in whole CSS pixels.
    expect(readPage({ t: 'height', px: 240 })).toEqual({ t: 'height', px: 240 })
    for (const px of [0, -1, 1.5, '240', 100_001, Number.NaN]) expect(readPage({ t: 'height', px }), String(px)).toBeNull()
    expect(readPage('msg')).toBeNull()
    expect(readPage({ t: 'key', chord: { code: 'KeyP', ctrl: true, alt: false, shift: true, meta: false, extra: 1 } })).toEqual({
      t: 'key',
      chord: { code: 'KeyP', ctrl: true, alt: false, shift: true, meta: false },
    })
  })

  it('reads which folder a page says is under files held over it, and nothing of what they are', () => {
    expect(readPage({ t: 'drag', files: ['/etc/passwd'] })).toEqual({ t: 'drag' })
    expect(readPage({ t: 'place', n: 2, folder: 'docs', path: '/etc/passwd' })).toEqual({ t: 'place', n: 2, folder: 'docs' })
    expect(readPage({ t: 'place', n: 2, folder: null })).toEqual({ t: 'place', n: 2, folder: null })
    for (const bad of [{ n: 2 }, { n: '2', folder: '' }, { n: 2, folder: 'x'.repeat(5000) }]) expect(readPage({ t: 'place', ...bad })).toBeNull()
  })

  it('reads an ask to upload: files with their paths, and nothing about where', () => {
    const file = new File(['x'], 'a.md')
    const ask = { t: 'upload', id: 3, folder: 'docs', files: [{ path: 'x/a.md', file, extra: 1 }], project: 'p2', view: 9 }
    expect(readPage(ask)).toEqual({ t: 'upload', id: 3, folder: 'docs', files: [{ path: 'x/a.md', file }] })
    const bad = { t: 'refused', id: 3, error: { code: 'badParams' } }
    for (const files of [null, 'a', [null], [{ path: 'a' }], [{ path: 1, file }], [{ path: 'x'.repeat(4097), file }], [{ path: 'a', file: { name: 'a', size: 1 } }]]) expect(readPage({ ...ask, files })).toEqual(bad)
    expect(readPage({ ...ask, folder: null })).toEqual(bad)
    expect(readPage({ ...ask, files: Array.from({ length: MAX_FILES + 1 }, () => ({ path: 'a', file })) })).toMatchObject({ t: 'refused', id: 3, upload: true, error: { code: 'limited', reason: 'tooBig', message: expect.stringMatching(/^Up to 2,000 files go up at once/) } })
    expect(readPage({ ...ask, id: 'x' })).toBeNull()
    expect([readPage({ t: 'acted' }), readPage({ t: 'picks' })]).toEqual([{ t: 'acted' }, { t: 'picks' }])
  })
})

const later = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function page() {
  // What the tests before did is no act of this one.
  windowActs.take(false)
  const r = rig(false)
  r.ready(r.win)
  const port = pagePort(r.sent)
  /** The kinds of what the window said to the page. */
  const told: string[] = []
  port.addEventListener('message', (e) => told.push((e as MessageEvent<{ t: string }>).data.t))
  port.start()
  let id = 1
  const say = (m: object) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    port.postMessage(m)
  }
  const upload = async () => {
    const here = r.arrives()
    say({ t: 'upload', id: id++, folder: '', files: [] })
    await here
    return r.got.at(-1)!.gesture
  }
  /** Whether a link, or a picture, goes with an act of the person's. */
  const does = async (m: object) => {
    const here = r.arrives()
    say({ ...m, id: id++ })
    await here
    return r.got.at(-1)!.gesture
  }
  return { word: r.word, keys: r.keys, acts: r.acts, ch: r.ch, told, say, does, upload, got: r.got, end: () => (port.close(), r.ch.close()) }
}

const many = (n: number) => Array.from({ length: n }, () => 'a')
const LINK = { t: 'follow', path: 'x.md' }
const PICTURE = { t: 'addPicture', name: 'a.png', bytes: new Uint8Array([1]).buffer }

describe('one act of the person’s, one link or picture', () => {
  it('a link without a click, and a second one for the same click, go with none', async () => {
    const p = await page()
    // As a browser: what an act is used for uses it up.
    HTMLInputElement.prototype.showPicker = () => void (p.word.isActive = false)
    expect(await p.does(LINK)).toBe(false)
    p.word.isActive = true
    expect(await p.does(LINK)).toBe(true)
    expect(await p.does(LINK)).toBe(false)
    expect(await p.does(PICTURE)).toBe(false)
    p.word.isActive = true
    expect(await p.does(PICTURE), 'the next act').toBe(true)
    Reflect.deleteProperty(HTMLInputElement.prototype, 'showPicker')
    p.end()
  })

  it('in the desktop app the act of a link is left for the system’s door, and is spent for the page all the same', async () => {
    const p = await page()
    HTMLInputElement.prototype.showPicker = () => void (p.word.isActive = false)
    system.opens = true
    p.word.isActive = true
    expect(await p.does(LINK)).toBe(true)
    expect(p.word.isActive).toBe(true)
    expect(await p.does(LINK)).toBe(false)
    windowActs.spend()
    // A picture goes through no such door.
    p.word.isActive = true
    expect(await p.does(PICTURE)).toBe(true)
    expect(p.word.isActive).toBe(false)
    system.opens = false
    Reflect.deleteProperty(HTMLInputElement.prototype, 'showPicker')
    p.end()
  })

  it('nor with one that a link in the browser was asked for with, and that one with none a link has had', async () => {
    const p = await page()
    p.word.isActive = true
    expect(await p.does({ t: 'act', act: { kind: 'open', url: 'https://a.b' } })).toBe(true)
    expect(await p.does(LINK)).toBe(false)
    expect(await p.does(PICTURE)).toBe(false)
    p.end()
  })

  describe('where the browser says with the message whether the person just acted in that page', () => {
    /** As Chromium: each message carries what was so in the page as it was sent. */
    let proto: object
    const stamped = async () => {
      const p = await page()
      const one = new MessageChannel()
      proto = await new Promise<object>((done) => {
        one.port1.addEventListener('message', (e) => done(Object.getPrototypeOf(e) as object))
        one.port1.start()
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
        one.port2.postMessage(1)
      })
      one.port1.close()
      Object.defineProperty(proto, 'userActivation', { configurable: true, get(this: MessageEvent<{ in?: boolean }>) { return this.data.in === undefined ? null : { isActive: this.data.in } } })
      HTMLInputElement.prototype.showPicker = () => void (p.word.isActive = false)
      return p
    }
    afterEach(() => {
      Reflect.deleteProperty(proto, 'userActivation')
      Reflect.deleteProperty(HTMLInputElement.prototype, 'showPicker')
    })

    it('that alone counts: not the keys, and not an act elsewhere; the answer is there at once', async () => {
      const p = await stamped()
      p.word.isActive = true
      // The page took the keys, by a grab or a lie, and the person clicked somewhere else.
      const from = performance.now()
      expect(await p.does({ ...LINK, in: false })).toBe(false)
      expect(await p.does({ ...PICTURE, in: false })).toBe(false)
      expect(await p.does(LINK), 'an older page, that does not ask the browser').toBe(false)
      expect(performance.now() - from).toBeLessThan(300)
      p.keys.here = false
      expect(await p.does({ ...LINK, in: true }), 'pressed there, wherever the keys are').toBe(true)
      p.end()
    })

    it('a key that this window hears of a moment later than of its link still counts; an act that was used up waits for no other', async () => {
      const p = await stamped()
      // Long after whatever was used up before, as Enter on a link is.
      await later(60)
      p.say({ ...LINK, id: 40, in: true })
      await later(40)
      expect(p.got).toEqual([])
      p.word.isActive = true
      await vi.waitFor(() => expect(p.got.map(({ gesture }) => gesture)).toEqual([true]))
      // The page does not know yet that something else used its act up: the person's next one, in the window, is not for its link.
      p.say({ t: 'heard', in: false })
      await later(20)
      windowActs.spend()
      const from = performance.now()
      p.say({ ...LINK, id: 41, in: true })
      await vi.waitFor(() => expect(p.got.map(({ gesture }) => gesture)).toEqual([true, false]))
      expect(performance.now() - from).toBeLessThan(300)
      p.end()
    })

    it('one act is one link, however many asks were on their way as it was used up, and whatever the person does elsewhere', async () => {
      const p = await stamped()
      p.word.isActive = true
      expect(await p.does({ ...LINK, in: true })).toBe(true)
      p.word.isActive = true
      expect(await p.does({ ...LINK, in: true })).toBe(false)
      // A page that does not let the browser speak cannot say so that the act is over.
      p.say({ t: 'heard' })
      expect(await p.does({ ...LINK, in: true })).toBe(false)
      await vi.waitFor(() => expect(p.told).toEqual(['init', 'used']))
      p.say({ t: 'heard', in: false })
      expect(await p.does({ ...LINK, in: true }), 'the next click').toBe(true)
      p.end()
    })

    it('where the act was left for the system’s door the page hears that it is used up with the answer', async () => {
      const p = await stamped()
      system.opens = true
      p.word.isActive = true
      expect(await p.does({ ...LINK, in: true })).toBe(true)
      await later(20)
      expect(p.told).toEqual(['init'])
      windowActs.spend()
      p.ch.send({ t: 'done', id: 1 })
      await vi.waitFor(() => expect(p.told).toEqual(['init', 'done', 'used']))
      system.opens = false
      p.end()
    })
  })

  it('nor one from a page that has not the keys, whatever was clicked elsewhere', async () => {
    const p = await page()
    // A click in the window's own parts, or in another page, which the window counted as that one's.
    p.keys.here = false
    p.word.isActive = true
    windowActs.pressed()
    expect(await p.does(LINK)).toBe(false)
    p.word.isActive = false
    expect(await p.does(LINK)).toBe(false)
    expect(await p.does(PICTURE)).toBe(false)
    p.end()
  })

  it('a click that the window hears of a moment later than of the link still counts, and what came after waits', async () => {
    const p = await page()
    p.say({ ...LINK, id: 40 })
    p.say({ t: 'dirty', dirty: true })
    await later(40)
    expect(p.got).toEqual([])
    p.word.isActive = true
    await later(40)
    expect(p.got.map(({ m, gesture }) => [m.t, gesture])).toEqual([['follow', true], ['dirty', expect.any(Boolean)]])
    p.end()
  })
})

describe('one act of the person’s, one upload', () => {
  it('files that are picked count as the press that opened the dialog, once, however long it took', async () => {
    const p = await page()
    expect(await p.upload()).toBe(false)
    // The browser's word of the press reaches the window a moment after the page's, and is gone once the dialog was up.
    p.say({ t: 'acted' })
    await later(20)
    p.word.isActive = true
    await later(80)
    p.word.isActive = false
    p.say({ t: 'picks' })
    await later(120)
    expect(await p.upload()).toBe(true)
    expect(await p.upload()).toBe(false)
    // Said by the page alone, it is worth nothing.
    p.say({ t: 'acted' })
    p.say({ t: 'picks' })
    await later(180)
    expect(await p.upload()).toBe(false)
    expect(p.got.map(({ m }) => m.t)).toEqual(['upload', 'upload', 'upload', 'upload'])
    p.end()
  })

  it('more files than any upload takes are the person’s act too: they are to hear of it', async () => {
    const p = await page()
    p.say({ t: 'acted' })
    p.word.isActive = true
    await later(20)
    p.say({ t: 'picks' })
    await later(120)
    p.word.isActive = false
    const files = Array.from({ length: MAX_FILES + 1 }, () => null)
    p.say({ t: 'upload', id: 50, folder: '', files })
    p.say({ t: 'upload', id: 51, folder: '', files })
    await vi.waitFor(() => expect(p.got).toHaveLength(2))
    expect(p.got.map(({ m, gesture }) => [m.t, gesture])).toEqual([['refused', true], ['refused', false]])
    p.end()
  })

  it('a press is enough by itself, and is used up by it', async () => {
    const p = await page()
    p.word.isActive = true
    expect(await p.upload()).toBe(true)
    p.word.isActive = false
    expect(await p.upload()).toBe(false)
    p.end()
  })
})

/** Two pages in the window, and a terminal; the first page has a channel, the keys and the pointer. */
function pages() {
  document.body.innerHTML = '<textarea></textarea><div class="pane" tabindex="-1"></div><div class="vframe"><iframe></iframe></div><div class="vframe"><iframe></iframe></div>'
  const [first, second] = document.querySelectorAll('iframe') as unknown as [HTMLIFrameElement, HTMLIFrameElement]
  const sent: { transfer?: Transferable[] }[] = []
  const win = { postMessage: (_m: unknown, _o: string, transfer?: Transferable[]) => void sent.push(transfer ? { transfer } : {}), focus() {} }
  Object.defineProperty(first, 'contentWindow', { value: win })
  const word = { isActive: true, hasBeenActive: true }
  const off = guardFrameFocus(document, { activation: { userActivation: word } })
  let ready: ((e: MessageEvent) => void) | null = null
  const got: { m: FromPage; gesture: boolean }[] = []
  const ch = openChannel({
    frame: first,
    nonce: 'n0nce',
    init: () => INIT,
    onMessage: (m, gesture) => void got.push({ m, gesture }),
    onLeft: () => {},
    inbox: { addEventListener: (_t, l) => void (ready = l), removeEventListener: () => {} },
    activation: { userActivation: word as UserActivation },
  })
  ready!({ source: win, data: { type: 'al-ready', nonce: 'n0nce' }, origin: 'null' } as unknown as MessageEvent)
  const port = pagePort(sent)
  giveFrameFocus(first)
  first.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
  return {
    first,
    second,
    pane: document.querySelector<HTMLElement>('.pane')!,
    term: document.querySelector('textarea')!,
    /** The person presses in the first page, which says so. */
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
    press: () => port.postMessage({ t: 'acted' }),
    /** What the window makes of a message the page posts now, once the keys had the time to go back. */
    async says(data: string) {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a MessagePort has no target origin
      port.postMessage({ t: 'msg', data })
      await vi.waitFor(() => expect(got.at(-1)?.m).toEqual({ t: 'msg', data }))
      await later(70)
      return got.at(-1)!.gesture
    },
    end() {
      ch.close()
      off()
      document.body.innerHTML = ''
    },
  }
}

describe('a click this window hears of a moment after the page', () => {
  it('waits for the other page’s word that the keys left it, and what follows waits behind it', async () => {
    const p = await page()
    p.keys.here = false
    p.word.isActive = true
    p.say({ t: 'here', here: true })
    p.say({ t: 'msg', data: 'open' })
    p.say({ t: 'dirty', dirty: true })
    // As late as WebKit was seen to be on a busy machine.
    await later(300)
    expect(p.got.map(({ m }) => m.t)).toEqual(['here'])
    p.keys.here = true
    await vi.waitFor(() => expect(p.got).toHaveLength(3))
    expect(p.got.slice(1)).toEqual([{ m: { t: 'msg', data: 'open' }, gesture: true }, { m: { t: 'dirty', dirty: true }, gesture: true }])
    expect(p.acts[1]).toBeTypeOf('number')
    p.end()
  })

  it('counts for its page when it crossed with the window’s own move of the keys, but never without the browser’s word', async () => {
    const p = await page()
    p.keys.here = false
    p.keys.crossed = true
    p.word.isActive = true
    p.say({ t: 'acted' })
    p.say({ t: 'msg', data: 'open' })
    await vi.waitFor(() => expect(p.got).toHaveLength(1))
    expect(p.got[0]).toEqual({ m: { t: 'msg', data: 'open' }, gesture: true })
    expect(p.acts[0]).toBeTypeOf('number')
    p.end()

    const q = await page()
    q.keys.here = false
    q.keys.crossed = true
    q.word.isActive = false
    q.say({ t: 'msg', data: 'open' })
    await vi.waitFor(() => expect(q.got).toHaveLength(1))
    expect(q.got[0]!.gesture).toBe(false)
    expect(q.keys.crossed, 'the keys stay where they went').toBe(true)
    q.end()
  })

  describe('with the window’s own guard of the keys', () => {
    it.each(['pane', 'second'] as const)('a key typed in a terminal, right after a file’s %s got the keys, is no act in the page that had them', async (to) => {
      const p = pages()
      if (to === 'pane') giveStandInFocus(p.pane)
      else giveFrameFocus(p.second)
      p.term.focus()
      p.term.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
      for (const data of ['dirs', 'and again']) {
        expect(await p.says(data)).toBe(false)
        expect(document.activeElement).toBe(p.term)
      }
      p.end()
    })

    it.each(['pane', 'second'] as const)('a press in the page that crossed with the keys going to a file’s %s is one, and brings them back', async (to) => {
      const p = pages()
      if (to === 'pane') giveStandInFocus(p.pane)
      else giveFrameFocus(p.second)
      p.press()
      expect(await p.says('open')).toBe(true)
      expect(document.activeElement).toBe(p.first)
      p.end()
    })

    it('so is one that began before the keys went, and ended after', async () => {
      const p = pages()
      p.press()
      await later(20)
      giveFrameFocus(p.second)
      await later(100)
      expect(await p.says('open')).toBe(true)
      expect(document.activeElement).toBe(p.first)
      p.end()
    })

    it.each(['pane', 'second'] as const)('what the page says by itself is none, while the person types where the keys went from it, a file’s %s', async (to) => {
      const p = pages()
      // A double click: its file is asked for, and gets the keys.
      for (const data of ['open', 'open to keep']) {
        p.press()
        expect(await p.says(data)).toBe(true)
      }
      if (to === 'pane') giveStandInFocus(p.pane)
      giveFrameFocus(p.second)
      // This window hears of no key typed there; the browser speaks of an act all the same.
      for (const data of ['dirs', 'and again']) {
        expect(await p.says(data)).toBe(false)
        expect(document.activeElement).toBe(p.second)
      }
      p.end()
    })
  })

  it('hears at once where the keys are, also from a page whose press it waits for', async () => {
    const p = await page()
    p.keys.here = false
    p.word.isActive = true
    p.say({ t: 'acted' })
    p.say({ t: 'msg', data: 'open' })
    p.say({ t: 'here', here: true })
    await vi.waitFor(() => expect(p.got.map(({ m }) => m.t)).toEqual(['here']))
    p.keys.here = true
    await vi.waitFor(() => expect(p.got).toHaveLength(2))
    expect(p.got[1]).toEqual({ m: { t: 'msg', data: 'open' }, gesture: true })
    p.end()
  })

  it('waits for the browser’s word of the press too, and not for long when none comes', async () => {
    const p = await page()
    p.say({ t: 'acted' })
    p.say({ t: 'msg', data: 1 })
    await later(15)
    p.word.isActive = true
    await vi.waitFor(() => expect(p.got).toEqual([{ m: { t: 'msg', data: 1 }, gesture: true }]))
    p.word.isActive = false
    // Any number of presses told of at once wait together, and what the page says of them is worth nothing by itself.
    for (let i = 0; i < 20; i++) p.say({ t: 'acted' })
    p.say({ t: 'msg', data: 2 })
    const from = performance.now()
    await vi.waitFor(() => expect(p.got).toHaveLength(2))
    expect(performance.now() - from).toBeLessThan(900)
    expect(p.got[1]!.gesture).toBe(false)
    p.end()
  })
})
