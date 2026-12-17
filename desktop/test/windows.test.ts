import { test } from 'node:test'
import assert from 'node:assert/strict'
import { external, frameMayShow, mayShow, parseSaved, preferences, projectOf, startUrl } from '../src/main/windows.ts'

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
  assert.ok(frameMayShow('about:srcdoc', P))
  assert.ok(!frameMayShow('http://evil.example/', P))
})

test('the first-run window stays on its own scheme', () => {
  const F = { kind: 'firstRun' as const }
  assert.equal(startUrl(F), 'agentloft-app://first-run/index.html')
  assert.ok(mayShow('agentloft-app://first-run/index.html', F))
  assert.ok(!mayShow('http://localhost:7433/', F))
})

test('only web and mail links go to the system', () => {
  assert.ok(external('https://example.com'))
  assert.ok(external('mailto:x@example.com'))
  for (const bad of ['file:///etc', 'smb://host/share', 'javascript:alert(1)', 'vscode://x', 'not a url']) assert.ok(!external(bad), bad)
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
