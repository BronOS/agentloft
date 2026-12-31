import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allowed, approveOf, argsOf, FIRST_RUN_VERBS, REMOTE_VERBS, folderDialog, originOf, serve, VERBS, type Sender } from '../src/main/ipc.ts'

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

test('a file is named by its project and path, with whether a click is behind it', () => {
  for (const verb of ['openInSystem', 'reveal']) {
    for (const path of ['a.pdf', '-rf', `it's "a" file.pdf`, '/p/a.pdf']) assert.deepEqual(argsOf(verb, ['p1', path, true]), ['p1', path, true])
    for (const bad of [[], ['p1'], ['p1', 'a.pdf'], ['p1', 'a.pdf', 1], ['../x', 'a.pdf', true], ['p1', '', true], ['p1', 'a\0b', true], ['p1', 'a'.repeat(4097), true], ['p1', ['a'], true], ['p1', 'a', true, 'x']]) {
      assert.equal(argsOf(verb, bad), null, JSON.stringify(bad).slice(0, 60))
    }
  }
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
  // A folder outside a project, for showing or also for changing: which of the two is always said.
  const folder = { kind: 'folder', project: 'p1', folder: '/srv/notes', change: false }
  for (const ok of [folder, { ...folder, change: true }]) assert.deepEqual(approveOf(ok), ok)
  const { change: _, ...unsaid } = folder
  for (const bad of [unsaid, { ...folder, change: 1 }, { ...folder, folder: 'srv' }, { ...folder, also: 1 }, { ...folder, kind: 'browserFolder' }]) assert.equal(approveOf(bad), null, JSON.stringify(bad))
  // A plugin's approvals: exactly their shape, ids as the daemon mints them.
  const install = { kind: 'install', stage: 'st_1', manifestHash: 'f'.repeat(64) }
  const grant = { kind: 'settingsGrant', plugin: 'dev.example.reviewer', key: 'lsp', value: '/usr/bin/gopls' }
  const vis = { kind: 'visibility', plugin: 'dev.example.reviewer', project: 'p1' }
  const argv = { ...grant, key: 'args', value: ['--stdio', '--log=info'] }
  // An install names what the page chose too: old data kept or deleted, the project it turns on in.
  const chosen = [{ ...install, oldData: 'keep' }, { ...install, oldData: 'delete', enableIn: 'p1' }, { ...install, enableIn: 'p1' }, { ...install, enableIn: 'p1', openTypes: false }]
  for (const ok of [install, ...chosen, grant, { ...grant, project: 'p1' }, vis, argv]) assert.deepEqual(approveOf(ok), ok, JSON.stringify(ok))
  for (const [why, bad] of [
    ['a short hash', { ...install, manifestHash: 'f'.repeat(63) }],
    ['an upper-case hash', { ...install, manifestHash: 'F'.repeat(64) }],
    ['a stage with a slash', { ...install, stage: '../s' }],
    ['install with a plugin', { ...install, plugin: 'dev.example.reviewer' }],
    ['old data neither kept nor deleted', { ...install, oldData: 'maybe' }],
    ['a yes to the files it opens, which goes without saying', { ...install, openTypes: true }],
    ['a bad project to turn on in', { ...install, enableIn: 'p 1' }],
    ['a plugin id without a dot', { ...vis, plugin: 'reviewer' }],
    ['an upper-case plugin id', { ...vis, plugin: 'Dev.Example' }],
    ['visibility without a project', { kind: 'visibility', plugin: 'dev.example.reviewer' }],
    ['a bad project', { ...grant, project: 'p 1' }],
    ['a bad key', { ...grant, key: '1lsp' }],
    ['a value that is neither a string nor a list of them', { ...grant, value: { path: 'gopls' } }],
    ['a list with a number', { ...argv, value: ['--a', 1] }],
    ['an empty list', { ...argv, value: [] }],
    ['a list too long', { ...argv, value: Array.from({ length: 101 }, () => 'x') }],
    ['an empty value', { ...grant, value: '' }],
    ['a long value', { ...grant, value: 'x'.repeat(4097) }],
    ['an extra key', { ...grant, guests: true }],
  ] as const) {
    assert.equal(approveOf(bad), null, why)
  }
  assert.deepEqual(argsOf('openProject', ['p1', true, null]), ['p1', true, null])
  assert.deepEqual(argsOf('openProject', ['p1', true, 7]), ['p1', true, 7], 'with the tab to show')
  assert.equal(argsOf('openProject', ['p1', true]), null, 'the preload always says which tab, or none')
  assert.equal(argsOf('openProject', ['p1']), null, 'the preload always says whether a click is behind it')
  assert.equal(argsOf('openProject', ['p 1', true, null]), null)
  for (const t of [0, -1, 1.5, 2 ** 32, '7']) assert.equal(argsOf('openProject', ['p1', true, t]), null, `terminal ${String(t)}`)
  assert.deepEqual(argsOf('openWindow', ['p1', false]), ['p1', false])
  assert.equal(argsOf('openWindow', ['p1', 'yes']), null)
  assert.deepEqual(argsOf('setLoginItem', [false]), [false])
  assert.equal(argsOf('setLoginItem', ['true']), null)
  // The folder picker carries whether a click or a key is behind it, and what the folder is for: nothing else.
  assert.deepEqual(argsOf('chooseFolder', [true, 'plugin']), [true, 'plugin'])
  assert.deepEqual(argsOf('chooseFolder', [false, 'project']), [false, 'project'])
  assert.equal(argsOf('chooseFolder', [true]), null, 'the preload always says what the folder is for')
  assert.equal(argsOf('chooseFolder', [true, '/etc']), null)
  assert.equal(argsOf('chooseFolder', [true, 'project', '/etc']), null)
  assert.deepEqual(argsOf('lastPress', []), [])
  assert.equal(argsOf('lastPress', [1]), null)
  assert.deepEqual(argsOf('fullScreen', []), [])
  assert.equal(argsOf('fullScreen', [true]), null)
  assert.equal(argsOf('chooseFolder', []), null)
  assert.equal(argsOf('chooseFolder', ['/etc']), null)
  assert.deepEqual(argsOf('openLink', ['https://example.com/']), ['https://example.com/'])
  assert.equal(argsOf('openLink', ['file:///etc/passwd']), null)
  assert.equal(argsOf('openLink', [5]), null)
  assert.deepEqual(argsOf('start', ['login']), ['login'])
  assert.equal(argsOf('start', ['service']), null)
  assert.equal(argsOf('nope', []), null)
})

test('an update is asked for by the daemon’s address, with whether a click is behind it', () => {
  assert.deepEqual(argsOf('updateDaemon', ['http://box.localhost:21500', true]), ['http://box.localhost:21500', true])
  for (const bad of [[], ['http://box.localhost:21500'], ['box', true], ['http://box.localhost:21500', 1]]) assert.equal(argsOf('updateDaemon', bad), null)
  assert.equal(argsOf('appPage', ['update', true]), null, 'only main opens that page')
  assert.deepEqual(argsOf('update', []), [])
  assert.equal(argsOf('update', ['http://box.localhost:21500']), null, 'main knows which')
})

test('serve refuses before the handler runs', async () => {
  const handlers = new Map<string, (...a: unknown[]) => Promise<unknown>>()
  const ipc = { handle: (ch: string, fn: (...a: unknown[]) => Promise<unknown>) => void handlers.set(ch, fn) }
  let ran = 0
  const h = Object.fromEntries(VERBS.map((v) => [v, async () => (ran++, v)]))
  let s: Sender | null = page()
  serve(ipc as never, () => s, () => ORIGIN, h as never, Object.fromEntries(FIRST_RUN_VERBS.map((v) => [v, async () => void ran++])) as never)
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a)
  assert.equal(await call('agentloft:ticket'), 'ticket')
  await assert.rejects(call('agentloft:ticket', 'x'), /refused/)
  s = page({ top: false })
  await assert.rejects(call('agentloft:ticket'), /refused/)
  await assert.rejects(call('agentloft-first-run:start', 'login'), /refused/)
  assert.equal(ran, 1)
})

test('the folder picker says what the folder is for, in the system dialog’s own words', () => {
  assert.deepEqual(folderDialog('plugin'), { title: 'Add a plugin from a folder', buttonLabel: 'Choose' })
  assert.deepEqual(folderDialog('project'), { title: 'Open a project', buttonLabel: 'Open' })
})

test('a window on another computer gets the smaller bridge, at its own origin only', () => {
  const far = (over: Partial<Sender> = {}): Sender => ({ top: true, url: 'https://example.com/p/p1', kind: 'project', remote: 'https://example.com', ...over })
  for (const v of VERBS) assert.equal(allowed(far(), 'project', ORIGIN, v), REMOTE_VERBS.includes(v), v)
  for (const v of ['ticket', 'confirmWiden', 'seeUpdate', 'confirmUpdates', 'approveUpdate', 'loginItem', 'setLoginItem', 'chooseFolder', 'openInSystem', 'reveal'] as const) assert.ok(!REMOTE_VERBS.includes(v), v)
  assert.ok(!allowed(far(), 'project', ORIGIN), 'no verb named')
  for (const url of ['https://example.com:8443/', 'http://example.com/', 'https://u:p@example.com/', `${ORIGIN}/p/p1`]) assert.ok(!allowed(far({ url }), 'project', ORIGIN, 'windows'), url)
  assert.ok(!allowed(far({ top: false }), 'project', ORIGIN, 'windows'), 'an iframe')
  const away = far({ url: 'agentloft-app://first-run/away.html' })
  for (const v of VERBS) assert.equal(allowed(away, 'project', ORIGIN, v), v === 'appPage', `away: ${v}`)
  assert.ok(!allowed(page(), 'project', ORIGIN, 'report'), 'a window here has nothing to report')
  assert.ok(!allowed(page({ url: 'https://example.com/' }), 'project', ORIGIN, 'windows'), 'a local window that went elsewhere')
})

test('network settings to approve are taken whole: what they replace and what they become', () => {
  const now = { listen: '127.0.0.1', port: 7433, allow: '', publicUrl: '' }
  const ok = { kind: 'network', was: now, settings: { ...now, publicUrl: 'https://example.com' } }
  assert.deepEqual(approveOf(ok), ok)
  for (const bad of [
    { kind: 'network', settings: now },
    { ...ok, extra: 1 },
    { ...ok, was: { ...now, port: '7433' } },
    { ...ok, settings: { ...now, port: 0 } },
    { ...ok, settings: { ...now, port: 70000 } },
    { ...ok, settings: { ...now, tls: true } },
    { ...ok, settings: { ...now, allow: 'x'.repeat(5000) } },
  ])
    assert.equal(approveOf(bad), null, JSON.stringify(bad).slice(0, 120))
})

test('quit and the client’s settings carry whether a click is behind them', () => {
  assert.deepEqual(argsOf('quit', [false]), [false])
  assert.equal(argsOf('quit', []), null)
  assert.deepEqual(argsOf('textSaved', [true]), [true])
  assert.equal(argsOf('textSaved', []), null)
  assert.equal(argsOf('textSaved', ['yes']), null)
  assert.deepEqual(argsOf('setClientSettings', [{ theme: 'x' }, true]), [{ theme: 'x' }, true])
  assert.equal(argsOf('setClientSettings', [{ theme: 'x' }]), null)
})

test('Update all: the page names stages and their manifests, and nothing else', () => {
  const one = { stage: 'st_1', manifestHash: 'f'.repeat(64) }
  assert.deepEqual(argsOf('seeUpdate', ['st_1']), ['st_1'])
  for (const bad of [[], ['../s'], [1], ['st_1', 'x']]) assert.equal(argsOf('seeUpdate', bad), null, JSON.stringify(bad))
  assert.deepEqual(argsOf('confirmUpdates', [[one, { ...one, stage: 'st_2' }]]), [[one, { ...one, stage: 'st_2' }]])
  assert.deepEqual(argsOf('approveUpdate', [one]), [one])
  for (const bad of [{ ...one, name: 'Vault' }, { stage: 'st_1' }, { ...one, manifestHash: 'f' }, { ...one, stage: 'a/b' }, null, 'st_1']) {
    assert.equal(argsOf('approveUpdate', [bad]), null, JSON.stringify(bad))
    assert.equal(argsOf('confirmUpdates', [[one, bad]]), null, JSON.stringify(bad))
  }
  // However many plugins have an update: main asks in several questions.
  assert.equal(argsOf('confirmUpdates', [Array.from({ length: 65 }, () => one)])?.length, 1)
  for (const bad of [[], [[]], [one]]) assert.equal(argsOf('confirmUpdates', bad), null)
})
