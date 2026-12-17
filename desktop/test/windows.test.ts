import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { linkTarget } from '../src/main/ipc.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { frameMayShow, guard, mayShow, parseSaved, readSaved, permitted, preferences, projectOf, requestAllowed, startUrl } from '../src/main/windows.ts'

const P = { kind: 'project' as const, project: 'p1', port: 7433 }

test('a project window stays on the daemon, and never shows a link page', () => {
  assert.equal(startUrl(P), 'http://localhost:7433/p/p1')
  assert.equal(startUrl({ ...P, project: null }), 'http://localhost:7433/')
  assert.ok(mayShow('http://localhost:7433/settings/general', P))
  for (const bad of [
    'http://localhost:7434/',
    'http://127.0.0.1:7433/',
    'https://localhost:7433/',
    'http://evil.example/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'agentloft-app://first-run/index.html',
    'http://localhost:7433/open#secret',
    'http://localhost:7433/join',
  ]) {
    assert.ok(!mayShow(bad, P), bad)
  }
  assert.ok(frameMayShow('about:blank', P))
  // A frame with content of its own would be same-origin with the page and reach parent.agentloft: none load.
  assert.ok(!frameMayShow('about:srcdoc', P))
  assert.ok(!frameMayShow('http://localhost:7433/', P))
  assert.ok(!frameMayShow('http://evil.example/', P))
})

test('the first-run window stays on its own scheme', () => {
  const F = { kind: 'firstRun' as const }
  assert.equal(startUrl(F), 'agentloft-app://first-run/index.html')
  assert.ok(mayShow('agentloft-app://first-run/index.html', F))
  assert.ok(!mayShow('http://localhost:7433/', F))
})

test('only web and mail links go to the system, a mail link without its query', () => {
  assert.equal(linkTarget('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c')
  assert.equal(linkTarget('mailto:x@example.com'), 'mailto:x@example.com')
  assert.equal(linkTarget('mailto:x@evil.example?attach=/home/u/.ssh/id_ed25519&subject=hi'), 'mailto:x@evil.example')
  assert.equal(linkTarget('mailto:x@example.com#frag'), 'mailto:x@example.com')
  // A plain address only: an encoded line break would add headers in some mail programs.
  for (const bad of ['mailto:a@b.c%0D%0Abcc:x', 'mailto:a@b.c%0Abcc:x@y.z', 'mailto:a@b.c,d@e.f', 'mailto:a b@c.d', 'mailto:', 'mailto:@x', 'mailto:a@'])
    assert.equal(linkTarget(bad), null, bad)
  for (const bad of ['file:///etc', 'smb://host/share', 'javascript:alert(1)', 'vscode://x', 'not a url', 'https://u:p@example.com/', 'x'.repeat(3000)]) {
    assert.equal(linkTarget(bad), null, bad.slice(0, 40))
  }
})

/** A stand-in for webContents: the events the guard listens to, and what it did. */
function fakeContents() {
  const wc = new EventEmitter() as EventEmitter & { opener?: (d: { url: string }) => { action: string }; setWindowOpenHandler(h: (d: { url: string }) => { action: string }): void }
  wc.setWindowOpenHandler = (h) => void (wc.opener = h)
  const fire = (event: string, ...args: unknown[]) => {
    let prevented = false
    const e = { preventDefault: () => void (prevented = true), ...(typeof args[0] === 'object' ? args[0] : {}) }
    wc.emit(event, e, ...(typeof args[0] === 'object' ? [] : args))
    return prevented
  }
  return { wc, fire }
}

test('the guard refuses a redirect, a navigation and a frame elsewhere, and every new window', () => {
  const { wc, fire } = fakeContents()
  guard(wc as never, P)
  assert.equal(fire('will-redirect', 'http://evil.example/'), true, 'a redirect away')
  assert.equal(fire('will-redirect', 'http://localhost:7433/p/p1'), false, 'a redirect home')
  assert.equal(fire('will-navigate', 'file:///etc/passwd'), true)
  assert.equal(fire('will-frame-navigate', { url: 'about:srcdoc', isMainFrame: false }), true)
  assert.equal(fire('will-frame-navigate', { url: 'http://localhost:7433/', isMainFrame: true }), false)
  assert.equal(fire('will-attach-webview'), true)
  for (const url of ['https://example.com/', 'mailto:a@b.c', 'http://localhost:7433/']) assert.deepEqual(wc.opener!({ url }), { action: 'deny' })
})

test('only the clipboard, and only for the daemon page', () => {
  const origin = 'http://localhost:7433'
  assert.ok(permitted('clipboard-read', 'http://localhost:7433/p/p1', origin))
  assert.ok(permitted('clipboard-sanitized-write', 'http://localhost:7433/', origin))
  assert.ok(!permitted('clipboard-read', 'http://evil.example/', origin), 'a foreign origin')
  assert.ok(!permitted('clipboard-read', 'http://localhost:7434/', origin), 'another port')
  assert.ok(!permitted('clipboard-read', 'http://localhost:7433/', null), 'no confirmed daemon')
  for (const p of ['notifications', 'media', 'geolocation', 'openExternal', 'fullscreen']) assert.ok(!permitted(p, 'http://localhost:7433/', origin), p)
})

test('every window is locked', () => {
  const p = preferences('/x/preload.cjs')
  assert.equal(p.sandbox, true)
  assert.equal(p.contextIsolation, true)
  assert.equal(p.nodeIntegration, false)
  assert.equal(p.nodeIntegrationInSubFrames, false)
  assert.equal(p.webviewTag, false)
  assert.equal(p.webSecurity, true)
})

test('windows.json is read strictly', () => {
  assert.deepEqual(parseSaved('[{"project":"p1","bounds":{"x":1,"y":2,"width":800,"height":600}},{"project":null}]'), [
    { project: 'p1', bounds: { x: 1, y: 2, width: 800, height: 600 } },
    { project: null },
  ])
  assert.deepEqual(parseSaved('[{"project":"../x"},{"project":"p2","bounds":{"x":"1"}},3]'), [{ project: 'p2' }])
  assert.deepEqual(parseSaved('nope'), [])
  assert.equal(projectOf('http://localhost:7433/p/p%2D1/t/4'), 'p-1')
  assert.equal(projectOf('http://localhost:7433/settings'), null)
})

test('web requests go only to the confirmed daemon, and to nothing while there is none', () => {
  const o = 'http://localhost:7433'
  for (const u of ['http://localhost:7433/', 'http://localhost:7433/p/p1?x', 'ws://localhost:7433/ws']) {
    assert.ok(requestAllowed(u, o), u)
    assert.ok(!requestAllowed(u, null), `${u} with no daemon`)
  }
  for (const u of ['http://localhost:7434/', 'ws://localhost:7434/ws', 'http://127.0.0.1:7433/', 'https://localhost:7433/', 'wss://localhost:7433/ws', 'http://example.com/', 'not a url']) {
    assert.ok(!requestAllowed(u, o), u)
  }
  // The first-run page's own scheme and what a page makes itself are not the network.
  for (const u of ['agentloft-app://first-run/index.html', 'data:text/plain,x', 'blob:http://localhost:7433/abc', 'devtools://devtools/x']) {
    assert.ok(requestAllowed(u, null), u)
  }
})

test('windows.json is read only when it is small: the 32 windows it can hold fit in 64 KB', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'al-'))
  try {
    const file = join(dir, 'windows.json')
    await writeFile(file, JSON.stringify([{ project: null }]))
    assert.deepEqual(await readSaved(file), [{ project: null }])
    await writeFile(file, JSON.stringify([{ project: null }]) + ' '.repeat(65 * 1024))
    assert.deepEqual(await readSaved(file), [], 'too big to be ours')
    assert.deepEqual(await readSaved(join(dir, 'none.json')), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
