import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { linkTarget } from '../src/main/ipc.ts'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fill, frameMayShow, frameOf, guard, mayShow, remoteRequestAllowed, onScreen, parseSaved, readSaved, windowSaver, permitted, preferences, projectOf, requestAllowed, startUrl } from '../src/main/windows.ts'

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
  assert.ok(!frameMayShow('about:srcdoc', P, 'http://localhost:7433/p/p1'))
  assert.ok(!frameMayShow('http://localhost:7433/', P))
  assert.ok(!frameMayShow('http://evil.example/', P))
})

test('a frame shows a plugin page of the daemon, and a srcdoc only inside one', () => {
  const view = 'http://localhost:7433/v/tK3x/reviewer@0.8.0/index.html'
  assert.ok(frameMayShow(view, P))
  assert.ok(frameMayShow('http://localhost:7433/v/tK3x/reviewer@0.8.0/pages/diff.html?x=1', P))
  assert.ok(frameMayShow('about:srcdoc', P, view))
  for (const bad of [
    'http://localhost:7434/v/tK3x/reviewer@0.8.0/index.html',
    'http://127.0.0.1:7433/v/tK3x/reviewer@0.8.0/index.html',
    'http://localhost:7433/v/tK3x/blob/12',
    'http://localhost:7433/v/tK3x/reviewer@0.8.0/',
    'http://localhost:7433/v/../settings/x@1/a',
    'http://localhost:7433/sdk/1/view.js',
    'https://example.com/?leak=1',
    'data:text/html,hi',
  ])
    assert.ok(!frameMayShow(bad, P), bad)
  assert.ok(!frameMayShow(view, { kind: 'firstRun' }))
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
  assert.equal(fire('will-redirect', { url: 'http://evil.example/', isMainFrame: true }), true, 'a redirect away')
  assert.equal(fire('will-redirect', { url: 'http://localhost:7433/p/p1', isMainFrame: true }), false, 'a redirect home')
  assert.equal(fire('will-navigate', 'file:///etc/passwd'), true)
  assert.equal(fire('will-frame-navigate', { url: 'about:srcdoc', isMainFrame: false }), true)
  // A plugin page in a frame may load; it may not navigate itself away.
  const view = 'http://localhost:7433/v/tK3x/reviewer@0.8.0/index.html'
  assert.equal(fire('will-frame-navigate', { url: view, isMainFrame: false, frame: { parent: { url: 'http://localhost:7433/p/p1' } } }), false)
  assert.equal(fire('will-frame-navigate', { url: 'https://example.com/?leak=1', isMainFrame: false, frame: { parent: { url: 'http://localhost:7433/p/p1' } } }), true)
  assert.equal(fire('will-frame-navigate', { url: 'about:srcdoc', isMainFrame: false, frame: { parent: { url: view } } }), false)
  assert.equal(fire('will-frame-navigate', { url: 'http://localhost:7433/', isMainFrame: true }), false)
  assert.equal(fire('will-attach-webview'), true)
  for (const url of ['https://example.com/', 'mailto:a@b.c', 'http://localhost:7433/']) assert.deepEqual(wc.opener!({ url }), { action: 'deny' })
})

test('only the clipboard, and only for the daemon page', () => {
  const origin = 'http://localhost:7433'
  assert.ok(permitted('clipboard-read', 'http://localhost:7433/p/p1', origin))
  assert.ok(permitted('clipboard-sanitized-write', 'http://localhost:7433/', origin))
  assert.ok(!permitted('clipboard-read', 'http://evil.example/', origin), 'a foreign origin')
  assert.ok(permitted('clipboard-sanitized-write', 'https://example.com/p/p1', 'https://example.com'), 'another computer’s, in its own session')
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
  assert.equal(preferences('/p', [], true).webviewTag, true, 'a project window, for the Browser')
  assert.equal(p.webSecurity, true)
})

test('on macOS a project window hides the title bar and keeps its buttons in the page’s title row; nothing else does', () => {
  const project = { kind: 'project', project: null, port: 7433 } as const
  assert.deepEqual(frameOf(project, 'darwin'), { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 13 } })
  assert.deepEqual(frameOf({ kind: 'firstRun' }, 'darwin'), {}, 'the first run keeps the system’s title bar')
  assert.deepEqual(frameOf(project, 'linux'), {}, 'Linux keeps the system’s frame, or none where none is drawn')
})

test('windows.json is read strictly', () => {
  assert.deepEqual(parseSaved('[{"project":"p1","bounds":{"x":1,"y":2,"width":800,"height":600}},{"project":null}]'), [
    { project: 'p1', bounds: { x: 1, y: 2, width: 800, height: 600 } },
    { project: null },
  ])
  assert.deepEqual(parseSaved('[{"project":"../x"},{"project":"p2","bounds":{"x":"1"}},3]'), [{ project: 'p2' }])
  assert.deepEqual(parseSaved('nope'), [])
  assert.deepEqual(parseSaved('[{"project":"p1","filled":"screen"},{"project":"p2","filled":"max"},{"project":"p3","filled":"half"}]'), [{ project: 'p1', filled: 'screen' }, { project: 'p2', filled: 'max' }, { project: 'p3' }])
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

test('a window is restored only where it can be seen and with a real size', () => {
  const bad = (bounds: object) => parseSaved(JSON.stringify([{ project: null, bounds }]))[0]!.bounds
  assert.equal(bad({ x: 0, y: 0, width: -5, height: 400 }), undefined)
  assert.equal(bad({ x: 0, y: 0, width: 800, height: 0 }), undefined)
  const areas = [{ x: 0, y: 0, width: 1920, height: 1080 }, { x: 1920, y: 0, width: 1280, height: 1024 }]
  assert.equal(onScreen({ x: 100, y: 100, width: 800, height: 600 }, areas), true)
  assert.equal(onScreen({ x: 2500, y: 200, width: 800, height: 600 }, areas), true, 'on the second display')
  assert.equal(onScreen({ x: 99999, y: 0, width: 800, height: 600 }, areas), false, 'a display that is gone')
  assert.equal(onScreen({ x: -790, y: 0, width: 800, height: 600 }, areas), false, 'a sliver at the edge cannot be grabbed')
  assert.equal(onScreen({ x: 40, y: 50, width: 900, height: 640 }, [{ x: 0, y: 0, width: 1, height: 1 }]), true, 'no real display known')
  assert.equal(onScreen({ x: 100, y: -500, width: 800, height: 600 }, areas), false, 'its bottom on screen, its title bar above it')
  assert.equal(onScreen({ x: 100, y: 1180, width: 800, height: 600 }, areas), false, 'its title bar below the bottom edge')
  assert.equal(onScreen({ x: 100, y: 0, width: 800, height: 600 }, areas), true, 'its title bar at the top edge')
})

test('windows.json: the last list wins, written whole through a temporary file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'al-'))
  try {
    const path = join(dir, 'windows.json')
    const writes: unknown[] = []
    const counted = windowSaver(path, async (p, list) => void writes.push([p, list]))
    counted.save([{ project: 'a' }])
    counted.save([{ project: 'b' }])
    await counted.flush()
    assert.deepEqual(writes, [[path, [{ project: 'b' }]]], 'saves in a row are one write')
    await counted.flush()
    assert.equal(writes.length, 1, 'nothing new, nothing written')
    // The real writer: a long list then a short one leaves exactly the short one, and no temporary file.
    const real = windowSaver(path)
    await real.flush(Array.from({ length: 30 }, (_, i) => ({ project: `p${i}` })))
    await real.flush([{ project: null }])
    assert.deepEqual(parseSaved(await readFile(path, 'utf8')), [{ project: null }])
    assert.deepEqual(await readdir(dir), ['windows.json'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const FAR = { kind: 'project' as const, project: 'p1', port: 0, remote: 'https://example.com' }

test('a window on another computer stays on its daemon', () => {
  assert.equal(startUrl(FAR), 'https://example.com/p/p1')
  assert.ok(mayShow('https://example.com/settings/network', FAR))
  for (const bad of ['http://localhost:7433/', 'http://example.com/', 'https://example.com:8443/', 'https://example.com/open#x', 'https://u:p@example.com/', 'agentloft-app://first-run/index.html'])
    assert.ok(!mayShow(bad, FAR), bad)
  assert.ok(frameMayShow('https://example.com/v/tK3x/reviewer@0.8.0/index.html', FAR))
  assert.ok(!frameMayShow('http://localhost:7433/v/tK3x/reviewer@0.8.0/index.html', FAR))
})

test('its Browser frames a site only inside the daemon’s empty page, and never the daemon itself', () => {
  const page = 'https://example.com/p/p1'
  assert.ok(frameMayShow('https://example.com/page-frame', FAR, page))
  assert.ok(!frameMayShow('https://example.com/page-frame', FAR, 'https://evil.example/', true))
  assert.ok(frameMayShow('https://site.example/x', FAR, 'https://example.com/page-frame', true))
  assert.ok(!frameMayShow('https://site.example/x', FAR, page), 'a plugin page cannot leave with what it shows')
  assert.ok(!frameMayShow('https://example.com/settings', FAR, 'https://example.com/page-frame', true), 'it would share the window’s origin')
  assert.ok(!frameMayShow('file:///etc/passwd', FAR, 'https://example.com/page-frame', true))
  assert.ok(!frameMayShow('http://localhost:7433/page-frame', { ...FAR, remote: undefined, port: 7433 }, 'http://localhost:7433/p/p1'), 'here a page is a webview')
})

test('its requests go to its daemon, and never to this computer’s own', () => {
  const ok = (url: string, main = false) => remoteRequestAllowed(url, main, 'https://example.com', 7433)
  assert.ok(ok('https://example.com/', true) && ok('wss://example.com/ws') && ok('https://site.example/a.js'))
  assert.ok(!ok('https://site.example/', true), 'the window itself')
  for (const bad of ['http://localhost:7433/', 'ws://127.0.0.1:7433/ws', 'http://[::1]:7433/', 'file:///etc/passwd', 'nonsense']) assert.ok(!ok(bad), bad)
})

test('a remembered window keeps its daemon; one with no good origin is dropped', () => {
  assert.deepEqual(parseSaved(JSON.stringify([{ project: 'p1', daemon: 'https://example.com' }, { project: 'p1', daemon: 'https://example.com/x' }, { project: 'p1', daemon: 3 }])), [
    { project: 'p1', daemon: 'https://example.com' },
  ])
})

test('a site in the Browser of a window elsewhere may redirect, though never into the daemon', () => {
  const on = new Map<string, (...a: unknown[]) => void>()
  guard({ on: (n: string, f: (...a: unknown[]) => void) => on.set(n, f), setWindowOpenHandler: () => {} } as never, { kind: 'project', project: null, port: 0, remote: 'https://example.com' } as never)
  const refused = (url: string) => {
    let no = false
    const frame = { parent: { url: 'https://example.com/page-frame', parent: { url: 'https://example.com/p/p1' } } }
    on.get('will-redirect')!({ url, isMainFrame: false, frame, preventDefault: () => (no = true) }, url)
    return no
  }
  assert.equal(refused('https://www.site.example/'), false)
  assert.equal(refused('https://example.com/p/p1'), true)
})

test('only a page of this computer’s daemon has a say in whether its window goes', () => {
  for (const [remote, held] of [['https://example.com', []], [undefined, ['hold']]] as const) {
    const on: [string, (e: unknown) => void][] = []
    const did: string[] = []
    guard(
      { on: (n: string, f: (e: unknown) => void) => void on.push([n, f]), setWindowOpenHandler: () => {} } as never,
      { kind: 'project', project: null, port: 7433, ...(remote ? { remote } : {}) },
      () => false,
      () => void did.push('hold'),
    )
    const all = on.filter(([n]) => n === 'will-prevent-unload')
    assert.equal(all.length, 1, 'one listener: a second one cannot take back what the first let go')
    let goes = false
    all[0]![1]({ preventDefault: () => (goes = true) })
    assert.deepEqual(did, held)
    assert.equal(goes, remote !== undefined)
  }
})

test('windows go into full screen one after the other, and one that never gets there holds up nobody for long', async () => {
  const did: string[] = []
  const win = (name: string, answers: boolean) => {
    const w = new EventEmitter()
    const enter = (how: string, said: string) => (did.push(`${name} ${how}`), answers && setImmediate(() => (did.push(`${name} is`), w.emit(said))))
    return Object.assign(w, { isDestroyed: () => false, setFullScreen: () => enter('full', 'enter-full-screen'), maximize: () => enter('max', 'maximize') }) as never
  }
  await Promise.all([fill(win('a', true), 'screen'), fill(win('b', false), 'screen', 20), fill(win('c', true), 'screen')])
  assert.deepEqual(did, ['a full', 'a is', 'b full', 'c full', 'c is'])
  await fill(win('d', true), 'max')
  assert.deepEqual(did.slice(5), ['d max', 'd is'])
  await fill(Object.assign(new EventEmitter(), { isDestroyed: () => true }) as never, 'screen')
})
