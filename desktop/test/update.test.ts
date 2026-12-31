import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readWelcome, type Run } from '../src/main/daemon.ts'
import { nextToAsk, offerFor, older, outdated, replace } from '../src/main/update.ts'
import type { Has } from '../src/main/ssh.ts'

test('the app replaces another build of its version or an older one, never a newer one or a build from a checkout', () => {
  assert.equal(outdated('0.1.0-bb', '0.1.0-aa'), true)
  assert.equal(outdated('0.10.0-bb', '0.9.3-aa'), true)
  assert.equal(outdated('0.1.0-aa', '0.1.0-aa'), false)
  assert.equal(outdated('0.1.0-aa', '0.2.0-bb'), false)
  assert.equal(outdated('0.1.0-aa', null), false, 'the person’s own build')
  assert.equal(outdated(null, '0.1.0-aa'), false, 'this app is one')
  assert.equal(outdated('0.1.0-aa', 'x'), false)
})

const there: Has = { release: '0.12.1-aa', system: 'Linux', machine: 'x86_64', glibc: [2, 35], systemd: true }
const box = { to: 'you@box', auth: 'auto' as const }

test('a server gets this app’s version over an older release alone, and only where the app can install', () => {
  assert.equal(older('0.13.0-bb', '0.12.1-aa'), true)
  assert.equal(older('0.12.1-bb', '0.12.1-aa'), false, 'another build of the same version')
  const offer = (has: Partial<Has> | null, own: string | null = '0.13.0-bb') => offerFor(own, has && { ...there, ...has }, box, new Set(['linux-x86_64']))
  assert.deepEqual(offer({}), { was: '0.12.1', comes: '0.13.0' })
  assert.equal(offer({}, null), null, 'this app is no release')
  assert.equal(offer(null), null, 'it has not said')
  for (const [no, why] of [
    [{ release: '0.13.0-aa' }, 'the same version'],
    [{ release: '0.14.0-aa' }, 'a newer one'],
    [{ release: null }, 'a build that is no release'],
    [{ system: 'Darwin', machine: 'arm64', glibc: null, systemd: false }, 'a Mac'],
    [{ systemd: false }, 'no systemd'],
    [{ glibc: [2, 17] }, 'an old Linux'],
    [{ machine: 'aarch64' }, 'the app has no package for it'],
  ] as [Partial<Has>, string][])
    assert.equal(offer(no), null, why)
})

test('the app asks about one server at a time, each once, and only with a window on it', () => {
  const offer = { was: '0.12.1', comes: '0.13.0' }
  const a = { origin: 'a', window: true, up: true, offer }
  const b = { ...a, origin: 'b' }
  assert.equal(nextToAsk([a, b], new Set(), false), 'a')
  assert.equal(nextToAsk([a, b], new Set(['a']), false), 'b', 'Later was said of the first')
  assert.equal(nextToAsk([a, b], new Set(['a', 'b']), false), null)
  assert.equal(nextToAsk([a], new Set(), true), null, 'something else is on show')
  for (const no of [{ window: false }, { up: false }, { offer: null }]) assert.equal(nextToAsk([{ ...a, ...no }], new Set(), false), null, JSON.stringify(no))
})

test('the daemon says its release on the local socket', () => {
  assert.deepEqual(readWelcome('{"type":"welcome","port":7433,"release":"0.1.0-aa"}'), { port: 7433, release: '0.1.0-aa' })
  assert.deepEqual(readWelcome('{"type":"welcome","port":7433}'), { port: 7433, release: null })
  assert.equal(readWelcome('{"type":"welcome","port":0}'), null)
})

test('a login service is replaced by aloft, which says why it could not', async () => {
  const did: string[] = []
  const client = { close: () => did.push('close'), call: async (m: string) => void did.push(m) } as never
  const go = (code: number, stderr: string) => {
    const run: Run = async (_p, args) => (did.push(args.join(' ')), { code, stdout: '', stderr })
    return replace(client, { file: 'ours', running: true }, { env: {}, mac: true, daemon: '/d', aloft: '/a', socket: '/s', run })
  }
  assert.equal(await go(0, ''), null)
  assert.deepEqual(did, ['close', 'service install --restart'])
  assert.equal(await go(1, 'aloft: the new agentloft did not start; the earlier one runs again\n'), 'the new agentloft did not start; the earlier one runs again')
})
