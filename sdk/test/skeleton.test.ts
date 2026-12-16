// Step 1's end-to-end check (foundations §8): one method runs from the Rust types through the generated TS to
// a typed call against the real daemon binary, and is refused for the wrong principal.

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

import { Client, ProtocolError } from '../src/client.ts'
import { PROTOCOL_VERSION, type ProjectInfo } from '../src/protocol.gen.ts'
import { guestToken, ownerToken } from './sign-in.ts'

const root = join(import.meta.dirname, '..', '..')
let daemon: ChildProcess
let url = ''
let data = ''
let owner = ''
let reader = ''
let project: ProjectInfo

before(async () => {
  execFileSync('cargo', ['build', '-q', '-p', 'agentloft-daemon'], { cwd: root, stdio: 'inherit' })
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agentloft-skeleton-')))
  // Under /tmp: the system temp folder can make the daemon's socket path too long for a Unix socket.
  data = mkdtempSync('/tmp/agentloft-data-')
  // --exit-with-stdin: the daemon exits when this runner's end of the pipe closes, even if the runner is
  // killed before `after` runs, so no daemon outlives the test.
  daemon = spawn(join(root, 'target', 'debug', 'agentloft-daemon'), ['--exit-with-stdin', '--port', '0'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    // Its own data folder (token file, access log, socket), short enough for the socket path: never the person's.
    env: { ...process.env, AGENTLOFT_DATA_DIR: data },
  })
  const line = await new Promise<string>((resolve, reject) => {
    const lines = createInterface({ input: daemon.stdout! })
    lines.once('line', resolve)
    daemon.once('exit', (code) => reject(new Error(`daemon exited (${code}) before listening`)))
  })
  assert.match(line, /^listening 127\.0\.0\.1:\d+$/)
  url = `ws://${line.slice('listening '.length)}/ws`
  // The owner with the daemon's local token, one project, and a guest of it from a redeemed invite.
  owner = ownerToken(data)
  const setup = await Client.connect(url, owner)
  project = await setup.call('project.add', { folder: dir })
  reader = await guestToken(setup, project.id)
  setup.close()
})

after(() => {
  daemon?.stdin?.end()
  daemon?.kill()
  if (data) rmSync(data, { recursive: true, force: true })
})

describe('the protocol skeleton', () => {
  it('serves the owner: ping and rename', async () => {
    const client = await Client.connect(url, owner)
    assert.deepEqual(client.principal, { kind: 'owner', device: 'local', trusted: true })
    assert.deepEqual(await client.call('system.ping', {}), { protocol: PROTOCOL_VERSION })
    // The name is trimmed; the rest of the project is as it was.
    assert.deepEqual(await client.call('project.update', { project: project.id, name: '  Renamed  ' }), {
      ...project,
      name: 'Renamed',
    })
    client.close()
  })

  it('refuses a rename from a guest, but lets it ping', async () => {
    const client = await Client.connect(url, reader)
    assert.ok(client.principal.kind === 'guest')
    assert.equal(client.principal.project, project.id)
    assert.match(client.principal.guest, /^g_[a-z2-7]{12}$/)
    assert.deepEqual(await client.call('system.ping', {}), { protocol: PROTOCOL_VERSION })
    await assert.rejects(client.call('project.update', { project: project.id, name: 'Mine now' }), (e: unknown) => {
      assert.ok(e instanceof ProtocolError)
      assert.equal(e.code, 'refused')
      return true
    })
    client.close()
  })

  it('refuses an unknown token at hello', async () => {
    await assert.rejects(Client.connect(url, 'nobody'), (e: unknown) => {
      assert.ok(e instanceof ProtocolError)
      assert.equal(e.code, 'unauthenticated')
      return true
    })
  })

  it('answers bad params and unknown methods with an error, not silence', async () => {
    const client = await Client.connect(url, owner)
    // Cast past the types on purpose: this is what an untyped or hostile client can send.
    const untyped = client as unknown as { call(method: string, params: unknown): Promise<unknown> }
    await assert.rejects(untyped.call('project.update', { name: 3 }), { code: 'badParams' })
    await assert.rejects(untyped.call('project.delete', {}), { code: 'unknownMethod' })
    // An unknown project is refused like one the caller may not touch: the answer does not say what exists.
    await assert.rejects(client.call('project.update', { project: 'nope', name: 'x' }), { code: 'refused' })
    await assert.rejects(client.call('project.update', { project: project.id, name: ' ' }), { code: 'badParams' })
    client.close()
  })
})
