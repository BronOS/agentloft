import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allowed, approveOf, argsOf, originOf, serve, VERBS, type Sender } from '../src/main/ipc.ts'

const ORIGIN = 'http://localhost:7433'
const page = (over: Partial<Sender> = {}): Sender => ({ top: true, url: `${ORIGIN}/p/p1`, kind: 'project', ...over })

test('only the top frame of a project window at the daemon origin is answered', () => {
  assert.ok(allowed(page(), 'project', ORIGIN))
  assert.ok(!allowed(page({ top: false }), 'project', ORIGIN), 'an iframe')
  assert.ok(!allowed(page({ url: 'http://localhost:7434/' }), 'project', ORIGIN), 'another port')
  assert.ok(!allowed(page({ url: 'http://127.0.0.1:7433/' }), 'project', ORIGIN), 'an alias of the host')
  assert.ok(!allowed(page({ url: 'https://localhost:7433/' }), 'project', ORIGIN), 'another scheme')
  assert.ok(!allowed(page({ url: 'http://evil.example/' }), 'project', ORIGIN))
  assert.ok(!allowed(page({ url: 'http://u:p@localhost:7433/' }), 'project', ORIGIN), 'credentials in the URL')
  assert.ok(!allowed(page({ kind: null }), 'project', ORIGIN), 'not one of our windows')
  assert.ok(!allowed(page({ kind: 'firstRun' }), 'project', ORIGIN), 'the first-run window')
  assert.ok(!allowed(page(), 'project', null), 'no confirmed daemon')
  assert.ok(!allowed(null, 'project', ORIGIN))
})

test('the first-run page is answered only at its scheme, in its own window', () => {
  const fr: Sender = { top: true, url: 'agentloft-app://first-run/index.html', kind: 'firstRun' }
  assert.ok(allowed(fr, 'firstRun', ORIGIN))
  assert.ok(!allowed({ ...fr, kind: 'project' }, 'firstRun', ORIGIN))
  assert.ok(!allowed(page(), 'firstRun', ORIGIN), 'a daemon page never gets the first-run verbs')
  assert.ok(!allowed({ ...fr, url: 'agentloft-app://elsewhere/' }, 'firstRun', ORIGIN))
  assert.equal(originOf('file:///etc/passwd'), null)
})

test('arguments must have the exact shape', () => {
  assert.deepEqual(argsOf('ticket', []), [])
  assert.equal(argsOf('ticket', [1]), null)
  assert.deepEqual(argsOf('confirmWiden', [{ kind: 'pair' }]), [{ kind: 'pair' }])
  const asked = { kind: 'invite', project: 'p1', scope: 'all', tabs: [], expires: 'hour' }
  assert.deepEqual(argsOf('confirmWiden', [asked]), [asked])
  for (const bad of [
    { kind: 'pair', extra: 1 },
    { kind: 'invite' },
    { kind: 'invite', project: '../x' },
    { kind: 'invite', project: 'p1', scope: 'all' },
    { kind: 'openSignIn' },
    'pair',
    null,
    Object.assign(Object.create({ kind: 'pair' }), {}),
  ]) {
    assert.equal(argsOf('confirmWiden', [bad]), null, JSON.stringify(bad))
  }
  assert.equal(approveOf(new (class { kind = 'pair' })()), null, 'not a plain object')
  const inv = { kind: 'invite', project: 'p1', scope: 'only', tabs: [5, 3, 5], expires: 'day' }
  assert.deepEqual(approveOf(inv), { ...inv, tabs: [3, 5] }, 'tabs sorted and unique, as the daemon compares them')
  assert.deepEqual(approveOf({ ...inv, scope: 'all', tabs: [] }), { ...inv, scope: 'all', tabs: [] })
  for (const [why, bad] of [
    ['the old shape', { kind: 'invite', project: 'p1' }],
    ['all with tabs', { ...inv, scope: 'all' }],
    ['only with none', { ...inv, tabs: [] }],
    ['a bad scope', { ...inv, scope: 'some' }],
    ['a bad expiry', { ...inv, expires: 'year' }],
    ['a tab that is not an id', { ...inv, tabs: [1.5] }],
    ['a negative tab', { ...inv, tabs: [-1] }],
    ['a tab past 32 bits', { ...inv, tabs: [2 ** 32] }],
    ['tabs not a list', { ...inv, tabs: '3' }],
    ['too many tabs', { ...inv, tabs: Array.from({ length: 1001 }, (_, i) => i) }],
    ['an extra key', { ...inv, name: 'Guest' }],
  ] as const) {
    assert.equal(approveOf(bad), null, why)
  }
  assert.deepEqual(argsOf('openProject', ['p1', true]), ['p1', true])
  assert.equal(argsOf('openProject', ['p1']), null, 'the preload always says whether a click is behind it')
  assert.equal(argsOf('openProject', ['p 1']), null)
  assert.deepEqual(argsOf('openWindow', ['p1', false]), ['p1', false])
  assert.equal(argsOf('openWindow', ['p1', 'yes']), null)
  assert.deepEqual(argsOf('setLoginItem', [false]), [false])
  assert.equal(argsOf('setLoginItem', ['true']), null)
  // The folder picker carries whether a click or a key is behind it, and nothing else.
  assert.deepEqual(argsOf('chooseFolder', [true]), [true])
  assert.equal(argsOf('chooseFolder', []), null)
  assert.equal(argsOf('chooseFolder', ['/etc']), null)
  assert.deepEqual(argsOf('openLink', ['https://example.com/']), ['https://example.com/'])
  assert.equal(argsOf('openLink', ['file:///etc/passwd']), null)
  assert.equal(argsOf('openLink', [5]), null)
  assert.deepEqual(argsOf('start', ['login']), ['login'])
  assert.equal(argsOf('start', ['service']), null)
  assert.equal(argsOf('nope', []), null)
})

test('serve refuses before the handler runs', async () => {
  const handlers = new Map<string, (...a: unknown[]) => Promise<unknown>>()
  const ipc = { handle: (ch: string, fn: (...a: unknown[]) => Promise<unknown>) => void handlers.set(ch, fn) }
  let ran = 0
  const h = Object.fromEntries(VERBS.map((v) => [v, async () => (ran++, v)]))
  let s: Sender | null = page()
  serve(ipc as never, () => s, () => ORIGIN, h as never, { start: async () => void ran++ })
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a)
  assert.equal(await call('agentloft:ticket'), 'ticket')
  await assert.rejects(call('agentloft:ticket', 'x'), /refused/)
  s = page({ top: false })
  await assert.rejects(call('agentloft:ticket'), /refused/)
  await assert.rejects(call('agentloft-first-run:start', 'login'), /refused/)
  assert.equal(ran, 1)
})
