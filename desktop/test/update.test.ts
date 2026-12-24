import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readWelcome, type Run } from '../src/main/daemon.ts'
import { outdated, replace } from '../src/main/update.ts'

test('the app replaces another build of its version or an older one, never a newer one or a build from a checkout', () => {
  assert.equal(outdated('0.1.0-bb', '0.1.0-aa'), true)
  assert.equal(outdated('0.10.0-bb', '0.9.3-aa'), true)
  assert.equal(outdated('0.1.0-aa', '0.1.0-aa'), false)
  assert.equal(outdated('0.1.0-aa', '0.2.0-bb'), false)
  assert.equal(outdated('0.1.0-aa', null), false, 'the person’s own build')
  assert.equal(outdated(null, '0.1.0-aa'), false, 'this app is one')
  assert.equal(outdated('0.1.0-aa', 'x'), false)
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
