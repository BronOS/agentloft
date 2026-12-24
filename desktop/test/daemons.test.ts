import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { daemonId, knownList, loadFailure, nameFor, parseKnown, parseLink, parseReport, partition } from '../src/main/daemons.ts'

test('a link is taken whole, and each wrong one says what is wrong', () => {
  assert.deepEqual(parseLink('  https://example.com/open#abc\n'), { origin: 'https://example.com', url: 'https://example.com/open#abc' })
  assert.deepEqual(parseLink('http://10.0.0.5:7433/open#abc'), { origin: 'http://10.0.0.5:7433', url: 'http://10.0.0.5:7433/open#abc' })
  for (const [bad, why] of [
    ['', /not a link/],
    ['aloft link', /not a link/],
    ['file:///open#x', /not a link/],
    ['javascript:alert(1)', /not a link/],
    ['https://u:p@example.com/open#x', /not a link/],
    ['https://example.com', /only the address/],
    ['https://example.com/open#', /only the address/],
    ['https://example.com/join#x', /for a guest/],
    ['https://example.com/other#x', /not a sign-in link/],
    ['http://localhost:7433/open#x', /only on the computer it was made on/],
  ] as const) {
    const r = parseLink(bad)
    assert.ok('error' in r && why.test(r.error), `${bad}: ${JSON.stringify(r)}`)
  }
})

test('a daemon does not go by this computer’s label or another daemon’s name', () => {
  const all = [{ origin: 'https://a.example', name: 'studio' }]
  assert.equal(nameFor('https://b.example', 'server', all), 'server')
  assert.equal(nameFor('https://a.example', 'studio', all), 'studio', 'its own')
  for (const name of ['Studio', 'This computer', 'this Mac', '']) assert.equal(nameFor('https://b.example:8443', name, all), 'b.example:8443', name)
})

test('what a page reports is read strictly', () => {
  assert.deepEqual(parseReport({ kind: 'here', computer: 'my\u202e-server\n', needs: 2, projects: -1, protocol: 4, newClients: [{ id: 'd1', name: '' }, 5, { name: 'x' }], extra: 1 }), {
    kind: 'here',
    computer: 'my-server',
    needs: 2,
    projects: 0,
    protocol: 4,
    newClients: [{ id: 'd1', name: 'A browser' }],
  })
  assert.deepEqual(parseReport({ kind: 'away', x: 1 }), { kind: 'away' })
  for (const bad of [null, 'here', {}, { kind: 'linkFailed', reason: 'toString' }, { kind: 'x' }]) assert.equal(parseReport(bad), null)
})

test('the list holds origins only, each once, and survives a restart', async () => {
  assert.deepEqual(parseKnown('[{"origin":"https://a.example","name":"a","last":"../x"},{"origin":"https://a.example"},{"origin":"https://b.example/x"},{"origin":"ftp://c"},7]'), [
    { origin: 'https://a.example', name: 'a' },
  ])
  assert.deepEqual(parseKnown('{'), [])
  const dir = await mkdtemp(join(tmpdir(), 'al-daemons-'))
  try {
    const l = await knownList(dir)
    await l.put({ origin: 'https://a.example', name: 'a' })
    await l.put({ origin: 'https://b.example', name: 'b', last: 'p1' })
    await l.put({ origin: 'https://a.example', name: 'renamed' })
    assert.deepEqual((await knownList(dir)).all(), [{ origin: 'https://a.example', name: 'renamed' }, { origin: 'https://b.example', name: 'b', last: 'p1' }])
    await l.remove('https://a.example')
    assert.doesNotMatch(await readFile(join(dir, 'daemons.json'), 'utf8'), /a\.example/)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('each daemon has storage of its own', () => {
  assert.match(partition('https://example.com'), /^persist:daemon-[0-9a-f]{32}$/)
  assert.notEqual(partition('https://example.com'), partition('https://example.com:8443'))
  assert.ok(daemonId('here') && daemonId('https://example.com') && !daemonId('https://example.com/') && !daemonId('there'))
  assert.match(loadFailure(-201, 'ERR_CERT_DATE_INVALID'), /certificate/)
  assert.doesNotMatch(loadFailure(-102, 'ERR_CONNECTION_REFUSED'), /certificate/)
})

test('a server over SSH is kept with the installation signed in to there, or not at all', () => {
  const kept = { origin: 'http://box.localhost:21500', name: 'studio', ssh: { to: 'you@box', auth: 'auto' as const }, install: 'a1'.repeat(16) }
  assert.deepEqual(parseKnown(JSON.stringify([kept])), [kept])
  for (const bad of [{ install: undefined }, { install: 'x' }, { ssh: { to: '-x', auth: 'auto' } }, { origin: 'http://box.example:21500' }]) assert.deepEqual(parseKnown(JSON.stringify([{ ...kept, ...bad }])), [])
})
