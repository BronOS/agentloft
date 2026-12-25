import assert from 'node:assert/strict'
import { test } from 'node:test'
import { guardGuest, guestRequestAllowed, lockGuest, mayAttach, mayGo, passSwitchKey } from '../src/main/pages.ts'

const KEY = 'http://localhost:41000/0123456789abcdef0123456789abcdef/a.html'
const site = [{ address: 'https://example.com/a' }]

test('a webview attaches only for an address of a page, in the Browser’s session', () => {
  const ask = (src: string, partition = 'persist:browser', pages = site) => mayAttach({ src, partition }, pages)
  assert.ok(ask('https://example.com/a'))
  assert.ok(ask(KEY, undefined, [{ address: 'mock/a.html' }]))
  assert.ok(!ask(KEY), 'a file’s address with no file open')
  assert.ok(!ask('https://example.com/b'), 'an address of no page')
  assert.ok(!ask('https://example.com/a', ''), 'the window’s own session')
  assert.ok(!ask('https://example.com/a', 'persist:other'))
  assert.ok(!ask('https://example.com/a', undefined, []))
  for (const bad of ['', 'file:///etc/passwd', 'javascript:alert(1)', 'about:blank', 'https://u:p@example.com/a']) assert.ok(!ask(bad, undefined, [{ address: bad }]), bad)
})

test('main sets a page’s preferences, whatever was asked for', () => {
  const p: Electron.WebPreferences = { preload: '/tmp/x.js', nodeIntegration: true, sandbox: false, contextIsolation: false, webSecurity: false, partition: '' }
  lockGuest(p)
  assert.equal(p.preload, undefined)
  assert.deepEqual([p.nodeIntegration, p.sandbox, p.contextIsolation, p.webSecurity, p.partition], [false, true, true, true, 'persist:browser'])
})

test('a file’s page leaves only on the person’s act; no page leaves the web', () => {
  const none = new Set<string>()
  assert.ok(!mayGo(KEY, 'https://evil.example/?secret', false, none))
  assert.ok(mayGo(KEY, 'https://example.com/', true, none))
  assert.ok(mayGo(KEY, KEY.replace('a.html', 'b.html'), false, none))
  assert.ok(mayGo('https://example.com/', 'https://example.org/', false, none))
  for (const to of ['file:///etc/passwd', 'chrome://gpu', 'agentloft-app://first-run/']) assert.ok(!mayGo('https://example.com/', to, true, none), to)
})

test('a file’s page that rewrites its address is still a file’s', () => {
  const on = new Map<string, (...a: never[]) => void>()
  let at = KEY
  guardGuest({ on: (n: string, l: never) => void on.set(n, l), setWindowOpenHandler: () => {}, getURL: () => at, stop: () => {} } as never, () => {}, () => 5000)
  const goes = (url: string) => {
    let stopped = false
    on.get('will-navigate')!({ url, preventDefault: () => (stopped = true) } as never)
    return !stopped
  }
  on.get('did-navigate')!({} as never, KEY as never)
  at = 'http://localhost:41000/'
  assert.ok(!goes('https://evil.example/?secret'))
  assert.ok(goes(KEY))
  // The person took it to a site: that one goes where it likes.
  on.get('did-navigate')!({} as never, 'https://example.com/' as never)
  at = 'https://example.com/'
  assert.ok(goes('https://example.org/'))
})

test('new windows go to the system’s browser, on a click only', () => {
  const on = new Map<string, (...a: never[]) => void>()
  let opener: ((d: { url: string }) => unknown) | null = null
  const out: string[] = []
  let now = 0
  guardGuest(
    { on: (n: string, l: never) => void on.set(n, l), setWindowOpenHandler: (h: never) => void (opener = h), getURL: () => KEY, stop: () => {} } as never,
    (u) => void out.push(u),
    () => now,
  )
  now = 5000
  assert.deepEqual(opener!({ url: 'https://example.com/' }), { action: 'deny' })
  assert.deepEqual(out, [])
  // Ctrl+Tab goes to the window, and a modifier alone does nothing: neither is the person's act in the page.
  const key = (k: string, control = false) => on.get('before-input-event')!({} as never, { type: 'keyDown', key: k, control, alt: false, meta: false } as never)
  key('Control', true)
  key('Tab', true)
  opener!({ url: 'https://example.com/' })
  assert.deepEqual(out, [])
  on.get('before-mouse-event')!({} as never, { type: 'mouseDown' } as never)
  assert.deepEqual(opener!({ url: 'https://example.com/' }), { action: 'deny' })
  opener!({ url: 'file:///etc/passwd' })
  assert.deepEqual(out, ['https://example.com/'])
  now += 1001
  opener!({ url: 'https://example.com/late' })
  assert.equal(out.length, 1)
})

test('a page reaches neither agentloft nor the disk', () => {
  for (const u of ['http://localhost:7433/', 'ws://127.0.0.1:7433/ws', 'http://[::1]:7433/', 'http://a.localhost:7433/', 'file:///etc/passwd']) assert.ok(!guestRequestAllowed(u, 7433), u)
  for (const u of ['http://localhost:5173/', 'https://example.com:7433/', 'data:text/plain,x']) assert.ok(guestRequestAllowed(u, 7433), u)
})

test('Ctrl+Tab in a page goes to the window, and so does Ctrl let go before the window has the keys', () => {
  let key: (e: { preventDefault(): void }, k: object) => void = () => {}
  const told: string[] = []
  passSwitchKey({ on: (_: string, l: never) => void (key = l) } as never, (what) => void told.push(what))
  const press = (type: string, k: string, mods: object = {}) => {
    let taken = false
    key({ preventDefault: () => (taken = true) }, { type, key: k, control: false, alt: false, meta: false, shift: false, ...mods })
    return taken
  }
  assert.ok(!press('keyDown', 'Tab'), 'Tab alone is the page’s')
  assert.ok(!press('keyDown', 'a', { control: true }))
  press('keyUp', 'Control')
  assert.deepEqual(told, [])
  assert.ok(press('keyDown', 'Tab', { control: true }))
  press('keyUp', 'Control')
  assert.ok(press('keyDown', 'Tab', { control: true, shift: true }))
  assert.deepEqual(told, ['nextTab', 'up', 'previousTab'])
})
